package hostinit

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// maxLine is the longest line a unit's log keeps whole; a longer one is cut.
const maxLine = 16 << 10

// Journal keeps each unit's output in a file of its own under Dir
// (<unit>.log, then <unit>.log.1 once it passed MaxBytes), one timestamped
// line each, as journalctl -u reads it back (Journalctl).
type Journal struct {
	Dir      string
	MaxBytes int64
	Now      func() time.Time

	mu    sync.Mutex
	files map[string]*os.File
	sizes map[string]int64
}

// Note writes a line of the supervisor's own in unit's log.
func (j *Journal) Note(unit, format string, args ...any) {
	j.line(unit, []byte(fmt.Sprintf(format, args...)))
}

// Writer is what a process of unit writes to: each line becomes a log line.
func (j *Journal) Writer(unit string) *LineWriter { return &LineWriter{j: j, unit: unit} }

// LineWriter cuts what a process writes into lines of its unit's log.
type LineWriter struct {
	j    *Journal
	unit string
	mu   sync.Mutex
	buf  []byte
}

func (w *LineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			break
		}
		w.j.line(w.unit, w.buf[:i])
		w.buf = w.buf[i+1:]
	}
	for len(w.buf) > maxLine {
		w.j.line(w.unit, w.buf[:maxLine])
		w.buf = w.buf[maxLine:]
	}
	if len(w.buf) == 0 {
		w.buf = nil // what a long-running process wrote does not stay referenced
	}
	return len(p), nil
}

// Flush writes what is left of a last line without its newline.
func (w *LineWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.buf) > 0 {
		w.j.line(w.unit, w.buf)
		w.buf = nil
	}
}

func (j *Journal) line(unit string, text []byte) {
	now := time.Now
	if j.Now != nil {
		now = j.Now
	}
	var b bytes.Buffer
	b.WriteString(now().UTC().Format("2006-01-02T15:04:05.000000Z0700"))
	b.WriteByte(' ')
	b.WriteString(strings.TrimSuffix(unit, ".service"))
	b.WriteString(": ")
	b.Write(bytes.TrimRight(text, "\r"))
	b.WriteByte('\n')
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.write(unit, b.Bytes()); err != nil {
		// The file goes: the next line opens it again. A full disk loses log lines, never stops a unit.
		if f := j.files[unit]; f != nil {
			_ = f.Close()
		}
		delete(j.files, unit)
	}
}

func (j *Journal) write(unit string, b []byte) error {
	if j.files == nil {
		j.files, j.sizes = map[string]*os.File{}, map[string]int64{}
	}
	path := filepath.Join(j.Dir, logName(unit))
	f := j.files[unit]
	if f != nil && j.MaxBytes > 0 && j.sizes[unit]+int64(len(b)) > j.MaxBytes {
		_ = f.Close()
		delete(j.files, unit)
		f = nil
		if err := os.Rename(path, path+".1"); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if f == nil {
		if err := os.MkdirAll(j.Dir, 0o700); err != nil {
			return err
		}
		var err error
		f, err = os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600) //nolint:gosec // G304: a unit's log under the journal's own directory
		if err != nil {
			return err
		}
		st, err := f.Stat()
		if err != nil {
			_ = f.Close()
			return err
		}
		j.files[unit], j.sizes[unit] = f, st.Size()
	}
	n, err := f.Write(b)
	j.sizes[unit] += int64(n)
	return err
}

// Close closes the log files; a later line opens its file again.
func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	var errs []error
	for u, f := range j.files {
		errs = append(errs, f.Close())
		delete(j.files, u)
	}
	return errors.Join(errs...)
}

func logName(unit string) string {
	if !strings.Contains(unit, ".") {
		unit += ".service"
	}
	return unit + ".log"
}

// Journalctl answers journalctl's command line from the journal's files:
// -u/--unit (any number; none is every unit), -n/--lines, and the output
// options host-logs.ts passes (--no-pager, -o, -q). The units' lines come
// merged in time order, the last N. Anything else is refused.
func Journalctl(dir string, args []string) (string, error) {
	var units []string
	n := 10
	for i := 0; i < len(args); i++ {
		a := args[i]
		val := func() (string, error) {
			if i+1 >= len(args) {
				return "", fmt.Errorf("%s needs a value", a)
			}
			i++
			return args[i], nil
		}
		var err error
		switch {
		case a == "-u" || a == "--unit":
			var u string
			u, err = val()
			units = append(units, u)
		case strings.HasPrefix(a, "--unit="):
			units = append(units, strings.TrimPrefix(a, "--unit="))
		case strings.HasPrefix(a, "-u") && len(a) > 2:
			units = append(units, a[2:])
		case a == "-n" || a == "--lines":
			var v string
			if v, err = val(); err == nil {
				n, err = strconv.Atoi(v)
			}
		case strings.HasPrefix(a, "--lines="):
			n, err = strconv.Atoi(strings.TrimPrefix(a, "--lines="))
		case strings.HasPrefix(a, "-n") && len(a) > 2:
			n, err = strconv.Atoi(a[2:])
		case a == "-o" || a == "--output":
			_, err = val()
		case strings.HasPrefix(a, "--output="), a == "--no-pager", a == "-q", a == "--quiet", a == "--no-hostname":
		default:
			return "", fmt.Errorf("journalctl %s is not implemented here", a)
		}
		if err != nil {
			return "", err
		}
	}
	if n < 0 {
		return "", errors.New("-n must not be negative")
	}
	var files []string
	if len(units) == 0 {
		all, err := filepath.Glob(filepath.Join(dir, "*.log"))
		if err != nil {
			return "", err
		}
		files = all
	}
	for _, u := range units {
		if strings.ContainsAny(u, `/\`) || strings.HasPrefix(u, ".") {
			return "", fmt.Errorf("bad unit name %q", u)
		}
		files = append(files, filepath.Join(dir, logName(u)))
	}
	var out []string
	for _, f := range files {
		for _, p := range []string{f + ".1", f} {
			data, err := os.ReadFile(p) //nolint:gosec // G304: a unit's log under the journal's directory; the name was checked above
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return "", err
			}
			for l := range strings.SplitSeq(strings.TrimRight(string(data), "\n"), "\n") {
				if l != "" {
					out = append(out, l)
				}
			}
		}
	}
	if len(out) == 0 {
		return "-- No entries --\n", nil
	}
	// Each file is in time order and every line starts with a fixed-width UTC timestamp.
	slices.SortStableFunc(out, func(a, b string) int { return strings.Compare(stamp(a), stamp(b)) })
	if len(out) > n {
		out = out[len(out)-n:]
	}
	return strings.Join(out, "\n") + "\n", nil
}

func stamp(line string) string {
	s, _, _ := strings.Cut(line, " ")
	return s
}
