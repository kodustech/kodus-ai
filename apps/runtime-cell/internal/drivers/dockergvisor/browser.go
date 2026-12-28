package dockergvisor

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os/exec"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// BrowserRunner starts the browser runner image (apps/runtime-cell/
// browser-runner, ADR-071) for one probe round: under the driver's runtime
// (runsc), on the claim's network only, as uid 10001 with a read-only root,
// no capability and a memory, CPU and pid bound. The page is opened at
// browser.AppHost, dialed as browser.DialHost, both the exposed service's
// fixed address; DNS is the claim's resolver, and the cell's egress refuses this
// container as a source, so nothing outside the claim's services answers.
// The job goes in on stdin, the artifacts come out as a tar on stdout: no
// host path is mounted but the claim's resolv.conf.
type BrowserRunner struct {
	Driver *Driver
	// Image is the runner image, pinned by digest (repo@sha256:...).
	Image string
	// Memory and CPUs bound the container ("1g" and browserCPUs within the host's when empty).
	Memory, CPUs string
	// Exec runs the docker argv with stdin and stdout; nil: the docker
	// binary with the minimal environment. Tests record.
	Exec func(ctx context.Context, args []string, stdin []byte, stdout io.Writer) error
	// Now stamps the container's ceiling (kodus:hard-expires); nil: time.Now.
	Now func() time.Time
}

var _ browser.Runner = BrowserRunner{}

var digestRef = regexp.MustCompile(`^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$`)

// localImageID is an image id as Docker names a local image: content-addressed, so it pins as a digest does.
var localImageID = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// CheckBrowserImage refuses a runner image that is not pinned: by digest
// (repo@sha256:...) or by the local image id (sha256:...), as the cell's flag
// check takes it. An image built on the host (the agent37 base) has only the id.
func CheckBrowserImage(ref string) error {
	if !digestRef.MatchString(ref) && !localImageID.MatchString(ref) {
		return fmt.Errorf("dockergvisor: browser image %q is not pinned (repo@sha256:... or sha256:...)", ref)
	}
	return nil
}

// browserUser is the runner image's own user (Dockerfile).
const browserUser = "10001:10001"

// browserCPUs is the most CPUs one browser container uses, never above the host's (Driver.grantedCPUs). Chromium and the
// guard's fetches share them under gVisor: on one CPU a page of a few hundred scripts starves its own requests past the
// guard's per-request bound and never finishes loading. It is a ceiling, not a reservation.
const browserCPUs = 4

// exitJobRefused is the runner's exit status for a job outside the closed list.
const exitJobRefused = 2

var _ browser.ServiceLister = BrowserRunner{}

// publishedPorts are the host ports the compose file publishes, as the checkout wrote it (nil when it cannot be read:
// nothing is invented).
func publishedPorts(composeFile []byte) map[int]compose.HostBinding {
	p, err := compose.FromYAML(composeFile)
	if err != nil {
		return nil
	}
	return p.HostBindings()
}

// Services is the browser package's view of the claim's services: the ones up in the machine and the host ports its
// compose file published. A machine that is not up has none.
func (r BrowserRunner) Services(spec browser.RunSpec) (browser.ClaimServices, bool) {
	m := r.Driver.peek(spec.Workload)
	if len(m.services) == 0 {
		return browser.ClaimServices{}, false
	}
	known := browser.ClaimServices{Names: slices.Collect(maps.Keys(m.services)), Published: make(map[int]browser.ServicePort, len(m.published))}
	for host, to := range m.published {
		known.Published[host] = browser.ServicePort{Service: to.Service, Port: to.Port}
	}
	return known, true
}

func (r BrowserRunner) Run(ctx context.Context, spec browser.RunSpec, job []byte, out io.Writer) error {
	if err := driver.ValidateClaimID(spec.ClaimID); err != nil {
		return err
	}
	if err := CheckBrowserImage(r.Image); err != nil {
		return err
	}
	d := r.Driver
	state := d.peek(spec.Workload)
	ip, ok := state.services[spec.Service]
	if !ok {
		return fmt.Errorf("dockergvisor: service %s is not up in %s", spec.Service, spec.Workload)
	}
	if exists, err := d.owned(ctx, spec.Workload); err != nil {
		return err
	} else if !exists {
		return fmt.Errorf("dockergvisor: %s has no machine", spec.Workload)
	}
	parent, err := d.parentFor(ctx, driver.MachineRef{MachineID: spec.Workload})
	if err != nil {
		return err
	}
	network := d.claimNetwork(spec.ClaimID)
	resolv, err := d.claimResolv(ctx, network)
	if err != nil {
		return err
	}
	now := time.Now
	if r.Now != nil {
		now = r.Now
	}
	name := "kodus-browser-" + strings.ToLower(spec.ClaimID) + "-" + fmt.Sprint(now().UnixNano())
	args := browserArgs(browserOpts{
		CgroupParent: parent, Name: name, Image: r.Image, Runtime: d.cfg.Runtime, Network: network, Resolv: resolv,
		Hosts: []string{browser.AppHost, browser.DialHost}, IP: ip, Services: serviceHosts(state.services, spec.Service), Memory: orDefault(r.Memory, "1g"), CPUs: orDefault(r.CPUs, strconv.Itoa(d.grantedCPUs(browserCPUs))),
		Labels: toLabels(map[string]string{
			driver.TagCell: d.cfg.CellID, driver.TagClaim: spec.ClaimID, driver.TagRole: "browser",
			// The sweep removes it past this, whatever happened to the cell.
			driver.TagHardExpires: now().Add(spec.Deadline).UTC().Format(time.RFC3339),
		}),
	})
	run := r.Exec
	if run == nil {
		run = dockerStream
	}
	err = run(ctx, args, job, out)
	// `docker run --rm` ends the container with the client, unless the client
	// was killed (a cancelled round): remove it either way.
	cleanup, cancelCleanup := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancelCleanup()
	if rmErr := r.remove(cleanup, name); rmErr != nil && err == nil && ctx.Err() == nil {
		d.log().Warn("browser.remove.failed", "container", name, "err", rmErr)
	}
	return browserExit(ctx, err)
}

