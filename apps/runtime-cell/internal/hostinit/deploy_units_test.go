package hostinit

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// The docker-gvisor cell units kodus-installer vendors from this repository
// (deploy/docker-gvisor, sync-from-kodus-ai.sh) and renders on each host
// (cell-host.sh render_unit). These tests read them as shipped.
const deployDir = "../../deploy/docker-gvisor"

// placeholders is the substitution contract with the installer: every @NAME@
// a unit may hold, and a value it renders as.
var placeholders = map[string]string{
	"@DOCKER@":     "/usr/bin/docker",
	"@WORKDIR@":    "/var/lib/kodus-cell",
	"@MEMORY_MAX@": "4G",
	"@CPU_QUOTA@":  "200%",
	"@TASKS_MAX@":  "8192",
}

var placeholder = regexp.MustCompile(`@[A-Z][A-Z_]*@`)

// rendered copies the units into a directory as the installer writes them.
func rendered(t *testing.T) string {
	t.Helper()
	entries, err := os.ReadDir(deployDir)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	for _, e := range entries {
		b, err := os.ReadFile(filepath.Join(deployDir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		s := string(b)
		for k, v := range placeholders {
			s = strings.ReplaceAll(s, k, v)
		}
		if left := placeholder.FindAllString(s, -1); len(left) > 0 {
			t.Errorf("%s holds placeholders outside the installer's contract: %v", e.Name(), left)
		}
		writeFile(t, filepath.Join(dir, e.Name()), s)
	}
	return dir
}

// directives reads a unit's Key=value lines of one section, continuation
// lines joined, comments skipped.
func directives(t *testing.T, name, section string) map[string][]string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(deployDir, name))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]string{}
	cur := ""
	for _, line := range strings.Split(strings.ReplaceAll(string(b), "\\\n", " "), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' {
			continue
		}
		if line[0] == '[' {
			cur = strings.Trim(line, "[]")
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok && cur == section {
			out[k] = append(out[k], v)
		}
	}
	return out
}

// Every placeholder a unit uses is one the installer knows and is named in
// the unit's own header, so the contract reads from the file.
func TestTheCellUnitsDeclareEveryPlaceholderTheyUse(t *testing.T) {
	entries, err := os.ReadDir(deployDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		b, err := os.ReadFile(filepath.Join(deployDir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		var header, body strings.Builder
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "#") {
				header.WriteString(line + "\n")
			} else {
				body.WriteString(line + "\n")
			}
		}
		for _, p := range placeholder.FindAllString(body.String(), -1) {
			if _, known := placeholders[p]; !known {
				t.Errorf("%s uses %s, which the installer does not substitute", e.Name(), p)
			}
			if !strings.Contains(header.String(), p) {
				t.Errorf("%s uses %s without naming it in its header", e.Name(), p)
			}
		}
	}
	// The work root is a placeholder, never the default written out.
	for _, name := range []string{"kodus-cell-egress.service", "kodus-cell-injector.service", "kodus-cell.service"} {
		for k, vs := range directives(t, name, "Service") {
			for _, v := range vs {
				if strings.Contains(v, "/var/lib/kodus-cell") {
					t.Errorf("%s %s= names /var/lib/kodus-cell instead of @WORKDIR@", name, k)
				}
			}
		}
	}
}

