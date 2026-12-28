//go:build unix

package agent

import (
	"context"
	"sync"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/provenance"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

type recSealer struct {
	mu sync.Mutex
	n  int
}

func (r *recSealer) Seal(context.Context) error { r.mu.Lock(); r.n++; r.mu.Unlock(); return nil }
func (r *recSealer) count() int                 { r.mu.Lock(); defer r.mu.Unlock(); return r.n }

// A fleet cell with no claim live acks cell.seal and starts the host's seal once.
func TestCellSealOnAFleetCellStartsTheHostSeal(t *testing.T) {
	s := &recSealer{}
	h := newHarness(t, func(c *Config) { c.HostSeal = s })
	if err := h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}); err != nil {
		t.Fatal(err)
	}
	h.a.Wait()
	if s.count() != 1 {
		t.Fatalf("seal started %d times", s.count())
	}
}

// A cell that is not installed in fleet mode refuses, and starts nothing.
func TestCellSealIsRefusedOnACellThatIsNotAFleetHost(t *testing.T) {
	h := newHarness(t)
	if got := nackCode(h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{})); got != "not_fleet" {
		t.Fatalf("nack %q, want not_fleet", got)
	}
}

// A claim that is live holds the host: the cell refuses and the seal does not start.
func TestCellSealIsRefusedWhileAClaimIsLive(t *testing.T) {
	s := &recSealer{}
	h := newHarness(t, func(c *Config) { c.HostSeal = s })
	h.ready("claim-1")
	if got := nackCode(h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{})); got != "claim_live" {
		t.Fatalf("nack %q, want claim_live", got)
	}
	h.a.Wait()
	if s.count() != 0 {
		t.Fatalf("seal started with a claim live")
	}
}

// dev, 2026-11-26: the setup claim was released once its bake was acked and the
// template's seal came 4 minutes later, while the bake still exported its images.
// The seal stopped the cell, the bake died and the template was saved with an
// empty catalog: every host made from it built cold. A bake in progress holds
// the host as a live claim does.
func TestCellSealIsRefusedWhileABakeIsInProgress(t *testing.T) {
	s := &recSealer{}
	h := newHarness(t, func(c *Config) { c.HostSeal = s })
	finish, ok := h.a.origin.Reserve("org-1", "env-1")
	if !ok {
		t.Fatal("no reservation")
	}
	if got := nackCode(h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{})); got != "bake_running" {
		t.Fatalf("nack %q, want bake_running", got)
	}
	h.a.Wait()
	if s.count() != 0 {
		t.Fatalf("seal started with a bake in progress")
	}
	finish()
	if err := h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}); err != nil {
		t.Fatalf("seal refused once the bake ended: %v", err)
	}
	h.a.Wait()
	if s.count() != 1 {
		t.Fatalf("seal started %d times after the bake ended", s.count())
	}
}

// The seal saves the template's disk as it is, so the cell discards the unused
// blocks first (fstrim): the trim runs before the seal starts, and a trim that
// fails does not stop the seal.
func TestCellSealTrimsTheBuildStateDiskBeforeSealing(t *testing.T) {
	for _, trimErr := range []error{nil, context.DeadlineExceeded} {
		var order []string
		s := &orderSealer{order: &order}
		h := newHarness(t, func(c *Config) {
			c.HostSeal = s
			c.DiskWatch = &DiskWatch{
				Free: func() (uint64, error) { return 1 << 40, nil }, MinFreeBytes: 1 << 30,
				Trim: func(context.Context) (uint64, error) { order = append(order, "fstrim"); return 5 << 30, trimErr },
			}
		})
		if err := h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}); err != nil {
			t.Fatal(err)
		}
		h.a.Wait()
		if len(order) != 2 || order[0] != "fstrim" || order[1] != "seal" {
			t.Fatalf("trimErr=%v: order %v, want [fstrim seal]", trimErr, order)
		}
	}
}

