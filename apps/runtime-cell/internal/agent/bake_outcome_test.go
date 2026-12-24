//go:build unix

package agent

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/hubclient"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// dev, 2026-11-29: a keep that failed let the seal go and the template held no image. The seal's ack says how
// many baked images the saved disk keeps and how many the catalog names, to a hub that accepts bakeOutcome; the
// fleet refuses to promote kept 0 of wanted above 0. The seal itself still goes (the template keeps the build state).
func TestCellSealAckSaysHowManyBakeImagesWereKept(t *testing.T) {
	cases := []struct {
		name         string
		out          driver.BakeImagesKept
		keepErr      error
		kept, wanted int64
	}{
		{"all kept", driver.BakeImagesKept{Wrote: 2, Kept: 2, Wanted: 2}, nil, 2, 2},
		{"keep failed, none kept", driver.BakeImagesKept{Wanted: 3}, context.DeadlineExceeded, 0, 3},
		{"nothing to keep", driver.BakeImagesKept{}, nil, 0, 0},
	}
	for _, tc := range cases {
		s := &recSealer{}
		out := tc.out
		k := &recKeeper{release: make(chan struct{}), err: tc.keepErr, out: &out}
		close(k.release)
		h := newHarness(t, func(c *Config) { c.HostSeal = s; c.Parts.BakeKeeper = k })
		h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBakeOutcome}})
		ask := func() error { return h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}) }
		if got := nackCode(ask()); got != "bake_running" {
			t.Fatalf("%s: first ask nack %q, want bake_running", tc.name, got)
		}
		h.a.Wait()
		body, ok := hubclient.AckBodyOf(ask())
		if !ok || body.BakeImagesKept == nil || body.BakeImagesWanted == nil || *body.BakeImagesKept != tc.kept || *body.BakeImagesWanted != tc.wanted {
			t.Fatalf("%s: ack body %+v, want kept %d of %d", tc.name, body, tc.kept, tc.wanted)
		}
		h.a.Wait()
		if s.count() != 1 {
			t.Fatalf("%s: seal started %d times, want once", tc.name, s.count())
		}
	}
}

// A hub whose hello ack does not accept bakeOutcome gets the plain ack: its strict decoder refuses a field it does not know.
func TestCellSealAckCarriesNoCountsForAnOlderHub(t *testing.T) {
	s := &recSealer{}
	k := &recKeeper{release: make(chan struct{})}
	close(k.release)
	h := newHarness(t, func(c *Config) { c.HostSeal = s; c.Parts.BakeKeeper = k })
	ask := func() error { return h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}) }
	_ = ask()
	h.a.Wait()
	if err := ask(); err != nil {
		t.Fatalf("the seal answered %v, want a plain ack", err)
	}
}

// bakeThenRelease runs a setup claim's bake and releases the claim, as the worker does once the bake is acked, and
// waits for the bake to end: what a seal then meets is the bake's outcome.
func bakeThenRelease(t *testing.T, h *harness) {
	t.Helper()
	bakeSetup(t, h)
	if err := h.handle("claim-1", protocol.MessageTypeClaimRelease, &protocol.ClaimReleaseBody{}); err != nil {
		t.Fatal(err)
	}
	h.a.Wait()
}

func isImageBakeFailed(f any) bool { _, ok := f.(*protocol.ImageBakeFailedBody); return ok }

type failingBaker struct{ err error }

func (f failingBaker) Bake(context.Context, driver.BakeSpec) (driver.ImageRef, error) {
	return driver.ImageRef{}, f.err
}

// A bake the cell accepted that ended with no image (the bake's own error, its ceiling) is told to the hub as
// image.bake_failed with a reason word, and the seal is refused with that reason: a template saved now holds none.
func TestABakeThatFailsAfterTheAckIsToldToTheHubAndRefusesTheSeal(t *testing.T) {
	cases := []struct {
		err    error
		reason protocol.ImageBakeFailedBodyReason
	}{
		{context.DeadlineExceeded, protocol.ImageBakeFailedBodyReasonTimeout},
		{driver.ErrResourceCleanupPending, protocol.ImageBakeFailedBodyReasonCleanupPending},
		{errors.New("docker exploded"), protocol.ImageBakeFailedBodyReasonError},
	}
	for _, tc := range cases {
		s := &recSealer{}
		h := newHarness(t, func(c *Config) {
			c.HostSeal = s
			c.Parts.Baker = failingBaker{err: tc.err}
		})
		h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBakeOutcome}})
		bakeThenRelease(t, h)
		got := h.conn.next(t, isImageBakeFailed).(*protocol.ImageBakeFailedBody)
		if got.OrgID != "org-a" || got.EnvironmentID != "env-1" || got.Sha != testSHA || got.RecipeSha != "r" || got.Reason != tc.reason {
			t.Fatalf("image.bake_failed %+v, want reason %s", got, tc.reason)
		}
		if code := nackCode(h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{})); code != "bake_failed_"+string(tc.reason) {
			t.Fatalf("seal nack %q, want bake_failed_%s", code, tc.reason)
		}
		h.a.Wait()
		if s.count() != 0 {
			t.Fatal("the seal started after a failed bake")
		}
	}
}

