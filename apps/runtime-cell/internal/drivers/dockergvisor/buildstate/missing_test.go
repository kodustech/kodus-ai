package buildstate

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/clock"
)

// A build that finds no state of its key says why when the disk is not
// empty: another key's state is the template's under another cell id.
func TestMissingStateNamesTheKeyAndTheStatesOnTheDisk(t *testing.T) {
	root := filepath.Join(t.TempDir(), "buildkit")
	var logs bytes.Buffer
	st, err := New(Config{
		Root: root, CellID: testCell, Mounter: &fakeMounter{},
		BuilderDir: func(p string) error { return os.MkdirAll(p, 0o700) },
		FreeBytes:  func(string) (int64, error) { return 1 << 40, nil },
		Clock:      clock.NewFake(time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)),
		Log:        slog.New(slog.NewTextHandler(&logs, nil)),
		Cell:       func() string { return "host-own-id" },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.WaitRemovals)
	mkdir(t, filepath.Join(root, "env", EnvKey("template-cell", testOrg, testEnv)))
	if _, ok := st.Acquire(context.Background(), pr("m1")); ok {
		t.Fatal("a state under another cell id was taken")
	}
	out := logs.String()
	for _, want := range []string{"build.state.missing", "evicted=false", "cell=host-own-id", "others=1", "key=" + EnvKey("host-own-id", testOrg, testEnv)} {
		if !strings.Contains(out, want) {
			t.Errorf("log lacks %q:\n%s", want, out)
		}
	}
}

func TestUnkeyedBuildSaysSo(t *testing.T) {
	var logs bytes.Buffer
	st, err := New(Config{
		Root: filepath.Join(t.TempDir(), "buildkit"), CellID: testCell, Mounter: &fakeMounter{},
		BuilderDir: func(p string) error { return os.MkdirAll(p, 0o700) },
		FreeBytes:  func(string) (int64, error) { return 1 << 40, nil },
		Log:        slog.New(slog.NewTextHandler(&logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.WaitRemovals)
	if _, ok := st.Acquire(context.Background(), Request{Machine: "m", Service: "api"}); ok {
		t.Fatal("a build with no org or environment took a state")
	}
	if !strings.Contains(logs.String(), "build.state.unkeyed") {
		t.Errorf("no unkeyed line:\n%s", logs.String())
	}
}
