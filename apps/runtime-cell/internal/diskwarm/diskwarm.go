// Package diskwarm makes a host restored from a snapshot read its disk the
// fast way before anything on it needs it.
//
// A restored disk is filled from the provider's storage as it is read. One
// small read of a block nobody read yet takes up to 170 ms, while large reads
// in parallel take in hundreds of MB/s (agent37, 2026-12-22). An app's boot
// is tens of thousands of small reads one after another: the same image took
// 112 to 261 s to answer on a fresh host and 84 s once its blocks were there.
//
// So the host an environment's template is saved from records which blocks its
// build's steps read of the disk it was itself restored from, and which its
// app's boot reads (Recorder: the app starts with nothing in memory), and
// leaves the list on the disk it saves. Every host made from that disk reads
// the list first (Read), while its claim's code downloads. The list names
// positions on the disk, never contents. Without one, or off Linux, nothing
// is read ahead and the host boots as before.
package diskwarm

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
	"sync"
)

const (
	// Block is the unit of the list, in bytes.
	Block = 128 << 10
	// maxBlocks bounds a list (8 GiB of disk).
	maxBlocks = 8 << 30 / Block
	// maxRun is the longest range one read takes, in blocks (1 MiB).
	maxRun = 8
	// buildBlocks bounds the build's list (4 GiB): it is read beside the build
	// that needs it.
	buildBlocks = maxBlocks / 2
	// buildSuffix names the build's list beside the app's.
	buildSuffix = "-build"
	// phase is how many blocks, in the order they were first read, are read
	// back before the next ones: within it they are read in disk order, in
	// long runs.
	phase = 4096
	// maxGap is how many blocks nobody read may join two runs into one read.
	maxGap = 1

	header = "kodus-hot-blocks/1"
)

// wholeOnce does a piece of work until one try gets to its end: a try whose ctx
// ends first leaves it to the next. One at a time.
type wholeOnce struct {
	mu   sync.Mutex
	done bool
}

func (o *wholeOnce) do(ctx context.Context, work func()) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.done || ctx.Err() != nil {
		return
	}
	work()
	o.done = ctx.Err() == nil
}

// Range is Count blocks from Start on.
type Range struct{ Start, Count int64 }

// recorded is the blocks read so far, in the order they were first read.
type recorded struct {
	seen  map[int64]struct{}
	order []int64
	// limit is how many blocks it takes; zero: maxBlocks.
	limit int
}

// add records a read of n bytes at off.
func (r *recorded) add(off, n int64) {
	if n <= 0 || off < 0 {
		return
	}
	if r.seen == nil {
		r.seen = map[int64]struct{}{}
	}
	limit := r.limit
	if limit == 0 {
		limit = maxBlocks
	}
	for b := off / Block; b <= (off+n-1)/Block && len(r.order) < limit; b++ {
		if _, ok := r.seen[b]; !ok {
			r.seen[b] = struct{}{}
			r.order = append(r.order, b)
		}
	}
}

// ranges is what to read back: the first blocks the boot read first, each
// phase in disk order and joined into runs.
func (r *recorded) ranges() []Range {
	var out []Range
	for from := 0; from < len(r.order); from += phase {
		blocks := slices.Clone(r.order[from:min(from+phase, len(r.order))])
		slices.Sort(blocks)
		first := len(out)
		for _, b := range blocks {
			if len(out) > first {
				last := &out[len(out)-1]
				if run := b - last.Start + 1; b <= last.Start+last.Count+maxGap && run <= maxRun {
					last.Count = run
					continue
				}
			}
			out = append(out, Range{Start: b, Count: 1})
		}
	}
	return out
}

// encode writes the list of a disk of size bytes.
func encode(w io.Writer, size int64, ranges []Range) error {
	b := bufio.NewWriter(w)
	_, _ = fmt.Fprintf(b, "%s %d\n", header, size)
	for _, r := range ranges {
		_, _ = fmt.Fprintf(b, "%d %d\n", r.Start, r.Count)
	}
	return b.Flush()
}

// errOtherDisk: the list is of a disk of another size, so not of this one.
var errOtherDisk = errors.New("diskwarm: the list is of another disk")

// decode reads the list of a disk of size bytes. Whatever wrote the file, no
// range leaves the disk and no more than maxBlocks are named.
func decode(r io.Reader, size int64) ([]Range, error) {
	s := bufio.NewScanner(r)
	if !s.Scan() {
		return nil, errors.New("diskwarm: an empty list")
	}
	name, of, _ := strings.Cut(s.Text(), " ")
	if name != header {
		return nil, errors.New("diskwarm: not a list")
	}
	if n, err := strconv.ParseInt(of, 10, 64); err != nil || n != size {
		return nil, errOtherDisk
	}
	var out []Range
	total := int64(0)
	for s.Scan() {
		a, b, _ := strings.Cut(s.Text(), " ")
		start, err1 := strconv.ParseInt(a, 10, 64)
		count, err2 := strconv.ParseInt(b, 10, 64)
		if err1 != nil || err2 != nil || start < 0 || count < 1 || count > maxRun || start > size/Block {
			return nil, fmt.Errorf("diskwarm: line %d is not a range", len(out)+2)
		}
		if total += count; total > maxBlocks {
			break
		}
		out = append(out, Range{Start: start, Count: count})
	}
	return out, s.Err()
}
