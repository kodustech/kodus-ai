package agent

import (
	"context"
	"encoding/base64"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/kodyexec"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

func TestCredentialAtUseAcrossShardsAndProbeSides(t *testing.T) {
	const value = "private-test-credential"
	a := &Agent{cfg: Config{BindingReader: func(_ context.Context, org, env, ref, token string) (string, error) {
		if org != "org" || env != "env" || ref != "pin-v2" || token != "claim-only" {
			t.Fatal("unexpected authority")
		}
		return value, nil
	}}}
	for _, side := range []string{"shard-0", "shard-1", "base", "pr"} {
		role, header, svc := "admin", "Authorization", "api"
		grant := protocol.ClaimAcquireBodyEnvironmentBindingsItem{Ref: "pin", Version: 2, Service: &svc, Consumer: "probe", Name: role, Header: &header}
		consumer := protocol.ConsumerRuntime
		if strings.HasPrefix(side, "shard") {
			consumer = protocol.ConsumerSuite
			grant.Consumer = "suite"
			grant.Name = "TEST_PASSWORD"
		}
		c := claims.New(side, protocol.ClaimAcquireBody{OrgID: "org", EnvironmentID: "env", Consumer: consumer, EnvironmentBindings: []protocol.ClaimAcquireBodyEnvironmentBindingsItem{grant}}, slog.Default(), time.Now())
		c.BindingToken = "claim-only"
		c.MarkReady(time.Now(), nil)
		if consumer == protocol.ConsumerSuite {
			req := kodyexec.Request{Service: svc, Command: "run-suite"}
			if err := a.suiteBindingEnv(context.Background(), c, &req); err != nil || len(req.Env) != 1 || req.Env[0] != "TEST_PASSWORD="+value || req.Command != "run-suite" {
				t.Fatal("invalid suite launch")
			}
		} else {
			b := protocol.ProbeRunBody{Probe: protocol.Probe{Spec: protocol.ProbeSpec{HTTP: &protocol.HTTPProbe{Role: &role, Target: protocol.ProbeTarget{Service: "other"}}}}}
			if a.bindProbe(context.Background(), c, &b) == nil {
				t.Fatal("wrong service accepted")
			}
			b.Probe.Spec.HTTP.Target.Service = svc
			if err := a.bindProbe(context.Background(), c, &b); err != nil || b.Probe.Spec.HTTP.Headers[header] != value {
				t.Fatal("missing scoped header")
			}
		}
		for _, form := range []string{value, base64.StdEncoding.EncodeToString([]byte(value))} {
			if s, n := c.Redactor().String("evidence " + form); n == 0 || strings.Contains(s, form) {
				t.Fatal("private evidence")
			}
		}
	}
}
