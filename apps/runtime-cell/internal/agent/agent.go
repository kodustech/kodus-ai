// Package agent is the cell agent (apps/runtime-cell/README.md): it holds the
// outbound connection to the hub, executes its messages, keeps the leases
// and runs the dead-man switch. It decides nothing about the PR.
//
// The agent orchestrates; the parts live apart:
//   - claims: each claim's state machine and the registry that bounds them;
//   - outbox: claim frames delivered until the hub acks them;
//   - lease: lease, sweep and dead-man, which own how long machines live;
//   - handle.go: one hub frame to one handler, no I/O on the read loop;
//   - checkout: what is read from and written into a claim's checkout;
//   - admission: the memory ledger; pool: the warm pool; provenance: which
//     machines ran PR code and which images this cell baked (S-52);
//   - acquire.go, steps.go, release.go: the claim's life on the cell;
//   - egress_sync.go, image_policy.go, hold.go, bundle.go, redaction.go.
package agent

import (
	"context"
	"fmt"
	"log/slog"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/admission"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/coverage"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/evidence"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/outbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/pool"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/provenance"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/clock"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dedup"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/hubclient"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/isolation"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/lease"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

type Agent struct {
	// established counts the sessions the hub accepted (Run resets its
	// reconnect backoff when one did).
	established atomic.Int64
	// trimHello asks the next hello to fit an older hub's 32 features: set
	// when a hub refused a longer hello's body, cleared by the next one.
	trimHello atomic.Bool
	// sweepingCoverage: a coverage sweep is running (session.go housekeeping).
	sweepingCoverage atomic.Bool
	cfg              Config
	clock            clock.Clock
	log              *slog.Logger
	leases           *lease.Manager
	deadman          *lease.DeadMan
	steps            *dedup.Store
	claims           *claims.Registry
	outbox           *outbox.Outbox
	m                agentMetrics
	wg               sync.WaitGroup
	// ceilingFallbackLogged holds the consumers whose ceiling fell back to the generated default, logged once each.
	ceilingFallbackLogged sync.Map

	// mu guards the hub session only: conn, version, accepts and runCtx.
	// Every other part keeps its own state behind its own lock.
	mu      sync.Mutex
	conn    hubclient.Sender
	version int64
	// accepts are the optional fields the hub's hello ack accepts from this
	// cell (protocol.Accepted); none while there is no session.
	accepts map[string]bool
	// runCtx ends when Run returns: retries and background work stop
	// instead of holding Wait.
	runCtx context.Context

	// origin is what the cell knows of where its machines and images came
	// from (S-52): tainted machines, the images it baked, the bakes in
	// progress (its own lock).
	origin *provenance.Record
	// sealKeep writes the bakes' images to the state directory before a
	// template's seal (host_seal.go).
	sealKeep sealKeep
	// bakeFailedWhy is the reason word and the redacted error text of the last
	// bake that ended with no image (image_policy.go runBake); a bake that makes
	// one clears it. The seal refuses while it is set.
	bakeFailedWhy atomic.Pointer[bakeFailure]
	// evidence captures what a step leaves: logs, egress, the cast.
	evidence *evidence.Collector
	coverage *coverage.Counter
	// disk is the watchdog's last look at what each claim holds on
	// Docker's disk, under the margin (disk_watch.go).
	disk diskLooks
	// pool keeps the warm pools pool.target asked for (its own lock).
	pool *pool.Manager

	// mem is the memory admission (memory.go), nil without one; budget is
	// the driver's count of a claim.
	mem    *admission.Ledger
	budget driver.MemoryBudget
	// beat asks the session for a heartbeat now (nudgeHeartbeat).
	beat         chan struct{}
	sourceHealth alertSourceHealth
	// alertSources are the alert feeds watched (alertSources).
	alertSources []AlertSource
	// workloadSeen is what the workload watcher sent per claim (workload_watch.go).
	workloadMu   sync.Mutex
	workloadSeen map[string]*workloadSeen

	// guests are the sandbox claims' streams to their guest agents
	// (sandbox.go); sandboxPool the blank sandboxes (sandbox_pool.go), nil
	// without one.
	guests      guests
	sandboxPool *sandboxPool

	// stores are the claims' shared image store credentials and push state (image_store.go), by claim id.
	stores sync.Map

	// pending are the released claims whose teardown is not confirmed yet,
	// with their memory held (pending_cleanup.go).
	pending pendingCleanups
}

const (
	DefaultMaxClaimSteps = 4
	MaxClaimStepsLimit   = 64
)

func New(cfg Config) (*Agent, error) {
	if err := cfg.complete(); err != nil {
		return nil, err
	}
	now := cfg.Clock.Now
	leases := lease.NewManager(cfg.CellID, cfg.Driver, now, cfg.Log)
	a := &Agent{
		cfg:     cfg,
		clock:   cfg.Clock,
		log:     cfg.Log.With("cell", cfg.CellID),
		leases:  leases,
		deadman: lease.NewDeadMan(leases, now, cfg.Log),
		steps:   dedup.NewStore(dedup.DefaultTTL, now),
		claims:  claims.NewRegistry(cfg.MaxClaims),
		origin:  provenance.New(),
		runCtx:  context.Background(),
		beat:    make(chan struct{}, 1),
		m:       newAgentMetrics(cfg.Metrics),
	}
	a.coverage = &coverage.Counter{Flusher: cfg.Parts.Coverage, Clock: cfg.Clock}
	a.recoverCoverageCaps()
	a.evidence = &evidence.Collector{ServiceLogs: cfg.Parts.ServiceLogs, Outbound: cfg.Outbound, HTTP: cfg.EvidenceHTTP, Clock: cfg.Clock, Accepts: a.hubAccepts}
	a.pool = pool.New(pool.Config{
		CellID: cfg.CellID, Pooler: cfg.Parts.Pooler, Machines: cfg.Driver, OrgKey: cfg.OrgKey,
		WorkloadSize: cfg.WorkloadSize, Max: cfg.PoolMax, TTL: cfg.PoolTTL,
		Accepting: a.acceptingWork, Go: a.goTracked, Clock: cfg.Clock, Log: a.log, Outcomes: a.m.pool,
	})
	if err := a.recoverBakes(); err != nil {
		return nil, err
	}
	if h := cfg.Host; h != nil {
		// What the KVM host is, for the alert on a shared host and the fleet's view.
		g := cfg.Metrics.Gauge("cell_host_hardening", "The KVM host's SMT, KSM and swap (1 on the state found) and its unmitigated CPU vulnerabilities, by policy.", "policy", "check", "state")
		for check, state := range map[string]string{"smt": string(h.Smt), "ksm": string(h.Ksm), "swap": string(h.Swap)} {
			g.Set(1, string(h.Policy), check, state)
		}
		g.Set(float64(len(h.Vulnerable)), string(h.Policy), "vulnerable", "count")
	}
	// No source-health series for a cell without an alert source.
	a.alertSources = alertSources(cfg)
	a.sourceHealth.ready = make([]bool, len(a.alertSources))
	if len(a.alertSources) > 0 {
		a.m.alertSourceAvailable.Set(0)
	}
	if cfg.Parts.Memory != nil && cfg.MemoryAllocatableMB > 0 {
		a.mem, a.budget = admission.New(cfg.MemoryAllocatableMB), cfg.Parts.Memory
	}
	a.outbox = outbox.New(outbox.Config{
		Conn: a.currentConn, Attempts: cfg.SettleAttempts, Backoff: cfg.SettleBackoff,
		Clock: cfg.Clock, NewID: cfg.NewID, Metrics: cfg.Metrics,
	})
	if cfg.Parts.Sandboxes != nil && cfg.SandboxPool > 0 {
		a.sandboxPool = &sandboxPool{
			Target: cfg.SandboxPool, CellID: cfg.CellID, Driver: cfg.Driver, Sandboxes: cfg.Parts.Sandboxes, OrgKey: cfg.OrgKey,
			Size: cfg.WorkloadSize, ClaimSize: cfg.SandboxSize, Clock: cfg.Clock, Log: a.log, Accepting: a.acceptingWork, dial: a.dialGuest,
			Trusted: cfg.CellTrust && cfg.InspectEgress && cfg.Driver.Capabilities().SandboxCellTrust,
		}
		if a.mem != nil {
			// A blank sandbox holds its machine's memory, at the figure the
			// claim that takes it is counted at (sandboxMemoryMB), in the
			// same ledger the claims are admitted from.
			a.sandboxPool.Mem, a.sandboxPool.MemMB = a.mem, a.sandboxMemoryMB(cfg.SandboxSize)
		}
	}
	a.registerGauges()
	a.observeClaims()
	return a, nil
}

// recoverBakes restores which images this cell baked, from the driver's
// catalog. Eligibility only: no claim, pool machine or lease comes back.
func (a *Agent) recoverBakes() error {
	if a.cfg.Parts.BakeCatalog == nil {
		return nil
	}
	startup := a.cfg.RecoveryContext
	if startup == nil {
		startup = context.Background()
	}
	// A host restored from a disk waits there for the cell's own images (up
	// to 3 minutes, dockergvisor awaitDiskImages). An adopted catalog's bake
	// images load in the background: the cell connects first and a claim
	// waits for the images of the bake it boots from.
	ctx, cancel := context.WithTimeout(startup, 4*time.Minute)
	recovered, err := a.cfg.Parts.BakeCatalog.RecoverBakes(ctx)
	cancel()
	if err != nil {
		return fmt.Errorf("agent: bake recovery: %w", err)
	}
	for _, image := range recovered {
		a.origin.Add(image.ImageID, provenance.Image{OrgID: image.OrgID, EnvironmentID: image.EnvironmentID, SHA: image.SHA}, image.Current)
	}
	return nil
}

// registerGauges exposes what the agent holds now.
func (a *Agent) registerGauges() {
	reg := a.cfg.Metrics
	if a.mem != nil {
		reg.GaugeFunc("cell_memory_committed_mb", "Memory the cell's claims are counted for (ADR-070), in MB.", func() float64 { return float64(a.mem.Committed()) })
		reg.GaugeFunc("cell_memory_allocatable_mb", "Memory the cell may commit to claims (ADR-070), in MB.", func() float64 { return float64(a.mem.Allocatable()) })
	}
	reg.GaugeFunc("cell_deadman_state", "Dead-man state: 0 healthy, 1 lost (no new work), 2 abandoned (every machine destroyed).",
		func() float64 { return float64(a.deadman.State()) })
	reg.GaugeFunc("cell_pool_ready", "Warm pool machines ready, every environment.", func() float64 { return float64(a.pool.Ready()) })
	reg.GaugeFunc("cell_free_slots", "Claims the cell can still take.", func() float64 { return float64(a.claims.Free()) })
}

func (a *Agent) Leases() *lease.Manager  { return a.leases }
func (a *Agent) DeadMan() *lease.DeadMan { return a.deadman }

// Version is the protocol version the hub chose in its hello ack, or 0
// while there is no session.
func (a *Agent) Version() int64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.version
}

