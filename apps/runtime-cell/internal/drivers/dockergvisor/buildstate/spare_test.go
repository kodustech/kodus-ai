package buildstate

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/clock"
)

// copyMounter makes a view the way the clone mounter does, as a plain
// directory holding a copy of the state, on any OS. hold, when set, is
// called inside each copy before it starts.
type copyMounter struct {
	mu     sync.Mutex
	copies int
	hold   func()
}

func (m *copyMounter) Overlay(lower, _, _, target string) error {
	m.mu.Lock()
	m.copies++
	hold := m.hold
	m.mu.Unlock()
	if hold != nil {
		hold()
	}
	return os.CopyFS(target, os.DirFS(lower))
}

func (m *copyMounter) Unmount(string) error                   { return nil }
func (m *copyMounter) Mounted(string) ([]OverlayMount, error) { return nil, nil }

func (m *copyMounter) made() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.copies
}

func newSpareStore(t *testing.T, root string, m Mounter) *Store {
	t.Helper()
	st, err := New(Config{
		Root: root, CellID: testCell, Mounter: m, SpareViews: true,
		BuilderDir: func(p string) error { return os.MkdirAll(p, 0o700) },
		FreeBytes:  func(string) (int64, error) { return 1 << 40, nil },
		Clock:      clock.NewFake(time.Date(2026, 11, 13, 0, 0, 0, 0, time.UTC)),
		Log:        slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		st.WaitSpares()
		st.WaitRemovals()
	})
	return st
}

