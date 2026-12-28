package conformance

import (
	"context"
	"sync"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/policy"
)

// PolicyPusher sends claim policies to a running egress and removes them.
type PolicyPusher interface {
	Push(ctx context.Context, p policy.ClaimPolicy) error
	Remove(ctx context.Context, claimID string) error
}

// PushedEgress is a real egress whose claim policies are pushed as the
// agent pushes them. The agent removes a claim's policy when it releases
// the claim; a behaviour only releases its machine, and the address of a
// released machine is handed out again. So a claim whose machine takes an
// address another claim's policy still holds removes that policy first.
type PushedEgress struct {
	push   PolicyPusher
	mu     sync.Mutex
	owners map[string]string // source address -> claim
}

// NewPushedEgress is the egress push reaches.
func NewPushedEgress(push PolicyPusher) *PushedEgress {
	return &PushedEgress{push: push, owners: map[string]string{}}
}

// Allow pushes the claim's allow-list, as the agent does after claim.ready.
func (e *PushedEgress) Allow(ctx context.Context, claimID, orgID string, n driver.ClaimNetwork, sources, hosts []string) error {
	return e.Push(ctx, policy.ClaimPolicy{
		ClaimID: claimID, OrgID: orgID, Phase: policy.PhaseTest, Sources: sources, Allow: hosts,
		SteerTo: n.EgressAddress, ExpiresAt: time.Now().Add(time.Hour), IssuedAt: time.Now(),
	})
}

// Push sends a claim's policy, after removing the policy of another claim
// that still holds one of its sources.
func (e *PushedEgress) Push(ctx context.Context, p policy.ClaimPolicy) error {
	if err := e.take(ctx, p); err != nil {
		return err
	}
	return e.push.Push(ctx, p)
}

func (e *PushedEgress) take(ctx context.Context, p policy.ClaimPolicy) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, src := range p.Sources {
		if owner, ok := e.owners[src]; ok && owner != p.ClaimID {
			if err := e.push.Remove(ctx, owner); err != nil {
				return err
			}
			for s, o := range e.owners {
				if o == owner {
					delete(e.owners, s)
				}
			}
		}
		e.owners[src] = p.ClaimID
	}
	return nil
}
