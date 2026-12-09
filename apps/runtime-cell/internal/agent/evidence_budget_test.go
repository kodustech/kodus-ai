package agent

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// The hub waits for a probe's result its timeoutMs and a 10 s grace, then
// calls the step a timeout (step-dispatcher.ts). The evidence the cell
// uploads after the round (logs, db rows) lives inside that grace: an
// evidence store that never answers costs the step its artifacts, never
// its result. Before the bound, each upload waited its own 30 s and the
// hub ended every such step at timeoutMs + 10 s (Run f7e3e2a4, 50 steps).
func TestAStalledEvidenceUploadNeverHoldsTheProbeResultPastTheHubsWait(t *testing.T) {
	h, _, _ := evidenceHarness(t, everyEvidenceFeature...)
	h.a.cfg.EvidenceGrace = 300 * time.Millisecond
	release := make(chan struct{})
	stalled := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(release); stalled.Close() })
	h.ready("claim-1")
	exp := h.clk.Now().Add(10 * time.Minute)
	grant := func(typ protocol.EvidenceUploadType, ct protocol.EvidenceContentType, max int64) protocol.UploadGrant {
		return protocol.UploadGrant{Type: typ, URL: stalled.URL + "/" + string(typ) + "?sig=x", ContentType: ct, MaxBytes: max, ExpiresAt: protocol.FormatTime(exp)}
	}
	ev := &protocol.EvidenceRequest{
		Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureLogs, protocol.EvidenceCaptureDb, protocol.EvidenceCaptureOutbound},
		Uploads: []protocol.UploadGrant{
			grant(protocol.EvidenceUploadTypeLogs, protocol.EvidenceContentTypeTextPlain, 256<<10),
			grant(protocol.EvidenceUploadTypeDb, protocol.EvidenceContentTypeApplicationJSON, 64<<10),
		},
	}
	start := time.Now()
	if err := h.handle("claim-1", protocol.MessageTypeProbeRun, evidenceProbe(ev)); err != nil {
		t.Fatal(err)
	}
	r := h.conn.next(t, isResult(step1)).(*protocol.StepResultBody)
	// timeoutMs (1 s) + EvidenceGrace (0.3 s), with room for a slow machine; never an upload's own 30 s.
	if took := time.Since(start); took > 4*time.Second {
		t.Fatalf("the result took %s: the stalled uploads held it", took)
	}
	if r.Probe == nil || r.Probe.HTTP == nil || r.Probe.HTTP.Status != 500 {
		t.Fatalf("the gate's fields are lost: %+v", r.Probe)
	}
	if r.Probe.Evidence != nil && len(r.Probe.Evidence.Refs) != 0 {
		t.Fatalf("a ref of an upload that never landed: %+v", r.Probe.Evidence.Refs)
	}
}
