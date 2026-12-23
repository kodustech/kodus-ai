package dockercli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildkitdMirrorConfig(t *testing.T) {
	conf, err := buildkitdMirrorConfig("mirror.cell.internal:8080")
	if err != nil {
		t.Fatal(err)
	}
	want := "[registry.\"docker.io\"]\n  mirrors = [\"mirror.cell.internal:8080\"]\n\n[registry.\"mirror.cell.internal:8080\"]\n  http = true\n"
	if string(conf) != want {
		t.Fatalf("config:\n%s\nwant:\n%s", conf, want)
	}
	for _, bad := range []string{"", "mirror", "http://mirror:8080", "m:8080\"]\n[x]", "a b:1"} {
		if _, err := buildkitdMirrorConfig(bad); err == nil || !strings.Contains(err.Error(), "host:port") {
			t.Errorf("%q accepted", bad)
		}
	}
}

// A persisted state is mounted at the rootless daemon's root and bounded by
// BuildKit's own GC; a bad bound never reaches the config.
func TestRunBuildMountsThePersistedState(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	out := t.TempDir()
	b := BuildRun{
		Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile",
		Tag: "t:claim", Out: out, StateDir: "/state/env-1", GCKeepStorage: "20GB",
	}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if j := strings.Join(got, " "); !strings.Contains(j, "-v /state/env-1:"+BuildkitStateRoot) || !strings.Contains(j, "--config /out/"+BuildkitdConfig) {
		t.Fatalf("args: %s", j)
	}
	conf, err := os.ReadFile(filepath.Join(out, BuildkitdConfig))
	// maxUsedSpace, the cap: gckeepstorage is BuildKit's reservedSpace, a floor
	// that leaves the state without a cap.
	if err != nil || !strings.Contains(string(conf), "[worker.oci]\n  gc = true\n  maxUsedSpace = \"20GB\"") || strings.Contains(string(conf), "gckeepstorage") {
		t.Fatalf("config %q %v", conf, err)
	}
	// A view that goes with its build is never collected.
	b.StateThrownAway = true
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if conf, err = os.ReadFile(filepath.Join(out, BuildkitdConfig)); err != nil || !strings.Contains(string(conf), "[worker.oci]\n  gc = false\n") || strings.Contains(string(conf), "maxUsedSpace") {
		t.Fatalf("a view's config %q %v", conf, err)
	}
	b.StateThrownAway = false
	b.GCKeepStorage = "20GB\"\n[x]"
	if err := c.RunBuild(context.Background(), b); err == nil {
		t.Fatal("a bad keep storage reached the config")
	}
}

// The build's progress is BuildKit's plain one, whatever buildctl would
// pick without a TTY: build.steps reads its "#N ... DONE 1.2s" lines.
func TestRunBuildAsksForPlainProgress(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	b := BuildRun{Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir()}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if j := strings.Join(got, " "); !strings.Contains(j, "buildkit build --progress plain --frontend dockerfile.v0") {
		t.Fatalf("args: %s", j)
	}
}

// The builder kept every capability Docker gives a container; it now drops
// the ones runsc already disables, and a writable-layer cap reaches docker
// only when it is a size.
func TestRunBuildDropsCapabilitiesAndCapsItsDisk(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	b := BuildRun{Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir()}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	j := strings.Join(got, " ")
	if !strings.Contains(j, "--cap-drop NET_RAW --cap-drop AUDIT_WRITE") || strings.Contains(j, "--storage-opt") || strings.Contains(j, "no-new-privileges") {
		t.Fatalf("args: %s", j)
	}
	b.DiskSize = "50G"
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if j := strings.Join(got, " "); !strings.Contains(j, "--storage-opt size=50G") {
		t.Fatalf("args: %s", j)
	}
	got = nil
	b.DiskSize = "50G --privileged"
	if err := c.RunBuild(context.Background(), b); err == nil || got != nil {
		t.Fatalf("a bad disk size reached docker: %v %v", err, got)
	}
}

func TestRunHolderCapsItsDiskOnlyWhenAsked(t *testing.T) {
	var runs []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		runs = append(runs, strings.Join(args, " "))
		if args[0] == "inspect" {
			return []byte(`[{"Id":"abc","Name":"/h","Config":{"Image":"i","Labels":{}},"NetworkSettings":{"Networks":{}}}]`), nil
		}
		return []byte("abc\n"), nil
	}}
	h := HolderSpec{Name: "h", Image: "i", Network: "n", Runtime: "runsc"}
	if _, err := c.RunHolder(context.Background(), h); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(runs[0], "--storage-opt") {
		t.Fatalf("an uncapped holder: %s", runs[0])
	}
	runs = nil
	h.DiskSize = "10G"
	if _, err := c.RunHolder(context.Background(), h); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(runs[0], "--storage-opt size=10G") {
		t.Fatalf("capped holder: %s", runs[0])
	}
	h.DiskSize = "ten"
	if _, err := c.RunHolder(context.Background(), h); err == nil {
		t.Fatal("a bad disk size was taken")
	}
}

