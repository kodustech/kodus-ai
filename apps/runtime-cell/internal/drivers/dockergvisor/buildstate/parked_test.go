package buildstate

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// parkedView seeds a state, runs a pull request's build on it and releases it;
// it returns the store, the mounter and the view's place in the trash.
func parkedView(t *testing.T) (*Store, *copyMounter, string) {
	t.Helper()
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
	st.parkViews = true
	st.MachineMade("m-pr")
	seedWith(t, st, "layer-main")
	st.WaitSpares()
	view, ok := st.Acquire(context.Background(), pr("m-pr"))
	if !ok {
		t.Fatal("reader refused")
	}
	st.Release(view)
	if _, err := os.Stat(view.overlay); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the view is still at its place: %v", err)
	}
	w := st.parked["m-pr"]
	if len(w.trash) != 1 {
		t.Fatalf("parked %v, want the one view", w.trash)
	}
	return st, m, w.trash[0]
}

// inTrash is what still waits to be deleted.
func inTrash(st *Store) []string {
	var left []string
	for _, dir := range st.trashDirs() {
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			left = append(left, e.Name())
		}
	}
	return left
}

func deleted(p string) bool {
	_, err := os.Stat(p)
	return errors.Is(err, os.ErrNotExist)
}

// The build ends as the claim's app starts: until the claim's machine is gone
// its view is not deleted and no spare is cloned, whatever sweep runs. Then the
// next sweep does both, and the next build takes the spare.
func TestAViewsCleanupWaitsForItsMachineToGo(t *testing.T) {
	st, m, trash := parkedView(t)
	made := m.made()
	if err := st.Evict(); err != nil {
		t.Fatal(err)
	}
	st.WaitSpares()
	if deleted(trash) || m.made() != made {
		t.Fatalf("a sweep worked on a live machine's state: view deleted %v, %d copies (%d before)", deleted(trash), m.made(), made)
	}

	st.MachineGone("m-pr")
	st.WaitSpares()
	if deleted(trash) || m.made() != made {
		t.Fatal("the machine's end did the work itself: a host that is ending would wait for it")
	}
	if err := st.Evict(); err != nil {
		t.Fatal(err)
	}
	st.WaitSpares()
	if !deleted(trash) || m.made() != made+1 {
		t.Fatalf("after the machine went: view deleted %v, %d copies, want %d", deleted(trash), m.made(), made+1)
	}
	view, ok := st.Acquire(context.Background(), pr("m-next"))
	if !ok {
		t.Fatal("reader refused")
	}
	defer st.Release(view)
	if m.made() != made+1 || !viewHas(t, view, "layer-main") {
		t.Fatal("the next build did not take the spare")
	}
}

// A parked view never holds a seed off the state.
func TestAParkedViewDoesNotHoldTheState(t *testing.T) {
	st, _, _ := parkedView(t)
	s, ok := st.Acquire(context.Background(), seed("m-setup"))
	if !ok {
		t.Fatal("a seed could not take the state while a view was parked")
	}
	st.Release(s)
}

// Under the disk floor a parked view's bytes are not kept waiting.
func TestTheDiskFloorTakesAParkedView(t *testing.T) {
	st, _, trash := parkedView(t)
	st.minFree = 1 << 41
	if err := st.Evict(); err != nil {
		t.Fatal(err)
	}
	if !deleted(trash) {
		t.Fatal("the sweep left a parked view under the disk floor")
	}
}

// A template sealed after a build that took the spare still carries one: its
// hosts would clone the state on their first build's path otherwise. The view
// that build left is not on its disk: every host would read and delete it.
func TestASealLeavesNothingParked(t *testing.T) {
	st, _, trash := parkedView(t)
	if n, err := st.SealSpares(); err != nil || n != 1 {
		t.Fatalf("sealed %d spares (%v), want 1", n, err)
	}
	if !deleted(trash) || len(st.parked) != 0 {
		t.Fatalf("the sealed disk carries the released view (deleted %v, parked %v)", deleted(trash), st.parked)
	}
}

// A claim cancelled mid-build is destroyed before its build lets the view go:
// no one comes for that machine again, so the next sweep does the work.
func TestABuildReleasedAfterItsMachineWentParksNothing(t *testing.T) {
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
	st.parkViews = true
	st.MachineMade("m-pr")
	seedWith(t, st, "layer-main")
	st.WaitSpares()
	view, ok := st.Acquire(context.Background(), pr("m-pr"))
	if !ok {
		t.Fatal("reader refused")
	}
	made := m.made()
	st.MachineGone("m-pr")
	st.Release(view)
	if len(st.parked) != 0 || len(st.live) != 0 {
		t.Fatalf("parked %v under a machine that is gone (live %v)", st.parked, st.live)
	}
	if err := st.Evict(); err != nil {
		t.Fatal(err)
	}
	st.WaitSpares()
	left := inTrash(st)
	if len(left) != 0 || m.made() != made+1 {
		t.Fatalf("the sweep left %v and made %d spares, want 1", left, m.made()-made)
	}
}

// The same claim destroyed a moment earlier: its build takes the view after.
func TestABuildThatStartsAfterItsMachineWentParksNothing(t *testing.T) {
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), &copyMounter{})
	st.parkViews = true
	st.MachineMade("m-pr")
	seedWith(t, st, "layer-main")
	st.WaitSpares()
	st.MachineGone("m-pr")
	view, ok := st.Acquire(context.Background(), pr("m-pr"))
	if !ok {
		t.Fatal("reader refused")
	}
	st.Release(view)
	if err := st.Evict(); err != nil {
		t.Fatal(err)
	}
	st.WaitSpares()
	if left := inTrash(st); len(left) != 0 || len(st.parked) != 0 {
		t.Fatalf("a machine that is gone holds %v", left)
	}
}