// exitRunnerDeadline is the runner's exit status past its own process deadline; 125 to 127 are docker's own (it could not
// create, run or find the command).
const (
	exitRunnerDeadline = 3
	exitDockerFirst    = 125
	exitDockerLast     = 127
)

// browserExit says why the runner's container ended, from its exit status alone: the page's network denial (one status per
// category), the steps refused, the runner's deadline, docker not starting it, or the runner dying. Any other error (the
// context ended, docker is not there) is returned as it is; a client killed because the round's context ended says that
// (context.DeadlineExceeded is the session limit).
func browserExit(ctx context.Context, err error) error {
	code, ok := dockercli.ExitCode(err)
	if !ok {
		return err
	}
	if code < 0 && ctx.Err() != nil {
		return fmt.Errorf("%w: %w", ctx.Err(), err)
	}
	if category, ok := browser.NetworkDenialFromExit(code); ok {
		return &browser.NetworkRefusedError{Category: category}
	}
	switch {
	case code == exitJobRefused:
		return browser.ErrJobRefused
	case code == exitRunnerDeadline:
		return &browser.RunnerError{Kind: browser.RunnerDeadline, Err: err}
	case code >= exitDockerFirst && code <= exitDockerLast:
		return &browser.RunnerError{Kind: browser.RunnerUnavailable, Err: err}
	}
	return &browser.RunnerError{Kind: browser.RunnerCrashed, Err: err}
}

func (r BrowserRunner) remove(ctx context.Context, name string) error {
	if r.Exec != nil {
		return r.Exec(ctx, []string{"rm", "-f", name}, nil, io.Discard)
	}
	return dockerStream(ctx, []string{"rm", "-f", name}, nil, io.Discard)
}

func orDefault(v, def string) string {
	if v == "" {
		return def
	}
	return v
}

type browserOpts struct {
	CgroupParent                                            string
	Name, Image, Runtime, Network, Resolv, IP, Memory, CPUs string
	// Hosts are the names of the probed service in the runner, all for IP.
	Hosts  []string
	Labels map[string]string
	// Services are the claim's other service hosts to name in the runner (browser.ServiceHost), by name to address.
	Services map[string]string
}

// serviceHosts are the services the runner can name, the same ones the job lists (browser.PickServices), with their
// fixed addresses.
func serviceHosts(services map[string]string, target string) map[string]string {
	names := slices.Collect(maps.Keys(services))
	out := map[string]string{}
	for _, name := range browser.PickServices(names, target) {
		out[browser.ServiceHost(name)] = services[name]
	}
	return out
}

// browserArgs is the docker argv of one runner container.
func browserArgs(o browserOpts) []string {
	args := []string{
		"run", "--rm", "-i", "--name", o.Name,
		"--network", o.Network,
	}
	for _, host := range o.Hosts {
		args = append(args, "--add-host", host+":"+o.IP)
	}
	for _, host := range slices.Sorted(maps.Keys(o.Services)) {
		args = append(args, "--add-host", host+":"+o.Services[host])
	}
	args = append(args,
		"--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
		"--user", browserUser, "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
		"--pids-limit", "512", "--memory", o.Memory, "--memory-swap", o.Memory, "--cpus", o.CPUs,
		"--log-driver", "none",
	)
	if o.Runtime != "" {
		args = append(args, "--runtime", o.Runtime)
	}
	if o.Resolv != "" {
		args = append(args, "-v", o.Resolv+":/etc/resolv.conf:ro")
	}
	for _, k := range sortedLabelKeys(o.Labels) {
		args = append(args, "--label", k+"="+o.Labels[k])
	}
	if o.CgroupParent != "" {
		args = append(args, "--cgroup-parent", o.CgroupParent)
	}
	return append(args, o.Image)
}

func sortedLabelKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// stderrTail is how much of the runner's stderr an error carries.
const stderrTail = 4 << 10

type tailBuf struct{ b []byte }

func (t *tailBuf) Write(p []byte) (int, error) {
	t.b = append(t.b, p...)
	if len(t.b) > stderrTail {
		t.b = t.b[len(t.b)-stderrTail:]
	}
	return len(p), nil
}

// dockerStream runs docker with stdin and stdout streamed, the minimal
// environment, and the stderr tail (redacted) in its error.
func dockerStream(ctx context.Context, args []string, stdin []byte, stdout io.Writer) error {
	cmd := exec.CommandContext(ctx, "docker", args...) //nolint:gosec // G204: a fixed binary with argv (no shell); the callers build args from validated parts
	cmd.Env = dockercli.MinimalEnv()
	if stdin != nil {
		cmd.Stdin = strings.NewReader(string(stdin))
	}
	var stderr tailBuf
	cmd.Stdout, cmd.Stderr = stdout, &stderr
	err := cmd.Run()
	if err == nil {
		return nil
	}
	msg, _ := redact.Patterns(strings.TrimSpace(string(stderr.b)))
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return &dockercli.ExitError{Command: "docker " + args[0], Code: exit.ExitCode(), Stderr: msg, Err: err}
	}
	return fmt.Errorf("docker %s: %w: %s", args[0], err, msg)
}
