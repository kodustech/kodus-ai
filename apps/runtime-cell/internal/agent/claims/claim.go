package claims

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/policy"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

type State int

const (
	// Acquiring: claim.acquire accepted, machines and code on their way.
	Acquiring State = iota
	// Ready: claim.ready sent; steps run.
	Ready
	// Failed: claim.failed sent; nothing runs.
	Failed
	// Held: a failed setup claim kept for diagnosis until its ceiling;
	// only exec runs.
	Held
	// Released: the cell is tearing the claim down or has.
	Released
)

func (s State) String() string {
	return [...]string{"acquiring", "ready", "failed", "held", "released"}[s]
}

// States lists every state (metrics).
var States = []State{Acquiring, Ready, Failed, Held, Released}

// Machines are what the cell created for the claim.
type Machines struct {
	Network  driver.ClaimNetwork
	Workload driver.MachineRef
	Observer driver.MachineRef
	// Sources are more addresses the claim's traffic comes from: the
	// containers of a compose project the driver booted (ComposeBooter).
	Sources []string
	// GoPins are what the checkout's go.sum pins (module@version): the
	// claim's Go allowlist at the cell's mirror.
	GoPins []string
	// ImagePins are the Docker Hub images the checkout's Dockerfiles name:
	// the claim's image allowlist at the cell's mirror.
	ImagePins []string
}

// OrgSecret is one org secret the claim's machines hold as a placeholder:
// the env var Name, and the policy's id, placeholder and hosts. Never the
// value.
type OrgSecret struct {
	Name string
	policy.Secret
}

// Claim is one claim on this cell. What claim.acquire said is fixed at
// creation; everything else changes under the claim's lock and is read
// through its methods.
type Claim struct {
	ID         string
	Acquire    protocol.ClaimAcquireBody
	Log        *slog.Logger
	AcquiredAt time.Time
	// OrgSecrets are the claim's secrets with their placeholders, fixed
	// before the claim is added to the registry (agent.orgSecretsFor).
	OrgSecrets []OrgSecret
	// SecretToken is the OpenBao token the hub minted for this claim, to read
	// OrgSecrets with: in memory only, taken out of Acquire, sent to the
	// injector in the claim's policy (agent.takeSecretToken).
	SecretToken     policy.SecretToken
	BindingToken    policy.SecretToken
	BindingReadMu   sync.Mutex
	bindingValues   map[string]string
	knownValues     map[string]string
	loginIdentities map[string]bool
	sessions        map[string]*Session
	held            map[heldKey]HeldValue
	heldEpoch       int // counts DropSessions: an answer of the state before it is not kept
	// Snapshot is what the claim asked of memory snapshots (sandbox.acquire
	// prepares, templateKey, resumeFrom), fixed before the claim is added.
	Snapshot SnapshotPlan
	// Layers is what a sandbox claim asked of tool layers (sandbox.acquire
	// toolLayers, layerBuild), fixed before the claim is added.
	Layers LayerPlan

	// readyWorkingSet is the largest working set of the claim's budget the
	// cell read while it was ready (claim.memory readyPeakMb), in bytes.
	readyWorkingSet atomic.Int64

	mu          sync.Mutex
	layerStates []driver.ToolLayerState
	state       State
	settled     chan struct{} // closed when Acquiring ends
	prepared    chan struct{} // closed when the preparation returned
	prepareOnce sync.Once
	failure     error
	machines    Machines
	boundAt     time.Time
	holdUntil   time.Time
	redactor    *redact.Redactor
	cancels     map[string]context.CancelFunc
	activeSteps map[string]struct{}
	// maintaining counts the operations that stop and recreate the claim's
	// services (reset, snapshot); maintenances counts how many began.
	maintaining   int
	maintenances  int
	cancelPrepare context.CancelFunc
	cleaned       bool
	// composeFile and composeDir are what a ComposeBooter boots the claim
	// from, kept to bring the project up again after a reset.
	composeFile []byte
	composeDir  string
	// coverage are the services the claim's boot instrumented for V8
	// coverage (claim.exercised); covered: its boot asked for coverage at
	// all (a built service may be instrumented by the driver).
	coverage []string
	covered  bool
	// compromised is why the claim may run nothing more (an exfiltration
	// alert); empty while it is not.
	compromised string
	// halted is why the cell stopped the claim's preparation (its disk ran
	// low): what its claim.failed says; nil while it did not.
	halted             error
	observerGeneration uint64
	// start is how the workload came to be (protocol.ClaimReadyBodyStart*);
	// empty until the preparation decided it.
	start string
	// cellTrusted: the claim's own boot mounted the cell CA in its machines
	// (UpRequest.CellTrust, SandboxRequest.CellTrust), so the injector may
	// end their TLS.
	cellTrusted bool
	// running: the install is done (MarkRunning).
	running bool
	// round is the claim's round snapshot, once claim.snapshot round made
	// it; the zero value before.
	round driver.MemorySnapshot
	// prepPhases are the agent's own phases of the preparation that ended
	// (fetch, upload, recipe...), in order.
	prepPhases []driver.BootPhase

	// egress.policy: allowGen counts the policies received, appliedGen is
	// the last one pushed. egressMu orders pushes and the final removal.
	allow       []string
	inspect     []policy.InspectRule
	allowIssued time.Time
	// sealed: the claim's egress is closed for good (Seal); no egress.policy
	// opens it again.
	sealed     bool
	allowGen   int
	appliedGen int
	applied    bool
	egressMu   sync.Mutex
}