// The cell's trust bundle reaches the builder read-only: BuildKit's own TLS
// reads it (SSL_CERT_FILE) and the config hands it to every RUN step
// (execCABundle, builder-image/exec-ca-bundle.patch), in the one [worker.oci]
// table the GC bound shares. Without it the builder gets neither.
func TestRunBuildGivesTheBuilderTheCellTrustBundle(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	out := t.TempDir()
	b := BuildRun{
		Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile",
		Tag: "t:claim", Out: out, StateDir: "/state/env-1", GCKeepStorage: "20GB", CABundle: "/cell/trust/ca-bundle.pem",
	}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	j := strings.Join(got, " ")
	if !strings.Contains(j, "-v /cell/trust/ca-bundle.pem:"+BuilderCABundle+":ro") || !strings.Contains(j, "-e SSL_CERT_FILE="+BuilderCABundle) {
		t.Fatalf("args: %s", j)
	}
	conf, err := os.ReadFile(filepath.Join(out, BuildkitdConfig))
	if err != nil || !strings.Contains(string(conf), "[worker.oci]\n  gc = true\n  maxUsedSpace = \"20GB\"\n  execCABundle = \""+BuilderCABundle+"\"\n") || strings.Count(string(conf), "[worker.oci]") != 1 {
		t.Fatalf("config %q %v", conf, err)
	}
	b.CABundle, b.StateDir = "", ""
	_ = os.Remove(filepath.Join(out, BuildkitdConfig))
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if j := strings.Join(got, " "); strings.Contains(j, BuilderCABundle) || strings.Contains(j, "SSL_CERT_FILE") {
		t.Fatalf("a build without the bundle got it: %s", j)
	}
}

// G6: each of the claim's secrets is a BuildKit secret of its own id, read by
// buildctl from a builder variable of the cell's naming (so no id replaces
// PATH or BUILDKITD_FLAGS); an id that would break buildctl's list is refused.
func TestRunBuildOffersTheClaimsSecretsByID(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	b := BuildRun{
		Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir(),
		Secrets: map[string]string{"PATH": "kodus-ph-b", "NPM_TOKEN": "kodus-ph-a"},
	}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	j := strings.Join(got, " ")
	for _, want := range []string{
		"-e KODUS_BUILD_SECRET_0=kodus-ph-a", "-e KODUS_BUILD_SECRET_1=kodus-ph-b",
		"--secret id=NPM_TOKEN,env=KODUS_BUILD_SECRET_0", "--secret id=PATH,env=KODUS_BUILD_SECRET_1",
	} {
		if !strings.Contains(j, want) {
			t.Errorf("no %q in %s", want, j)
		}
	}
	if strings.Contains(j, "-e PATH=") || strings.Contains(j, "-e NPM_TOKEN=") {
		t.Fatalf("a secret id became a builder variable: %s", j)
	}
	for _, bad := range []string{"A,env=PATH", "a=b", "", "1A"} {
		b.Secrets = map[string]string{bad: "kodus-ph-a"}
		if err := c.RunBuild(context.Background(), b); err == nil {
			t.Errorf("secret id %q accepted", bad)
		}
	}
}

// runsc runs with --oci-seccomp (the cell refuses a host without it), which
// applies Docker's default profile inside the sandbox; buildkitd needs the
// mount and unshare that profile refuses, so the builder alone asks for none
// (as it had before runsc applied profiles). It stays in gVisor with its
// capability drops, on the claim's network only.
func TestRunBuildRunsWithoutDockersSeccompProfile(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	b := BuildRun{Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir()}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(got, " "), "--security-opt seccomp=unconfined") {
		t.Fatalf("the builder gets Docker's default profile, which refuses buildkitd's mounts: %s", strings.Join(got, " "))
	}
}

// A builder outside gVisor (a template host's) also leaves Docker's default
// AppArmor profile, which refuses rootlesskit's shared mount; under runsc it
// keeps the profile Docker gives it.
func TestRunBuildUnderRuncLeavesTheAppArmorProfileOnly(t *testing.T) {
	for _, rt := range []string{"runsc", "runc"} {
		var got []string
		c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
			got = args
			return nil, nil
		}}
		b := BuildRun{Image: "buildkit", Runtime: rt, Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir()}
		if err := c.RunBuild(context.Background(), b); err != nil {
			t.Fatal(err)
		}
		j := strings.Join(got, " ")
		if has := strings.Contains(j, "--security-opt apparmor=unconfined"); has != (rt == "runc") {
			t.Fatalf("runtime %s: apparmor unconfined %v: %s", rt, has, j)
		}
		if !strings.Contains(j, "--runtime "+rt) || !strings.Contains(j, "--cap-drop NET_RAW") || strings.Contains(j, "--privileged") {
			t.Fatalf("runtime %s: %s", rt, j)
		}
	}
}