// The fleet's hosts run these units through hostinit (no systemd): every one
// must load there, or a fleet base fails verify.
func TestTheFleetsHostinitLoadsTheCellUnits(t *testing.T) {
	ok, err := VerifyUnits(rendered(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"kodus-cell.service", "kodus-cell-egress.service", "kodus-cell-injector.service", "kodus-cell.target"} {
		if !slices.Contains(ok, want) {
			t.Errorf("%s did not load: %v", want, ok)
		}
	}
}

// containerArgs is the argv of the unit's docker create.
func containerArgs(t *testing.T, dir, name string) []string {
	t.Helper()
	u, err := LoadUnit(dir, name)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOLDER_IMAGE": "holder@sha256:abc", "CELL_ID": "cell-1", "INJECTOR_ENFORCER_IP": "10.214.0.3", "EGRESS_ENFORCER_IP": "10.214.0.2", "UPSTREAM_DNS": "1.1.1.1:53", "MIRROR_CACHE_GB": "20", "ENFORCERS_SUBNET": "10.214.0.0/24"}
	for _, line := range u.ExecStartPre {
		c, err := ParseExec(line, env)
		if err != nil {
			t.Fatal(err)
		}
		if len(c.Argv) > 1 && c.Argv[1] == "create" {
			return c.Argv
		}
	}
	t.Fatalf("%s has no docker create", name)
	return nil
}

// flagValues is every value of a docker flag in argv (--flag v and --flag=v).
func flagValues(argv []string, flag string) []string {
	var out []string
	for i, a := range argv {
		if a == flag && i+1 < len(argv) {
			out = append(out, argv[i+1])
		} else if v, ok := strings.CutPrefix(a, flag+"="); ok {
			out = append(out, v)
		}
	}
	return out
}

// Threat: the egress (every claim's neighbour on every claim network) and
// the injector (which holds org secrets) ran as root with Docker's default
// capabilities, a writable root, no task or memory bound and the json-file
// log driver with no cap: one compromised or runaway process could fill the
// host's memory, process table or disk, or use its capabilities on the
// shared host. Their containers now run unprivileged and bounded.
func TestTheEgressAndInjectorContainersRunUnprivilegedAndBounded(t *testing.T) {
	dir := rendered(t)
	for _, name := range []string{"kodus-cell-egress.service", "kodus-cell-injector.service"} {
		argv := containerArgs(t, dir, name)
		has := func(flag, want string) {
			if !slices.Contains(flagValues(argv, flag), want) {
				t.Errorf("%s: docker create has no %s %s: %v", name, flag, want, argv)
			}
		}
		has("--cap-drop", "ALL")
		if add := flagValues(argv, "--cap-add"); len(add) > 0 {
			t.Errorf("%s adds capabilities %v", name, add)
		}
		if slices.Contains(argv, "--privileged") {
			t.Errorf("%s is privileged", name)
		}
		has("--security-opt", "no-new-privileges")
		if !slices.Contains(argv, "--read-only") {
			t.Errorf("%s: root filesystem not read-only", name)
		}
		if tmp := flagValues(argv, "--tmpfs"); len(tmp) != 1 || !strings.HasPrefix(tmp[0], "/tmp:") {
			t.Errorf("%s: --tmpfs %v, want one bounded /tmp", name, tmp)
		}
		users := flagValues(argv, "--user")
		if len(users) != 1 {
			t.Fatalf("%s: --user %v", name, users)
		}
		uid, _, _ := strings.Cut(users[0], ":")
		if n, err := strconv.Atoi(uid); err != nil || n == 0 {
			t.Errorf("%s runs as %q, want a non-root uid", name, users[0])
		}
		for _, flag := range []string{"--pids-limit", "--memory"} {
			v := flagValues(argv, flag)
			if len(v) != 1 || v[0] == "0" || v[0] == "-1" {
				t.Errorf("%s: %s %v, want one bound", name, flag, v)
			}
		}
		has("--memory-swap", flagValues(argv, "--memory")[0])
		has("--log-driver", "local")
		has("--log-opt", "max-size=10m")
		// Its files are its uid's before it starts: the unit chowns them.
		u, _ := LoadUnit(dir, name)
		if !slices.ContainsFunc(u.ExecStartPre, func(l string) bool { return strings.HasPrefix(l, "/bin/chown -R "+uid+":") }) {
			t.Errorf("%s does not give its files to uid %s before it starts", name, uid)
		}
	}
	// Only the egress binds ports under 1024 (443, 80, 53), through the
	// namespace's sysctl, never a capability.
	has := flagValues(containerArgs(t, dir, "kodus-cell-egress.service"), "--sysctl")
	if !slices.Contains(has, "net.ipv4.ip_unprivileged_port_start=0") {
		t.Errorf("the egress binds :53, :80, :443 as a non-root uid without ip_unprivileged_port_start=0: %v", has)
	}
	// The mirror cache stays writable to it.
	if !slices.Contains(flagValues(containerArgs(t, dir, "kodus-cell-egress.service"), "-v"), "/var/lib/kodus-cell/mirror-cache:/var/cache/kodus-mirror") {
		t.Error("the egress lost its writable mirror cache")
	}
}

// Threat: the cell agent's unit had no systemd hardening and no bound on a
// shared host. It now runs in kodus-cell.slice, whose memory, CPU and tasks
// the installer sets, with the hardening that keeps it in the host's mount
// namespace (its overlay views and coverage tmpfs must reach dockerd).
func TestTheCellUnitsAreHardenedAndBoundedBySlice(t *testing.T) {
	for _, name := range []string{"kodus-cell.service", "kodus-cell-egress.service", "kodus-cell-injector.service"} {
		svc := directives(t, name, "Service")
		for k, want := range map[string]string{
			"Slice": "kodus-cell.slice", "NoNewPrivileges": "yes", "RestrictRealtime": "yes",
			"LockPersonality": "yes", "SystemCallArchitectures": "native",
		} {
			if got := svc[k]; len(got) != 1 || got[0] != want {
				t.Errorf("%s: %s=%v, want %s", name, k, got, want)
			}
		}
	}
	// A private mount namespace hides the agent's mounts from dockerd
	// (agent/coverage/tmpfs_linux.go refuses to run in one).
	svc := directives(t, "kodus-cell.service", "Service")
	for _, k := range []string{"ProtectSystem", "ProtectHome", "PrivateTmp", "PrivateDevices", "PrivateMounts", "ProtectKernelTunables", "ProtectKernelModules", "ProtectKernelLogs", "ProtectControlGroups", "ReadWritePaths", "ReadOnlyPaths", "TemporaryFileSystem", "RestrictSUIDSGID", "RestrictNamespaces", "MountFlags"} {
		if _, set := svc[k]; set {
			t.Errorf("kodus-cell.service sets %s=, which takes the agent out of the host's mount namespace or breaks what it runs", k)
		}
	}
	slice := directives(t, "kodus-cell.slice", "Slice")
	for k, want := range map[string]string{"MemoryMax": "@MEMORY_MAX@", "CPUQuota": "@CPU_QUOTA@", "TasksMax": "@TASKS_MAX@"} {
		if got := slice[k]; len(got) != 1 || got[0] != want {
			t.Errorf("kodus-cell.slice: %s=%v, want %s", k, got, want)
		}
	}
}