// seedWith runs a seeding build that leaves exactly the files named in the state.
func seedWith(t *testing.T, st *Store, files ...string) {
	t.Helper()
	s, ok := st.Acquire(context.Background(), seed("m-setup"))
	if !ok {
		t.Fatal("seed refused")
	}
	entries, _ := os.ReadDir(s.Dir)
	for _, e := range entries {
		if e.Name() != stateUsedMark {
			_ = os.RemoveAll(filepath.Join(s.Dir, e.Name()))
		}
	}
	for _, f := range files {
		if err := os.WriteFile(filepath.Join(s.Dir, f), []byte(f), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	st.Release(s)
}

// entered waits for a spare's copy to start, failing the test after a while.
func waitEntered(t *testing.T, entered <-chan struct{}) {
	t.Helper()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("no spare was started")
	}
}

func viewHas(t *testing.T, v State, file string) bool {
	t.Helper()
	_, err := os.Stat(filepath.Join(v.Dir, file))
	return err == nil
}

// The pull request's build after a setup finds its view of the state made:
// no copy of the state runs on its path, and the view is the seed's state.
func TestABuildAfterASetupTakesAViewMadeAheadOfIt(t *testing.T) {
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
	seedWith(t, st, "layer-main")
	st.WaitSpares()
	made := m.made()

	view, ok := st.Acquire(context.Background(), pr("m-pr"))
	if !ok {
		t.Fatal("reader refused")
	}
	defer st.Release(view)
	if m.made() != made {
		t.Fatalf("the build copied the state on its path (%d copies, %d before it)", m.made(), made)
	}
	if !viewHas(t, view, "layer-main") {
		t.Fatal("the view is not the seed's state")
	}
}

// A view made before a seed is never read: the build after the second seed
// sees the second seed's state, whether the spare was made before that seed
// or while it ran.
func TestAViewMadeBeforeOrDuringASeedIsNeverRead(t *testing.T) {
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
	seedWith(t, st, "layer-v1")
	st.WaitSpares() // a spare at the first seed

	// The next spare starts, and a seed writes the state while it copies.
	entered, finish := make(chan struct{}), make(chan struct{})
	var once sync.Once
	m.mu.Lock()
	m.hold = func() {
		once.Do(func() {
			close(entered)
			<-finish
		})
	}
	m.mu.Unlock()
	seedWith(t, st, "layer-v2") // its release starts a spare, held in its copy
	waitEntered(t, entered)
	seedWith(t, st, "layer-v3")
	close(finish)
	st.WaitSpares()

	view, ok := st.Acquire(context.Background(), pr("m-pr"))
	if !ok {
		t.Fatal("reader refused")
	}
	defer st.Release(view)
	if viewHas(t, view, "layer-v1") || viewHas(t, view, "layer-v2") || !viewHas(t, view, "layer-v3") {
		t.Fatal("the build read a view of an older state")
	}
}

// A spare being made never makes a seed wait for it.
func TestASeedDoesNotWaitForASpareBeingMade(t *testing.T) {
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
	entered, finish := make(chan struct{}), make(chan struct{})
	var once sync.Once
	m.hold = func() {
		once.Do(func() {
			close(entered)
			<-finish
		})
	}
	defer close(finish)
	seedWith(t, st, "layer-v1")
	waitEntered(t, entered)

	got := make(chan bool, 1)
	go func() {
		s, ok := st.Acquire(context.Background(), seed("m-setup-2"))
		if ok {
			st.Release(s)
		}
		got <- ok
	}()
	select {
	case ok := <-got:
		if !ok {
			t.Fatal("the seed was refused while a spare was being made")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the seed waited for the spare being made")
	}
}

// A spare a stopped cell left is never taken: the next build makes its own.
func TestASpareLeftByAStoppedCellIsNotTaken(t *testing.T) {
	root := filepath.Join(t.TempDir(), "buildkit")
	m := &copyMounter{}
	first := newSpareStore(t, root, m)
	seedWith(t, first, "layer-main")
	first.WaitSpares()
	// The spare the stopped cell left now differs from the state.
	matches, _ := filepath.Glob(filepath.Join(root, "spare", "*", "merged"))
	if len(matches) != 1 {
		t.Fatalf("spares: %v", matches)
	}
	if err := os.WriteFile(filepath.Join(matches[0], "planted"), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	again := newSpareStore(t, root, m)
	view, ok := again.Acquire(context.Background(), pr("m-pr"))
	if !ok {
		t.Fatal("reader refused")
	}
	defer again.Release(view)
	if viewHas(t, view, "planted") || !viewHas(t, view, "layer-main") {
		t.Fatal("the build took a spare from before the restart")
	}
	if left, err := os.ReadDir(filepath.Join(root, "spare")); err != nil && !errors.Is(err, os.ErrNotExist) || len(left) > 0 {
		t.Fatalf("the old spares are still in the tree: %v %v", left, err)
	}
}

// A spare the cell marked before sealing its disk as a template is the first
// build's view on a host made from that disk: no clone runs on its path.
func TestASpareSealedWithTheTemplateIsTakenOnTheNextHost(t *testing.T) {
	root := filepath.Join(t.TempDir(), "buildkit")
	m := &copyMounter{}
	first := newSpareStore(t, root, m)
	seedWith(t, first, "layer-main")
	n, err := first.SealSpares()
	if err != nil || n != 1 {
		t.Fatalf("sealed %d spares: %v", n, err)
	}

	again := newSpareStore(t, root, m)
	made := m.made()
	view, ok := again.Acquire(context.Background(), pr("m-pr"))
	if !ok {
		t.Fatal("reader refused")
	}
	if m.made() != made {
		t.Fatal("the build cloned the state although the template kept a spare")
	}
	if !viewHas(t, view, "layer-main") {
		t.Fatal("the view is not the sealed state")
	}
	again.Release(view)
	again.WaitSpares()

	// The mark is consumed: a cell that stops again without a seal leaves nothing to adopt.
	third := newSpareStore(t, root, m)
	made = m.made()
	view, ok = third.Acquire(context.Background(), pr("m-pr-2"))
	if !ok {
		t.Fatal("reader refused")
	}
	defer third.Release(view)
	if m.made() == made {
		t.Fatal("a spare left without a seal was taken")
	}
}

// A spare a seed overlapped is not sealed: it is not a view of the state as it is.
func TestASpareOlderThanTheStateIsNotSealed(t *testing.T) {
	m := &copyMounter{}
	st := newSpareStore(t, filepath.Join(t.TempDir(), "buildkit"), m)
	seedWith(t, st, "layer-v1")
	st.WaitSpares()
	s, ok := st.Acquire(context.Background(), seed("m-setup-2"))
	if !ok {
		t.Fatal("seed refused")
	}
	defer st.Release(s)
	if n, err := st.SealSpares(); err != nil || n != 0 {
		t.Fatalf("sealed %d spares while a seed held the state: %v", n, err)
	}
}

// A setup does not keep the previous spare on the disk while it runs: the
// spare is a reflink clone of the state, so what the setup rewrites and what
// BuildKit's GC deletes stayed allocated until the spare went. It is gone,
// trash included, once the setup holds the state.
func TestASetupLetsGoOfTheSpareWhenItTakesTheState(t *testing.T) {
	root := filepath.Join(t.TempDir(), "buildkit")
	st := newSpareStore(t, root, &copyMounter{})
	seedWith(t, st, "layer-v1")
	st.WaitSpares()
	if !st.hasSpares() {
		t.Fatal("no spare after the first setup")
	}

	s, ok := st.Acquire(context.Background(), seed("m-setup-2"))
	if !ok {
		t.Fatal("seed refused")
	}
	st.WaitRemovals()
	left := func(dir string) []string {
		entries, _ := os.ReadDir(filepath.Join(root, dir))
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		return names
	}
	if spares, trash := left("spare"), left("trash"); st.hasSpares() || len(spares) > 0 || len(trash) > 0 {
		t.Fatalf("the setup runs beside the previous spare: spares %v, trash %v", spares, trash)
	}
	st.Release(s)
	st.WaitSpares()
	if !st.hasSpares() {
		t.Fatal("no spare after the second setup")
	}
}
