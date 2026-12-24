package diskwarm

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestIssuedReadsTheKernelsLine(t *testing.T) {
	off, n, ok := issued(`     mkdir-649     [002] .....    18.327945: block_rq_issue: 253,32 RA 16384 () 43524576 + 32 be,0,4 [mkdir]`)
	if !ok || off != 43524576*512 || n != 16384 {
		t.Fatalf("off %d, size %d, ok %v", off, n, ok)
	}
	for _, l := range []string{
		`x-1 [0] ..... 1.0: block_rq_issue: 253,32 W 4096 () 8 + 8 be,0,4 [x]`,
		`x-1 [0] ..... 1.0: block_rq_complete: 253,32 R () 8 + 8 [0]`,
		"CPU:2 [LOST 12 EVENTS]", "",
	} {
		if _, _, ok := issued(l); ok {
			t.Fatalf("%q counted as a read", l)
		}
	}
}

// On a real disk, as root (KODUS_TEST_DISKWARM_DIR names a directory on one):
// a file read while recording is on the list, and the list is read back.
func TestADiskIsRecordedAndReadBack(t *testing.T) {
	dir := os.Getenv("KODUS_TEST_DISKWARM_DIR")
	if dir == "" {
		t.Skip("KODUS_TEST_DISKWARM_DIR is not set")
	}
	data, list := filepath.Join(dir, "diskwarm-data"), filepath.Join(dir, "diskwarm-list")
	t.Cleanup(func() { _ = os.Remove(data); _ = os.Remove(list) })
	const size = 64 * mib
	if err := os.WriteFile(data, bytes.Repeat([]byte("kodus"), size/5), 0o600); err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logs, nil))
	r := NewRecorder(log, list, dir)
	r.Record(context.Background())
	r.Record(context.Background())
	if _, err := os.ReadFile(data); err != nil {
		t.Fatal(err)
	}
	r.Save()
	r.Save()
	Read(context.Background(), log, list, dir)
	t.Log(logs.String())
	if !strings.Contains(logs.String(), "msg=disk.recorded") || !strings.Contains(logs.String(), "msg=disk.warm ") {
		t.Fatal("the disk was not recorded and read back")
	}
	raw, err := os.ReadFile(list)
	if err != nil {
		t.Fatal(err)
	}
	if n := bytes.Count(raw, []byte("\n")); n < size/mib/2 {
		t.Fatalf("%d lines for a file of %d MiB", n, size/mib)
	}
	if _, err := os.Stat(filepath.Join(tracefs, "instances", instance)); err == nil {
		t.Fatal("the trace instance was left behind")
	}
}

// On a real disk too: a build's reads and the app's are each on their list, what
// was read while paused on neither.
func TestABuildIsRecordedAndAnExportIsNot(t *testing.T) {
	dir := os.Getenv("KODUS_TEST_DISKWARM_DIR")
	if dir == "" {
		t.Skip("KODUS_TEST_DISKWARM_DIR is not set")
	}
	list := filepath.Join(dir, "diskwarm-list2")
	t.Cleanup(func() { _ = os.Remove(list) })
	const size = 32 * mib
	files := map[string]string{}
	for _, n := range []string{"build", "export", "app"} {
		files[n] = filepath.Join(dir, "diskwarm-"+n)
		if err := os.WriteFile(files[n], bytes.Repeat([]byte("kodus-"+n), size/len("kodus-"+n)), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(files[n]) })
	}
	read := func(n string) {
		if _, err := os.ReadFile(files[n]); err != nil {
			t.Fatal(err)
		}
	}
	if err := forget(context.Background()); err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	r := NewRecorder(slog.New(slog.NewTextHandler(&logs, nil)), list, dir)
	r.Build()
	read("build")
	r.Pause(true)
	read("export")
	r.Record(context.Background())
	read("app")
	r.Save()
	mibOf := func(file string) int {
		t.Helper()
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatalf("%v: %s", err, logs.String())
		}
		blocks := 0
		for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n")[1:] {
			_, n, _ := strings.Cut(l, " ")
			c, _ := strconv.Atoi(n)
			blocks += c
		}
		return blocks / 8
	}
	t.Cleanup(func() { _ = os.Remove(list + buildSuffix) })
	app, build := mibOf(list), mibOf(list+buildSuffix)
	t.Logf("app %d MiB, build %d MiB\n%s", app, build, logs.String())
	for _, got := range []int{app, build} {
		if got < size/mib || got >= 2*size/mib-4 {
			t.Fatalf("app %d MiB and build %d MiB, want %d each", app, build, size/mib)
		}
	}
	logs.Reset()
	r.ReadBuild(context.Background())
	r.ReadBuild(context.Background())
	if n := strings.Count(logs.String(), "msg=disk.warm "); n != 1 {
		t.Fatalf("the build's list was read %d times: %s", n, logs.String())
	}
}