type orderSealer struct{ order *[]string }

func (o *orderSealer) Seal(context.Context) error { *o.order = append(*o.order, "seal"); return nil }

type recKeeper struct {
	mu      sync.Mutex
	n       int
	release chan struct{}
	err     error
	// out is what a keep reports; nil is one image written and kept of one wanted.
	out *driver.BakeImagesKept
}

func (k *recKeeper) KeepBakeImages(context.Context) (driver.BakeImagesKept, error) {
	<-k.release
	k.mu.Lock()
	k.n++
	k.mu.Unlock()
	if k.out != nil {
		return *k.out, k.err
	}
	return driver.BakeImagesKept{Wrote: 1, Kept: 1, Wanted: 1}, k.err
}
func (k *recKeeper) count() int { k.mu.Lock(); defer k.mu.Unlock(); return k.n }

// dev, 2026-11-29: a provider saved the template's disk without the bake's image (it
// keeps the cell's state directory, not Docker's images), so every Run host made
// from it built the environment again. The cell writes the bakes' images to the
// state directory before the seal, refusing it as busy meanwhile, and the seal
// goes once they are written, also when the write failed (the template then
// keeps its build state).
func TestCellSealWaitsForTheBakeImagesToBeKept(t *testing.T) {
	for _, keepErr := range []error{nil, context.DeadlineExceeded} {
		s := &recSealer{}
		k := &recKeeper{release: make(chan struct{}), err: keepErr}
		h := newHarness(t, func(c *Config) { c.HostSeal = s; c.Parts.BakeKeeper = k })
		if got := nackCode(h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{})); got != "bake_running" {
			t.Fatalf("nack %q while the images are written, want bake_running", got)
		}
		if got := nackCode(h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{})); got != "bake_running" {
			t.Fatalf("second ask: nack %q, want bake_running", got)
		}
		close(k.release)
		h.a.Wait()
		if k.count() != 1 {
			t.Fatalf("images kept %d times, want once", k.count())
		}
		if s.count() != 0 {
			t.Fatal("the seal started before it was asked again")
		}
		if err := h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}); err != nil {
			t.Fatalf("seal refused once the images were kept (keep err %v): %v", keepErr, err)
		}
		h.a.Wait()
		if s.count() != 1 || k.count() != 1 {
			t.Fatalf("seal %d, keep %d after the images were kept", s.count(), k.count())
		}
	}
}

// A bake that starts after the keep finished (the seal was refused while it
// ran, its images recorded afterwards, the seal asked again) is not in the
// tarballs the first keep wrote: the keep runs again before the seal goes.
func TestCellSealKeepsAgainTheImagesOfABakeThatFinishedAfterTheKeep(t *testing.T) {
	s := &recSealer{}
	k := &recKeeper{release: make(chan struct{})}
	close(k.release)
	h := newHarness(t, func(c *Config) { c.HostSeal = s; c.Parts.BakeKeeper = k })
	ask := func() error { return h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}) }
	if got := nackCode(ask()); got != "bake_running" {
		t.Fatalf("first ask: nack %q, want bake_running", got)
	}
	h.a.Wait()
	// A bake finishes after the keep: its image is recorded now.
	h.a.origin.Add("image-late", provenance.Image{OrgID: "org-1", EnvironmentID: "env-1", SHA: "abc"}, true)
	if got := nackCode(ask()); got != "bake_running" {
		t.Fatalf("ask after a new bake: nack %q, want bake_running (kept again first)", got)
	}
	h.a.Wait()
	if k.count() != 2 {
		t.Fatalf("images kept %d times, want 2 (once per set of baked images)", k.count())
	}
	if err := ask(); err != nil {
		t.Fatalf("seal refused once the new bake's images were kept: %v", err)
	}
	h.a.Wait()
	if s.count() != 1 || k.count() != 2 {
		t.Fatalf("seal %d, keep %d", s.count(), k.count())
	}
}
