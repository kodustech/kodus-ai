package dockergvisor

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// A claim may ask a size of its own (claim.acquire size): every build and
// service of its workload then gets that memory and those CPUs instead of
// Config.MemLimit and Config.CPUs, never more than Config.MemMax and
// Config.CPUsMax. The size lives in the machine's state (machineState), set
// at Create and dropped at Destroy, so no claim's size reaches another's.

// memSize is a docker memory value: a number, then b, k, m, g, t (binary
// multiples), optionally followed by "i" and "b" ("4g", "512m", "16GiB").
var memSize = regexp.MustCompile(`^([0-9]+(?:\.[0-9]+)?) ?([bkmgt])?i?b?$`)

// parseMemMB reads a docker memory value as whole MB, rounded down.
func parseMemMB(s string) (int, error) {
	m := memSize.FindStringSubmatch(strings.ToLower(strings.TrimSpace(s)))
	if m == nil {
		return 0, fmt.Errorf("dockergvisor: memory %q is not a docker memory value (4g, 512m)", s)
	}
	n, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, fmt.Errorf("dockergvisor: memory %q: %w", s, err)
	}
	mult := map[string]float64{"": 1, "b": 1, "k": 1 << 10, "m": 1 << 20, "g": 1 << 30, "t": 1 << 40}[m[2]]
	mb := math.Floor(n * mult / (1 << 20))
	if mb < 1 || mb > math.MaxInt32 {
		return 0, fmt.Errorf("dockergvisor: memory %q is out of range", s)
	}
	return int(mb), nil
}

// parseCPUs reads a docker --cpus value ("2", "1.5") and the whole CPUs in it.
func parseCPUs(s string) (int, error) {
	n, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil || n <= 0 || n > 1024 {
		return 0, fmt.Errorf("dockergvisor: cpus %q is not a positive number", s)
	}
	return max(int(math.Floor(n)), 1), nil
}

// maxClaimSize is the largest size the cell grants one claim: MemMax and
// CPUsMax, or the defaults when they are unset. It refuses a maximum below
// the default, which every claim that asks no size gets.
func maxClaimSize(cfg Config) (driver.ClaimSize, error) {
	defMem, err := parseMemMB(cfg.MemLimit)
	if err != nil {
		return driver.ClaimSize{}, err
	}
	defCPUs, err := parseCPUs(cfg.CPUs)
	if err != nil {
		return driver.ClaimSize{}, err
	}
	// Unset, the ceiling is the host's: a claim that asks a size gets what
	// the host can give, one that asks none still gets the default.
	out := driver.ClaimSize{MemoryMB: max(defMem, cfg.HostMemoryMB), CPUs: max(defCPUs, cfg.HostCPUs)}
	if cfg.MemMax != "" {
		if out.MemoryMB, err = parseMemMB(cfg.MemMax); err != nil {
			return driver.ClaimSize{}, err
		}
		if out.MemoryMB < defMem {
			return driver.ClaimSize{}, fmt.Errorf("dockergvisor: the memory maximum %s is below the default %s", cfg.MemMax, cfg.MemLimit)
		}
	}
	if cfg.CPUsMax != 0 {
		if cfg.CPUsMax < defCPUs {
			return driver.ClaimSize{}, fmt.Errorf("dockergvisor: the CPU maximum %d is below the default %s", cfg.CPUsMax, cfg.CPUs)
		}
		out.CPUs = cfg.CPUsMax
	}
	return out, nil
}

// grantedCPUs is the CPUs a claim's workload runs on for the CPUs it asked: what it asked, never more than the host
// has (Config.HostCPUs, when known). A claim asks more than the host has only when -gvisor-cpus-max is set above it:
// CPU is a share, so the workload runs on the host's CPUs, slower, and is never refused or killed for it. Memory is
// never stretched this way: maxClaimSize still refuses a size above the memory ceiling. docker refuses a --cpus above
// the host's count, and a cgroup quota above it bounds nothing.
func (d *Driver) grantedCPUs(asked int) int {
	if d.cfg.HostCPUs > 0 && asked > d.cfg.HostCPUs {
		return d.cfg.HostCPUs
	}
	return asked
}

