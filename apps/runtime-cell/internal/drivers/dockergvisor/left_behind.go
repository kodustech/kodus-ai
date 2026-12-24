package dockergvisor

import (
	"context"
	"errors"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// leaveBehind notes that a cancelled call may have left network, or machine on
// it (when named), in Docker. Docker goes on with a call whose client was
// killed, at its own pace, so what it makes may appear after any cleanup of
// the call itself.
func (d *Driver) leaveBehind(network, machine string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.leftBehind == nil {
		d.leftBehind = map[string]map[string]struct{}{}
	}
	if d.leftBehind[network] == nil {
		d.leftBehind[network] = map[string]struct{}{}
	}
	if machine != "" {
		d.leftBehind[network][machine] = struct{}{}
	}
}

// clearLeftBehind removes what a cancelled try of the claim left, before the
// claim is prepared again: the hub sends a claim it cancelled back to the same
// host, and Docker refuses a network or a container by a name it has. A claim
// that never comes back has it removed by the sweep. What cannot be removed
// stays noted for the next try.
func (d *Driver) clearLeftBehind(ctx context.Context, network string) error {
	d.mu.Lock()
	left, ok := d.leftBehind[network]
	names := make([]string, 0, len(left))
	for name := range left {
		names = append(names, name)
	}
	d.mu.Unlock()
	if !ok {
		return nil
	}
	var errs []error
	for _, name := range names {
		errs = append(errs, d.backend.Discard(ctx, name))
	}
	errs = append(errs, d.ReleaseClaim(ctx, driver.ClaimNetwork{WorkloadGroupID: network, ObserverGroupID: network}))
	if err := errors.Join(errs...); err != nil {
		return err
	}
	d.mu.Lock()
	delete(d.leftBehind, network)
	d.mu.Unlock()
	d.log().Info("claim.left_behind.cleared", "network", network, "machines", len(names))
	return nil
}
