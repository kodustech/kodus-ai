// Package dockercli is the one adapter to the docker binary: the two Docker
// drivers (docker-gvisor with its registry, and the dev-only local-docker),
// the gVisor isolation and Docker placement under them, the cell's wiring
// and the reaper all go through it.
//
// A command gets a minimal environment unless the caller hands it one:
// docker compose interpolates ${VAR} in the compose file from its own
// environment, and the cell's environment holds the cell's credentials.
// Output is bounded: a build or a crashing container can print without end,
// and that text (redacted) only ever reaches an error message in part.
package dockercli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildmirror"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/composecmd"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/kodyexec"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// CommandRunner runs a command; ExecCommand uses exec, tests record.
type CommandRunner func(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error)

const (
	// maxStdout bounds what a command may answer (ps, inspect, config).
	maxStdout = 32 << 20
	// stderrTail is how much of stderr an error carries.
	stderrTail = 4 << 10
)

// passEnv are the variables a docker command keeps by default: how to reach
// the daemon and where the binaries are, nothing else.
var passEnv = []string{"PATH", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "XDG_RUNTIME_DIR"}

// MinimalEnv is the environment ExecCommand gives docker by default.
func MinimalEnv() []string {
	var env []string
	for _, k := range passEnv {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	// docker wants a HOME; the cell's own is not needed.
	return append(env, "HOME="+os.TempDir())
}

// EnvNames are the names MinimalEnv may hold: what docker compose can
// interpolate from its own environment when the cell runs it.
func EnvNames() []string {
	return append(append([]string(nil), passEnv...), "HOME")
}

// ExecCommandWith returns a runner that gives every command env.
func ExecCommandWith(env []string) CommandRunner {
	return func(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, name, args...) //nolint:gosec // G204: callers name the docker binary and build argv themselves; no shell
		cmd.Env = env
		if stdin != nil {
			cmd.Stdin = bytes.NewReader(stdin)
		}
		stdout := &capped{max: maxStdout}
		stderr := &tail{max: stderrTail}
		cmd.Stdout, cmd.Stderr = stdout, stderr
		if sink := OutputFrom(ctx); sink != nil {
			// A build's progress and compose's messages go to stderr.
			lw := &lineWriter{sink: sink}
			cmd.Stderr = io.MultiWriter(stderr, lw)
			defer lw.flush()
		}
		err := cmd.Run()
		if err == nil && stdout.over {
			err = fmt.Errorf("output past %d bytes", maxStdout)
		}
		if err != nil {
			msg, _ := redact.Patterns(strings.TrimSpace(stderr.String()))
			command := name + " " + strings.Join(args, " ")
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				return stdout.Bytes(), &ExitError{Command: command, Code: exit.ExitCode(), Stderr: msg, Err: err}
			}
			return stdout.Bytes(), fmt.Errorf("%s: %w: %s", command, err, msg)
		}
		return stdout.Bytes(), nil
	}
}

// ExitError is a command that ran and exited unsuccessfully. Code is its
// exit status (-1 when a signal ended it); for `docker run` that is the
// container's own, so a caller can tell why the container ended without
// reading the message.
type ExitError struct {
	Command string
	Code    int
	// Stderr is the redacted tail of what the command printed.
	Stderr string
	// Err is the *exec.ExitError the command ended with; nil when a test
	// makes one.
	Err error
}

func (e *ExitError) Error() string {
	status := fmt.Sprintf("exit status %d", e.Code)
	if e.Err != nil {
		status = e.Err.Error()
	}
	return fmt.Sprintf("%s: %s: %s", e.Command, status, e.Stderr)
}

func (e *ExitError) Unwrap() error { return e.Err }

// Label names the command without its argv (host paths, claim ids, every -v
// and --opt): its docker verb and the container it named (--name). A
// customer-visible message says this where Error() says the full command line.
func (e *ExitError) Label() string {
	fields := strings.Fields(e.Command)
	label := "command"
	if len(fields) > 0 {
		label = filepath.Base(fields[0])
		if len(fields) > 1 && !strings.HasPrefix(fields[1], "-") {
			label += " " + fields[1]
		}
	}
	for i, f := range fields {
		if f == "--name" && i+1 < len(fields) {
			label += " " + fields[i+1]
			break
		}
	}
	return label
}

// ExitKilled is the status of a process ended by SIGKILL (128 + 9): for a
// container with a memory limit, the kernel's OOM killer.
const ExitKilled = 137

// ExitCode is the exit status of the command err came from, when it ran and
// exited; false when it never ran, or err is not a command's.
func ExitCode(err error) (int, bool) {
	var e *ExitError
	if errors.As(err, &e) {
		return e.Code, true
	}
	return 0, false
}

// ExecCommand runs docker with MinimalEnv.
func ExecCommand(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	return ExecCommandWith(MinimalEnv())(ctx, stdin, name, args...)
}

type capped struct {
	bytes.Buffer
	max  int
	over bool
}

func (c *capped) Write(p []byte) (int, error) {
	if room := c.max - c.Len(); room < len(p) {
		c.over = true
		c.Buffer.Write(p[:max(room, 0)])
		return len(p), nil
	}
	return c.Buffer.Write(p)
}

// lineWriter hands each complete line to sink (claim.progress). A line
// longer than maxLine is cut, never buffered without bound.
type lineWriter struct {
	sink func(string)
	buf  []byte
}

const maxLine = 2048

func (w *lineWriter) Write(p []byte) (int, error) {
	for _, b := range p {
		if b == '\n' {
			w.emit()
			continue
		}
		if len(w.buf) < maxLine {
			w.buf = append(w.buf, b)
		}
	}
	return len(p), nil
}

func (w *lineWriter) emit() {
	if len(w.buf) > 0 {
		w.sink(strings.TrimRight(string(w.buf), "\r"))
	}
	w.buf = w.buf[:0]
}

func (w *lineWriter) flush() { w.emit() }

// tail keeps the last max bytes written.
type tail struct {
	buf []byte
	max int
	cut bool
}

func (t *tail) Write(p []byte) (int, error) {
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = append([]byte(nil), t.buf[len(t.buf)-t.max:]...)
		t.cut = true
	}
	return len(p), nil
}

// String is what was kept, without the line the cut went through: a redaction reads whole values only. One line longer
// than the bound is kept from the cut on.
func (t *tail) String() string {
	if t.cut {
		if _, rest, found := bytes.Cut(t.buf, []byte("\n")); found && len(bytes.TrimSpace(rest)) > 0 {
			return string(rest)
		}
	}
	return string(t.buf)
}

// CLI talks to the host's Docker through the docker binary.
type CLI struct {
	Bin string
	// Run runs the binary; nil: ExecCommand (minimal environment).
	Run CommandRunner
	// ExecRun runs a docker exec argv under host's limits; nil: the docker
	// binary through kodyexec.RunArgv. Tests record.
	ExecRun func(ctx context.Context, args []string, host kodyexec.Request) kodyexec.Result
	// Stream runs the binary with its stdout written to w as it is produced (a `docker save` of a
	// base image is read as it goes, never held); nil: the docker binary. Tests write a tar.
	Stream func(ctx context.Context, w io.Writer, name string, args ...string) error
	// LookupRegistry answers the addresses of a registry's host before a
	// service image is pulled from it (PullServiceImage); nil: the host's
	// resolver. Tests answer.
	LookupRegistry func(ctx context.Context, host string) ([]net.IP, error)
}

func (c CLI) run(ctx context.Context, stdin []byte, args ...string) ([]byte, error) {
	bin := c.Bin
	if bin == "" {
		bin = "docker"
	}
	r := c.Run
	if r == nil {
		r = ExecCommand
	}
	if LowPriority(ctx) {
		return runLowPriority(ctx, r, stdin, bin, args)
	}
	return r(ctx, stdin, bin, args...)
}

