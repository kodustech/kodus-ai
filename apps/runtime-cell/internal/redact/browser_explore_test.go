package redact

import (
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

func TestExplorationLastBarrierRedactsClipsAndDropsSecretSelector(t *testing.T) {
	role := "ghs_private"
	name := strings.Repeat("ghs_private", 200)
	b := &protocol.StepResultBody{BrowserExploration: &protocol.BrowserExploreResult{Status: protocol.BrowserExploreStatusObserved, Snapshot: strings.Repeat("ghs_private", 1000), Candidates: []protocol.BrowserExploreCandidate{{Ref: "e1", Selector: `[id="ghs_private"]`}, {Ref: "e2", Selector: `[id="name"]`, Role: &role, Name: &name}}}}
	n := New(Known{Value: "ghs_private", Label: "download"}).StepResult(b)
	out := b.BrowserExploration
	if n == 0 || strings.Contains(out.Snapshot, "ghs_private") || len(out.Snapshot) > 8000 || len(out.Candidates) != 1 || out.Candidates[0].Ref != "e2" || !out.Truncated {
		t.Fatalf("result %+v", out)
	}
	if len(*out.Candidates[0].Role) > 64 || len(*out.Candidates[0].Name) > 256 {
		t.Fatal("redaction escaped metadata caps")
	}
	if b.Redactions == nil || *b.Redactions != int64(n) {
		t.Fatal("missing count")
	}
}

func TestExplorationPreservesLocallyRecordedRedactionsAndCanaryData(t *testing.T) {
	prior := int64(5)
	b := &protocol.StepResultBody{Redactions: &prior, BrowserExploration: &protocol.BrowserExploreResult{Snapshot: "unique-canary-data", Candidates: []protocol.BrowserExploreCandidate{}}}
	New().StepResult(b)
	if b.Redactions == nil || *b.Redactions != 5 || b.BrowserExploration.Snapshot != "unique-canary-data" {
		t.Fatalf("result %+v", b)
	}
}

func TestExplorationContentIsRedactedAndClippedWithItsOwnFlag(t *testing.T) {
	b := &protocol.StepResultBody{BrowserExploration: &protocol.BrowserExploreResult{Status: protocol.BrowserExploreStatusObserved, Snapshot: "- button Save", Candidates: []protocol.BrowserExploreCandidate{}, Content: &protocol.BrowserExploreResultContent{Text: strings.Repeat("ghs_private shown ", 1000)}}}
	n := New(Known{Value: "ghs_private", Label: "download"}).StepResult(b)
	out := b.BrowserExploration
	if n == 0 || strings.Contains(out.Content.Text, "ghs_private") || len(out.Content.Text) > protocol.BrowserExploreContentChars {
		t.Fatalf("content leaked or unbounded: %d chars", len(out.Content.Text))
	}
	if !out.Content.Truncated || out.Truncated {
		t.Fatalf("a content cut belongs to content.truncated only: %+v", out)
	}
}

// An account named after its role (admin@acme.test) does not cost the planner the app's own "admin" elements: a
// selector that names the local part is kept as it is, and one that holds the email is still dropped.
func TestExplorationKeepsSelectorsThatOnlyNameTheLocalPart(t *testing.T) {
	r := New(Known{Label: "login", Value: "admin@acme.test", Fold: true}, Known{Label: "login", Value: "admin", Token: true})
	b := &protocol.StepResultBody{BrowserExploration: &protocol.BrowserExploreResult{Status: protocol.BrowserExploreStatusObserved, Snapshot: "Hello admin", Candidates: []protocol.BrowserExploreCandidate{
		{Ref: "e1", Selector: `[data-testid="admin-settings"]`},
		{Ref: "e2", Selector: `#admin-menu`},
		{Ref: "e3", Selector: `[value="admin@acme.test"]`},
		{Ref: "e4", Selector: `#save`},
	}}}
	r.StepResult(b)
	out := b.BrowserExploration
	var refs []string
	for _, c := range out.Candidates {
		refs = append(refs, c.Ref+" "+c.Selector)
	}
	if got := strings.Join(refs, ", "); got != `e1 [data-testid="admin-settings"], e2 #admin-menu, e4 #save` || !out.Truncated {
		t.Fatalf("candidates %s truncated %v", got, out.Truncated)
	}
	if strings.Contains(out.Snapshot, "admin") {
		t.Fatalf("the local part still shows in the page text: %q", out.Snapshot)
	}
}
