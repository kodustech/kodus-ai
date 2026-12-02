package dockergvisor

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// The bounds of the evidence an export failure puts in the build's error: the
// error reaches the hub (the build's output tail is the blocker's log tail),
// the host's journal and its kernel log do not outlive the host.
const (
	evidenceRegistryLines = 10
	evidenceKernelLines   = 10
	evidenceLineMax       = 300
	evidenceReadTimeout   = 10 * time.Second
)

// kernelOOMMarkers are the substrings of the kernel's out-of-memory lines
// (the cgroup's kill, the global OOM killer, the reaper).
var kernelOOMMarkers = []string{"out of memory", "oom-kill", "oom_reaper", "killed process", "oom_kill_process"}

// exportEvidence is what outlives the host for a push that failed: the
// registry's last log lines, the kernel's OOM lines since the build started,
// and the memory the host had left. Every line is redacted with the token
// patterns and clipped; a source that could not be read says so in a line,
// since an absent line would read as "nothing happened".
func (d *Driver) exportEvidence(ctx context.Context, since time.Time, registryLog []string) []string {
	var out []string
	for _, l := range lastN(registryLog, evidenceRegistryLines) {
		out = append(out, "kodus evidence: registry log: "+evidenceLine(l))
	}
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), evidenceReadTimeout)
	defer cancel()
	raw, err := d.readKernelLog(rctx)
	switch {
	case err != nil:
		out = append(out, "kodus evidence: kernel log unavailable: "+evidenceLine(err.Error()))
	default:
		oom := kernelOOMLines(raw, since, evidenceKernelLines)
		if len(oom) == 0 {
			out = append(out, "kodus evidence: kernel log: no out-of-memory line since the build started")
		}
		for _, l := range oom {
			out = append(out, "kodus evidence: kernel: "+evidenceLine(l))
		}
	}
	if n, err := d.readMemAvailable(); err == nil {
		out = append(out, fmt.Sprintf("kodus evidence: host memory available: %s", gbOrUnknown(n)))
	} else {
		out = append(out, "kodus evidence: host memory available: unknown")
	}
	return out
}

func evidenceLine(s string) string {
	s, _ = redact.Patterns(strings.TrimSpace(s))
	s, _ = redact.Clip(s, evidenceLineMax)
	return s
}

func lastN(lines []string, n int) []string {
	return lines[max(0, len(lines)-n):]
}

// kernelOOMLines are the last n out-of-memory lines of a dmesg output (read
// with ISO timestamps) not older than since. A line whose time cannot be read
// is kept: it is more evidence, not less.
func kernelOOMLines(raw []byte, since time.Time, n int) []string {
	var hits []string
	sc := bufio.NewScanner(bytes.NewReader(raw))
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		low := strings.ToLower(line)
		match := false
		for _, m := range kernelOOMMarkers {
			if strings.Contains(low, m) {
				match = true
				break
			}
		}
		if !match {
			continue
		}
		if at, ok := dmesgTime(line); ok && at.Before(since) {
			continue
		}
		hits = append(hits, line)
	}
	return lastN(hits, n)
}

// dmesgTime reads the leading ISO 8601 timestamp of `dmesg --time-format iso`
// ("2026-12-02T10:11:12,123456+00:00 ...").
func dmesgTime(line string) (time.Time, bool) {
	end := strings.IndexByte(line, ' ')
	if end < 20 {
		return time.Time{}, false
	}
	ts := strings.Replace(line[:end], ",", ".", 1)
	for _, layout := range []string{"2006-01-02T15:04:05.999999999-07:00", "2006-01-02T15:04:05-07:00"} {
		if t, err := time.Parse(layout, ts); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func (d *Driver) readKernelLog(ctx context.Context) ([]byte, error) {
	if d.hooks != nil && d.hooks.kernelLog != nil {
		return d.hooks.kernelLog(ctx)
	}
	out, err := exec.CommandContext(ctx, "dmesg", "--time-format", "iso").Output() //nolint:gosec // G204: a fixed binary and fixed argv, no shell
	if err != nil {
		return nil, fmt.Errorf("dmesg: %w", err)
	}
	return out, nil
}

func (d *Driver) readMemAvailable() (int64, error) {
	if d.hooks != nil && d.hooks.memAvailable != nil {
		return d.hooks.memAvailable()
	}
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return -1, err
	}
	return memAvailableFrom(b)
}

// memAvailableFrom reads MemAvailable of /proc/meminfo, in bytes.
func memAvailableFrom(b []byte) (int64, error) {
	for _, l := range strings.Split(string(b), "\n") {
		if rest, ok := strings.CutPrefix(l, "MemAvailable:"); ok {
			f := strings.Fields(rest)
			if len(f) == 0 {
				break
			}
			kb, err := strconv.ParseInt(f[0], 10, 64)
			if err != nil || kb < 0 {
				break
			}
			return kb * 1024, nil
		}
	}
	return -1, fmt.Errorf("MemAvailable not found")
}