// Container is one container as Docker inspects it.
type Container struct {
	ID     string
	Name   string
	Image  string
	Labels map[string]string
	// Networks maps each network name to the container's address on it.
	Networks map[string]string
	// WorkingDir is the image's working directory ("" when it sets none).
	WorkingDir string
	// StartedAt is when its process last started (zero: never started).
	StartedAt time.Time
	// CgroupParent and PID are facts from the daemon, used to verify the
	// trusted parent against the local kernel before customer code starts.
	CgroupParent string
	PID          int
	// Mounts are its mounts as Docker made them: an anonymous volume shows
	// here under the name Docker gave it.
	Mounts []Mount
	// State is what the daemon says the container is doing.
	State ContainerState
}

// ContainerState is a container's State as inspect reports it.
type ContainerState struct {
	// Status is created, running, restarting, paused, exited or dead.
	Status       string
	ExitCode     int
	OOMKilled    bool
	Restarting   bool
	RestartCount int
	// MemoryLimit is the container's own --memory in bytes (0: none of its own, the cgroup above it limits it).
	MemoryLimit int64
	// Health is starting, healthy or unhealthy ("" without a healthcheck);
	// HealthLog holds the outputs of its last checks, oldest first.
	Health    string
	HealthLog []string
}

// Mount is one mount of a container.
type Mount struct {
	Type        string // volume, bind, tmpfs
	Name        string // the volume's name (type volume)
	Destination string
}

// IP is the container's address when it is on exactly one network, or on
// network when given.
func (c Container) IP(network string) string {
	if network != "" {
		return c.Networks[network]
	}
	if len(c.Networks) == 1 {
		for _, ip := range c.Networks {
			return ip
		}
	}
	return ""
}