// hubAccepts reports whether this session's hub accepts the optional field
// of feature: an older hub, or no session, accepts none.
func (a *Agent) hubAccepts(feature string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.accepts[feature]
}

func (a *Agent) currentConn() hubclient.Sender {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.conn
}

func (a *Agent) runContext() context.Context {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.runCtx
}

// goTracked runs f in a goroutine Wait waits for, with the Run context.
//
//nolint:contextcheck,nolintlint // background work outlives the frame that started it: it runs under the Run context on purpose (contextcheck reports at the callers, so nolintlint sees the directive as unused)
func (a *Agent) goTracked(f func(ctx context.Context)) {
	ctx := a.runContext()
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		f(ctx)
	}()
}

// Wait blocks until background work finishes (tests, and Run's end).
func (a *Agent) Wait() { a.wg.Wait() }

func nack(code, format string, args ...any) error {
	return &hubclient.NackError{Code: code, Message: fmt.Sprintf(format, args...)}
}

// observeClaims refreshes the claims gauge.
func (a *Agent) observeClaims() {
	counts := a.claims.CountByState()
	for _, s := range claims.States {
		a.m.claims.Set(float64(counts[s]), s.String())
	}
}

// trimForOlderHub keeps the oldest features of the hello, at most limit of
// them. Features are named in CELL_FEATURES order, newest last, and a hub
// older than the 64 limit knew none past the 32nd (exercisedLines,
// bakeShare and any added after them), so dropping from the end loses only
// what such a hub would never read, and the hello always fits.
//
// keep names features that survive the cut: each is moved into the trimmed
// list in place of the newest one that would have stayed, so a feature that
// is a refusal (devCell) never vanishes from a hello that otherwise fits.
func trimForOlderHub(features []string, limit int, keep ...string) []string {
	if len(features) <= limit {
		return features
	}
	trimmed := slices.Clone(features[:limit])
	for _, k := range keep {
		if !slices.Contains(features, k) || slices.Contains(trimmed, k) || limit == 0 {
			continue
		}
		// Drop the newest feature that is not itself kept.
		for i := len(trimmed) - 1; i >= 0; i-- {
			if !slices.Contains(keep, trimmed[i]) {
				trimmed = slices.Delete(trimmed, i, i+1)
				break
			}
		}
		trimmed = append(trimmed, k)
	}
	return trimmed
}

