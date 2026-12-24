package tarball

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"errors"
	"io/fs"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The archive programs below are decoded from raw bytes so that one fuzz
// input is one archive. Names and link targets come from a vocabulary of
// the shapes a hostile or merely odd repository can carry.
var propNames = []string{
	"top/a", "top/b", "top/a/b", "top/a/b/c", "top/d/", "top/d/e", "top/link", "top/link/x",
	"top/a/../../x", "top/../x", "/abs/x", "top/.git/config", "top/.GIT/hooks/x", "top/sub/.Git",
	"top/./a", "top//a", "top/a/", "top", "top/", "", "top/x\x00y", "top\\y", "other/a",
	"top/l1", "top/l2", "top/l1/f", "top/l2/f", "top/dir/l3", "top/dir/l3/f",
	"top/" + strings.Repeat("n", 300), "top/" + strings.Repeat("d/", 60) + "f", "top/dir", "top/dir/",
}

var propTargets = []string{
	"a", "b", "a/b", "../..", "..", ".", "../../etc", "../../../x", "/etc/passwd", "l1", "l2", "l1/f",
	"../l1", "../../top/a", "dir", "../dir/x", "nonexistent", "nonexistent/../../..", ".git", "a/.git/x",
	"../.GIT", "", "x\x00y", "a\\b", strings.Repeat("../", 40) + "x", "/", "top", "../top", "../..//..",
}

type propProgram struct {
	tarGz []byte
	zip   []byte
}

func buildProgram(data []byte) propProgram {
	var tbuf, zbuf bytes.Buffer
	gz := gzip.NewWriter(&tbuf)
	tw := tar.NewWriter(gz)
	zw := zip.NewWriter(&zbuf)
	i := 0
	next := func() int {
		if i >= len(data) {
			return 0
		}
		b := data[i]
		i++
		return int(b)
	}
	for n := 0; i < len(data) && n < 24; n++ {
		kind, nameIdx, aux := next(), next(), next()
		name := propNames[nameIdx%len(propNames)]
		target := propTargets[aux%len(propTargets)]
		body := strings.Repeat("x", aux%40)
		h := &tar.Header{Name: name, Mode: 0o644, Uname: "", Gname: ""}
		zh := &zip.FileHeader{Name: name, Method: zip.Deflate}
		switch kind % 8 {
		case 0, 1:
			h.Typeflag, h.Size = tar.TypeReg, int64(len(body))
			if kind%8 == 1 {
				h.Mode = 0o4755 // setuid must never survive
			}
		case 2:
			h.Typeflag, h.Mode = tar.TypeDir, 0o755
			zh.Name = strings.TrimSuffix(name, "/") + "/"
		case 3, 4:
			h.Typeflag, h.Linkname = tar.TypeSymlink, target
			zh.SetMode(fs.ModeSymlink | 0o777)
			body = target
		case 5:
			h.Typeflag, h.Linkname = tar.TypeLink, target
		case 6:
			h.Typeflag = tar.TypeChar
		case 7:
			h.Typeflag = tar.TypeFifo
		}
		if err := tw.WriteHeader(h); err == nil && h.Typeflag == tar.TypeReg {
			_, _ = tw.Write([]byte(body))
		}
		if kind%8 <= 4 {
			if w, err := zw.CreateHeader(zh); err == nil {
				_, _ = w.Write([]byte(body))
			}
		}
	}
	_ = tw.Close()
	_ = gz.Close()
	_ = zw.Close()
	return propProgram{tarGz: tbuf.Bytes(), zip: zbuf.Bytes()}
}

var propLimits = Limits{MaxFiles: 10, MaxTotal: 120, MaxFileBytes: 30}