func labelArgs(labels map[string]string) []string {
	var out []string
	for _, k := range sortedKeys(labels) {
		out = append(out, "--label", k+"="+labels[k])
	}
	return out
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func (c CLI) Version(ctx context.Context) (string, error) {
	out, err := c.run(ctx, nil, "version", "--format", "{{.Server.Version}}")
	return strings.TrimSpace(string(out)), err
}

func (c CLI) Runtimes(ctx context.Context) ([]string, error) {
	out, err := c.run(ctx, nil, "info", "--format", "{{json .Runtimes}}")
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(out, &m); err != nil {
		return nil, err
	}
	rts := make([]string, 0, len(m))
	for k := range m {
		rts = append(rts, k)
	}
	sort.Strings(rts)
	return rts, nil
}

// APIVersion is the daemon's API version ("1.52").
func (c CLI) APIVersion(ctx context.Context) (string, error) {
	out, err := c.run(ctx, nil, "version", "--format", "{{.Server.APIVersion}}")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// ServerVersion is the engine's version ("27.3.1").
func (c CLI) ServerVersion(ctx context.Context) (string, error) {
	out, err := c.run(ctx, nil, "version", "--format", "{{.Server.Version}}")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// MemoryUsageBytes is the memory the containers ids use now, summed (docker
// stats' MemUsage, the cgroup's usage less its inactive file cache). A
// container that is not running counts 0.
func (c CLI) MemoryUsageBytes(ctx context.Context, ids ...string) (int64, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	out, err := c.run(ctx, nil, append([]string{"stats", "--no-stream", "--format", "{{.MemUsage}}"}, ids...)...)
	if err != nil {
		return 0, err
	}
	var total int64
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		used, _, _ := strings.Cut(line, "/")
		n, err := parseByteSize(strings.TrimSpace(used))
		if err != nil {
			return 0, fmt.Errorf("docker stats: %q: %w", line, err)
		}
		total += n
	}
	return total, nil
}

// parseByteSize reads docker's human sizes ("0B", "512KiB", "1.5GiB", "12.3MB").
func parseByteSize(s string) (int64, error) {
	if s == "" || s == "--" {
		return 0, nil
	}
	units := []struct {
		suffix string
		mult   float64
	}{{"TiB", 1 << 40}, {"GiB", 1 << 30}, {"MiB", 1 << 20}, {"KiB", 1 << 10}, {"TB", 1e12}, {"GB", 1e9}, {"MB", 1e6}, {"kB", 1e3}, {"B", 1}}
	for _, u := range units {
		if num, ok := strings.CutSuffix(s, u.suffix); ok {
			f, err := strconv.ParseFloat(num, 64)
			if err != nil || f < 0 {
				return 0, fmt.Errorf("not a size: %q", s)
			}
			return int64(f * u.mult), nil
		}
	}
	return 0, fmt.Errorf("not a size: %q", s)
}

// MinDockerMajor is the oldest Docker Engine the cell runs on: 26.0 fixed CVE-2024-29018 (an internal network's
// embedded DNS forwarded names to the host's resolvers, a path around the cell's egress). preflight reports it and
// the docker-gvisor driver refuses to start below it.
const MinDockerMajor = 26

// EngineAtLeast reports whether the engine's version ("27.3.1", "28.1.1+dfsg") has a major of at least major. One that cannot be
// read is not.
func EngineAtLeast(v string, major int) bool {
	a, _, _ := strings.Cut(strings.TrimSpace(v), ".")
	n, err := strconv.Atoi(a)
	return err == nil && n >= major
}

// SecurityOptions are the daemon's security options as docker info lists
// them ("name=seccomp,profile=builtin", "name=userns", "name=rootless").
func (c CLI) SecurityOptions(ctx context.Context) ([]string, error) {
	out, err := c.run(ctx, nil, "info", "--format", "{{json .SecurityOptions}}")
	if err != nil {
		return nil, err
	}
	var opts []string
	if err := json.Unmarshal(out, &opts); err != nil {
		return nil, fmt.Errorf("dockercli: security options: %w", err)
	}
	return opts, nil
}

// HolderSpec is the claim's holder container: runsc, the claim's network,
// no capabilities, no new privileges, a read-only root and a pids limit.
type HolderSpec struct {
	Name, Image, Network, Runtime string
	// CgroupParent is the cell's aggregate resource parent, never repo input.
	CgroupParent string
	PidsLimit    int
	Labels       map[string]string
	// Resolv is the cell's resolv.conf for the claim, mounted read-only:
	// the holder resolves through the cell resolver alone.
	Resolv string
	// Mounts are more read-only binds, "host:container" (the observer's
	// certificates); the cell's own directories, never the checkout.
	Mounts []string
	// Cmd replaces `sleep infinity` (the observer's server).
	Cmd []string
	// AlsoOn are more networks, joined before the container starts: gVisor
	// sets a sandbox's interfaces up at start and takes no network later.
	AlsoOn []string
	// DiskSize caps the container's writable layer (ValidDiskSize); empty: none.
	DiskSize string
	// IO bounds its disk (Docker's blkio limits) and, after it starts, its
	// network (ShapeNetwork); nil: none.
	IO *IOBound
}

var diskSize = regexp.MustCompile(`^[1-9][0-9]{0,5}[KMGT]?$`)

// ValidDiskSize checks a writable-layer cap ("50G") before it reaches
// docker --storage-opt size=. Only some storage drivers apply it (overlay2
// on XFS mounted with pquota, btrfs, zfs, devicemapper); on any other the
// daemon refuses the container, so a cap the host cannot enforce fails the
// claim instead of being dropped. Bind mounts (a build's output, its
// persisted state) are outside the writable layer and outside the cap.
func ValidDiskSize(s string) error {
	if s != "" && !diskSize.MatchString(s) {
		return fmt.Errorf("dockercli: disk size %q is not <n>[K|M|G|T]", s)
	}
	return nil
}

func storageOpt(size string) []string {
	if size == "" {
		return nil
	}
	return []string{"--storage-opt", "size=" + size}
}

func (c CLI) RunHolder(ctx context.Context, h HolderSpec) (Container, error) {
	if err := ValidateCgroupParent(h.CgroupParent); err != nil {
		return Container{}, err
	}
	if err := ValidDiskSize(h.DiskSize); err != nil {
		return Container{}, err
	}
	pids := h.PidsLimit
	if pids == 0 {
		pids = 2048
	}
	verb := []string{"run", "-d"}
	if len(h.AlsoOn) > 0 {
		verb = []string{"create"}
	}
	args := []string{verb[0]}
	args = append(args, verb[1:]...)
	args = append(args, "--name", h.Name, "--runtime", h.Runtime, "--network", h.Network,
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only",
		"--pids-limit", strconv.Itoa(pids), "--tmpfs", "/tmp", "--tmpfs", "/workspace")
	if h.CgroupParent != "" {
		args = append(args, "--cgroup-parent", h.CgroupParent)
	}
	args = append(args, storageOpt(h.DiskSize)...)
	io, err := h.IO.args()
	if err != nil {
		return Container{}, err
	}
	args = append(args, io...)
	if h.Resolv != "" {
		args = append(args, "-v", h.Resolv+":/etc/resolv.conf:ro")
	}
	for _, m := range h.Mounts {
		args = append(args, "-v", m+":ro")
	}
	args = append(args, labelArgs(h.Labels)...)
	cmd := h.Cmd
	if len(cmd) == 0 {
		cmd = []string{"sleep", "infinity"}
	}
	args = append(append(args, h.Image), cmd...)
	out, err := c.run(ctx, nil, args...)
	if err != nil {
		return Container{}, err
	}
	id := strings.TrimSpace(string(out))
	if len(h.AlsoOn) > 0 {
		for _, n := range h.AlsoOn {
			if _, err = c.run(ctx, nil, "network", "connect", n, id); err != nil {
				break
			}
		}
		if err == nil {
			_, err = c.run(ctx, nil, "start", id)
		}
		if err != nil {
			_, rerr := c.run(context.WithoutCancel(ctx), nil, "rm", "-f", id)
			return Container{}, errors.Join(err, rerr)
		}
	}
	cs, err := c.Inspect(ctx, id)
	if err != nil {
		return Container{}, err
	}
	if len(cs) != 1 {
		return Container{}, fmt.Errorf("dockercli: holder %s not found after run", h.Name)
	}
	return cs[0], nil
}

// Remove removes the container. One the daemon no longer has is removed;
// one another removal is taking down (a sweep and a release ending the same
// machine) is removed once the daemon no longer has it, which Remove waits
// for, up to removalWait.
func (c CLI) Remove(ctx context.Context, name string) error {
	_, err := c.run(ctx, nil, "rm", "-f", name)
	switch {
	case err == nil, NoSuchContainer(err):
		return nil
	case RemovalInProgress(err):
		return c.waitRemoved(ctx, name)
	}
	return err
}

// removalWait bounds how long Remove waits for another removal of the same
// container; removalPoll is how often it looks.
var removalWait, removalPoll = 2 * time.Minute, 250 * time.Millisecond

func (c CLI) waitRemoved(ctx context.Context, name string) error {
	ctx, cancel := context.WithTimeout(ctx, removalWait)
	defer cancel()
	for {
		_, err := c.run(ctx, nil, "inspect", "--type", "container", "--format", "{{.Id}}", name)
		if NoSuchContainer(err) {
			return nil
		}
		t := time.NewTimer(removalPoll)
		select {
		case <-ctx.Done():
			t.Stop()
			return fmt.Errorf("dockercli: container %s still being removed: %w", name, ctx.Err())
		case <-t.C:
		}
	}
}

// Filters are docker ps filters, by kind ("label", "name"); a label value
// "k" (no '=') matches any container carrying the key.
type Filters map[string][]string

// IDs lists the ids of every container (running or not) matching filters.
func (c CLI) IDs(ctx context.Context, f Filters) ([]string, error) {
	args := []string{"ps", "-aq", "--no-trunc"}
	kinds := make([]string, 0, len(f))
	for k := range f {
		kinds = append(kinds, k)
	}
	sort.Strings(kinds)
	for _, k := range kinds {
		vals := append([]string(nil), f[k]...)
		sort.Strings(vals)
		for _, v := range vals {
			args = append(args, "--filter", k+"="+v)
		}
	}
	out, err := c.run(ctx, nil, args...)
	if err != nil {
		return nil, err
	}
	return strings.Fields(string(out)), nil
}

// LabelledContainer is a container as LabelsOf lists it: its id, its
// names (no leading slash) and the values of the labels asked for ("" when
// it does not carry one).
type LabelledContainer struct {
	ID     string
	Names  []string
	Labels map[string]string
}

// LabelsOf lists every container (running or not) with the values of the
// labels keys, in one `docker ps`: what an ownership check needs, without a
// filtered ps per name or label and an inspect after. Each value is printed
// through the template's json, so a label value with a tab, a comma or a
// newline cannot forge another field or another container.
func (c CLI) LabelsOf(ctx context.Context, keys ...string) ([]LabelledContainer, error) {
	var tmpl strings.Builder
	tmpl.WriteString(`{"id":{{json .ID}},"names":{{json .Names}},"labels":[`)
	for i, k := range keys {
		if i > 0 {
			tmpl.WriteString(",")
		}
		kj, err := json.Marshal(k)
		if err != nil {
			return nil, err
		}
		tmpl.WriteString(`{{json (.Label ` + string(kj) + `)}}`)
	}
	tmpl.WriteString(`]}`)
	out, err := c.run(ctx, nil, "ps", "-a", "--no-trunc", "--format", tmpl.String())
	if err != nil {
		return nil, err
	}
	var cs []LabelledContainer
	for _, line := range strings.Split(string(out), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var row struct {
			ID     string   `json:"id"`
			Names  string   `json:"names"`
			Labels []string `json:"labels"`
		}
		if err := json.Unmarshal([]byte(line), &row); err != nil || row.ID == "" || len(row.Labels) != len(keys) {
			return nil, fmt.Errorf("dockercli: ps printed a line that is not a container")
		}
		lc := LabelledContainer{ID: row.ID, Labels: make(map[string]string, len(keys))}
		for _, n := range strings.Split(row.Names, ",") {
			if n = strings.TrimPrefix(n, "/"); n != "" {
				lc.Names = append(lc.Names, n)
			}
		}
		for i, k := range keys {
			lc.Labels[k] = row.Labels[i]
		}
		cs = append(cs, lc)
	}
	return cs, nil
}

// Inspect reads containers as JSON: labels come back as a map, so a label
// value with a comma cannot forge another label (ps --format joins them).
func (c CLI) Inspect(ctx context.Context, ids ...string) ([]Container, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	out, err := c.run(ctx, nil, append([]string{"inspect", "--type", "container"}, ids...)...)
	if err != nil {
		return nil, err
	}
	var raw []struct {
		ID     string `json:"Id"`
		Name   string `json:"Name"`
		Config struct {
			Image      string            `json:"Image"`
			Labels     map[string]string `json:"Labels"`
			WorkingDir string            `json:"WorkingDir"`
		} `json:"Config"`
		NetworkSettings struct {
			Networks map[string]struct {
				IPAddress string `json:"IPAddress"`
			} `json:"Networks"`
		} `json:"NetworkSettings"`
		RestartCount int `json:"RestartCount"`
		State        struct {
			Status     string `json:"Status"`
			ExitCode   int    `json:"ExitCode"`
			OOMKilled  bool   `json:"OOMKilled"`
			Restarting bool   `json:"Restarting"`
			StartedAt  string `json:"StartedAt"`
			PID        int    `json:"Pid"`
			Health     *struct {
				Status string `json:"Status"`
				Log    []struct {
					Output string `json:"Output"`
				} `json:"Log"`
			} `json:"Health"`
		} `json:"State"`
		HostConfig struct {
			CgroupParent string `json:"CgroupParent"`
			Memory       int64  `json:"Memory"`
		} `json:"HostConfig"`
		Mounts []struct {
			Type        string `json:"Type"`
			Name        string `json:"Name"`
			Destination string `json:"Destination"`
		} `json:"Mounts"`
	}
	if err := json.Unmarshal(out, &raw); err != nil {
		return nil, fmt.Errorf("dockercli: inspect: %w", err)
	}
	cs := make([]Container, 0, len(raw))
	for k := range raw {
		r := &raw[k]
		nets := map[string]string{}
		for name, n := range r.NetworkSettings.Networks {
			nets[name] = n.IPAddress
		}
		labels := r.Config.Labels
		if labels == nil {
			labels = map[string]string{}
		}
		// Docker writes 0001-01-01T00:00:00Z for a container never started.
		started, _ := time.Parse(time.RFC3339Nano, r.State.StartedAt)
		if started.Year() <= 1 {
			started = time.Time{}
		}
		var mounts []Mount
		for _, m := range r.Mounts {
			mounts = append(mounts, Mount{Type: m.Type, Name: m.Name, Destination: m.Destination})
		}
		st := ContainerState{Status: r.State.Status, ExitCode: r.State.ExitCode, OOMKilled: r.State.OOMKilled, Restarting: r.State.Restarting, RestartCount: r.RestartCount, MemoryLimit: r.HostConfig.Memory}
		if h := r.State.Health; h != nil {
			st.Health = h.Status
			for _, l := range h.Log {
				st.HealthLog = append(st.HealthLog, l.Output)
			}
		}
		cs = append(cs, Container{ID: r.ID, Name: strings.TrimPrefix(r.Name, "/"), Image: r.Config.Image, Labels: labels, Networks: nets, WorkingDir: r.Config.WorkingDir, StartedAt: started, CgroupParent: r.HostConfig.CgroupParent, PID: r.State.PID, Mounts: mounts, State: st})
	}
	return cs, nil
}

// listTries is how many times List lists again when a container it listed
// is gone by the time it inspects it (a claim cleaned up in between).
const listTries = 3

// List is every container carrying all of labels, inspected. A container
// removed between the listing and the inspect is not an error: List lists
// again, and the removed one is no longer there.
func (c CLI) List(ctx context.Context, labels map[string]string) ([]Container, error) {
	f := Filters{}
	for _, k := range sortedKeys(labels) {
		if labels[k] == "" {
			f["label"] = append(f["label"], k)
		} else {
			f["label"] = append(f["label"], k+"="+labels[k])
		}
	}
	var err error
	for i := 0; i < listTries; i++ {
		var ids []string
		if ids, err = c.IDs(ctx, f); err != nil {
			return nil, err
		}
		var cs []Container
		if cs, err = c.Inspect(ctx, ids...); err == nil || !NoSuchContainer(err) {
			return cs, err
		}
	}
	return nil, err
}

// ComposeProject is a compose project as a command names it.
type ComposeProject struct {
	// ProcessOverride is a cell-produced secondary Compose document on stdin, only for up --no-build.
	ProcessOverride []byte
	Name            string
	// Dir is the project directory relative paths resolve in.
	Dir string
	// File is the compose file the cell wrote.
	File string
	// EnvFile is the interpolation file: os.DevNull for none at all; ""
	// lets compose read the project directory's .env (local-docker only).
	EnvFile string
	// Services, when set, is what ComposeUp starts: these and what they
	// depend on, nothing else.
	Services []string
}

func (p ComposeProject) project() composecmd.Project {
	return composecmd.Project{Name: p.Name, Dir: p.Dir, File: p.File, EnvFile: p.EnvFile}
}

func (p ComposeProject) args() []string { return p.project().Args() }

// ComposeConfig is the project as compose will run it, canonical JSON:
// interpolated, merged, every short syntax spelled out.
func (c CLI) ComposeConfig(ctx context.Context, p ComposeProject) ([]byte, error) {
	return c.run(ctx, nil, append(p.args(), "config", "--format", "json")...)
}

// ComposeUp is up -d --wait with no build and nothing orphaned.
func (c CLI) ComposeUp(ctx context.Context, p ComposeProject) error {
	args := p.project().UpPrebuilt(p.Services...)
	if len(p.ProcessOverride) > 0 {
		flags := len(p.args())
		args = slices.Insert(args, flags, "-f", "-")
		ctx = WithOutput(ctx, func(string) {})
	}
	_, err := c.run(ctx, p.ProcessOverride, args...)
	if err != nil && len(p.ProcessOverride) > 0 {
		return errors.New("credential-bearing services could not start")
	}
	return err
}

// ComposeBuild builds the project's images, then pulls the missing images
// of pullServices (local-docker only: the gVisor driver never builds).
func (c CLI) ComposeBuild(ctx context.Context, p ComposeProject, pullServices []string) error {
	if _, err := c.run(ctx, nil, append(p.args(), "build", "-q")...); err != nil {
		return err
	}
	if len(pullServices) == 0 {
		return nil
	}
	_, err := c.run(ctx, nil, append(append(p.args(), "pull", "-q", "--policy", "missing"), pullServices...)...)
	return err
}

// ComposeDown works from the project name alone: a destroy may come after a
// restart, with no compose file at hand.
func (c CLI) ComposeDown(ctx context.Context, project string, volumes bool) error {
	_, err := c.run(ctx, nil, composecmd.Down(project, volumes)...)
	return err
}

func (c CLI) ComposeStop(ctx context.Context, project string) error {
	_, err := c.run(ctx, nil, composecmd.Stop(project)...)
	return err
}

func (c CLI) ComposeStart(ctx context.Context, project string) error {
	_, err := c.run(ctx, nil, "compose", "-p", project, "start")
	return err
}

func (c CLI) ComposeExec(ctx context.Context, project, service string, stdin []byte, cmd ...string) error {
	_, err := c.run(ctx, stdin, composecmd.Project{Name: project}.Exec(service, cmd...)...)
	return err
}

// ExecInput runs argv in the container with stdin as its input (docker exec
// -i): a seed file piped to psql. It returns what the command printed on
// stdout; an error carries the redacted tail of its stderr (ExitError).
func (c CLI) ExecInput(ctx context.Context, container string, stdin []byte, argv ...string) ([]byte, error) {
	if stdin == nil {
		stdin = []byte{}
	}
	return c.run(ctx, stdin, append([]string{"exec", "-i", container}, argv...)...)
}

// ComposePort is the host address a service's container port is published
// on ("127.0.0.1:55001").
func (c CLI) ComposePort(ctx context.Context, project, service string, port int) (string, error) {
	out, err := c.run(ctx, nil, composecmd.Port(project, service, port)...)
	if err != nil {
		return "", err
	}
	line, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
	return strings.TrimSpace(line), nil
}

func (c CLI) ComposePs(ctx context.Context, project string) ([]byte, error) {
	return c.run(ctx, nil, composecmd.Ps(project)...)
}

// ContainerLogs is a container's last lines of output (stdout and stderr).
func (c CLI) ContainerLogs(ctx context.Context, name string, lines int) ([]byte, error) {
	return c.run(ctx, nil, "logs", "--tail", strconv.Itoa(lines), name)
}

func (c CLI) ComposeLogs(ctx context.Context, project, service string, lines int) ([]byte, error) {
	return c.run(ctx, nil, composecmd.Logs(project, service, lines)...)
}

// ComposeLogsWindow is what a service logged in [since, until], each line
// prefixed with the daemon's RFC 3339 timestamp (--timestamps), the last
// lines at most.
func (c CLI) ComposeLogsWindow(ctx context.Context, project, service string, since, until time.Time, lines int) ([]byte, error) {
	return c.run(ctx, nil, composecmd.LogsWindow(project, service, since, until, lines)...)
}

// RemoveImagesLabelled removes the images carrying label=value.
func (c CLI) RemoveImagesLabelled(ctx context.Context, label, value string) error {
	out, err := c.run(ctx, nil, "image", "ls", "-q", "--filter", "label="+label+"="+value)
	if err != nil {
		return err
	}
	ids := uniqueFields(out)
	if len(ids) == 0 {
		return nil
	}
	_, err = c.run(ctx, nil, append([]string{"image", "rm"}, ids...)...)
	return err
}

func uniqueFields(b []byte) []string {
	seen := map[string]bool{}
	var out []string
	for _, f := range strings.Fields(string(b)) {
		if !seen[f] {
			seen[f] = true
			out = append(out, f)
		}
	}
	return out
}

// BuildRun is one sandboxed image build: rootless BuildKit in a container
// under Runtime, on the claim's network at a fixed address, resolving
// through the cell, reading the context read-only and writing the image as
// a docker tarball into Out.
type BuildRun struct {
	Image, Runtime, Network, Address, Resolv string
	// CgroupParent places the builder under the claim's aggregate budget.
	CgroupParent                string
	Context, Dockerfile, Target string
	// DockerfileDir, when set, holds the Dockerfile the build reads instead of
	// the context's (named filepath.Base(Dockerfile)): the context's with the
	// mirror's build args declared (buildmirror.DeclareArgs). The context stays
	// as the checkout has it.
	DockerfileDir string
	Args          map[string]string
	// Tag names the image in the tarball; Out is a directory the builder's
	// user (uid 1000) can write.
	Tag, Out string
	// CacheFrom is a BuildKit local cache the build reads, mounted read-only
	// (the environment's); CacheTo is where it writes its own, a directory
	// the builder's user can write. Either may be empty.
	CacheFrom, CacheTo string
	// RemoteCacheFrom and RemoteCacheTo are BuildKit registry cache refs (host/repo:tag) the build
	// imports from and exports to; DockerConfig is a directory the builder's user can read, holding
	// the config.json BuildKit's client takes the registry's credential from (mounted read-only,
	// never in the build context). An export failure never fails the build (ignore-error).
	RemoteCacheFrom, RemoteCacheTo string
	RemoteCacheInsecure            bool
	DockerConfig                   string
	PidsLimit                      int
	MemLimit                       string
	CPUs                           string
	Labels                         map[string]string
	// RegistryMirror is the cell's registry mirror (host:port, plain HTTP on
	// the claim network) BuildKit pulls docker.io images through; empty: none.
	RegistryMirror string
	// StateDir, when set, is BuildKit's own state (its layer snapshots and the
	// RUN --mount=type=cache directories) mounted at the rootless daemon's
	// root, so a later build finds them; uid 1000 must be able to write it.
	// Empty: the state lives and dies with the builder container.
	StateDir string
	// GCKeepStorage bounds the state BuildKit keeps ("20GB"), as its GC's
	// maxUsedSpace; empty: its default. Not gckeepstorage: since BuildKit 0.17
	// that is reservedSpace, what the GC always leaves, and with it set BuildKit
	// drops its default cap, so the state grew without bound (about 3 GB a
	// template generation, measured on the dev stack 2026-12-19).
	GCKeepStorage string
	// StateThrownAway says StateDir is a view this build alone uses and that is
	// deleted after it: BuildKit's GC is off. Over a state past its cap it
	// deleted gigabytes of layers in every pull request's build (14 GB and 40 s
	// on a fast disk, minutes on a slow one; dev 2026-12-22), out of a copy
	// about to go. The setup's build, which owns the state, collects it.
	StateThrownAway bool
	// DiskSize caps the builder's writable layer (ValidDiskSize), where
	// BuildKit keeps its state when StateDir is empty; empty: none.
	DiskSize string
	// Push, when set, pushes the image to a registry instead of writing
	// BuildTarball (registry.go); Tag then names nothing in the build.
	Push *BuildPush
	// CABundle, when set, is the cell's trust bundle (the public roots and
	// the cell CA, machinetrust) on this host: mounted read-only into the
	// builder, which BuildKit's own TLS reads (SSL_CERT_FILE) and every RUN
	// step trusts (builder-image/exec-ca-bundle.patch, execCABundle). Only
	// the cell's own builder image honours it.
	CABundle string
	// Secrets are the org secrets the build asked for, id to placeholder:
	// each a BuildKit secret a Dockerfile mounts by its id (RUN
	// --mount=type=secret,id=<id>[,env=<id>]). The builder's environment
	// carries them under names of its own, so no id can replace a variable
	// the builder reads.
	Secrets map[string]string
}

// BuilderCABundle is where the builder sees BuildRun.CABundle.
const BuilderCABundle = "/etc/kodus/ca-bundle.pem"

// buildSecretID is a BuildKit secret id the cell passes: an env var name,
// so it has no comma or "=" to break buildctl's --secret list.
var buildSecretID = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

// builderCapDrops are the capabilities the builder gives up. Rootless
// BuildKit needs the rest of Docker's default set: rootlesskit maps its user
// namespace through newuidmap and newgidmap, which take CAP_SETUID and
// CAP_SETGID from file capabilities, and BuildKit and the RUN steps inside
// that namespace (chown, mknod of whiteouts, apt's setuid user) are bounded by
// the container's set. NET_RAW and AUDIT_WRITE do nothing under runsc (raw
// sockets are off unless runsc runs with --net-raw, and gVisor has no audit
// subsystem), so dropping them changes nothing a build can see.
//
// The builder does not run with no-new-privileges: it would make the kernel
// ignore newuidmap's file capabilities, and rootlesskit could not map the
// user namespace BuildKit runs in. The RUN steps stay inside that namespace,
// under gVisor, on the claim network.
var builderCapDrops = []string{"NET_RAW", "AUDIT_WRITE"}

// BuildkitStateRoot is where rootless BuildKit keeps its state in the builder image.
const BuildkitStateRoot = "/home/user/.local/share/buildkit"

var keepStorage = regexp.MustCompile(`^[0-9]{1,6}(MB|GB|TB)$`)

// BuildkitdConfig is the BuildKit daemon config RunBuild writes in Out when
// the build pulls through the cell's registry mirror.
const BuildkitdConfig = "buildkitd.toml"

var mirrorHostPort = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?:[0-9]{1,5}$`)

// buildkitdMirrorConfig makes BuildKit pull docker.io through the mirror, over
// plain HTTP (the mirror is on the claim network, answered by the resolver).
func buildkitdMirrorConfig(hostPort string) ([]byte, error) {
	return buildmirror.RegistryConfig(hostPort)
}

// buildSecretEnv is the builder's variable that holds the i-th build secret.
func buildSecretEnv(i int) string { return "KODUS_BUILD_SECRET_" + strconv.Itoa(i) }

// BuildTarball is where RunBuild leaves the image, inside Out.
const BuildTarball = "image.tar"

// builderSeq tells apart the names of builders started in the same instant
// (a claim's builds start side by side).
var builderSeq atomic.Int64

// BuilderDockerConfig is where the builder sees BuildRun.DockerConfig.
const BuilderDockerConfig = "/dockercfg"

// cacheRef is host[:port]/repository:tag, lower-case, with no comma or "=" to add attributes of its own.
var cacheRef = regexp.MustCompile(`^[a-z0-9][a-z0-9.:-]*(/[a-z0-9]+([._-][a-z0-9]+)*)+:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)

// ValidCacheRef is whether ref is safe to put in a --import-cache or --export-cache list.
func ValidCacheRef(ref string) bool { return cacheRef.MatchString(ref) }

func registryCacheSpec(ref string, insecure bool, rest string) string {
	s := "type=registry,ref=" + ref + rest
	if insecure {
		s += ",registry.insecure=true"
	}
	return s
}

// BuilderNofile is the builder's open-file limit, soft and hard: the kernel's
// default fs.nr_open, and kodus-cell.service's LimitNOFILE.
const BuilderNofile = "1048576"

// BuilderConnectRetries is how many times buildctl-daemonless.sh polls for
// buildkitd's socket before it gives up and kills it. Its default, 10, waits
// about 2 s (100 ms plus 20 ms per try): a buildkitd slower than that was
// killed while it started, and the build failed before its first step with
// "could not connect to ... after 10 trials" (12 template builds in 24 h,
// 2026-12-21). On hosts just restored from a snapshot it took 16 to 107 s
// (buildstate's Warm reads ahead for it): 120 tries wait about 156 s.
const BuilderConnectRetries = "120"

func (c CLI) RunBuild(ctx context.Context, b BuildRun) error {
	if err := ValidateCgroupParent(b.CgroupParent); err != nil {
		return err
	}
	if err := ValidDiskSize(b.DiskSize); err != nil {
		return err
	}
	pids := b.PidsLimit
	if pids == 0 {
		pids = 4096
	}
	// Named, so it can be removed: a canceled docker CLI leaves its
	// container running (a build that outlived its claim's ceiling).
	name := "kodus-build-" + strconv.FormatInt(time.Now().UnixNano(), 36) + "-" + strconv.FormatInt(builderSeq.Add(1), 36)
	// BuildKit's process sandbox puts every RUN step in a PID namespace of its own, where it cannot see, signal or
	// ptrace buildkitd or another step. Under runc it is on (it needs /proc unmasked, systempaths below; measured
	// 2026-12-10: a step saw 10 processes, buildkitd's among them, with it off and only its own 4 with it on). Under
	// runsc BuildKit cannot mount a /proc of its own, so it stays off there and gVisor is the wall.
	sandboxed := b.Runtime == "runc"
	flags := ""
	if !sandboxed {
		flags = "--oci-worker-no-process-sandbox"
	}
	var conf []byte
	if b.RegistryMirror != "" {
		var err error
		if conf, err = buildkitdMirrorConfig(b.RegistryMirror); err != nil {
			return err
		}
	}
	if b.Push != nil {
		if err := b.Push.check(); err != nil {
			return err
		}
		conf = append(conf, buildkitdHTTPRegistry(b.Push.Registry)...)
	}
	var workerOCI string
	switch {
	case b.StateDir != "" && b.StateThrownAway:
		workerOCI += "  gc = false\n"
	case b.StateDir != "" && b.GCKeepStorage != "":
		if !keepStorage.MatchString(b.GCKeepStorage) {
			return fmt.Errorf("dockercli: gc keep storage %q is not <n>MB|GB|TB", b.GCKeepStorage)
		}
		workerOCI += fmt.Sprintf("  gc = true\n  maxUsedSpace = %q\n", b.GCKeepStorage)
	}
	if b.CABundle != "" {
		workerOCI += fmt.Sprintf("  execCABundle = %q\n", BuilderCABundle)
	}
	if workerOCI != "" {
		conf = append(conf, []byte("\n[worker.oci]\n"+workerOCI)...)
	}
	for _, ref := range []string{b.RemoteCacheFrom, b.RemoteCacheTo} {
		if ref != "" && !ValidCacheRef(ref) {
			return errors.New("dockercli: a registry cache ref is not host/repository:tag")
		}
	}
	secretIDs := sortedKeys(b.Secrets)
	for _, id := range secretIDs {
		if !buildSecretID.MatchString(id) || b.Secrets[id] == "" {
			return fmt.Errorf("dockercli: build secret %q is not an env var name with a value", id)
		}
	}
	if len(conf) > 0 {
		// In Out, the cell's directory for this build, read by the builder at /out.
		if err := os.WriteFile(filepath.Join(b.Out, BuildkitdConfig), conf, 0o644); err != nil { //nolint:gosec // G306: read by the rootless builder at /out under another uid; holds no secret
			return err
		}
		flags = strings.TrimSpace(flags + " --config /out/" + BuildkitdConfig)
	}
	args := []string{
		"run", "--rm", "--name", name, "--runtime", b.Runtime, "--network", b.Network, "--ip", b.Address,
		"--pids-limit", strconv.Itoa(pids), "-e", "BUILDKITD_FLAGS=" + flags,
		"-v", b.Resolv + ":/etc/resolv.conf:ro", "-v", b.Context + ":/ctx:ro", "-v", b.Out + ":/out",
		// runsc applies a container's seccomp profile (--oci-seccomp, which the
		// cell requires for the sandboxes): buildkitd mounts and unshares, which
		// Docker's default profile refuses, so the builder asks for none, as it
		// had before runsc applied profiles. Only runsc provides gVisor.
		// Under runc the builder relies on rootless user namespaces, capability
		// drops and BuildKit's per-step process sandbox inside the fleet VM.
		"--security-opt", "seccomp=unconfined",
		// Its own open-file limit: a container inherits dockerd's, and a host
		// may keep that low (an agent37 host's init and dockerd run with 4096,
		// measured 2026-12-09), which a large build context's load exceeds
		// ("lstat ...: too many open files").
		"--ulimit", "nofile=" + BuilderNofile + ":" + BuilderNofile,
		"-e", "BUILDCTL_CONNECT_RETRIES_MAX=" + BuilderConnectRetries,
	}
	if b.Runtime == "runc" {
		// A runc builder on a setup or an org-bound fleet host:
		// rootlesskit makes / a shared mount, which Docker's default AppArmor profile
		// refuses ("failed to share mount point: /: permission denied", measured
		// 2026-12-02). The rootless user namespace and the capability drops still hold it.
		// systempaths: /proc unmasked, so BuildKit can mount each RUN step's own /proc
		// (its process sandbox, flags above); only the builder's processes see it.
		args = append(args, "--security-opt", "apparmor=unconfined", "--security-opt", "systempaths=unconfined")
	}
	// buildkitd's own log (builder_log.go), through a wrapper that
	// buildctl-daemonless.sh starts in buildkitd's place. A diagnostic: a build
	// whose wrapper cannot be written runs without it.
	wrapper := builderLogScript("/out/"+BuilderLog, "/tmp")
	if err := os.WriteFile(filepath.Join(b.Out, builderLogWrapper), []byte(wrapper), 0o644); err == nil { //nolint:gosec // G306: read by the rootless builder at /out under another uid; holds no secret
		args = append(args, "-e", "BUILDKITD=/bin/sh /out/"+builderLogWrapper)
	}
	for _, name := range builderCapDrops {
		args = append(args, "--cap-drop", name)
	}
	if b.CABundle != "" {
		args = append(args, "-v", b.CABundle+":"+BuilderCABundle+":ro", "-e", "SSL_CERT_FILE="+BuilderCABundle)
	}
	for i, id := range secretIDs {
		args = append(args, "-e", buildSecretEnv(i)+"="+b.Secrets[id])
	}
	if b.CgroupParent != "" {
		args = append(args, "--cgroup-parent", b.CgroupParent)
	}
	args = append(args, storageOpt(b.DiskSize)...)
	if b.CacheFrom != "" {
		args = append(args, "-v", b.CacheFrom+":/cache-in:ro")
	}
	if b.CacheTo != "" {
		args = append(args, "-v", b.CacheTo+":/cache-out")
	}
	if b.StateDir != "" {
		args = append(args, "-v", b.StateDir+":"+BuildkitStateRoot)
		if b.GCKeepStorage != "" && !b.StateThrownAway {
			script := builderPruneScript(b.GCKeepStorage)
			if err := os.WriteFile(filepath.Join(b.Out, builderPruneWrapper), []byte(script), 0o644); err != nil { //nolint:gosec // G306: read by the rootless builder at /out under another uid; holds no secret
				return err
			}
			args = append(args, "-e", "BUILDCTL=/bin/sh /out/"+builderPruneWrapper)
		}
	}
	if b.DockerConfig != "" {
		args = append(args, "-v", b.DockerConfig+":"+BuilderDockerConfig+":ro", "-e", "DOCKER_CONFIG="+BuilderDockerConfig)
	}
	if b.MemLimit != "" {
		args = append(args, "--memory", b.MemLimit)
	}
	if b.CPUs != "" {
		args = append(args, "--cpus", b.CPUs)
	}
	args = append(args, labelArgs(b.Labels)...)
	dockerfileDir, filename := "/ctx", b.Dockerfile
	if b.DockerfileDir != "" {
		args = append(args, "-v", b.DockerfileDir+":/dockerfile:ro")
		dockerfileDir, filename = "/dockerfile", filepath.Base(b.Dockerfile)
	}
	args = append(args, "--entrypoint", "buildctl-daemonless.sh", b.Image, "build", "--progress", "plain", "--frontend", "dockerfile.v0",
		"--local", "context=/ctx", "--local", "dockerfile="+dockerfileDir, "--opt", "filename="+filename)
	if b.Target != "" {
		args = append(args, "--opt", "target="+b.Target)
	}
	for _, k := range sortedKeys(b.Args) {
		args = append(args, "--opt", "build-arg:"+k+"="+b.Args[k])
	}
	for i, id := range secretIDs {
		args = append(args, "--secret", "id="+id+",env="+buildSecretEnv(i))
	}
	if b.CacheFrom != "" {
		args = append(args, "--import-cache", "type=local,src=/cache-in")
	}
	if b.RemoteCacheFrom != "" {
		args = append(args, "--import-cache", registryCacheSpec(b.RemoteCacheFrom, b.RemoteCacheInsecure, ""))
	}
	if b.RemoteCacheTo != "" {
		// force-compression: the image output above is uncompressed, and BuildKit reuses a layer's existing blob
		// instead of compressing it for the cache, so without it the cache would carry every layer as a raw tar
		// (compression=zstd alone is ignored for layers this build made).
		args = append(args, "--export-cache", registryCacheSpec(b.RemoteCacheTo, b.RemoteCacheInsecure, ",mode=max,compression=zstd,force-compression=true,oci-mediatypes=true,ignore-error=true"))
	}
	if b.CacheTo != "" {
		// zstd: several times faster than gzip on a large cache, and it stays on the cell's disk.
		args = append(args, "--export-cache", "type=local,dest=/cache-out,mode=max,compression=zstd")
	}
	if b.Push != nil {
		args = append(args, "--metadata-file", "/out/"+BuildMetadata, "--output", b.Push.pushOutput())
	} else {
		// Uncompressed: the tarball only goes to this Docker's load and is removed
		// after it, so gzip of a multi-GB image (single-threaded, under the
		// sandbox) would only cost minutes of the claim's ceiling.
		args = append(args, "--output", "type=docker,name="+b.Tag+",dest=/out/"+BuildTarball+",compression=uncompressed")
	}
	_, err := c.run(ctx, nil, args...)
	if ctx.Err() != nil {
		// The claim was released, hit its ceiling or the cell stopped: the
		// build stops with it.
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		_, _ = c.run(rctx, nil, "rm", "-f", "-v", name)
	}
	return err
}

// RemoveImage removes an image by reference; one already gone is done.
func (c CLI) RemoveImage(ctx context.Context, ref string) error {
	_, err := c.run(ctx, nil, "image", "rm", "-f", ref)
	if NoSuchImage(err) {
		return nil
	}
	return err
}

// ErrNoSuchImage is a TagImage whose source is not in this Docker.
var ErrNoSuchImage = errors.New("dockercli: no such image")

// TagImage gives the image src another name dst.
func (c CLI) TagImage(ctx context.Context, src, dst string) error {
	_, err := c.run(ctx, nil, "image", "tag", src, dst)
	if NoSuchImage(err) {
		return fmt.Errorf("%w: %s", ErrNoSuchImage, src)
	}
	return err
}

// SaveImage writes the one image ref to tarball (docker save), for the cell
// to push a baked image to the org's registry. A ref this Docker does not
// hold is ErrNoSuchImage.
func (c CLI) SaveImage(ctx context.Context, ref, tarball string) error {
	_, err := c.run(ctx, nil, "save", "-o", tarball, ref)
	if NoSuchImage(err) {
		return fmt.Errorf("%w: %s", ErrNoSuchImage, ref)
	}
	return err
}

// ImageRefs lists every repo:tag of the repository repo in this Docker.
func (c CLI) ImageRefs(ctx context.Context, repo string) ([]string, error) {
	out, err := c.run(ctx, nil, "image", "ls", "--format", "{{.Repository}}:{{.Tag}}", repo)
	if err != nil {
		return nil, err
	}
	return uniqueFields(out), nil
}

// NetworkSpec is a bridge network to create.
type NetworkSpec struct {
	Name     string
	Internal bool
	// HostOnly is an internal network the host has an address on, with no
	// traffic between its containers: the host reaches each of them, they
	// reach neither each other nor anything outside.
	HostOnly bool
	Labels   map[string]string
	// Subnet and IPRange ("10.213.7.0/24", "10.213.7.128/25"): empty lets
	// Docker pick. Dynamic addresses come only from IPRange.
	Subnet, IPRange string
}

// NetworkCreate makes a bridge network with no IPv6. An internal network
// also gets no address on the host's side of the bridge
// (inhibit_ipv4): with one, a container reaches every host service that
// listens on all interfaces.
func (c CLI) NetworkCreate(ctx context.Context, n NetworkSpec) error {
	args := []string{"network", "create", "--driver", "bridge", "--ipv6=false"}
	switch {
	case n.HostOnly:
		args = append(args, "--internal", "--opt", "com.docker.network.bridge.enable_icc=false")
	case n.Internal:
		args = append(args, "--internal", "--opt", "com.docker.network.bridge.inhibit_ipv4=true")
	}
	if n.Subnet != "" {
		args = append(args, "--subnet", n.Subnet)
	}
	if n.IPRange != "" {
		args = append(args, "--ip-range", n.IPRange)
	}
	args = append(args, labelArgs(n.Labels)...)
	_, err := c.run(ctx, nil, append(args, n.Name)...)
	return err
}

// NetworkSubnet is a network's first IPv4 subnet.
func (c CLI) NetworkSubnet(ctx context.Context, name string) (string, error) {
	out, err := c.run(ctx, nil, "network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", name)
	if err != nil {
		return "", err
	}
	for _, s := range strings.Fields(string(out)) {
		if !strings.Contains(s, ":") {
			return s, nil
		}
	}
	return "", fmt.Errorf("dockercli: network %s has no IPv4 subnet", name)
}

// NetworkLabels are a network's labels (nil, nil when it does not exist).
func (c CLI) NetworkLabels(ctx context.Context, name string) (map[string]string, error) {
	out, err := c.run(ctx, nil, "network", "ls", "-q", "--filter", "name=^"+name+"$")
	if err != nil || len(strings.Fields(string(out))) == 0 {
		return nil, err
	}
	out, err = c.run(ctx, nil, "network", "inspect", "--format", "{{json .Labels}}", name)
	if err != nil {
		return nil, err
	}
	labels := map[string]string{}
	if t := strings.TrimSpace(string(out)); t != "" && t != "null" {
		if err := json.Unmarshal([]byte(t), &labels); err != nil {
			return nil, err
		}
	}
	return labels, nil
}

// Network is a network as Docker inspects it.
type Network struct {
	Name    string
	Created time.Time
	Labels  map[string]string
}

// NetworksLabelled lists the networks carrying every one of labels, with
// when each was made.
func (c CLI) NetworksLabelled(ctx context.Context, labels map[string]string) ([]Network, error) {
	args := []string{"network", "ls", "-q", "--no-trunc"}
	for _, k := range slices.Sorted(maps.Keys(labels)) {
		args = append(args, "--filter", "label="+k+"="+labels[k])
	}
	out, err := c.run(ctx, nil, args...)
	if err != nil {
		return nil, err
	}
	ids := strings.Fields(string(out))
	if len(ids) == 0 {
		return nil, nil
	}
	out, err = c.run(ctx, nil, append([]string{"network", "inspect", "--format", "{{json .}}"}, ids...)...)
	if err != nil {
		return nil, err
	}
	var nets []Network
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var n struct {
			Name    string
			Created time.Time
			Labels  map[string]string
		}
		if err := json.Unmarshal([]byte(line), &n); err != nil {
			return nil, fmt.Errorf("dockercli: network inspect: %w", err)
		}
		nets = append(nets, Network(n))
	}
	return nets, nil
}

