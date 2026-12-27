package dockercli

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// fakeBuildctl keeps a state of one record per file (its size), deletes the
// record a prune names unless another stands on it (<id>.child), and writes
// down every call but du.
const fakeBuildctl = `#!/bin/sh
cd "$FAKE_STATE"
case "$2" in
du) cat du ;;
prune) id=${4#id==}; echo "prune $id" >>calls
  if [ -f "$id" ] && ! [ -f "$(cat "$id.child" 2>/dev/null || echo none)" ]; then cat "$id"; rm "$id"; fi ;;
*) echo "$2" >>calls; exit "${FAKE_EXIT:-0}" ;;
esac
`

// The builder ends with its build, before BuildKit's GC runs, so the state
// is brought under the cap there: the longest unused records go, never the
// ones the build just made, and only after a build that ended well.
func TestBuilderPrunesTheStateItLeaves(t *testing.T) {
	bin := t.TempDir()
	for name, body := range map[string]string{"buildctl": fakeBuildctl, "timeout": "#!/bin/sh\nshift; exec \"$@\"\n"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o755); err != nil { //nolint:gosec // G306: a fake command of this test
			t.Fatal(err)
		}
	}
	// id size created [last used]. The old install stands on the old base.
	const over = "newinstall 13000000000 200 \noldinstall 13000000000 100 110\noldbase 2000000000 90 100\n"
	for _, c := range []struct {
		name, du, keep, exit, verb, want string
	}{
		{"over the cap", over, "25GB", "0", "build", "build\nprune oldbase\nprune oldinstall\n"},
		{"over a cap that takes a second pass", over, "1GB", "0", "build", "build\nprune oldbase\nprune oldinstall\nprune newinstall\nprune oldbase\n"},
		{"under the cap", over, "30GB", "0", "build", "build\n"},
		{"a failed build", over, "25GB", "3", "build", "build\n"},
		{"the wait for buildkitd", over, "25GB", "0", "debug", "debug\n"},
		{"a state that cannot be read", "", "25GB", "0", "build", "build\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, body := range map[string]string{"du": c.du, "newinstall": "13000000000\n", "oldinstall": "13000000000\n", "oldbase": "2000000000\n", "oldbase.child": "oldinstall"} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			script := filepath.Join(dir, builderPruneWrapper)
			if err := os.WriteFile(script, []byte(builderPruneScript(c.keep)), 0o600); err != nil {
				t.Fatal(err)
			}
			cmd := exec.CommandContext(context.Background(), "/bin/sh", script, "--addr=a", c.verb) //nolint:gosec // G204: the wrapper under test
			cmd.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"), "FAKE_STATE="+dir, "FAKE_EXIT="+c.exit)
			err := cmd.Run()
			if got, _ := os.ReadFile(filepath.Join(dir, "calls")); string(got) != c.want || (err != nil) != (c.exit != "0") { //nolint:gosec // G304: this test's file
				t.Errorf("called %q, want %q, err %v", got, c.want, err)
			}
		})
	}
}

// Only the build that owns the state prunes it: a pull request's view goes
// with its build.
func TestRunBuildPrunesOnlyAStateItKeeps(t *testing.T) {
	var got string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = strings.Join(args, " ")
		return nil, nil
	}}
	b := BuildRun{Image: "buildkit", Runtime: "runc", Network: "n", Address: "10.0.0.9", Resolv: "/r", Context: "/c", Dockerfile: "Dockerfile", Tag: "t", Out: t.TempDir(), StateDir: "/state/env-1", GCKeepStorage: "20GB"}
	for _, view := range []bool{false, true} {
		b.StateThrownAway = view
		if err := c.RunBuild(context.Background(), b); err != nil {
			t.Fatal(err)
		}
		if prunes := strings.Contains(got, "BUILDCTL=/bin/sh /out/"+builderPruneWrapper); prunes == view {
			t.Errorf("thrown away %v: prunes %v", view, prunes)
		}
	}
}
