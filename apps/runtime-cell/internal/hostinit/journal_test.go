package hostinit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestJournalctlMergesUnitsInTimeOrderAndKeepsTheLastLines(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	j := &Journal{Dir: dir, Now: func() time.Time { at = at.Add(time.Second); return at }}
	j.Note("a.service", "one")
	w := j.Writer("b.service")
	_, _ = w.Write([]byte("two\nthr"))
	_, _ = w.Write([]byte("ee\nfour"))
	w.Flush()
	j.Note("a.service", "five")
	defer j.Close()

	out, err := Journalctl(dir, []string{"-u", "a", "--unit=b.service", "--no-pager", "-o", "short-iso", "-n", "3"})
	if err != nil {
		t.Fatal(err)
	}
	want := "2026-12-03T10:00:03.000000Z b: three\n2026-12-03T10:00:04.000000Z b: four\n2026-12-03T10:00:05.000000Z a: five\n"
	if out != want {
		t.Errorf("got\n%swant\n%s", out, want)
	}
	if out, _ := Journalctl(dir, []string{"-u", "none"}); out != "-- No entries --\n" {
		t.Errorf("no unit: %q", out)
	}
}

func TestJournalRotatesAFileOnceAndStillReadsBoth(t *testing.T) {
	dir := t.TempDir()
	j := &Journal{Dir: dir, MaxBytes: 200}
	defer j.Close()
	for range 10 {
		j.Note("u.service", "%s", strings.Repeat("x", 40))
	}
	if _, err := os.Stat(filepath.Join(dir, "u.service.log.1")); err != nil {
		t.Fatal("no rotated file:", err)
	}
	out, err := Journalctl(dir, []string{"-u", "u", "-n", "100"})
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(out, "\n"); n < 3 || n > 10 {
		t.Errorf("%d lines read back", n)
	}
}

func TestJournalctlRefusesWhatItDoesNotImplement(t *testing.T) {
	for _, args := range [][]string{{"-f"}, {"-u", "../etc/passwd"}, {"-n", "x"}} {
		if _, err := Journalctl(t.TempDir(), args); err == nil {
			t.Errorf("%v: accepted", args)
		}
	}
}