// NetworkConnect attaches a running container to a network and returns its
// address there.
func (c CLI) NetworkConnect(ctx context.Context, network, container string) (string, error) {
	if _, err := c.run(ctx, nil, "network", "connect", network, container); err != nil {
		return "", err
	}
	cs, err := c.Inspect(ctx, container)
	if err != nil {
		return "", err
	}
	if len(cs) != 1 || cs[0].Networks[network] == "" {
		return "", fmt.Errorf("dockercli: %s has no address on %s after connect", container, network)
	}
	return cs[0].Networks[network], nil
}

// NetworkDisconnect detaches a container from a network; one that is not
// attached is already done.
func (c CLI) NetworkDisconnect(ctx context.Context, network, container string) error {
	_, err := c.run(ctx, nil, "network", "disconnect", "--force", network, container)
	if NotConnected(err) {
		return nil
	}
	return err
}

func (c CLI) NetworkRemove(ctx context.Context, name string) error {
	_, err := c.run(ctx, nil, "network", "rm", name)
	return err
}

// LabelFromTag maps a driver tag (kodus:cell) to a Docker label
// (kodus.cell): label keys cannot hold ':'.
func LabelFromTag(tag string) string { return strings.ReplaceAll(tag, ":", ".") }

// CeilingTags is the ceiling a container's or volume's labels carry, as the
// tags driver.Ceiling and driver.Expired read: empty when it has none.
func CeilingTags(labels map[string]string) map[string]string {
	v, ok := labels[LabelFromTag(driver.TagHardExpires)]
	if !ok {
		return map[string]string{}
	}
	return map[string]string{driver.TagHardExpires: v}
}

