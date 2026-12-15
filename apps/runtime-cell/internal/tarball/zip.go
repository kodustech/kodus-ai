package tarball

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
)

// Leading bytes of the archives the cell reads: a gzip tarball (GitHub,
// GitLab, Bitbucket, Forgejo) or a zip (Azure Repos serves only zip). An
// empty zip is its end record alone.
var (
	magicGzip     = []byte{0x1f, 0x8b}
	magicZip      = []byte("PK\x03\x04")
	magicZipEmpty = []byte("PK\x05\x06")
)

// ExtractFile extracts the archive at file into dest the way Extract does,
// a gzip tarball or a zip told apart by their leading bytes (no protocol
// field says which). Any other start refuses the file.
func ExtractFile(file, dest string, lim Limits) (Stats, error) {
	f, err := os.Open(file) //nolint:gosec // G304: file is the cell's own download in its work dir
	if err != nil {
		return Stats{}, err
	}
	defer func() { _ = f.Close() }()
	head := make([]byte, 4)
	n, err := io.ReadFull(f, head)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return Stats{}, err
	}
	head = head[:n]
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return Stats{}, err
	}
	switch {
	case bytes.HasPrefix(head, magicGzip):
		return Extract(f, dest, lim)
	case bytes.Equal(head, magicZip) || bytes.Equal(head, magicZipEmpty):
		fi, err := f.Stat()
		if err != nil {
			return Stats{}, err
		}
		return ExtractZip(f, fi.Size(), dest, lim)
	}
	return Stats{}, &RefusedError{filepath.Base(file), fmt.Sprintf("not a gzip tarball or a zip (leading bytes %x)", head)}
}

// ExtractZip reads a zip of size bytes from r and writes it under dest with
// Extract's rules: the same names refused, the same limits (on the bytes
// each entry really inflates to, not on its header), links kept only inside
// dest and links to an absolute path left out. Nothing is stripped: Azure
// Repos (the only source of a zip) puts the repository's files at the top,
// so a lone top-level directory is the repository's own (Stats.Prefix
// stays ""). Only stored and
// deflated entries are read; another method or an encrypted entry refuses
// the archive.
func ExtractZip(r io.ReaderAt, size int64, dest string, lim Limits) (Stats, error) {
	if lim.MaxFiles == 0 {
		lim = DefaultLimits
	}
	// zip.NewReader holds every central directory record in memory: an
	// archive that declares more entries than the limit is refused before.
	n, err := zipEntryCount(r, size)
	if err != nil {
		return Stats{}, err
	}
	if n > math.MaxInt32 || int(n) > lim.MaxFiles {
		return Stats{}, &RefusedError{"", fmt.Sprintf("too many entries (%d)", n)}
	}
	zr, err := zip.NewReader(r, size)
	if err != nil && !errors.Is(err, zip.ErrInsecurePath) { // names are checked by cleanName
		return Stats{}, fmt.Errorf("tarball: zip: %w", err)
	}
	// Every name is checked before anything is written.
	for _, f := range zr.File {
		if _, err := cleanName(f.Name); err != nil {
			return Stats{}, err
		}
	}
	return intoRoot(dest, lim, func(w *writer) error {
		for _, f := range zr.File {
			if err := w.zipEntry(f); err != nil {
				return err
			}
		}
		return nil
	})
}