// olderHubFeatureLimit is protocol.MaxHelloFeaturesOlderHub, a variable so
// a test can reach it with the harness's fewer features.
var olderHubFeatureLimit = protocol.MaxHelloFeaturesOlderHub

// Hello is the first frame: versions, driver, isolation, regions, owner,
// and what the hub may ask of this cell: the optional claim.acquire fields
// it decodes and the largest size its driver grants one claim (the hub
// sends a sized claim only to a cell whose maximum fits it).
func (a *Agent) Hello() *protocol.HelloBody { return a.hello(false) }

// hello is Hello, cut to an older hub's 32 features when trim is set.
func (a *Agent) hello(trim bool) *protocol.HelloBody {
	caps := a.cfg.Driver.Capabilities()
	regions := a.cfg.Regions
	if regions == nil {
		regions = []string{}
	}
	features := protocol.Features()
	kept := features[:0]
	for _, feature := range features {
		if (feature == protocol.FeatureBrowserExplore || feature == protocol.FeatureLoginSessions) && a.cfg.BrowserExplore == nil {
			continue
		}
		// A login session types a password read from the vault: a cell that reads none cannot keep one, and naming it made the
		// hub send it accounts it had to refuse.
		if feature == protocol.FeatureLoginSessions && a.cfg.BindingReader == nil {
			continue
		}
		// Named only by a -dev cell: its absence is what says a cell is safe for customer code.
		if feature == protocol.FeatureDevCell && !a.cfg.Dev {
			continue
		}
		if feature == protocol.FeatureExercisedLines && !a.cfg.ExercisedLines {
			continue
		}
		if feature == protocol.FeatureRecipeFakes && !a.cfg.FakeSupport {
			continue
		}
		if feature == protocol.FeatureSeededSQL && a.cfg.Parts.SQLObservers == nil {
			continue
		}
		// claim.acquire repos are laid out only where the driver's sandbox
		// keeps the project inside the workspace (laysOutWorkspaces).
		if feature == protocol.FeatureWorkspace && !a.laysOutWorkspaces() {
			continue
		}
		if feature == protocol.FeatureSnapshots && a.cfg.Parts.Snapshots == nil {
			continue // the hub sends no snapshot field to a cell that keeps none
		}
		if feature == protocol.FeatureSnapshotForget && a.cfg.Parts.Sessions == nil {
			continue
		}
		if feature == protocol.FeatureHostHardening && a.cfg.Host == nil {
			continue
		}
		if feature == protocol.FeatureSandboxPool && a.sandboxPool == nil {
			continue // a cell without a warm pool has none to report
		}
		if feature == protocol.FeatureCellProtocols && a.cfg.HubProtocolState == "" {
			continue // the range is kept only for cell update, on a host that keeps it
		}
		if feature == protocol.FeatureSandbox && a.cfg.Parts.Sandboxes == nil {
			continue
		}
		// A layer is keyed on the sandbox image's content digest (U6): a cell
		// that has none announces no layers and the hub sends it no field.
		if feature == protocol.FeatureToolLayers && !a.toolLayersOn() {
			continue
		}
		if (feature == protocol.FeatureBuildStateEvicted || feature == protocol.FeatureBuildStateRebuildCost || feature == protocol.FeatureBuildStateDiskFacts) && a.cfg.Parts.BuildStates == nil {
			continue
		}
		if feature == protocol.FeaturePreview && a.cfg.Preview == nil {
			continue
		}
		// Only a driver with the org's registry pushes and pulls baked images.
		if feature == protocol.FeatureBakeShare && !caps.ShareBakes {
			continue
		}
		// Only a driver that builds images can push the PR side's and pull it by digest.
		if feature == protocol.FeatureImageStore && !caps.ImageStore {
			continue
		}
		// Only a driver that reads which of the project's services exited can say it.
		if feature == protocol.FeatureServiceStates && a.cfg.Parts.ExitedServices == nil {
			continue
		}
		// Only a driver that reads the services' state can watch a workload. The claim's memory events (Health) add
		// the cgroup's OOM count where the cell has claim limits; without them a service's own exit, OOM kill and
		// restarts are still reported (a dev cell runs without claim limits).
		if feature == protocol.FeatureWorkloadWatch && !a.workloadWatchEnabled() {
			continue
		}
		// Only a driver that reads the claim's budget can say what its memory came to (claim.memory).
		if feature == protocol.FeatureClaimMemoryPeak && a.cfg.Parts.Health == nil {
			continue
		}
		// Only a cell that bakes has a bake to report as failed, and a seal to count the kept images for.
		if (feature == protocol.FeatureBakeOutcome || feature == protocol.FeatureBakeFailureDetail) && !a.cfg.Parts.Bakes() {
			continue
		}
		// Only a driver that runs the project's own containers can target one.
		if feature == protocol.FeatureEnvironmentBindings && (a.cfg.BindingReader == nil || !caps.ExecService) {
			continue
		}
		if feature == protocol.FeatureVaultRelay && !a.cfg.VaultRelay {
			continue
		}
		if feature == protocol.FeatureHubSource && a.cfg.HubSource == nil {
			continue
		}
		if feature == protocol.FeatureExecService && !caps.ExecService {
			continue
		}
		// A placeholder is worth something only where an injector swaps it:
		// a cell that pushes no egress policy takes no secrets (nor the token
		// they are read with).
		if (feature == protocol.FeatureSecrets || feature == protocol.FeatureSecretToken || feature == protocol.FeatureEgressTiers) && a.cfg.Egress == nil {
			continue
		}
		kept = append(kept, feature)
	}
	features = kept
	// A hub before the 64 limit refuses a hello of more than 32 features.
	// After such a refusal (session.go) the next hello is trimmed to fit it.
	if trim {
		// A dev cell keeps devCell through the cut: dropping it would
		// present the cell as safe for customer code to the hub.
		var keep []string
		if a.cfg.Dev {
			keep = []string{protocol.FeatureDevCell}
		}
		features = trimForOlderHub(features, olderHubFeatureLimit, keep...)
	}

	return &protocol.HelloBody{
		Versions:     protocol.SupportedVersions(),
		Driver:       a.cfg.Driver.Kind(),
		Isolation:    protocol.Isolation(caps.Isolation),
		Regions:      regions,
		Owner:        a.cfg.Owner,
		Features:     features,
		MaxClaimSize: protocol.MaxClaimSize(int64(caps.MaxClaimSize.MemoryMB), int64(caps.MaxClaimSize.CPUs)),
		Capabilities: a.helloCapabilities(caps, a.cfg.Parts),
	}
}

