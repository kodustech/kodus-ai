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
// records a prune names, but not one another stands on (<id>.above names it)
// nor one it holds back (<id>.kept), and writes down every call but du.
const fakeBuildctl = `#!/bin/sh
cd "$FAKE_STATE"
case "$2" in
du) cat du ;;
prune) shift 2; ids=
  while [ "$1" = --filter ]; do ids="$ids ${2#id==}"; shift 2; done
  echo "prune$ids" >>calls
  for pass in $ids; do for id in $ids; do
    if [ -f "$id" ] && ! [ -f "$id.kept" ] && ! [ -f "$(cat "$id.above" 2>/dev/null || echo none)" ]; then cat "$id"; rm "$id"; fi
  done; done ;;
*) echo "$2" >>calls; exit "${FAKE_EXIT:-0}" ;;
esac
`

// The builder ends with its build, before BuildKit's GC runs, so the state
// is brought under the cap there: the longest unused records go, never the
// ones the build just made, and only after a build that ended well.
func TestBuilderPrunesTheStateItLeaves(t *testing.T) {
	bin := t.TempDir()
	for name, body := range map[string]string{"buildctl": fakeBuildctl, "timeout": "#!/bin/sh\nshift; exec \"$@\"\n"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// id size created last-used [parents]: two installs, each with a source
	// layer on it, on one toolchain layer that only the old build marked used.
	const over = "newsrc 1000000000 201 0 newinstall\nnewinstall 13000000000 200 0 tool\noldsrc 1000000000 101 110 oldinstall\noldinstall 13000000000 100 0 tool\ntool 2000000000 90 100\n"
	for _, c := range []struct {
		name, du, keep, exit, verb, kept, want string
	}{
		{"over the cap", over, "25GB", "0", "build", "", "build\nprune oldsrc oldinstall\n"},
		{"over a cap that takes everything", over, "1GB", "0", "build", "", "build\nprune oldsrc oldinstall newsrc newinstall tool\n"},
		{"the first one is held back", over, "29GB", "0", "build", "oldsrc", "build\nprune oldsrc\nprune oldsrc oldinstall\nprune oldsrc oldinstall newsrc\n"},
		{"nothing can go", "tool 30000000000 90 0\n", "25GB", "0", "build", "tool", "build\nprune tool\n"},
		{"under the cap", over, "30GB", "0", "build", "", "build\n"},
		{"a failed build", over, "25GB", "3", "build", "", "build\n"},
		{"the wait for buildkitd", over, "25GB", "0", "debug", "", "debug\n"},
		{"a state that cannot be read", "", "25GB", "0", "build", "", "build\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			files := map[string]string{
				"du": c.du, "newsrc": "1000000000\n", "newinstall": "13000000000\n", "oldsrc": "1000000000\n", "oldinstall": "13000000000\n", "tool": "2000000000\n",
				"newinstall.above": "newsrc", "oldinstall.above": "oldsrc", "tool.above": "newinstall",
			}
			if c.kept != "" {
				files[c.kept+".kept"] = ""
			}
			for name, body := range files {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			script := filepath.Join(dir, builderPruneWrapper)
			if err := os.WriteFile(script, []byte(builderPruneScript(c.keep)), 0o600); err != nil {
				t.Fatal(err)
			}
			cmd := exec.CommandContext(context.Background(), "/bin/sh", script, "--addr=a", c.verb)
			cmd.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"), "FAKE_STATE="+dir, "FAKE_EXIT="+c.exit)
			err := cmd.Run()
			if got, _ := os.ReadFile(filepath.Join(dir, "calls")); string(got) != c.want || (err != nil) != (c.exit != "0") {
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