// New is a claim from its acquire. The acquire's approved hosts are its
// first allowlist, issued at the zero time: any egress.policy replaces it.
func New(id string, acq protocol.ClaimAcquireBody, log *slog.Logger, at time.Time) *Claim {
	return &Claim{
		ID: id, Acquire: acq, Log: log, AcquiredAt: at,
		settled: make(chan struct{}), prepared: make(chan struct{}), cancels: map[string]context.CancelFunc{}, activeSteps: map[string]struct{}{},
		allow: slices.Clone(acq.EgressAllow), inspect: InspectRules(acq.EgressInspect),
	}
}

// InspectRules are the hub's inspected approvals as policy rules.
func InspectRules(items []protocol.ClaimAcquireBodyEgressInspectItem) []policy.InspectRule {
	if len(items) == 0 {
		return nil
	}
	out := make([]policy.InspectRule, 0, len(items))
	for _, it := range items {
		out = append(out, policy.InspectRule{Host: it.Host, Paths: slices.Clone(it.Paths)})
	}
	return out
}

func (c *Claim) State() State {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state
}

// AdvanceObserverGeneration changes only private control configuration after
// seed/reset. It is independent of public step ids and replay round numbers.
func (c *Claim) AdvanceObserverGeneration() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.observerGeneration++
	return c.observerGeneration
}

func (c *Claim) ObserverGeneration() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.observerGeneration
}

// Settled is closed once the claim leaves Acquiring (ready, failed, held or
// released while acquiring).
func (c *Claim) Settled() <-chan struct{} { return c.settled }

// Prepared is closed once the preparation returned: everything it created
// is in the claim's lease.
func (c *Claim) Prepared() <-chan struct{} { return c.prepared }

// FinishPrepare closes Prepared.
func (c *Claim) FinishPrepare() { c.prepareOnce.Do(func() { close(c.prepared) }) }

func (c *Claim) settleLocked(s State) bool {
	if c.state != Acquiring {
		return false
	}
	c.state = s
	close(c.settled)
	return true
}

// MarkReady moves an acquiring claim to Ready; false if it was released
// meanwhile.
func (c *Claim) MarkReady(at time.Time, r *redact.Redactor) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.redactor, c.boundAt = r, at
	return c.settleLocked(Ready)
}

// MarkFailed moves an acquiring claim to Failed, or to Held until holdUntil
// when that is set; false if it was released meanwhile.
func (c *Claim) MarkFailed(err error, r *redact.Redactor, holdUntil time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.redactor, c.failure = r, err
	if !holdUntil.IsZero() {
		c.holdUntil = holdUntil
		return c.settleLocked(Held)
	}
	return c.settleLocked(Failed)
}

// Release marks the claim Released, cancels its steps and its preparation,
// and reports the state it was in. Releasing twice is harmless.
func (c *Claim) Release() State {
	c.mu.Lock()
	defer c.mu.Unlock()
	prev := c.state
	if prev == Acquiring {
		close(c.settled)
	}
	c.state = Released
	c.sessions = nil
	for _, cancel := range c.cancels {
		cancel()
	}
	if c.cancelPrepare != nil {
		c.cancelPrepare()
	}
	return prev
}

// BeginCleanup is true exactly once: for the caller that tears the claim
// down.
func (c *Claim) BeginCleanup() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cleaned {
		return false
	}
	c.cleaned = true
	return true
}