// helloCapabilities is what the cell's machines can be
// (docs/runtime/isolation-architecture.md C2): the driver's backends, memory
// snapshots, nested containers, the host's KVM and arch, the largest size,
// the default one and a code sandbox's (only on a cell that runs them). Nil
// on an architecture the protocol does not name.
func (a *Agent) helloCapabilities(caps driver.Capabilities, parts driver.Parts) *protocol.HelloCapabilities {
	arch := caps.HostArch
	if arch == "" {
		arch = isolation.ArchOf(runtime.GOARCH)
	}
	if arch == "" {
		return nil
	}
	backends := append([]string{}, caps.Backends...)
	return &protocol.HelloCapabilities{
		Backends: backends, SnapshotMemory: parts.SnapshotsMemory(), NestedDocker: caps.NestedContainers, Kvm: caps.KVM,
		Arch: protocol.MachineArch(arch), MaxSize: protocol.MaxClaimSize(int64(caps.MaxClaimSize.MemoryMB), int64(caps.MaxClaimSize.CPUs)),
		DefaultSize: protocol.MaxClaimSize(int64(caps.DefaultClaimSize.MemoryMB), int64(caps.DefaultClaimSize.CPUs)),
		SandboxSize: a.helloSandboxSize(), SandboxImageDigest: a.helloImageDigest(),
	}
}

