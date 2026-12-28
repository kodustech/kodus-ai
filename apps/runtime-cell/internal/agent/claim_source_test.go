package agent

import (
	"archive/tar"
	"slices"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

const sourceStep = "8f0b8b3c-6d0e-4c43-9a53-3f1f1d6a0c11"

func sourceBody(op protocol.ClaimSourceBodySourceOp, edit func(*protocol.ClaimSourceBodySource)) *protocol.ClaimSourceBody {
	b := &protocol.ClaimSourceBody{StepID: sourceStep, Source: protocol.ClaimSourceBodySource{Op: op}}
	if edit != nil {
		edit(&b.Source)
	}
	return b
}

// End to end on the agent: the base claim answers from the checkout it booted, and only that claim.
func TestTheBaseClaimAnswersFromItsCheckout(t *testing.T) {
	const code = "export const handler = 1;\n"
	srv := repoServerWith(t, func(tw *tar.Writer) {
		for name, text := range map[string]string{"compose.yaml": exercisedCompose, "src/route.ts": code} {
			_ = tw.WriteHeader(&tar.Header{Name: "o-r-0123/" + name, Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(text))})
			_, _ = tw.Write([]byte(text))
		}
	})
	h := newHarness(t, func(c *Config) {
		c.Parts.Composer = &coverageComposer{}
		c.Repo = func(protocol.ClaimAcquireBody) (string, error) { return srv + "/tarball", nil }
	})
	h.ready("claim-base", func(b *protocol.ClaimAcquireBody) { b.Side = protocol.SideBase })
	h.ready("claim-pr", func(b *protocol.ClaimAcquireBody) { b.Side = protocol.SidePr })

	needle, size := "handler", int64(1024)
	ask := func(step string, b *protocol.ClaimSourceBody) *protocol.StepResultBodySource {
		t.Helper()
		b.StepID = step
		if err := h.handle("claim-base", protocol.MessageTypeClaimSource, b); err != nil {
			t.Fatalf("claim.source: %v", err)
		}
		res := h.conn.next(t, isResult(step)).(*protocol.StepResultBody)
		if res.Source == nil || res.Executor != protocol.ExecutorVM {
			t.Fatalf("result %+v", res)
		}
		return res.Source
	}
	if got := ask(sourceStep, sourceBody(protocol.ClaimSourceBodySourceOpGrep, func(s *protocol.ClaimSourceBodySource) { s.Text = &needle })); !slices.Equal(got.Paths, []string{"src/route.ts"}) {
		t.Fatalf("grep %+v", got)
	}
	if got := ask("8f0b8b3c-6d0e-4c43-9a53-3f1f1d6a0c12", sourceBody(protocol.ClaimSourceBodySourceOpTree, nil)); !slices.Contains(got.Paths, "src/route.ts") || !slices.Contains(got.Paths, "README.md") {
		t.Fatalf("tree %+v", got)
	}
	if got := ask("8f0b8b3c-6d0e-4c43-9a53-3f1f1d6a0c13", sourceBody(protocol.ClaimSourceBodySourceOpFiles, func(s *protocol.ClaimSourceBodySource) {
		s.Paths, s.MaxBytes = []string{"src/route.ts"}, &size
	})); len(got.Files) != 1 || got.Files[0].Text == nil || *got.Files[0].Text != code {
		t.Fatalf("files %+v", got)
	}

	if got := nackCode(h.handle("claim-pr", protocol.MessageTypeClaimSource, sourceBody(protocol.ClaimSourceBodySourceOpTree, nil))); got != "exploration_scope" {
		t.Fatalf("the PR side answered %q", got)
	}
}

// A file the application named after a secret is left out, and the answer says it is not whole.
func TestAPathThatHoldsASecretIsLeftOut(t *testing.T) {
	r := redact.New(redact.Known{Label: "env", Value: "s3cr3t-value-42"})
	got := protocol.StepResultBodySource{Paths: []string{"a.ts", "tmp/s3cr3t-value-42.json", "b.ts"}}
	if withoutSecretPaths(&got, r); !slices.Equal(got.Paths, []string{"a.ts", "b.ts"}) || got.Truncated == nil || !*got.Truncated {
		t.Fatalf("%+v", got)
	}
	clean := protocol.StepResultBodySource{Paths: []string{"a.ts", "b.ts"}}
	if withoutSecretPaths(&clean, r); len(clean.Paths) != 2 || clean.Truncated != nil {
		t.Fatalf("%+v", clean)
	}
}