// TagFromLabel maps a cell label back to its tag; other labels are kept.
func TagFromLabel(label string) string {
	if strings.HasPrefix(label, "kodus.") {
		return "kodus:" + strings.TrimPrefix(label, "kodus.")
	}
	return label
}

// ComposeKill sends signal to the named services of a project.
func (c CLI) ComposeKill(ctx context.Context, project, signal string, services ...string) error {
	_, err := c.run(ctx, nil, composecmd.Kill(project, signal, services...)...)
	return err
}

// ComposeStopServices stops the named services of a project (all of them
// when none is named).
func (c CLI) ComposeStopServices(ctx context.Context, project string, services ...string) error {
	_, err := c.run(ctx, nil, composecmd.Stop(project, services...)...)
	return err
}

// ComposeStartServices starts the named stopped services of a project.
func (c CLI) ComposeStartServices(ctx context.Context, project string, services ...string) error {
	_, err := c.run(ctx, nil, composecmd.Start(project, services...)...)
	return err
}

// ComposeRestartServices restarts the named services of a project, in
// place: the containers are kept, only their processes start again.
func (c CLI) ComposeRestartServices(ctx context.Context, project string, services ...string) error {
	_, err := c.run(ctx, nil, composecmd.Restart(project, services...)...)
	return err
}

