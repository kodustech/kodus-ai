package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"slices"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver/fake"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/metrics"
)

func TestAllocatableMemory(t *testing.T) {
	host := func() (hostMemory, error) { return hostMemory{TotalMB: 15_800, AvailableMB: 15_000}, nil }
	if b, err := allocatableMemoryMB(0, 1024, host); err != nil || b.AllocatableMB != 14_776 || b.From != "-memory-reserve-mb" {
		t.Fatalf("host less reserve = %+v, %v", b, err)
	}
	if b, err := allocatableMemoryMB(12_000, 1024, host); err != nil || b.AllocatableMB != 12_000 {
		t.Fatalf("operator's figure = %+v, %v", b, err)
	}
	if b, err := allocatableMemoryMB(12_000, memoryReserveAuto, host); err != nil || b.AllocatableMB != 12_000 {
		t.Fatalf("operator's figure over the automatic reserve = %+v, %v", b, err)
	}
	if _, err := allocatableMemoryMB(0, 16_000, host); err == nil {
		t.Fatal("a reserve above the host took")
	}
	if _, err := allocatableMemoryMB(0, 1024, func() (hostMemory, error) { return hostMemory{}, errors.New("no meminfo") }); err == nil {
		t.Fatal("an unreadable host took")
	}
	if _, err := allocatableMemoryMB(-1, 1024, host); err == nil {
		t.Fatal("a negative figure took")
	}
	if _, err := allocatableMemoryMB(0, -2, host); err == nil {
		t.Fatal("a negative reserve took")
	}
}

// Threat: the cell commits a shared host's memory out from under the
// customer's own services. With no -memory-allocatable-mb or
// -memory-reserve-mb the admission used MemTotal less a fixed 1024 MB, as if
// the host were the cell's alone: on a 16 GB host whose other services use
// 10 GB the cell admitted claims for 14.4 GB and the kernel's OOM killer
// picked among the customer's processes. Now the default reserve is what the
// host already uses at start plus 1024 MB.
func TestTheCellNeverCommitsTheMemoryASharedHostsOtherServicesUse(t *testing.T) {
	meminfo := "MemTotal:       16384000 kB\nMemFree:         2048000 kB\nMemAvailable:    6144000 kB\nBuffers: 1 kB\n"
	mem, err := parseHostMemory(strings.NewReader(meminfo))
	if err != nil || mem != (hostMemory{TotalMB: 16_000, AvailableMB: 6_000}) {
		t.Fatalf("meminfo = %+v, %v", mem, err)
	}
	st, err := parseSettings(flag.NewFlagSet("cell", flag.ContinueOnError), nil)
	if err != nil {
		t.Fatal(err)
	}
	b, err := allocatableMemoryMB(st.MemoryAllocatableMB, st.MemoryReserveMB, func() (hostMemory, error) { return mem, nil })
	if err != nil {
		t.Fatal(err)
	}
	// 10 000 MB in use, 1024 MB of headroom: 4976 MB for claims.
	if b.AllocatableMB != 4_976 || b.ReserveMB != 11_024 || b.InUseMB != 10_000 || b.From != "in use at start" {
		t.Fatalf("default budget on a host using 10 GB of 16 = %+v, want 4976 MB allocatable", b)
	}
	// The operator's reserve still wins.
	st.MemoryReserveMB = 1024
	if b, err = allocatableMemoryMB(st.MemoryAllocatableMB, st.MemoryReserveMB, func() (hostMemory, error) { return mem, nil }); err != nil || b.AllocatableMB != 14_976 {
		t.Fatalf("an explicit -memory-reserve-mb 1024 = %+v, %v", b, err)
	}
}

func TestParseHostMemory(t *testing.T) {
	m, err := parseHostMemory(strings.NewReader("MemTotal:       16179288 kB\nMemFree:  1 kB\nMemAvailable: 1048576 kB\n"))
	if err != nil || m.TotalMB != 15_800 || m.AvailableMB != 1024 {
		t.Fatalf("meminfo = %+v, %v", m, err)
	}
	if _, err := parseHostMemory(strings.NewReader("MemFree: 1 kB\nMemAvailable: 1 kB\n")); err == nil {
		t.Fatal("no MemTotal took")
	}
	if _, err := parseHostMemory(strings.NewReader("MemTotal: 16179288 kB\n")); err == nil {
		t.Fatal("no MemAvailable took")
	}
}

// budget is a driver's memory budget part, as docker-gvisor's.
type budget struct{}

func (budget) ClaimMemory(driver.ClaimSize) driver.ClaimMemory {
	return driver.ClaimMemory{BootMB: 4096, ReadyMB: 1024}
}

