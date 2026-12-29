package diskwarm

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// readers read a list back in parallel. 32 took in 100 to 300 MB/s and
	// left the host responsive; 128 starved a booting host until the provider
	// restarted it (2026-12-22).
	readers = 32
	// dropWithin bounds the wait for the disk to hold what the build wrote.
	dropWithin = 3 * time.Minute
	pollEvery  = 200 * time.Millisecond

	tracefs  = "/sys/kernel/tracing"
	instance = "kodus_diskwarm"
	sector   = 512
)

// disk is the whole disk under a path: its device node, its size and its
// number as the block tracepoints print it.
type disk struct {
	node         string
	major, minor uint32
}

// diskOf finds the disk path's file system is on. A partition answers its
// disk: the tracepoints name the disk, with sectors counted from its start.
func diskOf(path string) (disk, error) {
	var st unix.Stat_t
	if err := unix.Stat(path, &st); err != nil {
		return disk{}, fmt.Errorf("diskwarm: %s: %w", path, err)
	}
	dir, err := filepath.EvalSymlinks(fmt.Sprintf("/sys/dev/block/%d:%d", unix.Major(uint64(st.Dev)), unix.Minor(uint64(st.Dev)))) //nolint:unconvert // Dev's type differs by architecture
	if err != nil {
		return disk{}, fmt.Errorf("diskwarm: %s is on no block device: %w", path, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "partition")); err == nil {
		dir = filepath.Dir(dir)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "dev"))
	if err != nil {
		return disk{}, fmt.Errorf("diskwarm: %w", err)
	}
	d := disk{node: "/dev/" + filepath.Base(dir)}
	if _, err := fmt.Sscanf(strings.TrimSpace(string(raw)), "%d:%d", &d.major, &d.minor); err != nil {
		return disk{}, fmt.Errorf("diskwarm: device number %q: %w", raw, err)
	}
	return d, nil
}

// open opens the disk to be read past the page cache: what a read brings in
// is the provider's copy, not this host's memory.
func (d disk) open() (fd int, size int64, err error) {
	if fd, err = unix.Open(d.node, unix.O_RDONLY|unix.O_DIRECT|unix.O_CLOEXEC, 0); err != nil {
		return -1, 0, fmt.Errorf("diskwarm: %s: %w", d.node, err)
	}
	if size, err = unix.Seek(fd, 0, unix.SEEK_END); err != nil {
		_ = unix.Close(fd)
		return -1, 0, fmt.Errorf("diskwarm: %s: %w", d.node, err)
	}
	return fd, size, nil
}

// Read reads the blocks the list at file names, on the disk path is on. It
// returns once they are read or ctx ends. No list is no work.
func Read(ctx context.Context, log *slog.Logger, file, path string) {
	began := time.Now()
	f, err := os.Open(file) //nolint:gosec // G304: the cell's own file in its state directory
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Warn("disk.warm.failed", "err", err)
		}
		return
	}
	defer func() { _ = f.Close() }()
	bytes, ranges, err := read(ctx, f, path)
	if err != nil {
		log.Warn("disk.warm.failed", "err", err, "bytes", bytes)
		return
	}
	log.Info("disk.warm", "list", filepath.Base(file), "bytes", bytes, "ranges", ranges, "ms", time.Since(began).Milliseconds(), "stopped", ctx.Err() != nil)
}

func read(ctx context.Context, list *os.File, path string) (bytes int64, n int, err error) {
	d, err := diskOf(path)
	if err != nil {
		return 0, 0, err
	}
	fd, size, err := d.open()
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = unix.Close(fd) }()
	ranges, err := decode(list, size)
	if err != nil {
		return 0, 0, err
	}
	var next, done atomic.Int64
	var wg sync.WaitGroup
	for range min(readers, len(ranges)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// A mapping is aligned to a page, as a direct read needs.
			buf, err := unix.Mmap(-1, 0, maxRun*Block, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_ANON|unix.MAP_PRIVATE)
			if err != nil {
				return
			}
			defer func() { _ = unix.Munmap(buf) }()
			for ctx.Err() == nil {
				i := next.Add(1) - 1
				if i >= int64(len(ranges)) {
					return
				}
				// A range that cannot be read is one the boot reads itself.
				if got, err := unix.Pread(fd, buf[:ranges[i].Count*Block], ranges[i].Start*Block); err == nil {
					done.Add(int64(got))
				}
			}
		}()
	}
	wg.Wait()
	return done.Load(), len(ranges), nil
}