func (w *writer) zipEntry(f *zip.File) error {
	rel, err := cleanName(f.Name)
	if err != nil {
		return err
	}
	mode := f.Mode()
	switch {
	case mode.IsDir():
		return w.dir(f.Name, rel)
	case mode.IsRegular(), mode.Type() == fs.ModeSymlink:
	default:
		return &RefusedError{f.Name, fmt.Sprintf("entry type %s", mode.Type())}
	}
	switch {
	case f.Flags&0x1 != 0:
		return &RefusedError{f.Name, "encrypted entry"}
	case f.Method != zip.Store && f.Method != zip.Deflate:
		return &RefusedError{f.Name, fmt.Sprintf("compression method %d", f.Method)}
	}
	rc, err := f.Open()
	if err != nil {
		return zipError(f.Name, err)
	}
	defer func() { _ = rc.Close() }()
	if mode.Type() == fs.ModeSymlink {
		// The target is the entry's content; one byte past the bound is
		// enough for symlink to refuse it.
		t, err := io.ReadAll(io.LimitReader(rc, maxLinkTarget+1))
		if err != nil {
			return zipError(f.Name, err)
		}
		return w.symlink(f.Name, rel, string(t))
	}
	declared := int64(-1)
	if f.UncompressedSize64 <= 1<<62 {
		declared = int64(f.UncompressedSize64)
	}
	return zipError(f.Name, w.file(f.Name, rel, mode&0o111 != 0, declared, rc))
}

// zipError refuses an entry whose bytes do not inflate to its declared size
// and checksum (archive/zip stops reading one byte past the size).
func zipError(name string, err error) error {
	var corrupt flate.CorruptInputError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, zip.ErrFormat), errors.Is(err, zip.ErrChecksum), errors.Is(err, zip.ErrAlgorithm), errors.As(err, &corrupt):
		return &RefusedError{name, fmt.Sprintf("entry does not match its header: %v", err)}
	}
	return err
}

// Zip end records (APPNOTE 4.3.16, 4.3.14, 4.3.15).
const (
	eocdLen       = 22
	eocdMaxTail   = eocdLen + 0xffff // the record and the longest comment
	zip64LocLen   = 20
	zip64EOCDLen  = 56
	sigEOCD       = 0x06054b50
	sigZip64Loc   = 0x07064b50
	sigZip64EOCD  = 0x06064b50
	uint16Unknown = 0xffff
)

// zipEntryCount reads the number of entries the zip's end record declares,
// from its zip64 record when the end record says so. Found the way
// archive/zip finds it: the last end signature whose comment fits.
func zipEntryCount(r io.ReaderAt, size int64) (uint64, error) {
	tail := min(size, eocdMaxTail)
	buf := make([]byte, tail)
	if _, err := r.ReadAt(buf, size-tail); err != nil && !errors.Is(err, io.EOF) {
		return 0, err
	}
	at := -1
	for i := len(buf) - eocdLen; i >= 0; i-- {
		if binary.LittleEndian.Uint32(buf[i:]) == sigEOCD && i+eocdLen+int(binary.LittleEndian.Uint16(buf[i+20:])) <= len(buf) {
			at = i
			break
		}
	}
	if at < 0 {
		return 0, &RefusedError{"", "zip without an end record"}
	}
	count := uint64(binary.LittleEndian.Uint16(buf[at+10:]))
	if count != uint16Unknown {
		return count, nil
	}
	// 0xffff is also a plain count; only a zip64 locator says otherwise.
	eocdOff := size - tail + int64(at)
	if eocdOff < zip64LocLen {
		return count, nil
	}
	loc := make([]byte, zip64LocLen)
	if _, err := r.ReadAt(loc, eocdOff-zip64LocLen); err != nil {
		return 0, err
	}
	if binary.LittleEndian.Uint32(loc) != sigZip64Loc {
		return count, nil
	}
	off := binary.LittleEndian.Uint64(loc[8:])
	if off > math.MaxInt64 || int64(off) > size-zip64EOCDLen {
		return 0, &RefusedError{"", "zip64 end record outside the archive"}
	}
	rec := make([]byte, zip64EOCDLen)
	if _, err := r.ReadAt(rec, int64(off)); err != nil {
		return 0, err
	}
	if binary.LittleEndian.Uint32(rec) != sigZip64EOCD {
		return 0, &RefusedError{"", "zip64 end record unreadable"}
	}
	return binary.LittleEndian.Uint64(rec[32:]), nil
}