// Volume is one Docker volume with its labels.
type Volume struct {
	Name   string
	Labels map[string]string
}

// Volumes lists the volumes carrying every one of labels.
func (c CLI) Volumes(ctx context.Context, labels map[string]string) ([]Volume, error) {
	args := []string{"volume", "ls", "--format", "{{json .}}"}
	for _, k := range sortedKeys(labels) {
		if labels[k] == "" {
			args = append(args, "--filter", "label="+k)
		} else {
			args = append(args, "--filter", "label="+k+"="+labels[k])
		}
	}
	out, err := c.run(ctx, nil, args...)
	if err != nil {
		return nil, err
	}
	var vols []Volume
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if line == "" {
			continue
		}
		var row struct{ Name string }
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			return nil, err
		}
		// ls joins labels with commas; inspect gives them as a map.
		raw, err := c.run(ctx, nil, "volume", "inspect", "--format", "{{json .Labels}}", row.Name)
		if err != nil {
			return nil, err
		}
		l := map[string]string{}
		if t := strings.TrimSpace(string(raw)); t != "" && t != "null" {
			if err := json.Unmarshal([]byte(t), &l); err != nil {
				return nil, err
			}
		}
		vols = append(vols, Volume{Name: row.Name, Labels: l})
	}
	return vols, nil
}

