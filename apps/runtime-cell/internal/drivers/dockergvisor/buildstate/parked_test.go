package buildstate

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// parkedView seeds a state, runs a pull request's build on it and releases it;
// it returns the store, the mounter and the view's place in the trash.
func parkedView(t *testing.T) (*Store, *copyMounter, string) {
	t.Helper()
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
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
// hosts would clone the state on their first build's path otherwise.
func TestASealMakesTheSpareAParkedBuildLeft(t *testing.T) {
	st, _, _ := parkedView(t)
	if n, err := st.SealSpares(); err != nil || n != 1 {
		t.Fatalf("sealed %d spares (%v), want 1", n, err)
	}
}