// Recorder records the blocks a template's host reads until Save. Its zero
// value is not usable; a nil Recorder records nothing.
type Recorder struct {
	log        *slog.Logger
	file, path string

	mu   sync.Mutex
	stop chan struct{}
	done chan recorded
	dir  string
	size int64
	// app: what is recorded now is the app's, not the build's.
	app bool

	readBuild wholeOnce
}

// NewRecorder records reads of the disk path is on, for the list at file.
func NewRecorder(log *slog.Logger, file, path string) *Recorder {
	return &Recorder{log: log, file: file, path: path}
}

// Build records what a setup's build reads from here on, for a list of its
// own. A build on a host made from an earlier template reads the layers it
// keeps from the disk, as a pull request's build on the next one will.
func (r *Recorder) Build() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stop != nil {
		return
	}
	if err := r.begin(buildBlocks); err != nil {
		r.log.Warn("disk.record.off", "err", err)
	}
}

// Pause leaves what is read out of the list (an image's export and pull read
// whole layers, which no boot does) until Pause(false) or Record.
func (r *Recorder) Pause(on bool) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stop != nil {
		r.trace(!on)
	}
}

// trace turns the instance's events on or off.
func (r *Recorder) trace(on bool) {
	v := "0"
	if on {
		v = "1"
	}
	if err := os.WriteFile(filepath.Join(r.dir, "tracing_on"), []byte(v), 0o600); err != nil { //nolint:gosec // G703: the cell's own trace instance
		r.log.Warn("disk.record.pause", "on", on, "err", err)
	}
}

// Record empties the host's page cache, once the disk holds what the build
// wrote, and records what is read from then on: the app that starts next reads
// the disk as it will on a host made from it. Called again, it does nothing. A
// host that cannot record says why and works as before.
func (r *Recorder) Record(ctx context.Context) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.app {
		return
	}
	r.app = true
	if r.stop != nil {
		r.finish(r.file + buildSuffix)
	}
	began := time.Now()
	if err := forget(ctx); err != nil {
		r.log.Warn("disk.record.off", "err", err)
		return
	}
	if err := r.begin(maxBlocks); err != nil {
		r.log.Warn("disk.record.off", "err", err)
		return
	}
	r.log.Info("disk.record", "ms", time.Since(began).Milliseconds())
}

func (r *Recorder) begin(limit int) error {
	d, err := diskOf(r.path)
	if err != nil {
		return err
	}
	fd, size, err := d.open()
	if err != nil {
		return err
	}
	_ = unix.Close(fd)
	if _, err := os.Stat(filepath.Join(tracefs, "events")); err != nil {
		if err := unix.Mount("nodev", tracefs, "tracefs", unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, ""); err != nil {
			return fmt.Errorf("diskwarm: tracefs: %w", err)
		}
	}
	// A trace instance of the cell's own: nothing else on the host shares its
	// events or its buffer.
	dir := filepath.Join(tracefs, "instances", instance)
	_ = os.Remove(dir)
	if err := os.Mkdir(dir, 0o700); err != nil {
		return fmt.Errorf("diskwarm: trace instance: %w", err)
	}
	set := func(name, value string) error {
		return os.WriteFile(filepath.Join(dir, name), []byte(value), 0o600)
	}
	err = errors.Join(
		set("buffer_size_kb", "4096"),
		set("events/block/block_rq_issue/filter", fmt.Sprintf(`dev == %d && rwbs ~ "R*"`, d.major<<20|d.minor)),
		set("events/block/block_rq_issue/enable", "1"),
		set("tracing_on", "1"),
	)
	if err != nil {
		_ = os.Remove(dir)
		return fmt.Errorf("diskwarm: trace: %w", err)
	}
	pipe, err := unix.Open(filepath.Join(dir, "trace_pipe"), unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		_ = os.Remove(dir)
		return fmt.Errorf("diskwarm: trace pipe: %w", err)
	}
	r.stop, r.done, r.dir, r.size = make(chan struct{}), make(chan recorded, 1), dir, size
	go collect(pipe, r.stop, r.done, limit)
	return nil
}