func (c *Claim) Failure() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.failure
}

// SetStart records how the claim's workload came to be: cold, pool or bake.
func (c *Claim) SetStart(start string) {
	c.mu.Lock()
	c.start = start
	c.mu.Unlock()
}

// MarkCellTrusted records that the claim's own boot gave its machines the
// cell CA. Once set it stays: the machines keep the files until they end.
func (c *Claim) MarkCellTrusted() {
	c.mu.Lock()
	c.cellTrusted = true
	c.mu.Unlock()
}

// CellTrusted reports whether the claim's machines trust the cell CA.
func (c *Claim) CellTrusted() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cellTrusted
}

// SnapshotPlan is what a sandbox claim asked of memory snapshots.
type SnapshotPlan struct {
	// Prepares: the claim makes its org's template under TemplateKey.
	Prepares bool
	// TemplateKey: with Prepares, the key the template is kept under;
	// without, start from the org's newest template of that key.
	TemplateKey string
	// ResumeFrom is a session snapshot the claim restores, once.
	ResumeFrom string
}

// LayerPlan is what a sandbox claim asked of tool layers.
type LayerPlan struct {
	// Mount are the layers a review asks to mount read-only.
	Mount []driver.ToolLayerRef
	// Build makes the claim a layer builder: the cell runs the install itself
	// and no caller gets sandbox.op on it. EndBuild is the admission's end
	// (driver.ToolLayers.BeginBuild); the first call wins.
	Build    *driver.ToolLayerBuild
	EndBuild func(failed bool)
}

// Any says the plan asks for layers: such a claim never takes a blank pool
// sandbox, which was made before it asked.
func (p LayerPlan) Any() bool { return len(p.Mount) > 0 || p.Build != nil }

// EndBuild ends the claim's build admission as a failure unless it already
// ended: a builder that is cleaned up before its result went out did not build.
func (c *Claim) EndBuild() {
	if c.Layers.EndBuild != nil {
		c.Layers.EndBuild(true)
	}
}

// SetLayerStates records what the driver decided for the layers the sandbox
// asked to mount; LayerStates reads them for claim.ready.
func (c *Claim) SetLayerStates(s []driver.ToolLayerState) {
	c.mu.Lock()
	c.layerStates = slices.Clone(s)
	c.mu.Unlock()
}

func (c *Claim) LayerStates() []driver.ToolLayerState {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.layerStates)
}

// SetRound records the claim's round snapshot.
func (c *Claim) SetRound(s driver.MemorySnapshot) {
	c.mu.Lock()
	c.round = s
	c.mu.Unlock()
}

// Round is the claim's round snapshot; ok false before one was made.
func (c *Claim) Round() (driver.MemorySnapshot, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.round, c.round.ID != ""
}

// Start is how the claim's workload came to be; empty before it was decided.
func (c *Claim) Start() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.start
}

func (c *Claim) BoundAt() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.boundAt
}

// HoldUntil is when a held claim's machines go (zero if not held).
func (c *Claim) HoldUntil() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state != Held {
		return time.Time{}
	}
	return c.holdUntil
}

func (c *Claim) Redactor() *redact.Redactor {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.redactor
}

// SetRedactor sets the redactor before the claim settles (the failure path
// needs it for the bundle).
func (c *Claim) SetRedactor(r *redact.Redactor) {
	c.mu.Lock()
	c.redactor = r
	c.mu.Unlock()
}

func (c *Claim) Machines() Machines {
	c.mu.Lock()
	defer c.mu.Unlock()
	m := c.machines
	m.Sources = slices.Clone(m.Sources)
	return m
}

// SetImagePins records the Docker Hub images the checkout's Dockerfiles
// name, for the claim's policy.
func (c *Claim) SetImagePins(pins []string) {
	c.mu.Lock()
	if !slices.Equal(c.machines.ImagePins, pins) {
		c.applied = false
	}
	c.machines.ImagePins = slices.Clone(pins)
	c.mu.Unlock()
}

// SetGoPins records what the checkout's go.sum pins, for the claim's policy.
func (c *Claim) SetGoPins(pins []string) {
	c.mu.Lock()
	if !slices.Equal(c.machines.GoPins, pins) {
		c.applied = false
	}
	c.machines.GoPins = slices.Clone(pins)
	c.mu.Unlock()
}

