package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strconv"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/metrics"
)

// observeDriver wraps the cell's driver and its parts with metrics
// (driver.Observed), then turns memory admission on when the parts carry a
// memory budget (ADR-070). A cell that requires admission
// (RequireMemoryAdmission) and has no budget part or no figure refuses to
// start: it never falls back to free slots without a word.
func observeDriver(cfg *agent.Config, st settings, reg *metrics.Registry, log *slog.Logger, host func() (hostMemory, error)) error {
	cfg.Driver, cfg.Parts = driver.Observed(cfg.Driver, cfg.Parts, reg, log)
	if cfg.Parts.Memory == nil || !st.MemoryAdmission {
		if cfg.RequireMemoryAdmission {
			return fmt.Errorf("%w: the %s driver gives no memory budget, or -memory-admission is off", driver.ErrResourceEnforcement, cfg.Driver.Kind())
		}
		return nil
	}
	b, err := allocatableMemoryMB(st.MemoryAllocatableMB, st.MemoryReserveMB, host)
	if err != nil {
		if cfg.RequireMemoryAdmission {
			return fmt.Errorf("%w: %w", driver.ErrResourceEnforcement, err)
		}
		// Never a guess: without a figure the cell admits by free slots, as before.
		log.Warn("memory.admission_off", "err", err)
		return nil
	}
	cfg.MemoryAllocatableMB = b.AllocatableMB
	log.Info("memory.admission", "allocatableMb", b.AllocatableMB, "reserveMb", b.ReserveMB, "reserveFrom", b.From, "hostTotalMb", b.TotalMB, "hostInUseMb", b.InUseMB)
	return nil
}

// memoryReserveAuto is -memory-reserve-mb's default: the reserve is what the
// host already uses when the cell starts plus memoryHeadroomMB, so a shared
// host's other processes keep their memory.
const memoryReserveAuto = -1

// memoryHeadroomMB is what the cell leaves on top of what is in use: Docker,
// the cell, the egress and mirror containers as they grow.
const memoryHeadroomMB = 1024

// hostMemory is what /proc/meminfo says of the host, in MB.
type hostMemory struct {
	TotalMB, AvailableMB int
}

// memoryBudget is what the cell may commit to claims and how it got there.
type memoryBudget struct {
	AllocatableMB int
	// ReserveMB is what it left to the host; From says how it was chosen:
	// "-memory-allocatable-mb", "-memory-reserve-mb" or "in use at start".
	ReserveMB int
	From      string
	// TotalMB and InUseMB are the host's (0 with -memory-allocatable-mb).
	TotalMB, InUseMB int
}

// allocatableMemoryMB is what the cell may commit to claims (ADR-070): the
// operator's figure when set, else the host's memory less the reserve. The
// reserve is the operator's when set, else what the host's other processes
// already use at start plus memoryHeadroomMB: a host the cell shares with
// the customer's own services is never committed under them. It is read once,
// at start: a cell restarted while its claims still run reserves their memory
// too, until its next start, which errs on the host's side.
func allocatableMemoryMB(set, reserve int, host func() (hostMemory, error)) (memoryBudget, error) {
	if set < 0 || reserve < memoryReserveAuto {
		return memoryBudget{}, errors.New("memory: -memory-allocatable-mb and -memory-reserve-mb may not be negative")
	}
	if set > 0 {
		return memoryBudget{AllocatableMB: set, From: "-memory-allocatable-mb"}, nil
	}
	mem, err := host()
	if err != nil {
		return memoryBudget{}, err
	}
	b := memoryBudget{ReserveMB: reserve, From: "-memory-reserve-mb", TotalMB: mem.TotalMB, InUseMB: max(mem.TotalMB-mem.AvailableMB, 0)}
	if reserve == memoryReserveAuto {
		b.ReserveMB, b.From = b.InUseMB+memoryHeadroomMB, "in use at start"
	}
	if b.AllocatableMB = mem.TotalMB - b.ReserveMB; b.AllocatableMB <= 0 {
		return memoryBudget{}, fmt.Errorf("memory: the host's %d MB leave nothing past the %d MB reserve", mem.TotalMB, b.ReserveMB)
	}
	return b, nil
}

// readHostMemory reads MemTotal and MemAvailable from /proc/meminfo (Linux).
func readHostMemory() (hostMemory, error) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return hostMemory{}, fmt.Errorf("memory: %w (set -memory-allocatable-mb)", err)
	}
	defer func() { _ = f.Close() }()
	return parseHostMemory(f)
}

// parseHostMemory reads the "MemTotal: N kB" and "MemAvailable: N kB" lines
// of a meminfo.
func parseHostMemory(r io.Reader) (hostMemory, error) {
	var m hostMemory
	seen := map[string]bool{}
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) != 3 || fields[2] != "kB" || (fields[0] != "MemTotal:" && fields[0] != "MemAvailable:") {
			continue
		}
		kb, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil || kb < 0 || fields[0] == "MemTotal:" && kb == 0 {
			return hostMemory{}, fmt.Errorf("memory: %s %q", strings.TrimSuffix(fields[0], ":"), fields[1])
		}
		if fields[0] == "MemTotal:" {
			m.TotalMB = int(kb / 1024)
		} else {
			m.AvailableMB = int(kb / 1024)
		}
		seen[fields[0]] = true
	}
	if err := sc.Err(); err != nil {
		return hostMemory{}, err
	}
	if !seen["MemTotal:"] {
		return hostMemory{}, errors.New("memory: no MemTotal in /proc/meminfo")
	}
	if !seen["MemAvailable:"] {
		return hostMemory{}, errors.New("memory: no MemAvailable in /proc/meminfo (set -memory-reserve-mb or -memory-allocatable-mb)")
	}
	return m, nil
}