// A hub that does not accept bakeOutcome never hears image.bake_failed (its strict decoder refuses it), yet the cell still refuses to seal.
func TestAnOlderHubNeverHearsImageBakeFailedButTheSealIsRefused(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.HostSeal = &recSealer{}
		c.Parts.Baker = failingBaker{err: errors.New("boom")}
	})
	bakeThenRelease(t, h)
	if n := h.conn.attempts(isImageBakeFailed); n != 0 {
		t.Fatalf("%d image.bake_failed sent to an older hub", n)
	}
	if code := nackCode(h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{})); code != "bake_failed_error" {
		t.Fatalf("seal nack %q, want bake_failed_error", code)
	}
}

// prod, 2026-12-16: a bake failed after a green setup, the hub only heard reason "error", and the host (with the cell's
// log) was deleted. The error text now reaches the hub (image.bake_failed detail, to a hub that accepts
// bakeFailureDetail) and the seal nack the fleet reads, redacted and clipped.
func TestAFailedBakeCarriesItsRedactedErrorTextToTheHubAndTheSealNack(t *testing.T) {
	token := "ghp_" + strings.Repeat("a", 36)
	cause := "build service api: RUN npm ci: exit status 1 (auth " + token + ")\n" + strings.Repeat("x", 2*protocol.MaxBakeFailureDetail)
	h := newHarness(t, func(c *Config) {
		c.HostSeal = &recSealer{}
		c.Parts.Baker = failingBaker{err: errors.New(cause)}
	})
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBakeOutcome, protocol.FeatureBakeFailureDetail}})
	bakeThenRelease(t, h)
	got := h.conn.next(t, isImageBakeFailed).(*protocol.ImageBakeFailedBody)
	if got.Detail == nil {
		t.Fatal("image.bake_failed carries no detail")
	}
	d := *got.Detail
	if !strings.HasPrefix(d, "build service api: RUN npm ci: exit status 1") || strings.Contains(d, token) || strings.Contains(d, "\n") || len(d) > protocol.MaxBakeFailureDetail {
		t.Fatalf("detail %q: want the error text, redacted, one line, at most %d bytes", d, protocol.MaxBakeFailureDetail)
	}
	var n *hubclient.NackError
	if err := h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}); !errors.As(err, &n) || n.Code != "bake_failed_error" || n.Message != d {
		t.Fatalf("seal nack %v, want bake_failed_error with the detail", err)
	}
}

// A hub that accepts bakeOutcome but not bakeFailureDetail gets image.bake_failed without the field its strict decoder refuses.
func TestAHubWithoutBakeFailureDetailGetsNoDetail(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.HostSeal = &recSealer{}
		c.Parts.Baker = failingBaker{err: errors.New("docker exploded")}
	})
	h.a.accepts = protocol.Accepted(&protocol.AckBody{Accepts: []string{protocol.FeatureBakeOutcome}})
	bakeThenRelease(t, h)
	if got := h.conn.next(t, isImageBakeFailed).(*protocol.ImageBakeFailedBody); got.Detail != nil {
		t.Fatalf("detail %q sent to a hub that does not accept it", *got.Detail)
	}
}

// The setup claim's known values are redacted from the detail like the token patterns.
func TestBakeFailureDetailRedactsTheSetupClaimsKnownValues(t *testing.T) {
	d := bakeFailureDetail(errors.New("pull private-registry.example/app with s3cr3t-value-123 failed"), []string{"", "s3cr3t-value-123"})
	if strings.Contains(d, "s3cr3t-value-123") || !strings.Contains(d, "pull private-registry.example/app") {
		t.Fatalf("detail %q", d)
	}
}

// A later bake that makes an image clears the failure: the seal goes again.
func TestALaterGoodBakeClearsTheFailedBake(t *testing.T) {
	s := &recSealer{}
	h := newHarness(t, func(c *Config) { c.HostSeal = s })
	h.a.bakeFailedWhy.Store(&bakeFailure{reason: "error"})
	bakeThenRelease(t, h)
	if err := h.handle("", protocol.MessageTypeCellSeal, &protocol.CellSealBody{}); err != nil {
		t.Fatalf("seal refused after a good bake: %v", err)
	}
}