// collect reads the trace until stop is closed and the buffer is empty.
func collect(pipe int, stop <-chan struct{}, done chan<- recorded, limit int) {
	defer func() { _ = unix.Close(pipe) }()
	rec := recorded{limit: limit}
	var rest string
	buf := make([]byte, 64<<10)
	for last := false; ; {
		n, err := unix.Read(pipe, buf)
		if n > 0 {
			lines := strings.Split(rest+string(buf[:n]), "\n")
			rest = lines[len(lines)-1]
			for _, l := range lines[:len(lines)-1] {
				if off, size, ok := issued(l); ok {
					rec.add(off, size)
				}
			}
			continue
		}
		// The buffer is empty. Once stopped, it is read a last time: what came
		// in while this waited is still in it.
		if last || (err != nil && !errors.Is(err, unix.EAGAIN) && !errors.Is(err, unix.EINTR)) {
			done <- rec
			return
		}
		select {
		case <-stop:
			last = true
		case <-time.After(pollEvery):
		}
	}
}

// issuedAt is the position of a block_rq_issue line: "253,32 RA 4096 () 294936 + 8 ...".
var issuedAt = regexp.MustCompile(`block_rq_issue: \d+,\d+ R\w* \d+ \(.*?\) (\d+) \+ (\d+) `)

// issued is the read a trace line reports, in bytes.
func issued(line string) (off, size int64, ok bool) {
	m := issuedAt.FindStringSubmatch(line)
	if m == nil {
		return 0, 0, false
	}
	at, err1 := strconv.ParseInt(m[1], 10, 64)
	n, err2 := strconv.ParseInt(m[2], 10, 64)
	return at * sector, n * sector, err1 == nil && err2 == nil
}

// forget writes what is in memory to the disk and drops the page cache.
func forget(ctx context.Context) error {
	synced := make(chan struct{})
	go func() {
		unix.Sync()
		close(synced)
	}()
	late := time.NewTimer(dropWithin)
	defer late.Stop()
	select {
	case <-synced:
	case <-ctx.Done():
		return ctx.Err()
	case <-late.C:
		return fmt.Errorf("diskwarm: the disk did not take what the build wrote in %s", dropWithin)
	}
	return os.WriteFile("/proc/sys/vm/drop_caches", []byte("3"), 0o600)
}

// ReadBuild reads the build's list back for a build that is about to need it.
// It returns when the blocks are read or ctx ends: a pull request that takes
// the template's image never asks, so its app's boot has the disk alone. Read
// whole once, it is not read again; a build that ended first leaves it to the
// next one.
func (r *Recorder) ReadBuild(ctx context.Context) {
	if r != nil {
		r.readBuild.do(ctx, func() { Read(ctx, r.log, r.file+buildSuffix, r.path) })
	}
}

// Save stops recording and writes the list beside the state the host's disk
// keeps. Nothing recorded: nothing written, and an older list stays.
func (r *Recorder) Save() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stop == nil {
		return
	}
	// A boot that never got to the app leaves the build's reads alone.
	if r.app {
		r.finish(r.file)
	} else {
		r.finish(r.file + buildSuffix)
	}
}

// finish ends the recording that runs and writes its list to file.
func (r *Recorder) finish(file string) {
	r.trace(false)
	close(r.stop)
	rec := <-r.done
	r.stop = nil
	_ = os.WriteFile(filepath.Join(r.dir, "events", "block", "block_rq_issue", "enable"), []byte("0"), 0o600) //nolint:gosec // G703: the cell's own trace instance
	if err := os.Remove(r.dir); err != nil {                                                                  //nolint:gosec // G703: as above
		r.log.Warn("disk.record.instance_left", "err", err)
	}
	ranges := rec.ranges()
	if len(ranges) == 0 {
		r.log.Warn("disk.record.empty")
		return
	}
	if err := r.write(file, ranges); err != nil {
		r.log.Warn("disk.record.failed", "err", err)
		return
	}
	r.log.Info("disk.recorded", "list", filepath.Base(file), "blocks", len(rec.order), "bytes", int64(len(rec.order))*Block, "ranges", len(ranges))
}

func (r *Recorder) write(file string, ranges []Range) error {
	part := file + ".part"
	f, err := os.OpenFile(part, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600) //nolint:gosec // G304: the cell's own file in its state directory
	if err != nil {
		return err
	}
	if err := errors.Join(encode(f, r.size, ranges), f.Sync(), f.Close()); err != nil {
		_ = os.Remove(part) //nolint:gosec // G703: the cell's own list in its state directory
		return err
	}
	return os.Rename(part, file) //nolint:gosec // G703: the cell's own list in its state directory
}