// SetSources sets the compose containers' addresses; a change makes the
// egress policy due for a push again.
func (c *Claim) SetSources(s []string) {
	c.mu.Lock()
	if !slices.Equal(c.machines.Sources, s) {
		c.applied = false
	}
	c.machines.Sources = slices.Clone(s)
	c.mu.Unlock()
}

// AddPrepPhase keeps one phase of the preparation that ended.
func (c *Claim) AddPrepPhase(name string, ms int64) {
	c.mu.Lock()
	c.prepPhases = append(c.prepPhases, driver.BootPhase{Name: name, Ms: ms})
	c.mu.Unlock()
}

// PrepPhases are the preparation's phases that ended, in order.
func (c *Claim) PrepPhases() []driver.BootPhase {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.prepPhases)
}

// SetCompose keeps the compose project the claim booted from.
func (c *Claim) SetCompose(file []byte, dir string) {
	c.mu.Lock()
	c.composeFile, c.composeDir = slices.Clone(file), dir
	c.mu.Unlock()
}

// SetCoverage marks the claim's boot as collecting V8 coverage and keeps
// the services it instrumented (none yet: the driver may add built ones).
func (c *Claim) SetCoverage(services []string) {
	c.mu.Lock()
	c.coverage, c.covered = slices.Clone(services), true
	c.mu.Unlock()
}

// Coverage is the services the claim's boot instrumented, and whether it
// collects coverage at all.
func (c *Claim) Coverage() (services []string, on bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.coverage), c.covered
}

// Compose is the compose project the claim booted from (nil file: none).
func (c *Claim) Compose() (file []byte, dir string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.composeFile), c.composeDir
}

// Compromise marks the claim as one that may run nothing more and cancels
// its running steps; true for the first call.
func (c *Claim) Compromise(reason string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.compromised != "" {
		return false
	}
	c.compromised = reason
	for _, cancel := range c.cancels {
		cancel()
	}
	return true
}

// Compromised is why the claim was compromised ("" when it was not).
func (c *Claim) Compromised() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.compromised
}

func (c *Claim) SetNetwork(n driver.ClaimNetwork) {
	c.mu.Lock()
	c.machines.Network = n
	c.mu.Unlock()
}

func (c *Claim) SetWorkload(r driver.MachineRef) {
	c.mu.Lock()
	c.machines.Workload = r
	c.mu.Unlock()
}

func (c *Claim) SetObserver(r driver.MachineRef) {
	c.mu.Lock()
	c.machines.Observer = r
	c.mu.Unlock()
}

// SetPrepareCancel registers how Release stops the preparation; false (and
// cancel called) when the claim is already released.
func (c *Claim) SetPrepareCancel(cancel context.CancelFunc) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == Released {
		cancel()
		return false
	}
	c.cancelPrepare = cancel
	if c.halted != nil {
		cancel()
	}
	return true
}

// Halt stops an acquiring claim's preparation with err, the reason its
// claim.failed gives instead of the canceled step's; true for the first
// call on an acquiring claim.
func (c *Claim) Halt(err error) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.halted != nil || c.state != Acquiring {
		return false
	}
	c.halted = err
	if c.cancelPrepare != nil {
		c.cancelPrepare()
	}
	return true
}

// Halted is why the cell stopped the claim's preparation (nil when it did not).
func (c *Claim) Halted() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.halted
}

// AddStep registers a running step's cancel; false (and cancel called) when
// the claim is already released or compromised.
func (c *Claim) AddStep(stepID string, cancel context.CancelFunc) bool {
	return c.TryAddStep(stepID, cancel, 0) == nil
}

var (
	ErrStepCapacity    = errors.New("claims: active step capacity reached")
	ErrStepUnavailable = errors.New("claims: claim released or compromised")
)

// TryAddStep reserves active work and registers cancellation atomically.
// A nonpositive limit leaves admission unbounded for AddStep's callers.
func (c *Claim) TryAddStep(stepID string, cancel context.CancelFunc, limit int) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == Released || c.compromised != "" {
		cancel()
		return ErrStepUnavailable
	}
	if limit > 0 && len(c.activeSteps) >= limit {
		cancel()
		return ErrStepCapacity
	}
	c.cancels[stepID] = cancel
	c.activeSteps[stepID] = struct{}{}
	return nil
}

// CompleteStep releases active capacity after work ends, before result
// delivery waits for an ACK. Cancellation remains registered until removal.
func (c *Claim) CompleteStep(stepID string) {
	c.mu.Lock()
	delete(c.activeSteps, stepID)
	c.mu.Unlock()
}