// VolumeRemove removes volumes by name.
func (c CLI) VolumeRemove(ctx context.Context, names ...string) error {
	if len(names) == 0 {
		return nil
	}
	_, err := c.run(ctx, nil, append([]string{"volume", "rm", "-f"}, names...)...)
	return err
}

// CopyVolume makes to an exact copy of from, file modes and owners kept,
// with a throwaway helper container. With labels, to is created afresh
// with them (a snapshot); without, to must exist and is emptied first (a
// restore). Nothing may be using either volume.
func (c CLI) CopyVolume(ctx context.Context, helperImage, from, to string, labels map[string]string) error {
	return c.CopyVolumeIn(ctx, "", helperImage, from, to, labels)
}

// CopyVolumeIn is CopyVolume with the helper under runtime ("" is Docker's
// default): an org's data copied by docker-gvisor is read under runsc.
func (c CLI) CopyVolumeIn(ctx context.Context, runtime, helperImage, from, to string, labels map[string]string) error {
	return c.CopyVolumeBound(ctx, runtime, helperImage, from, to, labels, "")
}

// ExecSpec is one command run inside a running container (docker exec).
type ExecSpec struct {
	Container string
	// Dir is the absolute directory it runs in, inside the container.
	Dir string
	// Env are KEY=VALUE pairs set for it.
	Env []string
}

