package buildstate

import (
	"errors"
	"fmt"
	"os"
)

// A pull request's build leaves two pieces of work on the state it read: its
// view to delete, and the next build's spare to clone. Both walk every entry
// of the state, and the build ends exactly when the claim's app starts: run
// then, they held the disk and the CPUs for 67 to 308 s of the boot (2026-12-23,
// a 22 GB state), and a host made for one claim is thrown away before
// anything takes that spare. So on such a host (Config.ParkViews) they are
// parked under the build's machine:
// MachineGone lets them go, and the cell's next sweep (Evict) does them. A
// host that ends with its claim never pays for them.
//
// Two callers do not wait for the machine: a disk short of room, under the
// store's floor (Evict) or the cell's (DropParked), deletes parked views before
// any state, and SealSpares leaves nothing
// parked (a template's hosts would carry the trash and miss the spare). A build
// released after its machine went (a claim cancelled mid-build) parks nothing:
// no one would let it go.
type parkedWork struct {
	trash []string
	envs  map[string]bool
}

// parkView takes a released view out of the tree and parks its deletion, and
// the state's next spare, until its machine is gone. Nothing reads the view
// any more (it is unmounted, and a clone shares no file with the state).
// spareNow: the spare does not wait, and the caller makes it. Decided with the
// parking, so a machine that goes meanwhile never leaves the state without one.
func (s *Store) parkView(st State) (spareNow bool) {
	s.mu.Lock()
	trash, err := s.trashLocked(st.overlay, "view")
	if s.live[st.machine] {
		w := s.parked[st.machine]
		if w.envs == nil {
			w.envs = map[string]bool{}
		}
		if spareNow = s.siblings[st.machine]; !spareNow {
			w.envs[st.env] = true
		}
		if err == nil {
			s.removing[trash] = true
			w.trash = append(w.trash, trash)
		}
		s.parked[st.machine] = w
	} else {
		s.due[st.env] = true
	}
	s.mu.Unlock()
	if err != nil {
		// Not in the trash: removed here.
		_ = os.RemoveAll(st.overlay)
	}
	return spareNow
}

// MachineMade notes a machine whose end MachineGone will say. Its creation says
// so, never a build: one that starts late, its claim destroyed meanwhile, would
// bring the machine back.
func (s *Store) MachineMade(machine string) {
	if !s.parkViews {
		return
	}
	s.mu.Lock()
	s.live[machine] = true
	s.mu.Unlock()
}

// MachineBuildsSeveral says a machine builds more than one image from its state,
// so the next build that takes a spare is its own: each release makes one at
// once, and only the view's deletion waits.
func (s *Store) MachineBuildsSeveral(machine string) {
	if !s.parkViews {
		return
	}
	s.mu.Lock()
	s.siblings[machine] = true
	s.mu.Unlock()
}

// MachineGone lets the work parked under a destroyed machine go: the next
// Evict deletes its views and makes the spares. It starts nothing itself, so
// a host that is ending does not wait for it.
func (s *Store) MachineGone(machine string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.live, machine)
	delete(s.siblings, machine)
	s.unparkLocked(machine)
}

// unparkLocked makes a machine's parked work due and returns its trash. The
// caller holds s.mu.
func (s *Store) unparkLocked(machine string) []string {
	w := s.parked[machine]
	delete(s.parked, machine)
	for _, t := range w.trash {
		delete(s.removing, t)
	}
	for env := range w.envs {
		s.due[env] = true
	}
	return w.trash
}

// parkedTrash lists the parked views' places in the trash.
func (s *Store) parkedTrash() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var trash []string
	for _, w := range s.parked {
		trash = append(trash, w.trash...)
	}
	return trash
}

// DropParked deletes the parked views now, for a disk that needs their bytes:
// they cost nothing to lose, so they go before any state. The spares stay
// parked. What cannot be deleted is left to the next Evict.
func (s *Store) DropParked() error {
	s.mu.Lock()
	var trash []string
	for m, w := range s.parked {
		trash = append(trash, w.trash...)
		w.trash = nil
		s.parked[m] = w
	}
	s.mu.Unlock()
	errs := make([]error, 0, len(trash))
	for _, t := range trash {
		errs = append(errs, os.RemoveAll(t))
	}
	s.mu.Lock()
	for _, t := range trash {
		delete(s.removing, t)
	}
	s.mu.Unlock()
	return errors.Join(errs...)
}

// dropParkedBelowFloor is DropParked for a disk with less free space than the
// store's own floor.
func (s *Store) dropParkedBelowFloor() error {
	if s.minFree <= 0 || s.freeBytes == nil || len(s.parkedTrash()) == 0 {
		return nil
	}
	free, err := s.freeBytes(s.views)
	if err != nil {
		return fmt.Errorf("buildstate: free space of the views: %w", err)
	}
	if free >= s.minFree {
		return nil
	}
	return s.DropParked()
}

// makeDueSpares starts the spares whose machine is gone.
func (s *Store) makeDueSpares() {
	s.mu.Lock()
	envs := s.due
	s.due = map[string]bool{}
	s.mu.Unlock()
	for env := range envs {
		s.makeSpare(env)
	}
}

// unparkAll does every piece of parked work now, its machine gone or not: it
// deletes the views and starts the spares.
func (s *Store) unparkAll() error {
	s.mu.Lock()
	var trash []string
	for machine := range s.parked {
		trash = append(trash, s.unparkLocked(machine)...)
	}
	s.mu.Unlock()
	errs := make([]error, 0, len(trash))
	for _, t := range trash {
		errs = append(errs, os.RemoveAll(t))
	}
	s.makeDueSpares()
	return errors.Join(errs...)
}
