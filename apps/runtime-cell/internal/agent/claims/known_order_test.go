package claims

import (
	"log/slog"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// An email remembered both as the account's and as a session value (the app keeps it in localStorage or a cookie)
// reads [redacted:login] in every rebuild of the redactor: a label that changed between rounds would read as a change.
func TestAnEmailKnownTwiceKeepsTheLoginLabelInEveryRebuild(t *testing.T) {
	const email = "qa-synthetic@example.test"
	for i := range 200 {
		c := New("claim-1", protocol.ClaimAcquireBody{}, slog.Default(), time.Now())
		c.RememberKnown("session", "synthetic-cookie-0001")
		c.RememberKnown("session", email)
		c.RememberKnown(LoginLabel, email)
		c.RememberKnown("session", "synthetic-cookie-0002")
		out, _ := redact.New(c.BindingRedactions()...).String(`{"email":"` + email + `"}`)
		if out != `{"email":"[redacted:login]"}` {
			t.Fatalf("rebuild %d: %s", i, out)
		}
	}
}