// A cell that lives on takes the next build of the state while the last one's
// machine still runs (a Run's base and head, a preview kept for a day).
func TestAHostThatIsKeptParksNothing(t *testing.T) {
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
	seedWith(t, st, "layer-main")
	st.WaitSpares()
	view, ok := st.Acquire(context.Background(), pr("m-base"))
	if !ok {
		t.Fatal("reader refused")
	}
	st.Release(view)
	st.WaitSpares()
	st.WaitRemovals()
	if left := inTrash(st); !deleted(view.overlay) || len(left) != 0 {
		t.Fatalf("the released view waits: %v", left)
	}
	made := m.made()
	next, ok := st.Acquire(context.Background(), pr("m-head"))
	if !ok {
		t.Fatal("reader refused")
	}
	defer st.Release(next)
	if m.made() != made {
		t.Fatal("the next build cloned the state on its own path")
	}
}

// An app and its worker built one after the other on one host: the second build
// is the next one, so the first makes its spare at once. Only the view waits.
func TestAMachineWithAnotherBuildMakesItsSpareAtOnce(t *testing.T) {
	st, m, _ := parkedView(t)
	st.WaitSpares()
	st.MachineMade("m-two")
	st.MachineBuildsSeveral("m-two")
	st.makeSpare(st.EnvDir(testOrg, testEnv))
	st.WaitSpares()
	first, ok := st.Acquire(context.Background(), pr("m-two"))
	if !ok {
		t.Fatal("reader refused")
	}
	st.Release(first)
	st.WaitSpares()
	if len(st.parked["m-two"].trash) != 1 {
		t.Fatalf("the first build's view does not wait: %v", st.parked["m-two"])
	}
	made := m.made()
	second, ok := st.Acquire(context.Background(), pr("m-two"))
	if !ok {
		t.Fatal("reader refused")
	}
	if m.made() != made {
		t.Fatal("the second build cloned the state on its own path")
	}
	st.Release(second)
	st.WaitSpares()
	st.MachineGone("m-two")
	if len(st.siblings) != 0 {
		t.Fatalf("remembered past its machine: %v", st.siblings)
	}
}

// Under the floor by less than the parked views hold: they go, and the state,
// which costs minutes to build again, stays.
func TestTheParkedViewsGoBeforeAnyState(t *testing.T) {
	st, _, trash := parkedView(t)
	st.WaitSpares()
	st.minFree = 100
	st.freeBytes = func(string) (int64, error) {
		if deleted(trash) {
			return 101, nil
		}
		return 99, nil
	}
	if err := st.Evict(); err != nil {
		t.Fatal(err)
	}
	if !deleted(trash) {
		t.Fatal("the parked view stayed under the floor")
	}
	if _, err := os.Stat(st.EnvDir(testOrg, testEnv)); err != nil || len(st.Evicted()) != 0 {
		t.Fatalf("the state went for bytes the parked view gave: %v, evicted %v", err, st.Evicted())
	}
}

// The watchdog's build cache rung counts and takes the parked views, whatever
// the store's own floor.
func TestTheWatchdogTakesTheParkedViews(t *testing.T) {
	st, _, trash := parkedView(t)
	if err := os.WriteFile(filepath.Join(trash, "bytes"), make([]byte, 64<<10), 0o600); err != nil {
		t.Fatal(err)
	}
	freed, err := st.EvictOlderThan(1000 * time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if !deleted(trash) || freed < 64<<10 {
		t.Fatalf("deleted %v, freed %d", deleted(trash), freed)
	}
	if len(st.parked["m-pr"].envs) != 1 || len(st.removing) != 0 {
		t.Fatalf("the spare no longer waits, or the trash is still marked: %v %v", st.parked, st.removing)
	}
}

// Whether a disk is short is not known when it cannot be read: the sweep says
// so, and the views wait.
func TestAnUnreadableDiskIsSaidAndDropsNothing(t *testing.T) {
	st, _, trash := parkedView(t)
	st.WaitSpares()
	unreadable := errors.New("statfs: input/output error")
	st.minFree = 100
	st.freeBytes = func(string) (int64, error) { return 0, unreadable }
	if err := st.dropParkedBelowFloor(); !errors.Is(err, unreadable) {
		t.Fatalf("err %v", err)
	}
	if deleted(trash) {
		t.Fatal("the view went without the disk being short")
	}
}

// A machine destroyed as its first build lets the view go: the spare was decided
// with the parking, so it is made whether the machine is still there or not.
func TestAMachineThatGoesAsItsBuildEndsLeavesTheSpareToMake(t *testing.T) {
	st, _, _ := parkedView(t)
	st.WaitSpares()
	st.MachineMade("m-two")
	st.MachineBuildsSeveral("m-two")
	view, ok := st.Acquire(context.Background(), pr("m-two"))
	if !ok {
		t.Fatal("reader refused")
	}
	now := st.parkView(view)
	st.MachineGone("m-two")
	st.unlock(view.env, false)
	if !now || st.due[view.env] {
		t.Fatalf("spare now %v, due later %v: want one of them, decided at the parking", now, st.due[view.env])
	}
}