// checkExtraction states what every extraction, whatever the archive, owes:
// nothing outside dest changes; a refused archive leaves dest empty; an
// accepted one holds no .git entry, no setuid file, no link that resolves
// above dest, and stays inside its limits.
func checkExtraction(t *testing.T, parent, dest string, st Stats, err error) {
	t.Helper()
	// What sits beside dest is untouched.
	sibs, _ := os.ReadDir(parent)
	names := map[string]bool{}
	for _, s := range sibs {
		names[s.Name()] = true
	}
	if len(names) != 2 || !names["dest"] || !names["sentinel"] {
		t.Fatalf("parent directory changed: %v", names)
	}
	if b, _ := os.ReadFile(filepath.Join(parent, "sentinel")); string(b) != "keep" {
		t.Fatalf("a file outside dest was written: %q", b)
	}
	entries, _ := os.ReadDir(dest)
	if err != nil {
		if len(entries) != 0 {
			t.Fatalf("a refused archive (%v) left %d entries in dest", err, len(entries))
		}
		return
	}
	realDest, rerr := filepath.EvalSymlinks(dest)
	if rerr != nil {
		t.Fatal(rerr)
	}
	var count int // entries that are not directories: implicit parents are the known gap below
	var total int64
	walkErr := filepath.WalkDir(dest, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		if p == dest {
			return nil
		}
		for _, comp := range strings.Split(strings.TrimPrefix(p, dest), string(filepath.Separator)) {
			if strings.EqualFold(comp, ".git") {
				t.Fatalf("a .git entry was written: %s", p)
			}
		}
		fi, _ := d.Info()
		if !fi.IsDir() {
			count++
		}
		switch {
		case fi.Mode()&fs.ModeSymlink != 0:
			if res, e := filepath.EvalSymlinks(p); e == nil && res != realDest && !strings.HasPrefix(res, realDest+string(filepath.Separator)) {
				t.Fatalf("link %s resolves to %s, outside dest", p, res)
			}
			tgt, _ := os.Readlink(p)
			if strings.HasPrefix(tgt, "/") {
				t.Fatalf("an absolute link %s -> %s was created", p, tgt)
			}
		case fi.Mode().IsRegular():
			total += fi.Size()
			if fi.Mode()&(fs.ModeSetuid|fs.ModeSetgid|fs.ModeSticky) != 0 {
				t.Fatalf("%s kept a special mode bit: %v", p, fi.Mode())
			}
			if fi.Size() > propLimits.MaxFileBytes {
				t.Fatalf("%s is %d bytes, past MaxFileBytes", p, fi.Size())
			}
		case fi.IsDir():
		default:
			t.Fatalf("%s is neither file, directory nor link: %v", p, fi.Mode())
		}
		return nil
	})
	if walkErr != nil {
		t.Fatal(walkErr)
	}
	if count > propLimits.MaxFiles {
		t.Fatalf("%d files and links on disk, MaxFiles is %d", count, propLimits.MaxFiles)
	}
	if total > propLimits.MaxTotal {
		t.Fatalf("%d bytes on disk, MaxTotal is %d", total, propLimits.MaxTotal)
	}
	if st.Bytes != total {
		t.Fatalf("Stats.Bytes %d, bytes on disk %d", st.Bytes, total)
	}
}

func runProgram(t *testing.T, data []byte) {
	t.Helper()
	p := buildProgram(data)
	for _, format := range []string{"tar", "zip"} {
		parent := t.TempDir()
		dest := filepath.Join(parent, "dest")
		if err := os.Mkdir(dest, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(parent, "sentinel"), []byte("keep"), 0o644); err != nil {
			t.Fatal(err)
		}
		var st Stats
		var err error
		if format == "tar" {
			st, err = Extract(bytes.NewReader(p.tarGz), dest, propLimits)
		} else {
			st, err = ExtractZip(bytes.NewReader(p.zip), int64(len(p.zip)), dest, propLimits)
		}
		var ref *RefusedError
		if err != nil && !errors.As(err, &ref) {
			// Anything but a refusal is a malformed archive from the writer
			// side of this test, or an I/O error: both leave dest empty too.
			_ = err
		}
		checkExtraction(t, parent, dest, st, err)
	}
}

func FuzzExtractStaysInsideDestAndItsLimits(f *testing.F) {
	for _, s := range [][]byte{
		{0, 0, 3, 2, 1, 0},
		{3, 6, 3, 3, 7, 4},          // link then file through the link
		{3, 6, 5, 0, 8, 1},          // link above dest
		{5, 0, 1},                   // hard link
		{3, 7, 3, 0, 9, 0},          // link, file under link
		{0, 11, 4, 0, 12, 0},        // .git
		{1, 0, 9, 6, 0, 0, 7, 0, 0}, // setuid, device, fifo
		{3, 6, 7, 3, 7, 8, 0, 9, 0}, // chain of links
		{0, 29, 0, 0, 30, 0},        // long names
	} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, data []byte) { runProgram(t, data) })
}

func TestExtractionOfRandomArchivesStaysInsideDestAndItsLimits(t *testing.T) {
	rng := rand.New(rand.NewSource(7)) //nolint:gosec // G404: fixed seed for reproducible property tests
	for i := 0; i < 1500; i++ {
		data := make([]byte, 3*(1+rng.Intn(14)))
		rng.Read(data)
		runProgram(t, data)
	}
}

// MaxFiles counts directories. The parents an entry's path implies used to
// be made without being counted, so one entry with a deep name made as many
// directories as its path has components (about 2000 within PATH_MAX).
func TestDirectoriesAnEntryImpliesCountTowardMaxFiles(t *testing.T) {
	dest := t.TempDir()
	deep := "top/" + strings.Repeat("d/", 60) + "f"
	_, err := Extract(bytes.NewReader(archiveOf(t, deep)), dest, Limits{MaxFiles: 10, MaxTotal: 1 << 20, MaxFileBytes: 1 << 20})
	if err == nil {
		n := 0
		_ = filepath.WalkDir(dest, func(string, fs.DirEntry, error) error { n++; return nil })
		t.Fatalf("a one-entry archive made %d inodes with MaxFiles 10", n-1)
	}
}

func archiveOf(t *testing.T, name string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o644, Size: 1}); err != nil {
		t.Fatal(err)
	}
	_, _ = tw.Write([]byte("x"))
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}
