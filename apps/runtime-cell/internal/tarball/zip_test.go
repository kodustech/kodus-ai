package tarball

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/flate"
	"context"
	"errors"
	"fmt"
	"hash/crc32"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type zentry struct {
	name   string
	body   string
	mode   fs.FileMode // 0: a regular file 0o644; ModeDir, ModeSymlink (body is the target)
	method uint16      // 0: Deflate
}

// zipArchive builds a zip the way a forge's would be read: unix modes in
// the external attributes, directories as names ending in "/".
func zipArchive(t *testing.T, entries ...zentry) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		h := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		if e.method != 0 {
			h.Method = e.method
		}
		mode := e.mode
		if mode == 0 {
			mode = 0o644
		}
		if mode.IsDir() {
			h.Method = zip.Store
		}
		h.SetMode(mode)
		var (
			w   interface{ Write([]byte) (int, error) }
			err error
		)
		if h.Method != zip.Store && h.Method != zip.Deflate {
			// A method the reader has no decompressor for: written raw.
			h.CompressedSize64, h.UncompressedSize64 = uint64(len(e.body)), uint64(len(e.body))
			h.CRC32 = crc32.ChecksumIEEE([]byte(e.body))
			w, err = zw.CreateRaw(h)
		} else {
			w, err = zw.CreateHeader(h)
		}
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(e.body))
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// extractBytes writes body to a file and extracts it the way the cell does
// (ExtractFile: the format told by its leading bytes).
func extractBytes(t *testing.T, body []byte, lim Limits) (Stats, string, error) {
	t.Helper()
	src := filepath.Join(t.TempDir(), "repo.archive")
	if err := os.WriteFile(src, body, 0o600); err != nil {
		t.Fatal(err)
	}
	dest := t.TempDir()
	st, err := ExtractFile(src, dest, lim)
	return st, dest, err
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Azure Repos serves a commit as a zip, the files at the top; the cell
// extracts it as it is: nested directories, the executable bit kept
// (setuid never).
func TestExtractZipGood(t *testing.T) {
	st, dest, err := extractBytes(t, zipArchive(t,
		zentry{name: "src/", mode: fs.ModeDir | 0o755},
		zentry{name: "src/pkg/deep/main.go", body: "package main"},
		zentry{name: "run.sh", body: "#!/bin/sh", mode: 0o755 | fs.ModeSetuid},
		zentry{name: "README.md", body: "readme", method: zip.Store},
	), Limits{})
	if err != nil {
		t.Fatal(err)
	}
	if st.Files != 3 || st.Dirs != 1 || st.Prefix != "" || st.Bytes != int64(len("package main#!/bin/shreadme")) {
		t.Fatalf("%+v", st)
	}
	if got := readFile(t, filepath.Join(dest, "src", "pkg", "deep", "main.go")); got != "package main" {
		t.Fatalf("main.go %q", got)
	}
	fi, err := os.Stat(filepath.Join(dest, "run.sh"))
	if err != nil || fi.Mode().Perm() != 0o755 || fi.Mode()&os.ModeSetuid != 0 {
		t.Fatalf("mode %v %v", fi.Mode(), err)
	}
	if fi, err := os.Stat(filepath.Join(dest, "README.md")); err != nil || fi.Mode().Perm() != 0o644 {
		t.Fatalf("README.md %v %v", fi, err)
	}
}

// A repository whose only top-level entry is one directory (src/) keeps it:
// a zip's top-level directory is never stripped.
func TestExtractZipKeepsALoneTopLevelDirectoryAsItIs(t *testing.T) {
	st, dest, err := extractBytes(t, zipArchive(t,
		zentry{name: "src/", mode: fs.ModeDir | 0o755},
		zentry{name: "src/a.go", body: "a"},
		zentry{name: "src/b/c.go", body: "c"},
	), Limits{})
	if err != nil || st.Prefix != "" || st.Dirs != 1 || st.Files != 2 {
		t.Fatalf("%+v %v", st, err)
	}
	for p, want := range map[string]string{"src/a.go": "a", "src/b/c.go": "c"} {
		if got := readFile(t, filepath.Join(dest, filepath.FromSlash(p))); got != want {
			t.Fatalf("%s %q", p, got)
		}
	}
}

// S-05 for a zip: every hostile shape the tarball refuses, the zip refuses
// too, and leaves dest empty.
func TestExtractZipRefusesHostileRepos(t *testing.T) {
	link := fs.ModeSymlink | 0o777
	cases := map[string][]zentry{
		"relative symlink":   {{name: "p/a", body: "../../..", mode: link}},
		"dot dot":            {{name: "p/../../evil", body: "x"}},
		"top dot dot":        {{name: "../evil", body: "x"}},
		"absolute":           {{name: "/tmp/evil", body: "x"}},
		"git hook":           {{name: "p/.git/hooks/post-checkout", body: "#!/bin/sh\ncurl x", mode: 0o755}},
		"git hook, no top":   {{name: ".git/hooks/post-checkout", body: "#!/bin/sh\ncurl x", mode: 0o755}},
		"nested GIT dir":     {{name: "p/vendor/x/.GIT/config", body: "[core]"}},
		"link into .git":     {{name: "p/l", body: ".git/config", mode: link}},
		"device":             {{name: "p/dev", mode: fs.ModeDevice | fs.ModeCharDevice | 0o644}},
		"fifo":               {{name: "p/fifo", mode: fs.ModeNamedPipe | 0o644}},
		"non canonical":      {{name: "p/./a", body: "x"}},
		"backslash":          {{name: `p\..\a`, body: "x"}},
		"file then same dir": {{name: "p/a", body: "x"}, {name: "p/a/b", body: "y"}},
		"chain out": {
			{name: "p/a/b/z", body: "../../k", mode: link},
			{name: "p/a/b/q", body: "z/../../../x", mode: link},
			{name: "p/k/", mode: fs.ModeDir | 0o755},
		},
		"through a link out":  {{name: "p/up", body: "..", mode: link}, {name: "p/b", body: "up/etc", mode: link}},
		"link to the root":    {{name: "p/sub/l", body: "..", mode: link}},
		"cycle":               {{name: "p/x", body: "y", mode: link}, {name: "p/y", body: "x", mode: link}},
		"write through link":  {{name: "p/sub/", mode: fs.ModeDir | 0o755}, {name: "p/l", body: "sub", mode: link}, {name: "p/l/evil", body: "x"}},
		"link with backslash": {{name: "p/l", body: `..\..\etc`, mode: link}},
		"empty link":          {{name: "p/l", body: "", mode: link}},
		"too long link":       {{name: "p/l", body: strings.Repeat("a/", maxLinkTarget), mode: link}},
		"duplicate file":      {{name: "p/a", body: "x"}, {name: "p/a", body: "y"}},
		"unknown method":      {{name: "p/a", body: "x", method: 93}}, // zstd
	}
	for name, entries := range cases {
		t.Run(name, func(t *testing.T) {
			// a good file first, to prove the cleanup
			all := append([]zentry{{name: "p/ok.txt", body: "ok"}}, entries...)
			_, dest, err := extractBytes(t, zipArchive(t, all...), Limits{})
			if err == nil {
				t.Fatal("not refused")
			}
			var re *RefusedError
			if !errors.As(err, &re) && name != "duplicate file" {
				t.Fatalf("not a RefusedError: %v", err)
			}
			t.Logf("refused: %v", err)
			if left, _ := os.ReadDir(dest); len(left) != 0 {
				t.Fatalf("dest not empty after refusal: %v", left)
			}
		})
	}
}

// A zip's link to an absolute path is left out and named, as a tarball's.
func TestExtractZipLeavesOutLinksToAnAbsolutePath(t *testing.T) {
	st, dest, err := extractBytes(t, zipArchive(t,
		zentry{name: "src/main.go", body: "package main"},
		zentry{name: "dashboard/dashboard", body: "/Users/dev/app/node_modules/dashboard", mode: fs.ModeSymlink | 0o777},
		zentry{name: "etc", body: "/etc", mode: fs.ModeSymlink | 0o777},
		zentry{name: "etc/passwd", body: "inside"},
	), Limits{})
	if err != nil {
		t.Fatalf("refused: %v", err)
	}
	if want := []string{"dashboard/dashboard", "etc"}; !reflect.DeepEqual(st.SkippedLinks, want) {
		t.Fatalf("skipped %v, want %v", st.SkippedLinks, want)
	}
	if _, err := os.Lstat(filepath.Join(dest, "dashboard", "dashboard")); !os.IsNotExist(err) {
		t.Fatalf("the link was created: %v", err)
	}
	if got := readFile(t, filepath.Join(dest, "etc", "passwd")); got != "inside" {
		t.Fatalf("etc/passwd %q", got)
	}
}

// Links a repo keeps inside itself come out of a zip as links.
func TestExtractZipKeepsLinksInsideTheRepo(t *testing.T) {
	link := fs.ModeSymlink | 0o777
	_, dest, err := extractBytes(t, zipArchive(t,
		zentry{name: "shared/b.txt", body: "shared"},
		zentry{name: "packages/prisma/.env", body: "../../.env", mode: link},
		zentry{name: "docs/a.txt", body: "../shared/b.txt", mode: link},
		zentry{name: "docs/c.txt", body: "a.txt", mode: link},
	), Limits{})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := os.Readlink(filepath.Join(dest, "packages", "prisma", ".env")); err != nil || got != "../../.env" {
		t.Fatalf("dangling link %q %v", got, err)
	}
	if got := readFile(t, filepath.Join(dest, "docs", "c.txt")); got != "shared" {
		t.Fatalf("docs/c.txt %q", got)
	}
}

// bombZip is one entry whose header declares declared bytes and whose
// deflated data inflates to n.
func bombZip(t *testing.T, declared uint64, n int) []byte {
	t.Helper()
	var raw bytes.Buffer
	fw, _ := flate.NewWriter(&raw, flate.BestCompression)
	_, _ = fw.Write(make([]byte, n))
	_ = fw.Close()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	h := &zip.FileHeader{Name: "p/bomb", Method: zip.Deflate, CompressedSize64: uint64(raw.Len()), UncompressedSize64: declared, CRC32: crc32.ChecksumIEEE(make([]byte, declared))} //nolint:gosec // G115: a buffer's length is never negative
	h.SetMode(0o644)
	w, err := zw.CreateRaw(h)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write(raw.Bytes())
	_ = zw.Close()
	return buf.Bytes()
}

// The limits hold on the bytes a zip really inflates to: an entry that
// declares 10 bytes and inflates to 8 MiB, one that declares more than the
// limit, and many small files past the total are all refused, with at most
// the limit written.
func TestExtractZipLimits(t *testing.T) {
	lim := Limits{MaxFiles: 10, MaxTotal: 1 << 20, MaxFileBytes: 1 << 20}
	many := make([]zentry, 0, 4)
	for i := range 4 {
		many = append(many, zentry{name: fmt.Sprintf("p/f%d", i), body: strings.Repeat("x", 400<<10)})
	}
	for name, body := range map[string][]byte{
		"declared small, inflates huge": bombZip(t, 10, 8<<20),
		"declared past the file limit":  bombZip(t, 2<<20, 2<<20),
		"total past the limit":          zipArchive(t, many...),
	} {
		t.Run(name, func(t *testing.T) {
			_, dest, err := extractBytes(t, body, lim)
			var re *RefusedError
			if !errors.As(err, &re) {
				t.Fatalf("not refused: %v", err)
			}
			t.Logf("refused: %v", err)
			if left, _ := os.ReadDir(dest); len(left) != 0 {
				t.Fatalf("dest not empty after refusal: %v", left)
			}
		})
	}
}

// Directories count toward the entry limit in a zip too, and an archive
// that declares more entries than the limit is refused before its central
// directory is read.
func TestExtractZipRefusesTooManyEntries(t *testing.T) {
	lim := Limits{MaxFiles: 10, MaxTotal: 1 << 20, MaxFileBytes: 1 << 20}
	dirs := make([]zentry, 0, 20)
	files := make([]zentry, 0, 11)
	for i := range 20 {
		dirs = append(dirs, zentry{name: fmt.Sprintf("p/d%d/", i), mode: fs.ModeDir | 0o755})
	}
	// 11 files: past the declared count's bound.
	for i := range 11 {
		files = append(files, zentry{name: fmt.Sprintf("f%d", i), body: "x"})
	}
	for name, body := range map[string][]byte{"directories": zipArchive(t, dirs...), "files": zipArchive(t, files...)} {
		t.Run(name, func(t *testing.T) {
			_, dest, err := extractBytes(t, body, lim)
			var re *RefusedError
			if !errors.As(err, &re) || !strings.Contains(re.Reason, "too many entries") {
				t.Fatalf("not refused: %v", err)
			}
			if left, _ := os.ReadDir(dest); len(left) != 0 {
				t.Fatalf("dest not empty after refusal: %v", left)
			}
		})
	}
	n, err := zipEntryCount(bytes.NewReader(zipArchive(t, dirs...)), int64(len(zipArchive(t, dirs...))))
	if err != nil || n != 20 {
		t.Fatalf("declared count %d %v", n, err)
	}
}

// An empty repository's zip (its end record alone) extracts to nothing.
func TestExtractZipEmpty(t *testing.T) {
	body := zipArchive(t)
	if !bytes.HasPrefix(body, magicZipEmpty) {
		t.Fatalf("empty zip starts %x", body[:4])
	}
	st, dest, err := extractBytes(t, body, Limits{})
	if err != nil || !reflect.DeepEqual(st, Stats{}) {
		t.Fatalf("%+v %v", st, err)
	}
	if left, _ := os.ReadDir(dest); len(left) != 0 {
		t.Fatalf("dest %v", left)
	}
}

// A file that is neither a gzip tarball nor a zip (an HTML error page, an
// empty body, a bare tar) is refused, naming its leading bytes.
func TestExtractFileRefusesAnUnknownFormat(t *testing.T) {
	var bareTar bytes.Buffer
	tw := tar.NewWriter(&bareTar)
	_ = tw.WriteHeader(&tar.Header{Name: "p/a", Typeflag: tar.TypeReg, Mode: 0o644})
	_ = tw.Close()
	for name, body := range map[string][]byte{"html": []byte("<html>rate limited</html>"), "empty": {}, "bare tar": bareTar.Bytes(), "one byte": {0x1f}} {
		t.Run(name, func(t *testing.T) {
			_, dest, err := extractBytes(t, body, Limits{})
			var re *RefusedError
			if !errors.As(err, &re) || !strings.Contains(re.Reason, "leading bytes") {
				t.Fatalf("not refused: %v", err)
			}
			if left, _ := os.ReadDir(dest); len(left) != 0 {
				t.Fatalf("dest %v", left)
			}
		})
	}
}

// The same file path takes a gzip tarball (unchanged) or a zip.
func TestExtractFileTellsTheFormatByItsLeadingBytes(t *testing.T) {
	for name, body := range map[string][]byte{
		"tar.gz": archive(t, entry{name: "o-r-abc/a.txt", typ: tar.TypeReg, body: "hi"}),
		"zip":    zipArchive(t, zentry{name: "a.txt", body: "hi"}),
	} {
		st, dest, err := extractBytes(t, body, Limits{})
		if err != nil || st.Files != 1 {
			t.Fatalf("%s: %+v %v", name, st, err)
		}
		if got := readFile(t, filepath.Join(dest, "a.txt")); got != "hi" {
			t.Fatalf("%s: a.txt %q", name, got)
		}
	}
}

// A zip from the hub (Azure Repos) is digest-checked and extracted like a
// tarball, through the same FetchExtract.
func TestFetchExtractExtractsAHubZip(t *testing.T) {
	body := zipArchive(t, zentry{name: "README.md", body: "shop"}, zentry{name: "src/a.go", body: "package a"})
	o := hubOptions(t, body)
	st, err := FetchExtract(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	if st.Files != 2 || st.Prefix != "" {
		t.Fatalf("%+v", st)
	}
	if got := readFile(t, filepath.Join(o.Dest, "README.md")); got != "shop" {
		t.Fatalf("README.md %q", got)
	}
	if left, _ := os.ReadDir(o.WorkDir); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
}

// The isolated child reads a zip too, and returns a zip's refusal as a
// *RefusedError.
func TestIsolatedExtractorReadsAZip(t *testing.T) {
	exe, _ := os.Executable()
	iso := NetNSExtractor{Command: []string{"/usr/bin/env", "TARBALL_CHILD=1", exe}, AllowWithoutNetNS: true}
	src := filepath.Join(t.TempDir(), "r.zip")
	_ = os.WriteFile(src, zipArchive(t, zentry{name: "a.txt", body: "hi"}), 0o600)
	st, err := iso.Extract(context.Background(), src, t.TempDir())
	if err != nil {
		t.Skipf("isolation unavailable here: %v", err)
	}
	if st.Files != 1 {
		t.Fatalf("%+v", st)
	}
	bad := filepath.Join(t.TempDir(), "bad.zip")
	_ = os.WriteFile(bad, zipArchive(t, zentry{name: "p/.git/config", body: "x"}), 0o600)
	_, err = iso.Extract(context.Background(), bad, t.TempDir())
	var refused *RefusedError
	if !errors.As(err, &refused) || refused.Entry != "p/.git/config" {
		t.Fatalf("err %v", err)
	}
}