// toolLayersOn says the cell keeps tool layers and knows the digest of its
// sandbox image.
func (a *Agent) toolLayersOn() bool {
	return a.cfg.Parts.Sandboxes != nil && a.cfg.Parts.ToolLayers != nil && a.cfg.Parts.ToolLayers.ImageDigest() != ""
}

// helloImageDigest is hello capabilities.sandboxImageDigest: nil unless the
// cell announces toolLayers.
func (a *Agent) helloImageDigest() *string {
	if !a.toolLayersOn() {
		return nil
	}
	d := a.cfg.Parts.ToolLayers.ImageDigest()
	return &d
}

// helloSandboxSize is hello capabilities.sandboxSize: nil on a cell that runs
// no sandboxes or has no sandbox size of its own (the hub then counts a
// sandbox at its own default, RUNTIME_SANDBOX_MEMORY_MB).
func (a *Agent) helloSandboxSize() *protocol.MachineSize {
	if a.cfg.Parts.Sandboxes == nil || a.cfg.SandboxSize.IsZero() {
		return nil
	}
	return protocol.MaxClaimSize(int64(a.cfg.SandboxSize.MemoryMB), int64(a.cfg.SandboxSize.CPUs))
}

func (a *Agent) Heartbeat() *protocol.HeartbeatBody {
	hb := &protocol.HeartbeatBody{Claims: []protocol.HeartbeatClaim{}}
	for _, c := range a.claims.All() {
		l, _ := a.leases.Get(c.ID)
		hb.Claims = append(hb.Claims, protocol.HeartbeatClaim{ClaimID: c.ID, Machines: int64(len(l.Machines))})
	}
	if a.acceptingWork() {
		hb.FreeSlots = int64(a.claims.Free())
	}
	// Only to a hub that accepts it: an older hub's strict decoder refuses the field.
	if a.hubAccepts(protocol.FeatureCellMemory) {
		hb.Memory = a.memoryReport()
	}
	if a.cfg.Parts.BuildStates != nil && a.hubAccepts(protocol.FeatureBuildStateEvicted) {
		hb.EvictedBuildStates = evictedBuildStates(a.cfg.Parts.BuildStates.EvictedBuildStates(), a.hubAccepts(protocol.FeatureBuildStateRebuildCost), a.hubAccepts(protocol.FeatureBuildStateDiskFacts))
	}
	if a.cfg.Host != nil && a.hubAccepts(protocol.FeatureHostHardening) {
		h := *a.cfg.Host
		hb.Host = &h
	}
	// The warm pool, only to a hub that accepts it (an older hub's strict decoder refuses the field).
	if a.sandboxPool != nil && a.hubAccepts(protocol.FeatureSandboxPool) {
		hb.SandboxPool = &protocol.HeartbeatBodySandboxPool{Target: int64(a.sandboxPool.Target), Ready: int64(a.sandboxPool.Ready())}
	}
	return hb
}