func (c *Claim) RemoveStep(stepID string) {
	c.mu.Lock()
	delete(c.cancels, stepID)
	delete(c.activeSteps, stepID)
	c.mu.Unlock()
}

// CancelStep cancels a running step (exec.cancel); false if none runs.
func (c *Claim) CancelStep(stepID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	cancel, ok := c.cancels[stepID]
	if ok {
		cancel()
	}
	return ok
}

// SetAllow stores an egress.policy allowlist; stale when an older policy
// than the one held arrives (it is dropped). It reports false when the
// claim is released.
func (c *Claim) SetAllow(allow []string, inspect []policy.InspectRule, issued time.Time) (stale, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == Released {
		return false, false
	}
	if c.sealed || issued.Before(c.allowIssued) {
		// A sealed claim keeps nothing a policy says: not stale for the hub, ignored.
		return true, true
	}
	c.allow, c.inspect, c.allowIssued = slices.Clone(allow), slices.Clone(inspect), issued
	c.allowGen++
	return false, true
}

// Seal closes the claim's egress for good: the allowlist and the inspected
// approvals it held are dropped, a later egress.policy changes nothing, and
// the next push says so (ClaimInfo.Sealed). It returns the generation to
// mark applied once that push is done, and whether this call sealed it.
func (c *Claim) Seal() (gen int, first bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	first = !c.sealed
	if first {
		c.sealed, c.allow, c.inspect = true, nil, nil
		c.allowGen++
	}
	return c.allowGen, first
}

// Sealed reports whether the claim's egress is closed.
func (c *Claim) Sealed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sealed
}

// PendingInspect is the hub's inspected approvals that go with
// PendingAllow's list.
func (c *Claim) PendingInspect() []policy.InspectRule {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.inspect)
}

// MarkRunning records that the claim's install is done (its build, boot and
// recipe steps): its policy drops the recommended list's install hosts
// (D4), and is pushed again.
func (c *Claim) MarkRunning() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.running {
		c.running = true
		c.allowGen++
	}
}

// Running reports whether the claim's install is done.
func (c *Claim) Running() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.running
}

// EgressLock orders pushes of the claim's policy and its final removal.
func (c *Claim) EgressLock() func() {
	c.egressMu.Lock()
	return c.egressMu.Unlock
}

// PendingAllow is the allowlist to push and its generation; ok is false
// when the claim is released or the latest is already pushed.
func (c *Claim) PendingAllow() (allow []string, gen int, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == Released || c.applied && c.appliedGen == c.allowGen {
		return nil, 0, false
	}
	return slices.Clone(c.allow), c.allowGen, true
}

func (c *Claim) MarkAllowApplied(gen int) {
	c.mu.Lock()
	c.applied, c.appliedGen = true, gen
	c.mu.Unlock()
}

// BeginMaintenance marks the claim as being reset or snapshotted: its
// services stop and come back on purpose, so a look at them says nothing of
// a death. The returned func ends it.
func (c *Claim) BeginMaintenance() func() {
	c.mu.Lock()
	c.maintaining++
	c.maintenances++
	c.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			c.maintaining--
			c.mu.Unlock()
		})
	}
}

// Maintenance says whether one is in flight, and how many have begun.
func (c *Claim) Maintenance() (active bool, epoch int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.maintaining > 0, c.maintenances
}

func (c *Claim) RememberBinding(ref, value string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.bindingValues == nil {
		c.bindingValues = map[string]string{}
	}
	c.bindingValues[ref] = value
}

// Session is a learned login kept in claim memory, per role (docs/runtime/environment-login.md "Learned login"):
// the storage state the runner returned, and an Authorization header value when the app's frontend sent one.
// Service is the http expose it was opened on: an HTTP probe carries it only to that service.
type Session struct {
	Service       string
	StorageState  []byte
	Cookies       []SessionCookie
	Authorization string
}

// SessionCookie is one cookie of a session: what the cell needs to build a Cookie header. Expires is the storage
// state's unix seconds (zero or negative: a session cookie); Path scopes it to the probe's path.
type SessionCookie struct {
	Name, Value, Domain, Path string
	Expires                   float64
}

// LoginLabel and LoginLocalLabel are the labels of a test account's email and of its local part (RememberKnown).
const (
	LoginLabel      = "login"
	LoginLocalLabel = "login-local"
)

