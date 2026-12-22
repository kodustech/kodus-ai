package diskwarm

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"path/filepath"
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
