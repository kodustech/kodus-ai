package buildstate

import "os"

// A pull request's build leaves two pieces of work on the state it read: its
// view to delete, and the next build's spare to clone. Both walk every entry
// of the state, and the build ends exactly when the claim's app starts: run
// then, they held the disk and the CPUs for 67 to 308 s of the boot (2026-12-23,
// a 22 GB state), and a host made for one claim is thrown away before
// anything takes that spare. So they are parked under the build's machine:
// MachineGone lets them go, and the cell's next sweep (Evict) does them. A
// host that ends with its claim never pays for them.
//
// Two callers do not wait for the machine: Evict under the disk floor deletes
// parked views (their bytes are what it needs), and SealSpares makes the
// spares (a template's hosts take them).
type parkedWork struct {
	trash []string
	envs  map[string]bool
}

// parkView takes a released view out of the tree and parks its deletion, and
// the state's next spare, until its machine is gone. Nothing reads the view
// any more (it is unmounted, and a clone shares no file with the state).
func (s *Store) parkView(st State) {
	s.mu.Lock()
	trash, err := s.trashLocked(st.overlay, "view")
	w := s.parked[st.machine]
	if w.envs == nil {
		w.envs = map[string]bool{}
	}
	w.envs[st.env] = true
	if err == nil {
		s.removing[trash] = true
		w.trash = append(w.trash, trash)
	}
	s.parked[st.machine] = w
	s.mu.Unlock()
	if err != nil {
		// Not in the trash: removed here.
		_ = os.RemoveAll(st.overlay)
	}
}

// MachineGone lets the work parked under a destroyed machine go: the next
// Evict deletes its views and makes the spares. It starts nothing itself, so
// a host that is ending does not wait for it.
func (s *Store) MachineGone(machine string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	w, ok := s.parked[machine]
	if !ok {
		return
	}
	delete(s.parked, machine)
	for _, t := range w.trash {
		delete(s.removing, t)
	}
	for env := range w.envs {
		s.due[env] = true
	}
}

// unparkBelowFloor gives the parked views' bytes to the running Evict when the
// disk has less free space than the store's floor.
func (s *Store) unparkBelowFloor() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.parked) == 0 || s.minFree <= 0 || s.freeBytes == nil {
		return
	}
	if free, err := s.freeBytes(s.views); err != nil || free >= s.minFree {
		return
	}
	for m, w := range s.parked {
		for _, t := range w.trash {
			delete(s.removing, t)
		}
		w.trash = nil
		s.parked[m] = w
	}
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

// makeParkedSpares starts every spare still waited for, its machine gone or not.
func (s *Store) makeParkedSpares() {
	s.mu.Lock()
	for _, w := range s.parked {
		for env := range w.envs {
			s.due[env] = true
		}
	}
	s.mu.Unlock()
	s.makeDueSpares()
}
