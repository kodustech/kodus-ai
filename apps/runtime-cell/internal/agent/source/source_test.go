package source

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

func checkoutOf(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, text := range files {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func same(s string) string { return s }

func grep(t *testing.T, dir, under, text string, fold bool) protocol.StepResultBodySource {
	t.Helper()
	out, err := Grep(t.Context(), dir, under, text, fold, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// A link the pull request planted to a file of the cell's is never listed, read or searched, and a FIFO is never waited on.
func TestNothingOutsideTheCheckoutIsRead(t *testing.T) {
	outside := checkoutOf(t, map[string]string{"secret": "needle outside"})
	dir := checkoutOf(t, map[string]string{"src/a.ts": "needle", "node_modules/x/i.js": "needle", ".git/config": "needle", "api/.venv/lib/x.py": "needle", ".pnpm-store/v3/x": "needle"})
	for link, to := range map[string]string{"link.ts": filepath.Join(outside, "secret"), "linked": outside, "src/up": "../../"} {
		if err := os.Symlink(to, filepath.Join(dir, link)); err != nil {
			t.Fatal(err)
		}
	}
	if err := syscall.Mkfifo(filepath.Join(dir, "src", "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	tree, err := Tree(t.Context(), dir, 0)
	if err != nil || !slices.Equal(tree.Paths, []string{"src/a.ts"}) || tree.Next != nil {
		t.Fatalf("tree %+v %v", tree, err)
	}
	if got := grep(t, dir, "", "needle", false); !slices.Equal(got.Paths, []string{"src/a.ts"}) || got.Truncated != nil {
		t.Fatalf("grep %+v", got)
	}
	files, err := Files(dir, []string{"link.ts", "linked/secret", "../secret", "src/pipe", "src", "gone.ts", "src/a.ts"}, 1024, same)
	if err != nil || len(files.Files) != 7 {
		t.Fatalf("files %+v %v", files, err)
	}
	for _, f := range files.Files[:6] {
		if f.Text != nil {
			t.Fatalf("%s was read: %q", f.Path, *f.Text)
		}
	}
	if f := files.Files[6]; f.Text == nil || *f.Text != "needle" {
		t.Fatalf("src/a.ts %+v", f)
	}
}

// Every page of a tree past the platform listing's old bound is answered, each path once.
func TestTreePagesEveryFile(t *testing.T) {
	files := map[string]string{}
	for i := range 11_000 {
		files[fmt.Sprintf("d%03d/f%05d.ts", i%100, i)] = ""
	}
	dir := checkoutOf(t, files)
	seen := map[string]bool{}
	pages := 0
	for offset := 0; ; {
		out, err := Tree(t.Context(), dir, offset)
		if err != nil {
			t.Fatal(err)
		}
		pages++
		for _, p := range out.Paths {
			if seen[p] {
				t.Fatalf("%s twice", p)
			}
			seen[p] = true
		}
		if out.Next == nil {
			break
		}
		offset = int(*out.Next)
	}
	if len(seen) != len(files) || pages != 2 {
		t.Fatalf("%d paths in %d pages", len(seen), pages)
	}
}

func TestGrepIsLiteralAndStaysUnderItsDirectory(t *testing.T) {
	dir := checkoutOf(t, map[string]string{
		"apps/a/x.ts": "call(useOrder.*)", "apps/b/y.vue": "USEORDER.*", "apps/b/z.ts": "useOrderX",
		"apps/a/dist/out.js": "useOrder.*", "apps/a/image.png": "useOrder.*\x00",
	})
	if got := grep(t, dir, "", "useOrder.*", false); !slices.Equal(got.Paths, []string{"apps/a/x.ts"}) {
		t.Fatalf("literal %v", got.Paths)
	}
	if got := grep(t, dir, "", "useOrder.*", true); !slices.Equal(got.Paths, []string{"apps/a/x.ts", "apps/b/y.vue"}) {
		t.Fatalf("ignoring case %v", got.Paths)
	}
	if got := grep(t, dir, "apps/b", "seOrder", false); !slices.Equal(got.Paths, []string{"apps/b/z.ts"}) {
		t.Fatalf("under apps/b %v", got.Paths)
	}
	if got := grep(t, dir, "apps/gone", "seOrder", false); len(got.Paths) != 0 || got.Truncated != nil {
		t.Fatalf("a directory that is not there %+v", got)
	}
}

// A search that stops before the last file says so: "not found" would send the planner away from code that is there.
func TestGrepSaysWhenItStopped(t *testing.T) {
	files := map[string]string{}
	for i := range protocol.MaxClaimSourceMatches + 50 {
		files[fmt.Sprintf("f%05d.ts", i)] = "needle"
	}
	dir := checkoutOf(t, files)
	if got := grep(t, dir, "", "needle", false); len(got.Paths) != protocol.MaxClaimSourceMatches || got.Truncated == nil {
		t.Fatalf("%d paths, truncated %v", len(got.Paths), got.Truncated)
	}
	got, err := Grep(t.Context(), dir, "", "needle", false, time.Nanosecond)
	if err != nil || got.Truncated == nil {
		t.Fatalf("past its budget: %+v %v", got, err)
	}
}

// An answer never passes the frame, and always advances.
func TestFilesFitTheFrame(t *testing.T) {
	dir := checkoutOf(t, map[string]string{"a.ts": strings.Repeat("\x01", 300_000), "b.ts": strings.Repeat("é", 200_000), "c.ts": "c"})
	first, err := Files(dir, []string{"a.ts", "b.ts", "c.ts"}, 384*1024, same)
	if err != nil || len(first.Files) != 1 || len(*first.Files[0].Text) >= 300_000 || jsonBytes(first) > protocol.MaxClaimSourceAnswerBytes+1024 || first.Files[0].Cut == nil {
		t.Fatalf("%d files, %d bytes, %v", len(first.Files), jsonBytes(first), err)
	}
	rest, err := Files(dir, []string{"b.ts", "c.ts"}, 100_001, same)
	if err != nil || len(rest.Files) != 2 || *rest.Files[0].Text != strings.Repeat("é", 50_000) {
		t.Fatalf("a cut in the middle of a character: %v", err)
	}
	hidden, err := Files(dir, []string{"c.ts"}, 100, func(string) string { return "[redacted]" })
	if err != nil || *hidden.Files[0].Text != "[redacted]" {
		t.Fatalf("%+v %v", hidden, err)
	}
}

// A directory the cell may not read leaves the search incomplete, and it says so; one that is not there does not.
func TestGrepSaysWhenADirectoryCouldNotBeRead(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every directory")
	}
	dir := t.TempDir()
	closed := filepath.Join(dir, "closed")
	if err := os.Mkdir(closed, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(closed, 0o700) })
	got, err := Grep(t.Context(), dir, "", "needle", false, time.Second)
	if err != nil || got.Truncated == nil || !*got.Truncated {
		t.Fatalf("grep %+v, %v", got, err)
	}
	if tree, err := Tree(t.Context(), dir, 0); err != nil || tree.Truncated == nil || !*tree.Truncated {
		t.Fatalf("tree %+v, %v", tree, err)
	}
	if none, err := Grep(t.Context(), dir, "absent", "needle", false, time.Second); err != nil || none.Truncated != nil || none.Scanned == nil {
		t.Fatalf("grep of no directory %+v, %v", none, err)
	}
}

// A file that is there and cannot be read is not one the repository lacks, and a text that was cut is not the file.
func TestAFileNotReadWholeSaysSo(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every file")
	}
	dir := checkoutOf(t, map[string]string{"closed.ts": "needle", "long.ts": "0123456789", "whole.ts": "01234"})
	if err := os.Chmod(filepath.Join(dir, "closed.ts"), 0); err != nil {
		t.Fatal(err)
	}
	got, err := Files(dir, []string{"closed.ts", "long.ts", "whole.ts", "gone.ts"}, 5, same)
	if err != nil || len(got.Files) != 4 {
		t.Fatalf("files %+v, %v", got, err)
	}
	if f := got.Files[0]; f.Text != nil || f.Cut == nil {
		t.Fatalf("a closed file %+v", f)
	}
	if f := got.Files[1]; f.Text == nil || *f.Text != "01234" || f.Cut == nil {
		t.Fatalf("a long file %+v", f)
	}
	if got.Files[2].Cut != nil || got.Files[3].Cut != nil || got.Files[3].Text != nil {
		t.Fatalf("a whole file and an absent one %+v", got.Files[2:])
	}
	if found := grep(t, dir, "", "needle", false); found.Truncated == nil {
		t.Fatalf("grep %+v", found)
	}
}