// evictedBuildStates is the driver's ledger as heartbeat evictedBuildStates:
// ids the schema takes only (an id past its bound is left out), at most the
// schema's count. withCost adds each state's rebuild seconds, when measured
// (a hub that accepts buildStateRebuildCost); withDisk adds the free space and
// the floor that removed it, when recorded (buildStateDiskFacts).
func evictedBuildStates(ev []driver.EvictedBuildState, withCost, withDisk bool) []protocol.HeartbeatBodyEvictedBuildStatesItem {
	var out []protocol.HeartbeatBodyEvictedBuildStatesItem
	for _, e := range ev {
		if len(out) == maxEvictedBuildStates {
			break
		}
		if e.Org == "" || e.Env == "" || len(e.Org) > 128 || len(e.Env) > 128 {
			continue
		}
		item := protocol.HeartbeatBodyEvictedBuildStatesItem{OrgID: e.Org, EnvironmentID: e.Env, EvictedAt: protocol.FormatTime(e.At)}
		if secs := int64(e.Rebuild / time.Second); withCost && secs >= 1 {
			secs = min(secs, maxRebuildSeconds)
			item.RebuildSeconds = &secs
		}
		if withDisk && e.FloorBytes >= 1 {
			free, floor := max(e.FreeBytes, 0), e.FloorBytes
			item.FreeBytes, item.FloorBytes = &free, &floor
		}
		out = append(out, item)
	}
	return out
}

// maxEvictedBuildStates is MAX_EVICTED_BUILD_STATES of the schema.
const maxEvictedBuildStates = 64

// maxRebuildSeconds is evictedBuildStates[].rebuildSeconds' bound in the schema: a week.
const maxRebuildSeconds = 604_800

// info is the ClaimInfo of c as it stands.
func info(c *claims.Claim) ClaimInfo {
	m := c.Machines()
	return ClaimInfo{ClaimID: c.ID, ObserverGeneration: c.ObserverGeneration(), Acquire: c.Acquire, Workload: m.Workload, Observer: m.Observer, Network: m.Network, Sources: m.Sources, GoPins: m.GoPins, ImagePins: m.ImagePins, OrgSecrets: policySecrets(c), SecretToken: c.SecretToken, CellTrusted: c.CellTrusted(), Running: c.Running(), Sealed: c.Sealed()}
}