// RememberKnown registers a value the cell must mask (a test account's email, a session cookie) under label.
func (c *Claim) RememberKnown(label, value string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.knownValues == nil {
		c.knownValues = map[string]string{}
	}
	c.knownValues[label+"\x00"+value] = value
}

// SetSession keeps the session of a role; it replaces an earlier one.
func (c *Claim) SetSession(role string, s *Session) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == Released {
		return
	}
	if c.sessions == nil {
		c.sessions = map[string]*Session{}
	}
	c.sessions[role] = s
}

// SessionOf is the open session of a role, if any.
func (c *Claim) SessionOf(role string) (*Session, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s, ok := c.sessions[role]
	return s, ok
}

// DropSessions forgets every session: the app's state was reset or the claim ended.
func (c *Claim) DropSessions() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sessions = nil
	c.heldEpoch++
	c.held = nil // their masks stay (knownValues): a log may still print them
}

// HeldValue is a value a probe's answer carried that the redaction masks (a token the app issued), kept for the later probes
// of the claim (probe.run hold). Service is the one that answered it: it goes back to that service only. Derived: the
// request it was answered to carried a credential of the environment, itself or through another Derived value.
type HeldValue struct {
	Service, Value string
	Derived        bool
}

// heldKey: two probes of a claim may use the same name, so a value is kept by the step that captured it.
type heldKey struct{ step, name string }

// HeldEpoch is the machine state a probe starts on, for Hold.
func (c *Claim) HeldEpoch() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.heldEpoch
}

// Hold keeps a value until the machine is reset or the claim ends. False: not kept, the claim ended or the machine was
// reset since epoch, so the value is the old state's.
func (c *Claim) Hold(epoch int, step, name string, h HeldValue) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == Released || epoch != c.heldEpoch {
		return false
	}
	if c.held == nil {
		c.held = map[heldKey]HeldValue{}
	}
	c.held[heldKey{step, name}] = h
	return true
}

// HeldOf is the value step captured under name, if it is still kept.
func (c *Claim) HeldOf(step, name string) (HeldValue, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	h, ok := c.held[heldKey{step, name}]
	return h, ok
}

func (c *Claim) BindingRedactions() []redact.Known {
	c.mu.Lock()
	defer c.mu.Unlock()
	var known []redact.Known
	// A fixed order: the redactor keeps the first label of a spelling, so an email also remembered as a session value
	// always reads [redacted:login], in every rebuild (a Go map ranges in a random order).
	keys := slices.SortedFunc(maps.Keys(c.knownValues), func(a, b string) int {
		if r := knownRank(a) - knownRank(b); r != 0 {
			return r
		}
		return strings.Compare(a, b)
	})
	for _, k := range keys {
		v := c.knownValues[k]
		label, _, _ := strings.Cut(k, "\x00")
		// "login" values are an account's email, matched in any letter case; "login-local" is its local part, matched in any
		// letter case as a whole token only (an ordinary word and a URL path stay as they are). Both read [redacted:login].
		switch label {
		case LoginLocalLabel:
			known = append(known, redact.Known{Label: LoginLabel, Value: v, Fold: true, Token: true})
		default:
			known = append(known, redact.Known{Label: label, Value: v, Fold: label == LoginLabel})
		}
	}
	for _, k := range slices.Sorted(maps.Keys(c.bindingValues)) {
		known = append(known, redact.Known{Label: "environment", Value: c.bindingValues[k]})
	}
	return known
}

// knownRank orders a known value's key by its label: the account's email first, then its local part, then the rest.
func knownRank(key string) int {
	switch label, _, _ := strings.Cut(key, "\x00"); label {
	case LoginLabel:
		return 0
	case LoginLocalLabel:
		return 1
	}
	return 2
}

func (c *Claim) HasAppBindings() bool {
	for _, b := range c.Acquire.EnvironmentBindings {
		if b.Consumer == "app" {
			return true
		}
	}
	return false
}

// NoteReadyWorkingSet keeps b, a working set read while the claim was ready,
// when it is the largest so far.
func (c *Claim) NoteReadyWorkingSet(b int64) {
	for {
		cur := c.readyWorkingSet.Load()
		if b <= cur || c.readyWorkingSet.CompareAndSwap(cur, b) {
			return
		}
	}
}

// ReadyWorkingSetPeak is the largest working set read while the claim was
// ready, 0 when none was.
func (c *Claim) ReadyWorkingSetPeak() int64 { return c.readyWorkingSet.Load() }
