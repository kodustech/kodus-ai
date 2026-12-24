package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func opts(dir string) Options {
	return Options{
		ProjectDir: dir, Project: "kodus-claim-1-workload", Runtime: "runsc", Network: "kodus-claim-1", MemLimit: "4g", CPUs: "2",
		Labels: map[string]string{"kodus.claim": "claim-1", "kodus.hard-expires": "2026-10-29T13:00:00Z"},
	}
}

const good = `
x-common: &common
  restart: unless-stopped
services:
  api:
    <<: *common
    image: registry.example/api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    ports: ["3000:3000"]
    command: ["sh", "-c", "echo $$HOME"]
    environment:
      DATABASE_URL: postgres://app@db/app
    volumes:
      - ./src:/app/src
      - data:/var/data
      - type: tmpfs
        target: /tmp
    depends_on: [db]
    mem_limit: 1g
    labels:
      team: web
  db:
    image: postgres:16
    volumes:
      - pg:/var/lib/postgresql/data
volumes:
  data: {}
  pg: {}
`

func checkout(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestApplyGoodCompose(t *testing.T) {
	dir := checkout(t)
	out, err := Apply([]byte(good), opts(dir))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	_ = yaml.Unmarshal(out, &doc)
	for name, s := range doc["services"].(map[string]any) {
		svc := s.(map[string]any)
		if svc["runtime"] != "runsc" || svc["pids_limit"] != 2048 || svc["mem_limit"] != map[string]string{"api": "1024m", "db": "4g"}[name] || svc["cpus"] != "2" {
			t.Fatalf("%s: %v", name, svc)
		}
		if so := svc["security_opt"].([]any); len(so) != 1 || so[0] != "no-new-privileges:true" {
			t.Fatalf("%s: security_opt %v", name, so)
		}
		if svc["labels"].(map[string]any)["kodus.claim"] != "claim-1" {
			t.Fatalf("%s: no cell label", name)
		}
		if _, ok := svc["ports"]; ok {
			t.Fatalf("%s: a port is still published on the host", name)
		}
	}
	api := doc["services"].(map[string]any)["api"].(map[string]any)
	bind := api["volumes"].([]any)[0].(map[string]any)
	realDir, _ := filepath.EvalSymlinks(filepath.Join(dir, "src"))
	if bind["type"] != "bind" || bind["read_only"] != true || bind["source"] != realDir {
		t.Fatalf("bind not read-only and resolved: %v", bind)
	}
	if _, ok := doc["x-common"]; ok {
		t.Fatal("extension kept")
	}
	if n := doc["networks"].(map[string]any)[ClaimNetworkKey].(map[string]any); n["name"] != "kodus-claim-1" {
		t.Fatal("claim network not set")
	}
}

func refused(t *testing.T, compose, dir string) {
	t.Helper()
	_, err := Apply([]byte(compose), opts(dir))
	var re *RefusedError
	if !errors.As(err, &re) {
		t.Fatalf("accepted:\n%s\nerr %v", compose, err)
	}
}

// S-10: every denied option is refused before any container starts.
func TestS10RefusesHostAccess(t *testing.T) {
	dir := checkout(t)
	outside := t.TempDir()
	_ = os.Symlink(outside, filepath.Join(dir, "escape"))
	_ = os.Symlink("/etc/passwd", filepath.Join(dir, "env.link"))
	cases := map[string]string{
		"privileged":        "privileged: true",
		"cap_add":           "cap_add: [SYS_ADMIN]",
		"devices":           "devices: [\"/dev/kvm:/dev/kvm\"]",
		"host network":      "network_mode: host",
		"other container":   "network_mode: \"container:x\"",
		"host pid":          "pid: host",
		"host ipc":          "ipc: host",
		"userns host":       "userns_mode: host",
		"runtime":           "runtime: runc",
		"security_opt":      "security_opt: [\"seccomp:unconfined\"]",
		"sysctls":           "sysctls: {net.ipv4.ip_forward: 1}",
		"dns bypass":        "dns: [8.8.8.8]",
		"extra hosts":       "extra_hosts: [\"app.kody.internal:1.2.3.4\"]",
		"cgroup parent":     "cgroup_parent: /",
		"unknown key":       "credential_spec: {file: x}",
		"extends":           "extends: {file: ../x.yml, service: a}",
		"bind root":         "volumes: [\"/:/host\"]",
		"bind etc":          "volumes: [\"/etc:/etc:ro\"]",
		"docker socket":     "volumes: [\"/var/run/docker.sock:/var/run/docker.sock\"]",
		"bind dotdot":       "volumes: [\"../..:/up\"]",
		"bind home":         "volumes: [\"~/.ssh:/root/.ssh\"]",
		"bind variable":     "volumes: [\"${HOME}:/h\"]",
		"bind via symlink":  "volumes: [\"./escape:/x\"]",
		"bind under link":   "volumes: [\"./escape/sub:/x\"]",
		"long bind outside": "volumes: [{type: bind, source: /var/lib, target: /x}]",
		"npipe":             "volumes: [{type: npipe, source: x, target: /x}]",
		"env_file outside":  "env_file: /etc/environment",
		"env_file symlink":  "env_file: ./env.link",
		"deploy placement":  "deploy: {placement: {constraints: [x]}}",
		"logging out":       "logging: {driver: syslog}",
		// B1: the PR's Dockerfile would run in the host's BuildKit, outside
		// gVisor and the claim network, whatever the build says.
		"build":               "build: .",
		"build map":           "build: {context: .}",
		"build string remote": "build: https://evil.example/repo.git",
		"build cache_from":    "build: {context: ., cache_from: [\"type=local,src=/var/lib\"]}",
		"pull_policy build":   "pull_policy: build",
		// B2: compose interpolates from its own environment.
		"user interpolation":    "user: \"${UID}\"",
		"label interpolation":   "labels: {x: \"${AWS_SECRET_ACCESS_KEY}\"}",
		"logging interpolation": "logging: {driver: \"${D}\"}",
		// B3: a path that does not exist yet could be a symlink a container
		// plants before a dependent service mounts it.
		"bind not yet there":  "volumes: [\"./data/link:/host\"]",
		"long bind not there": "volumes: [{type: bind, source: ./later, target: /x}]",
		"bind relabel":        "volumes: [\"./src:/x:z\"]",
		"bind propagation":    "volumes: [{type: bind, source: ./src, target: /x, bind: {propagation: rshared}}]",
		"foreign volume":      "volumes: [\"someone_elses_data:/data\"]",
		"gpu reservation":     "deploy: {resources: {reservations: {devices: [{driver: nvidia, count: all, capabilities: [gpu]}]}}}",
		"forged cell label":   "labels: {kodus.claim: victim}",
		"forged label list":   "labels: [\"kodus.hard-expires=2099-01-01T00:00:00Z\"]",
		"logging option":      "logging: {driver: json-file, options: {labels-regex: x, tag: \"{{.ID}}\"}}",
	}
	for name, line := range cases {
		t.Run(name, func(t *testing.T) {
			refused(t, "services:\n  app:\n    image: alpine\n    "+line+"\n", dir)
		})
	}
	tops := map[string]string{
		"external volume":          "volumes:\n  v: {external: true}\n",
		"external volume quoted":   "volumes:\n  v: {external: \"true\"}\n",
		"external volume variable": "volumes:\n  v: {external: \"${E}\"}\n",
		"named volume":             "volumes:\n  v: {name: kodus-other-claim-workload_pg}\n",
		"volume driver opt":        "volumes:\n  v: {driver_opts: {type: none, o: bind, device: /}}\n",
		"volume label forged":      "volumes:\n  v: {labels: {kodus.cell: other}}\n",
		"external network":         "networks:\n  n: {external: true}\n",
		"named network":            "networks:\n  n: {name: kodus-other-claim}\n",
		"host driver":              "networks:\n  n: {driver: host}\n",
		"top secrets":              "secrets:\n  s: {file: /etc/shadow}\n",
		"include":                  "include: [../other.yml]\n",
		"reset tag":                "x-a: !reset null\n",
	}
	for name, top := range tops {
		t.Run(name, func(t *testing.T) {
			refused(t, "services:\n  app:\n    image: alpine\n"+top, dir)
		})
	}
	refused(t, "services:\n  app:\n    image: \"evil.example/${KODUS_HUB_TOKEN}\"\n", dir)
	// !override on a service key is refused too.
	refused(t, "services:\n  app:\n    image: alpine\n    environment: !override {A: b}\n", dir)
}

// compose interpolates a single '$' in environment, command, entrypoint and
// healthcheck from its own environment: $DOCKER_HOST there used to hand the
// container the cell's daemon address. A name that environment holds is
// refused; one it does not resolves to its default, as compose says.
func TestShellKeysRefuseTheCellsEnvironment(t *testing.T) {
	dir := checkout(t)
	o := opts(dir)
	o.HostEnv = []string{"DOCKER_HOST", "OPERATOR_TOKEN"}
	for name, line := range map[string]string{
		"environment":     `environment: {URL: "${DOCKER_HOST}"}`,
		"environment key": `environment: ["A_${OPERATOR_TOKEN}=1"]`,
		"command":         `command: echo $PATH`,
		"entrypoint":      `entrypoint: ["sh", "-c", "cat $HOME/x"]`,
		"healthcheck":     `healthcheck: {test: ["CMD-SHELL", "curl ${XDG_RUNTIME_DIR}"]}`,
		"nested default":  `environment: {A: "${UNSET:-${OPERATOR_TOKEN}}"}`,
		"after escape":    `command: echo $$$PATH`,
		"compose's own":   `environment: {P: "${COMPOSE_PROJECT_NAME}"}`,
	} {
		t.Run(name, func(t *testing.T) {
			var re *RefusedError
			if _, err := Apply([]byte("services:\n  app:\n    image: alpine\n    "+line+"\n"), o); !errors.As(err, &re) {
				t.Fatalf("taken: %v", err)
			}
		})
	}
	ok := "services:\n  app:\n    image: alpine\n    environment: {PORT: \"${PORT:-3000}\", H: \"$${HOME}\"}\n    command: sh -c 'echo $$PATH'\n"
	if _, err := Apply([]byte(ok), o); err != nil {
		t.Fatalf("a default and the container's own variables: %v", err)
	}
}

// A name with no value in environment (a bare list entry, a null in a
// mapping) is filled by compose from its own environment: `- DOCKER_HOST`
// used to hand the container the cell's daemon address, since only a '$' in
// a string was looked for. A name that environment holds is refused; any
// other stays unset in the container, as compose says.
func TestEnvironmentRefusesANameComposeWouldFillFromTheCell(t *testing.T) {
	dir := checkout(t)
	o := opts(dir)
	o.HostEnv = []string{"DOCKER_HOST", "OPERATOR_TOKEN"}
	for name, line := range map[string]string{
		"bare list entry":    `environment: [DOCKER_HOST]`,
		"null in a mapping":  `environment: {HOME: }`,
		"tilde in a mapping": `environment: {PATH: ~}`,
		"the operator's":     `environment: ["A=1", OPERATOR_TOKEN]`,
		"compose's own":      `environment: [COMPOSE_PROJECT_NAME]`,
		"the runtime dir":    `environment: {XDG_RUNTIME_DIR: null}`,
	} {
		t.Run(name, func(t *testing.T) {
			var re *RefusedError
			if _, err := Apply([]byte("services:\n  app:\n    image: alpine\n    "+line+"\n"), o); !errors.As(err, &re) {
				t.Fatalf("taken: %v", err)
			}
		})
	}
	ok := "services:\n  app:\n    image: alpine\n    environment: [NODE_ENV, \"HOME=/srv\", \"PATH=\"]\n"
	if _, err := Apply([]byte(ok), o); err != nil {
		t.Fatalf("a name the cell's environment does not hold, and names with a value: %v", err)
	}
	ok = "services:\n  app:\n    image: alpine\n    environment: {CI: , HOME: /srv, DOCKER_HOST: \"\"}\n"
	if _, err := Apply([]byte(ok), o); err != nil {
		t.Fatalf("a mapping with values: %v", err)
	}
}

// An env_file's content is read by compose like the compose file's: a line
// that is a name alone, or a $NAME in a value, takes the value of compose's
// own environment. The file used to be checked by its path only, so
// `P=${DOCKER_HOST}` in it reached the container with the cell's value.
func TestEnvFileRefusesWhatComposeWouldFillFromTheCell(t *testing.T) {
	for name, content := range map[string]string{
		"interpolated":       "A=1\nURL=tcp://${DOCKER_HOST}/x\n",
		"plain dollar":       "P=/app/bin:$PATH\n",
		"nested default":     "A=${UNSET:-${OPERATOR_TOKEN}}\n",
		"a name alone":       "A=1\nHOME\n",
		"last line, no end":  "A=1\nDOCKER_CONFIG",
		"exported":           "export XDG_RUNTIME_DIR\n",
		"blanks around":      "  OPERATOR_TOKEN  \r\n",
		"yaml style value":   "URL: ${HOME}/x\n",
		"after a byte order": "\uFEFFHOME\n",
		"in a value's line":  "A=\"first\n${DOCKER_HOST}\"\n",
		"after an escape":    "A=$$$PATH\n",
	} {
		t.Run(name, func(t *testing.T) {
			dir := checkout(t)
			if err := os.WriteFile(filepath.Join(dir, "app.env"), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			o := opts(dir)
			o.HostEnv = []string{"DOCKER_HOST", "OPERATOR_TOKEN"}
			for _, line := range []string{"env_file: ./app.env", "env_file: [./app.env]", "env_file: [{path: ./app.env}]"} {
				var re *RefusedError
				if _, err := Apply([]byte("services:\n  app:\n    image: alpine\n    "+line+"\n"), o); !errors.As(err, &re) {
					t.Fatalf("%s taken: %v", line, err)
				}
			}
		})
	}
	dir := checkout(t)
	ok := "# HOME is the container's\nNODE_ENV\nexport PORT=3000\nURL=http://${APP_HOST:-app}:$PORT\nHOME=/srv\nexported=1\nP=$$PATH\n\n"
	if err := os.WriteFile(filepath.Join(dir, "app.env"), []byte(ok), 0o600); err != nil {
		t.Fatal(err)
	}
	o := opts(dir)
	o.HostEnv = []string{"DOCKER_HOST", "OPERATOR_TOKEN"}
	if _, err := Apply([]byte("services:\n  app:\n    image: alpine\n    env_file: ./app.env\n"), o); err != nil {
		t.Fatalf("an env file of its own values: %v", err)
	}
	// A file too large to check is refused, not passed unread.
	if err := os.WriteFile(filepath.Join(dir, "big.env"), []byte("A="+strings.Repeat("x", 1<<20)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var re *RefusedError
	if _, err := Apply([]byte("services:\n  app:\n    image: alpine\n    env_file: ./big.env\n"), o); !errors.As(err, &re) {
		t.Fatalf("an env file over the bound was taken: %v", err)
	}
}

// Every service drops ALL and gets back only ServiceCaps, less what its own
// cap_drop dropped; it used to keep Docker's whole default set.
func TestServicesGetOnlyTheServiceCaps(t *testing.T) {
	dir := checkout(t)
	out, err := Apply([]byte("services:\n  a:\n    image: x\n  b:\n    image: x\n    cap_drop: [cap_chown, SETUID]\n  c:\n    image: x\n    cap_drop: [all]\n"), opts(dir))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Services map[string]struct {
			CapDrop []string `yaml:"cap_drop"`
			CapAdd  []string `yaml:"cap_add"`
		}
	}
	if err := yaml.Unmarshal(out, &doc); err != nil {
		t.Fatal(err)
	}
	a, b, c := doc.Services["a"], doc.Services["b"], doc.Services["c"]
	if len(a.CapDrop) != 1 || a.CapDrop[0] != "ALL" || strings.Join(a.CapAdd, ",") != strings.Join(ServiceCaps, ",") {
		t.Fatalf("a: %+v", a)
	}
	if slices.Contains(b.CapAdd, "CHOWN") || slices.Contains(b.CapAdd, "SETUID") || len(b.CapAdd) != len(ServiceCaps)-2 {
		t.Fatalf("b kept what it dropped: %+v", b)
	}
	if len(c.CapAdd) != 0 {
		t.Fatalf("c dropped all and got %v", c.CapAdd)
	}
	if slices.Contains(ServiceCaps, "NET_RAW") || slices.Contains(ServiceCaps, "SYS_ADMIN") {
		t.Fatal("ServiceCaps grew")
	}
	refused(t, "services:\n  app:\n    image: alpine\n    cap_drop: [{x: 1}]\n", dir)
}

// Builds used to read the file with its own YAML reader, skipping the tag
// check Apply makes: it now refuses what Apply refuses, before any build.
func TestBuildsRefusesTheTagsApplyRefuses(t *testing.T) {
	dir := checkout(t)
	if err := os.WriteFile(filepath.Join(dir, "Dockerfile"), []byte("FROM scratch\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var re *RefusedError
	if _, err := Builds([]byte("services:\n  app:\n    build: !override {context: .}\n"), opts(dir)); !errors.As(err, &re) {
		t.Fatalf("a custom tag in a build section: %v", err)
	}
	if b, err := Builds([]byte("services:\n  app:\n    build: .\n"), opts(dir)); err != nil || len(b) != 1 {
		t.Fatalf("a plain build: %v %v", b, err)
	}
}

// Escaped dollars and shell variables meant for the container stay.
func TestInterpolationAllowedOnlyWhereTheContainerReadsIt(t *testing.T) {
	dir := checkout(t)
	compose := "services:\n  app:\n    image: alpine\n    command: sh -c 'echo $$PATH'\n    environment: [\"GREETING=$${HOME}\"]\n    healthcheck: {test: [\"CMD-SHELL\", \"curl localhost:$$PORT\"]}\n"
	if _, err := Apply([]byte(compose), opts(dir)); err != nil {
		t.Fatal(err)
	}
}

func TestRefusalListsEverything(t *testing.T) {
	_, err := Apply([]byte("services:\n  a:\n    image: x\n    privileged: true\n    pid: host\n"), opts(t.TempDir()))
	var re *RefusedError
	if !errors.As(err, &re) || len(re.Violations) != 2 || !strings.Contains(err.Error(), "privileged") {
		t.Fatalf("%v", err)
	}
}

func canonical(binds string) string {
	// As compose prints them: mem_limit in bytes, cpus a number.
	return `{"name":"kodus-claim-1-workload","services":{"api":{"image":"x","pull_policy":"never","runtime":"runsc","security_opt":["no-new-privileges:true"],
"cap_drop":["ALL"],"cap_add":["CHOWN","SETUID","SETGID"],"pids_limit":2048,"mem_limit":"4294967296","cpus":2,
"logging":{"driver":"local","options":{"max-size":"10m","max-file":"3"}},
"labels":{"kodus.claim":"claim-1","kodus.hard-expires":"2026-10-29T13:00:00Z"},"networks":{"kodus-claim":null},"volumes":[` + binds + `]}},
"networks":{"kodus-claim":{"name":"kodus-claim-1","external":true}},"volumes":{"data":{"name":"kodus-claim-1-workload_data"}}}`
}

// The second reader: what compose will run is checked again.
func TestVerifyCanonical(t *testing.T) {
	dir := checkout(t)
	src, _ := filepath.EvalSymlinks(filepath.Join(dir, "src"))
	ok := canonical(`{"type":"bind","source":"` + src + `","target":"/app","read_only":true},{"type":"volume","source":"data","target":"/d"}`)
	if err := VerifyCanonical([]byte(ok), opts(dir)); err != nil {
		t.Fatal(err)
	}
	bad := map[string]string{
		"runc":           strings.Replace(ok, `"runtime":"runsc"`, `"runtime":"runc"`, 1),
		"writable bind":  strings.Replace(ok, `"read_only":true`, `"read_only":false`, 1),
		"bind outside":   strings.Replace(ok, src, "/etc", 1),
		"foreign volume": strings.Replace(ok, `"kodus-claim-1-workload_data"`, `"victim_data"`, 1),
		"privileged":     strings.Replace(ok, `"image":"x"`, `"image":"x","privileged":true`, 1),
		"ports":          strings.Replace(ok, `"image":"x"`, `"image":"x","ports":[{"target":22,"published":"2222"}]`, 1),
		"build":          strings.Replace(ok, `"image":"x"`, `"image":"x","build":{"context":"."}`, 1),
		"extra network":  strings.Replace(ok, `"kodus-claim":null`, `"kodus-claim":null,"default":null`, 1),
		"no label":       strings.Replace(ok, `"kodus.claim":"claim-1",`, ``, 1),
		// The limits Apply forces used to go unchecked here: whatever
		// compose made of them ran.
		"no pids limit":     strings.Replace(ok, `"pids_limit":2048,`, ``, 1),
		"higher pids limit": strings.Replace(ok, `"pids_limit":2048`, `"pids_limit":-1`, 1),
		"no mem limit":      strings.Replace(ok, `"mem_limit":"4294967296",`, ``, 1),
		"more memory":       strings.Replace(ok, `"mem_limit":"4294967296"`, `"mem_limit":"536870912000"`, 1),
		"no cpus":           strings.Replace(ok, `"cpus":2,`, ``, 1),
		"more cpus":         strings.Replace(ok, `"cpus":2`, `"cpus":64`, 1),
		"deploy limits":     strings.Replace(ok, `"image":"x"`, `"image":"x","deploy":{"resources":{"limits":{"memory":"536870912000"}}}`, 1),
		"caps kept":         strings.Replace(ok, `"cap_drop":["ALL"],`, ``, 1),
		"cap added":         strings.Replace(ok, `"CHOWN","SETUID"`, `"CHOWN","SYS_ADMIN"`, 1),
	}
	for name, cfg := range bad {
		var re *RefusedError
		if err := VerifyCanonical([]byte(cfg), opts(dir)); !errors.As(err, &re) {
			t.Errorf("%s accepted: %v", name, err)
		}
	}
}

// The cell mounts its data volume where the image kept an anonymous one,
// and declares it as the project's; never over a mount of the file or a
// volume the file declares.
func TestDataVolumesMountTheCellsProjectVolume(t *testing.T) {
	dir := checkout(t)
	o := opts(dir)
	o.DataVolumes = map[string]map[string]string{"api": {"/var/lib/data": "kodus-golden-ab"}}
	out, err := Apply([]byte(good), o)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Services map[string]struct {
			Volumes []any `yaml:"volumes"`
		} `yaml:"services"`
		Volumes map[string]any `yaml:"volumes"`
	}
	if err := yaml.Unmarshal(out, &doc); err != nil {
		t.Fatal(err)
	}
	if _, ok := doc.Volumes["kodus-golden-ab"]; !ok {
		t.Fatalf("not declared: %v", doc.Volumes)
	}
	found := false
	for _, v := range doc.Services["api"].Volumes {
		if m, ok := v.(map[string]any); ok && m["type"] == "volume" && m["source"] == "kodus-golden-ab" && m["target"] == "/var/lib/data" {
			found = true
		}
	}
	if !found {
		t.Fatalf("not mounted: %v", doc.Services["api"].Volumes)
	}
	for name, dv := range map[string]map[string]map[string]string{
		"over a mount":      {"db": {"/var/lib/postgresql/data": "kodus-golden-ab"}},
		"a declared volume": {"api": {"/var/lib/data": "pg"}},
		"no such service":   {"nope": {"/x": "kodus-golden-ab"}},
	} {
		o.DataVolumes = dv
		if _, err := Apply([]byte(good), o); err == nil {
			t.Errorf("%s: applied", name)
		}
	}
}

// The threat: VerifyCanonical, the second reader of what compose will run, refused only the keys it knew to be
// dangerous; a key compose (or a newer compose) understands and Apply would refuse ran unchecked if it reached the
// canonical config: use_api_socket (the host's Docker socket), post_start/pre_stop hooks, gpus, a top-level models
// section, an unknown mount option. It now takes only the keys it knows, as Apply does.
func TestVerifyCanonicalRefusesAnyKeyItDoesNotKnow(t *testing.T) {
	dir := checkout(t)
	src, _ := filepath.EvalSymlinks(filepath.Join(dir, "src"))
	ok := canonical(`{"type":"bind","source":"` + src + `","target":"/app","read_only":true},{"type":"volume","source":"data","target":"/d","volume":{"subpath":"s"}}`)
	if err := VerifyCanonical([]byte(ok), opts(dir)); err != nil {
		t.Fatal(err)
	}
	for name, cfg := range map[string]string{
		"use_api_socket":   strings.Replace(ok, `"image":"x"`, `"image":"x","use_api_socket":true`, 1),
		"post_start":       strings.Replace(ok, `"image":"x"`, `"image":"x","post_start":[{"command":["sh"]}]`, 1),
		"pre_stop":         strings.Replace(ok, `"image":"x"`, `"image":"x","pre_stop":[{"command":["sh"]}]`, 1),
		"gpus":             strings.Replace(ok, `"image":"x"`, `"image":"x","gpus":"all"`, 1),
		"models":           strings.Replace(ok, `"image":"x"`, `"image":"x","models":{"m":null}`, 1),
		"top-level models": strings.Replace(ok, `{"name":"kodus-claim-1-workload",`, `{"name":"kodus-claim-1-workload","models":{"m":{"model":"ai/x"}},`, 1),
		"top-level config": strings.Replace(ok, `{"name":"kodus-claim-1-workload",`, `{"name":"kodus-claim-1-workload","configs":{"c":{"file":"/etc/shadow"}},`, 1),
		"mount option":     strings.Replace(ok, `"target":"/app","read_only":true`, `"target":"/app","read_only":true,"image":{"subpath":"x"}`, 1),
		"volume option":    strings.Replace(ok, `"volume":{"subpath":"s"}`, `"volume":{"subpath":"s","labels":{"a":"b"}}`, 1),
	} {
		var re *RefusedError
		if err := VerifyCanonical([]byte(cfg), opts(dir)); !errors.As(err, &re) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
