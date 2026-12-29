package dockergvisor

import (
	"context"
	"errors"
	"fmt"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// The hub cancels a claim it had no answer for in time and may send it again to
// the same host. Docker goes on with a call whose client was killed, at its own
// pace, so what a cancelled try asked for can appear after any cleanup of it.
// The next try meets it as a name Docker already has: by then it is made, so
// removing it and trying once more is enough. Nothing is kept about it here, and
// a claim that never comes back leaves it to the sweep.

// makeAlone waits until no other call makes name, and holds it until made: a
// name Docker has is then a claim's this driver holds or a leftover, never one
// another call is still making.
func (d *Driver) makeAlone(ctx context.Context, name string) (made func(), err error) {
	mine := make(chan struct{})
	for {
		d.mu.Lock()
		other, busy := d.making[name]
		if !busy {
			if d.making == nil {
				d.making = map[string]chan struct{}{}
			}
			d.making[name] = mine
			d.mu.Unlock()
			return func() {
				d.mu.Lock()
				delete(d.making, name)
				d.mu.Unlock()
				close(mine)
			}, nil
		}
		d.mu.Unlock()
		select {
		case <-other:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// leftNetwork: the claim's network in Docker is what a cancelled try left. This
// driver holds no claim on it, and it was made since this driver started: one
// made before may be a claim that outlived a restart of the cell, which this
// driver's memory does not know. That one is left to the claim or the sweep.
func (d *Driver) leftNetwork(ctx context.Context, claimID, network string) (bool, error) {
	d.mu.Lock()
	_, held := d.subnets[network]
	d.mu.Unlock()
	if held {
		return false, nil
	}
	nets, err := d.d.NetworksLabelled(ctx, map[string]string{
		dockercli.LabelFromTag(driver.TagCell): d.cfg.CellID, dockercli.LabelFromTag(driver.TagClaim): claimID,
	})
	if err != nil {
		return false, fmt.Errorf("dockergvisor: whether network %s is a leftover: %w", network, err)
	}
	for _, n := range nets {
		if n.Name != network {
			continue
		}
		if !n.Created.After(d.born) {
			return false, nil
		}
		held, err := d.holdsMachineOn(ctx, network)
		return err == nil && !held, err
	}
	return false, nil
}

// holdsMachineOn: a machine this driver holds is on network. A release that
// failed forgot the network, not the machines Docker still has on it.
func (d *Driver) holdsMachineOn(ctx context.Context, network string) (bool, error) {
	ids, err := d.d.IDs(ctx, dockercli.Filters{"network": {network}})
	if err != nil || len(ids) == 0 {
		return false, err
	}
	cs, err := d.d.Inspect(ctx, ids...)
	if err != nil {
		return false, fmt.Errorf("dockergvisor: who is on network %s: %w", network, err)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range cs {
		if _, held := d.machines[cs[i].Labels[labelMachine]]; held {
			return true, nil
		}
	}
	return false, nil
}

// leftMachine is leftNetwork for a machine's container. One that never started
// runs nothing, whoever made it.
func (d *Driver) leftMachine(ctx context.Context, name string) (bool, error) {
	d.mu.Lock()
	_, held := d.machines[name]
	d.mu.Unlock()
	if held {
		return false, nil
	}
	cs, err := d.d.Inspect(ctx, name)
	if err != nil {
		return false, fmt.Errorf("dockergvisor: whether container %s is a leftover: %w", name, err)
	}
	if len(cs) == 0 || cs[0].Labels[dockercli.LabelFromTag(driver.TagCell)] != d.cfg.CellID {
		return false, nil
	}
	return cs[0].StartedAt.IsZero() || cs[0].StartedAt.After(d.born), nil
}

// clearLeftBehind removes the network a cancelled try of the claim left and
// what is on it. ReleaseClaim refuses a network that is not this cell's.
func (d *Driver) clearLeftBehind(ctx context.Context, claimID, network string) error {
	ids, err := d.d.IDs(ctx, dockercli.Filters{"network": {network}, "label": {
		dockercli.LabelFromTag(driver.TagCell) + "=" + d.cfg.CellID, dockercli.LabelFromTag(driver.TagClaim) + "=" + claimID,
	}})
	if err != nil {
		return err
	}
	errs := make([]error, 0, len(ids)+1)
	for _, id := range ids {
		errs = append(errs, d.d.Remove(ctx, id))
	}
	if err := errors.Join(append(errs, d.ReleaseClaim(ctx, driver.ClaimNetwork{WorkloadGroupID: network, ObserverGroupID: network}))...); err != nil {
		return err
	}
	d.log().Info("claim.left_behind.cleared", "network", network, "containers", len(ids))
	return nil
}