// sandboxedLine runs the command under sh -c inside the container, and
// under timeout(1) there when the image has it: docker exec does not stop
// what it started when its client is killed, so the deadline is enforced in
// the sandbox too. The command and the seconds are positional parameters,
// never spliced into the script.
const sandboxedLine = `if command -v timeout >/dev/null 2>&1; then exec timeout -s KILL "$0" /bin/sh -c "$1"; fi; exec /bin/sh -c "$1"`

// ExecArgs is the docker argv that runs req inside the container. Nothing
// of req reaches a shell on the cell host: it is all argv.
func ExecArgs(e ExecSpec, req kodyexec.Request) []string {
	secs := (req.TimeoutMs + 999) / 1000
	if secs <= 0 {
		secs = 60
	}
	args := []string{"exec", "-i=false"}
	if e.Dir != "" {
		args = append(args, "-w", e.Dir)
	}
	if len(req.Secrets) > 0 && len(e.Env) > 0 {
		args = append(args, "--env-file", "/dev/stdin")
	} else {
		for _, kv := range e.Env {
			args = append(args, "-e", kv)
		}
	}
	return append(args, e.Container, "/bin/sh", "-c", sandboxedLine, strconv.FormatInt(secs, 10), req.ShellLine())
}

// Exec runs req inside the container through the docker binary on PATH,
// with the minimal docker environment: the command under req's timeout in
// the sandbox, the client under host's (a little longer), both with
// kody-exec's output caps and secret masking (kodyexec.RunArgv).
func (c CLI) Exec(ctx context.Context, e ExecSpec, req, host kodyexec.Request) kodyexec.Result {
	if c.ExecRun != nil {
		return c.ExecRun(ctx, ExecArgs(e, req), host)
	}
	bin := c.Bin
	if bin == "" {
		bin = "docker"
	}
	var input []byte
	if len(req.Secrets) > 0 && len(e.Env) > 0 {
		for _, kv := range e.Env {
			if strings.ContainsAny(kv, "\r\n\x00") {
				return kodyexec.Result{ExitCode: 125, Stderr: "invalid credential environment"}
			}
		}
		input = []byte(strings.Join(e.Env, "\n") + "\n")
		defer clear(input)
	}
	return kodyexec.RunArgvInput(ctx, host, MinimalEnv(), input, append([]string{bin}, ExecArgs(e, req)...)...)
}