// The cell wraps its driver in Observed before admission reads the budget: a
// wrapped driver still gives its budget, so admission stays on (a bare type
// assertion on the wrapper turned it off on the dev cell).
func TestAWrappedDriverStillGivesAdmissionItsMemoryBudget(t *testing.T) {
	cfg := agent.Config{Driver: fake.New(), Parts: driver.Parts{Memory: budget{}}, RequireMemoryAdmission: true}
	st := settings{MemoryAdmission: true, MemoryAllocatableMB: 8192}
	if err := observeDriver(&cfg, st, metrics.NewRegistry(), slog.New(slog.DiscardHandler), nil); err != nil {
		t.Fatal(err)
	}
	if cfg.Parts.Memory == nil || cfg.MemoryAllocatableMB != 8192 {
		t.Fatalf("admission after the wrapper: budget %v, allocatable %d MB", cfg.Parts.Memory, cfg.MemoryAllocatableMB)
	}
}

// A cell that requires memory admission refuses to start on a driver with no
// budget part, or with no figure to admit against, instead of admitting by
// free slots.
func TestRequiredAdmissionWithoutABudgetRefusesToStart(t *testing.T) {
	noFigure := func() (hostMemory, error) { return hostMemory{}, errors.New("no /proc/meminfo") }
	for name, cfg := range map[string]agent.Config{
		"no budget part": {Driver: fake.New(), RequireMemoryAdmission: true},
		"no figure":      {Driver: fake.New(), Parts: driver.Parts{Memory: budget{}}, RequireMemoryAdmission: true},
	} {
		err := observeDriver(&cfg, settings{MemoryAdmission: true}, metrics.NewRegistry(), slog.New(slog.DiscardHandler), noFigure)
		if !errors.Is(err, driver.ErrResourceEnforcement) {
			t.Errorf("%s: %v, want ErrResourceEnforcement", name, err)
		}
	}
	// Not required: the cell admits by free slots, as before.
	cfg := agent.Config{Driver: fake.New()}
	if err := observeDriver(&cfg, settings{MemoryAdmission: true}, metrics.NewRegistry(), slog.New(slog.DiscardHandler), noFigure); err != nil || cfg.MemoryAllocatableMB != 0 {
		t.Fatalf("an optional admission without a budget: %v, %d MB", err, cfg.MemoryAllocatableMB)
	}
}

// A cell restarted while its claims still run read their memory as the host's
// other processes': the reserve took it for good (until the next restart) and
// admission counted the readopted claims a second time, at their size. The
// reserve now leaves the cell's own claims out.
func TestARestartWithLiveClaimsNeitherShrinksCapacityNorDoubleCounts(t *testing.T) {
	idle := func() (hostMemory, error) { return hostMemory{TotalMB: 16000, AvailableMB: 14000}, nil }
	busy := func() (hostMemory, error) { return hostMemory{TotalMB: 16000, AvailableMB: 6000, ClaimsMB: 8000}, nil }
	fresh, err := allocatableMemoryMB(0, memoryReserveAuto, idle)
	if err != nil {
		t.Fatal(err)
	}
	restarted, err := allocatableMemoryMB(0, memoryReserveAuto, busy)
	if err != nil {
		t.Fatal(err)
	}
	if restarted.AllocatableMB != fresh.AllocatableMB || restarted.ReserveMB != 2000+memoryHeadroomMB {
		t.Fatalf("restarted with 8000 MB of live claims: %+v, a fresh start: %+v", restarted, fresh)
	}
}

// The claims' memory is read from the cell's own containers only (kodus.cell
// is this cell, with an org), and a reading that fails leaves it at 0: the
// reserve then errs on the host's side, as before.
func TestClaimsMemoryIsTheCellsOwnClaimContainers(t *testing.T) {
	var asked dockercli.Filters
	fake := fakeClaimMemory{ids: func(f dockercli.Filters) []string { asked = f; return []string{"a", "b"} }, bytes: 3 << 30}
	read := hostMemoryLessClaims(context.Background(), func() (hostMemory, error) { return hostMemory{TotalMB: 16000, AvailableMB: 6000}, nil }, fake, "cell-1")
	m, err := read()
	if err != nil || m.ClaimsMB != 3072 {
		t.Fatalf("got %+v, %v; want 3072 MB of claims", m, err)
	}
	if !slices.Equal(asked["label"], []string{"kodus.cell=cell-1", "kodus.org"}) {
		t.Fatalf("filters %v", asked)
	}
	fake.err = errors.New("daemon down")
	if m, err = hostMemoryLessClaims(context.Background(), func() (hostMemory, error) { return hostMemory{TotalMB: 16000, AvailableMB: 6000}, nil }, fake, "cell-1")(); err != nil || m.ClaimsMB != 0 {
		t.Fatalf("on a failed reading: %+v, %v", m, err)
	}
}

type fakeClaimMemory struct {
	ids   func(dockercli.Filters) []string
	bytes int64
	err   error
}

func (f fakeClaimMemory) IDs(_ context.Context, filters dockercli.Filters) ([]string, error) {
	return f.ids(filters), nil
}

func (f fakeClaimMemory) MemoryUsageBytes(context.Context, ...string) (int64, error) {
	return f.bytes, f.err
}