// The threat: a RUN step of a pull request's build under runc sees and can signal or ptrace buildkitd and the other
// steps (it used to: BuildKit's process sandbox was off on every runtime). Under runc every step now gets a PID
// namespace of its own (the sandbox on, /proc unmasked for it); under runsc BuildKit cannot mount /proc, so it stays
// off and nothing is unmasked.
func TestRunBuildUnderRuncSandboxesEachStepsProcesses(t *testing.T) {
	for _, rt := range []string{"runsc", "runc"} {
		for _, mirror := range []string{"", "mirror.cell.internal:5000"} {
			var got []string
			c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
				got = args
				return nil, nil
			}}
			b := BuildRun{Image: "buildkit", Runtime: rt, Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir(), RegistryMirror: mirror}
			if err := c.RunBuild(context.Background(), b); err != nil {
				t.Fatal(err)
			}
			j := strings.Join(got, " ")
			var flags string
			for i, a := range got {
				if a == "-e" && i+1 < len(got) && strings.HasPrefix(got[i+1], "BUILDKITD_FLAGS=") {
					flags = strings.TrimPrefix(got[i+1], "BUILDKITD_FLAGS=")
				}
			}
			off := strings.Contains(flags, "--oci-worker-no-process-sandbox")
			unmasked := strings.Contains(j, "--security-opt systempaths=unconfined")
			if off != (rt == "runsc") || unmasked != (rt == "runc") {
				t.Fatalf("runtime %s, mirror %q: sandbox off %v, /proc unmasked %v: %s", rt, mirror, off, unmasked, j)
			}
			if flags != strings.TrimSpace(flags) || (mirror != "" && !strings.Contains(flags, "--config /out/"+BuildkitdConfig)) {
				t.Fatalf("runtime %s, mirror %q: flags %q", rt, mirror, flags)
			}
		}
	}
}

// The goal: a build with registry cache refs imports and exports them as BuildKit registry caches, reads the registry's
// token from a read-only docker config directory (and says nothing of the token itself), and an export failure never
// fails the build; a ref that could add an attribute is refused before any container starts.
func TestRunBuildPassesTheRegistryCacheAndTheDockerConfig(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	b := BuildRun{
		Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile",
		Tag: "t:claim", Out: t.TempDir(), DockerConfig: "/cfg/1",
		RemoteCacheFrom: "store.example:5000/kodus-ci/o-a/e-b/cache:s-1", RemoteCacheTo: "store.example:5000/kodus-ci/o-a/e-b/cache:s-1",
	}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	j := strings.Join(got, " ")
	for _, want := range []string{
		"-v /cfg/1:" + BuilderDockerConfig + ":ro", "-e DOCKER_CONFIG=" + BuilderDockerConfig,
		"--import-cache type=registry,ref=store.example:5000/kodus-ci/o-a/e-b/cache:s-1 ",
		"--export-cache type=registry,ref=store.example:5000/kodus-ci/o-a/e-b/cache:s-1,mode=max,compression=zstd,force-compression=true,oci-mediatypes=true,ignore-error=true",
	} {
		if !strings.Contains(j+" ", want) {
			t.Fatalf("args lack %q:\n%s", want, j)
		}
	}
	got = nil
	b.RemoteCacheFrom, b.RemoteCacheTo = "", "store/x:t,ref=evil"
	if err := c.RunBuild(context.Background(), b); err == nil || got != nil {
		t.Fatalf("a ref with an attribute started a build: %v %v", err, got)
	}
}

// A container inherits dockerd's open-file limit, which a host may keep low:
// an agent37 host's init, dockerd and containerd run with 4096 (measured
// 2026-12-09), and buildkitd loading a large build context then fails with
// "lstat ...: too many open files". The builder asks for its own.
func TestRunBuildRaisesTheBuildersOpenFileLimit(t *testing.T) {
	for _, rt := range []string{"runsc", "runc"} {
		var got []string
		c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
			got = args
			return nil, nil
		}}
		b := BuildRun{Image: "buildkit", Runtime: rt, Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir()}
		if err := c.RunBuild(context.Background(), b); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(strings.Join(got, " "), "--ulimit nofile="+BuilderNofile+":"+BuilderNofile) {
			t.Fatalf("%s: the builder keeps dockerd's open-file limit: %s", rt, strings.Join(got, " "))
		}
	}
}

// buildctl-daemonless.sh gives buildkitd about 2 s to open its socket by
// default; one that took longer was killed before the build's first step.
func TestRunBuildWaitsForASlowBuildkitd(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return nil, nil
	}}
	b := BuildRun{Image: "buildkit", Runtime: "runsc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir()}
	if err := c.RunBuild(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if j := strings.Join(got, " "); !strings.Contains(j, "-e BUILDCTL_CONNECT_RETRIES_MAX=120 ") {
		t.Fatalf("args: %s", j)
	}
}
