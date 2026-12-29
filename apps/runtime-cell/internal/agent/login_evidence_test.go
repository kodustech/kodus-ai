package agent

import (
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// A signed-in HTTP probe on a claim whose only bindings are logins keeps its uploaded evidence (handle.go), but never
// the DB effects: the observer is not asked for them, and whatever it answers stays in the cell, rows and counts both.
func TestASignedInProbeSendsNoDBEffectsToTheHub(t *testing.T) {
	h, obs, store := evidenceHarness(t, append([]string{protocol.FeatureLoginSessions}, everyEvidenceFeature...)...)
	h.a.cfg.BindingReader = mixedCaseReader
	h.ready("claim-1", withLoginBinding)
	c, _ := h.a.claims.Get("claim-1")
	c.SetSession("admin", &claims.Session{Service: "api", Authorization: "Bearer synthetic-session-0001"})
	exp := h.clk.Now().Add(10 * time.Minute)
	body := evidenceProbe(&protocol.EvidenceRequest{
		Capture: []protocol.EvidenceCapture{protocol.EvidenceCaptureDb},
		Uploads: []protocol.UploadGrant{store.grant(protocol.EvidenceUploadTypeDb, protocol.EvidenceContentTypeApplicationJSON, 64<<10, exp)},
	})
	body.Probe.Spec.HTTP.Role = ptr("admin")
	if err := h.handle("claim-1", protocol.MessageTypeProbeRun, body); err != nil {
		t.Fatal(err)
	}
	r := h.conn.next(t, isResult(step1)).(*protocol.StepResultBody)
	if r.Probe == nil || r.Probe.Evidence != nil {
		t.Fatalf("a credential probe's evidence left the cell: %+v", r.Probe)
	}
	obs.mu.Lock()
	frame := string(obs.frame)
	obs.mu.Unlock()
	if strings.Contains(frame, `"capture"`) {
		t.Fatalf("the observer was asked for DB effects: %s", frame)
	}
	if _, ok := store.get("/db"); ok {
		t.Fatal("the credential probe's rows were uploaded")
	}
}
