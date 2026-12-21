package agent

import (
	"context"
	"errors"
	"maps"
	"strconv"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/kodyexec"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/recipe"
)

var errBinding = errors.New("environment credential unavailable")

// BindingReader reads one exact immutable path under the short-lived authority minted for this claim.
type BindingReader func(ctx context.Context, org, environment, id, token string) (string, error)

func (a *Agent) resolveBinding(ctx context.Context, c *claims.Claim, b protocol.ClaimAcquireBodyEnvironmentBindingsItem) (string, error) {
	c.BindingReadMu.Lock()
	defer c.BindingReadMu.Unlock()
	allowedState := func() bool {
		return c.State() == claims.Ready || (b.Consumer == "app" && c.State() == claims.Acquiring)
	}
	if a.cfg.BindingReader == nil || c.BindingToken == "" || !allowedState() || c.Compromised() != "" {
		return "", errBinding
	}
	key := b.Ref + "-v" + strconv.FormatInt(b.Version, 10)
	value, err := a.cfg.BindingReader(ctx, c.Acquire.OrgID, c.Acquire.EnvironmentID, key, c.BindingToken.Reveal())
	if err != nil || ctx.Err() != nil || !allowedState() || c.Compromised() != "" || value == "" || strings.ContainsAny(value, "\r\n\x00") {
		return "", errBinding
	}
	c.RememberBinding(key, value)
	c.SetRedactor(a.claimRedactor(c))
	return value, nil
}

func (a *Agent) suiteBindingEnv(ctx context.Context, c *claims.Claim, req *kodyexec.Request) error {
	if c.Acquire.Consumer != protocol.ConsumerSuite {
		return errBinding
	}
	found := false
	for _, b := range c.Acquire.EnvironmentBindings {
		if b.Consumer != "suite" {
			continue
		}
		if recipe.ControlEnvironmentName(b.Name) || secretNameRefused(b.Name) != "" || (b.Service == nil && req.Service != "") || (b.Service != nil && *b.Service != req.Service) {
			return errBinding
		}
		value, err := a.resolveBinding(ctx, c, b)
		if err != nil {
			return errBinding
		}
		req.Env = append(req.Env, b.Name+"="+value)
		req.Secrets = append(req.Secrets, value)
		found = true
	}
	if !found {
		return errBinding
	}
	return nil
}

func (a *Agent) bindProbe(ctx context.Context, c *claims.Claim, body *protocol.ProbeRunBody) error {
	http := body.Probe.Spec.HTTP
	if http == nil || http.Role == nil {
		return nil
	}
	if c.Acquire.Consumer != protocol.ConsumerRuntime {
		return errBinding
	}
	if _, ok := loginBindingOf(c, *http.Role); ok {
		outgoing, err := bindSession(c, *http.Role, http)
		if err != nil {
			return err
		}
		body.Probe.Spec.HTTP = outgoing
		return nil
	}
	for _, b := range c.Acquire.EnvironmentBindings {
		if b.Consumer != "probe" || b.Name != *http.Role {
			continue
		}
		if b.Service == nil || *b.Service != http.Target.Service || b.Header == nil {
			return errBinding
		}
		value, err := a.resolveBinding(ctx, c, b)
		if err != nil {
			return errBinding
		}
		if b.Scheme != nil {
			value = *b.Scheme + " " + value
		}
		outgoing := *http
		outgoing.Role = nil
		outgoing.Headers = maps.Clone(http.Headers)
		if outgoing.Headers == nil {
			outgoing.Headers = map[string]string{}
		}
		for name := range outgoing.Headers {
			if strings.EqualFold(name, *b.Header) {
				delete(outgoing.Headers, name)
			}
		}
		outgoing.Headers[*b.Header] = value
		body.Probe.Spec.HTTP = &outgoing
		return nil
	}
	return errBinding
}
