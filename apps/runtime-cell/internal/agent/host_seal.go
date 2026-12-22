package agent

import (
	"context"
	"sort"
	"strings"
	"sync"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/hubclient"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// HostSealer starts the host's seal (cell-host.sh seal) detached from this
// process: the seal stops the cell itself, so it must outlive it.
type HostSealer interface {
	Seal(ctx context.Context) error
}

// cellSeal answers cell.seal, which the hub sends only to the cell of an
// environment template's setup host (bound key template:<org>/<env>). The
// cell refuses when it is not a fleet host (no HostSeal), a claim is live or
// a bake is in progress (the setup claim is released once its bake is acked,
// minutes before the bake has exported and recorded its images; a seal then
// stops the cell mid-bake and the template keeps no bake): the fleet asks
// again when the work is done. The ack comes first, the seal
// starts right after; once it runs the cell is stopped and its connection
// closes, which is how the fleet knows the seal finished.
func (a *Agent) cellSeal() error {
	if a.cfg.HostSeal == nil {
		return nack("not_fleet", "this cell is not installed as a fleet host and cannot seal itself")
	}
	for _, c := range a.claims.All() {
		if c.State() != claims.Released {
			return nack("claim_live", "a claim is live on this cell; seal after it is released")
		}
	}
	if _, _, baking := a.origin.Counts(); baking > 0 {
		return nack("bake_running", "a bake is in progress on this cell; seal after it has recorded its images")
	}
	// A bake the hub asked and the cell accepted ended with no image: a template saved now would hold none (the setup
	// stays active at the hub). The seal is refused with the reason, so the fleet fails the build and promotes nothing.
	if f := a.lastBakeFailure(); f != nil {
		// The message is the bake's redacted error text when there is one: the hub hands it to the fleet as the template's cause.
		if f.detail != "" {
			return nack("bake_failed_"+f.reason, "%s", f.detail)
		}
		return nack("bake_failed_"+f.reason, "a bake this cell accepted ended without an image (%s): a template saved now would hold none", f.reason)
	}
	k := a.cfg.Parts.BakeKeeper
	if k != nil && !a.sealKeep.ready(a, k) {
		return nack("bake_running", "the bakes' images are being written to the state directory; seal after")
	}
	a.goTracked(func(ctx context.Context) {
		// The template's disk is saved as it is: discard what the setup's
		// builds freed first, or the sparse file keeps every block ever written.
		if w := a.cfg.DiskWatch; w != nil && w.Trim != nil {
			n, err := w.Trim(context.WithoutCancel(ctx))
			a.log.Info("cell.seal.trim", "freedBytes", n, "err", err)
			if err == nil && n > 0 {
				a.m.diskFreed.Add(float64(n), "seal_fstrim")
			}
		}
		if err := a.cfg.HostSeal.Seal(context.WithoutCancel(ctx)); err != nil {
			a.log.Error("cell.seal.failed", "alarm", true, "err", err)
			return
		}
		a.log.Info("cell.seal", "started", true)
	})
	// The ack says how many baked images the saved disk will keep, to a hub that reads it: a keep that failed
	// (cell.seal.bake_images_failed) still lets the seal go, and the fleet refuses to promote a template with none.
	if k != nil && a.hubAccepts(protocol.FeatureBakeOutcome) {
		kept, wanted := a.sealKeep.counts()
		a.log.Info("cell.seal.bake_images_kept", "kept", kept, "wanted", wanted)
		k64, w64 := int64(kept), int64(wanted)
		return hubclient.AckWith(&protocol.AckBody{BakeImagesKept: &k64, BakeImagesWanted: &w64})
	}
	return nil
}

// sealKeep writes the bakes' images to the state directory before the seal
// (driver.BakeImageKeeper): the host's saved disk keeps that directory, and
// on some providers not Docker's images (bake_keep.go). It takes minutes for a large
// image, longer than the fleet waits for a sealed cell to go, so the seal is
// refused as busy (bake_running, asked again every 10 s) until it is done. A
// write that failed is logged and the seal goes on: the template then holds
// the build state but no image, and its Runs build the environment again.
//
// A keep covers the set of images the cell had baked when it started (set): a
// bake that finished after it is not in the tarballs, so the next ask finds
// another set and keeps again before the seal. A failed keep counts as done
// for its set, or a write that cannot succeed would hold the seal forever.
type sealKeep struct {
	mu      sync.Mutex
	running bool
	done    bool
	set     string
	// kept and wanted: the last keep's tarballs present and images the catalog names.
	kept, wanted int
}

// counts answers what the last finished keep left.
func (s *sealKeep) counts() (kept, wanted int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.kept, s.wanted
}

// bakedSet names the images the cell has baked, in an order of its own.
func bakedSet(a *Agent) string {
	ids := a.origin.Images()
	sort.Strings(ids)
	return strings.Join(ids, "\n")
}

// ready says the images baked so far are kept, starting the write when they
// are not.
func (s *sealKeep) ready(a *Agent, k driver.BakeImageKeeper) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	set := bakedSet(a)
	if s.done && s.set == set {
		return true
	}
	if !s.running {
		s.running = true
		a.goTracked(func(ctx context.Context) {
			n, err := k.KeepBakeImages(context.WithoutCancel(ctx))
			if err != nil {
				a.log.Error("cell.seal.bake_images_failed", "alarm", true, "wrote", n.Wrote, "kept", n.Kept, "wanted", n.Wanted, "err", err)
			} else {
				a.log.Info("cell.seal.bake_images", "wrote", n.Wrote, "kept", n.Kept, "wanted", n.Wanted)
			}
			s.mu.Lock()
			s.running, s.done, s.set, s.kept, s.wanted = false, true, set, n.Kept, n.Wanted
			s.mu.Unlock()
		})
	}
	return false
}