// noteCPUs logs, once per claim group, a claim that asked more CPUs than the host has: the report of a slow Run on a
// small host starts here.
func (d *Driver) noteCPUs(group string, size driver.ClaimSize) {
	if size.CPUs <= 0 || d.grantedCPUs(size.CPUs) == size.CPUs {
		return
	}
	if _, seen := d.cpusNoted.LoadOrStore(group, struct{}{}); seen {
		return
	}
	d.log().Info("claim.cpus_granted", "group", group, "asked_cpus", size.CPUs, "granted_cpus", d.grantedCPUs(size.CPUs), "host_cpus", d.cfg.HostCPUs)
}

// limits are the memory and CPUs the machine's builds and services get: the
// size its claim asked, field by field (CPUs never above the host's), else the cell's default.
func (d *Driver) limits(machine string) (mem, cpus string) {
	mem, cpus = d.cfg.MemLimit, d.cfg.CPUs
	s := d.peek(machine).size
	if s.MemoryMB > 0 {
		mem = fmt.Sprintf("%dm", s.MemoryMB)
	}
	if s.CPUs > 0 {
		cpus = strconv.Itoa(d.grantedCPUs(s.CPUs))
	}
	return mem, cpus
}

// minPids is the task cap of a claim of up to 8 GiB, and mbPerPid the memory
// a larger one brings per task of its cap.
const (
	minPids  = 2048
	mbPerPid = 4
)

// pidsFor is the most tasks a claim of memMB may hold: Config.PidsLimit when
// set, else its memory over mbPerPid, never under minPids. A fixed 2048 was
// the cap of a 28 GiB claim too: an environment that runs its emulators and
// its test runner in one container filled it, and docker exec could not start
// in there ("nsexec: unable to spawn stage-1: Resource temporarily
// unavailable"), so the suite engine lost a runner that was alive.
func (d *Driver) pidsFor(memMB int) int {
	if d.cfg.PidsLimit > 0 {
		return d.cfg.PidsLimit
	}
	return max(minPids, memMB/mbPerPid)
}

// pidsOf is the task cap of one container of the machine's claim: the one its
// limit group holds (read back from the holder, so a restarted cell keeps it),
// else, without claim limits, pidsFor the size the claim asked.
func (d *Driver) pidsOf(machine string, g limitGroup) int {
	if g.limits.Pids > 0 {
		return int(g.limits.Pids)
	}
	mem := d.defaultMemMB
	if s := d.peek(machine).size; s.MemoryMB > 0 {
		mem = s.MemoryMB
	}
	return d.pidsFor(mem)
}

// defaultReadyMB is the least ceiling SettleReady leaves a ready claim under
// claim limits when -gvisor-mem-ready is unset.
const defaultReadyMB = 2048

// ClaimMemory is what a claim is counted for on this host (ADR-070): its
// memory limit, booting or ready. Under claim limits the claim's aggregate
// parent holds every container of it to that, and SettleReady lowers the
// ceiling and the count of a ready claim to what it holds plus room. With no
// aggregate parent its services share that memory (sandbox.Options
// MemShared), so the count bounds what they may use: a ready claim used to
// be counted at Config.MemReady while each of its N services could take the
// whole limit, N times what admission counted (R3-02).
func (d *Driver) ClaimMemory(size driver.ClaimSize) driver.ClaimMemory {
	boot := d.defaultMemMB
	if size.MemoryMB > 0 {
		boot = size.MemoryMB
	}
	return driver.ClaimMemory{BootMB: boot, ReadyMB: boot}
}

var _ driver.MemoryBudget = (*Driver)(nil)
