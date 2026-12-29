// Package buildcache keeps the exported BuildKit cache of each environment's
// services as generations, so a promotion never changes files under a
// running build. It holds directories and a clock; it knows no Docker.
package buildcache

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/clock"
)

// Generations keeps each environment's exported cache of a service as
// generations: <dir>/gen-<id> holds one, and the symlink <dir>/current names
// the one builds read. A build mounts the generation itself, read-only, for
// its whole run, so a promotion never changes or removes files under a
// running build: it adds a generation and swaps the link (a rename, atomic),
// and the generation it replaced goes only once no build holds it. Going is
// a rename into trash under the lock, O(1); the bytes go on the cell's
// sweep, never on a build's path.
type Generations struct {
	// root holds the environments' cache directories (<root>/<env>/<service>); trash what was retired, until Sweep removes it.
	root, trash string
	mu          sync.Mutex
	// held counts the builds reading each generation (its path).
	held map[string]int
	seq  int
	// clock stamps generation and trash names; seq keeps two of the same
	// instant apart.
	clock clock.Clock
	// removing is what a retirement is deleting in the background (Sweep
	// leaves it); removals waits for those deletions.
	removing map[string]bool
	removals sync.WaitGroup
}

// New keeps the caches under root and retires generations into trash; clk
// nil is the wall clock.
func New(root, trash string, clk clock.Clock) *Generations {
	return &Generations{root: root, trash: trash, held: map[string]int{}, clock: clock.Or(clk), removing: map[string]bool{}}
}

const (
	currentLink = "current"
	genPrefix   = "gen-"
)

// currentLocked is the generation <dir>/current names, when it holds a
// cache. The caller holds c.mu.
func (c *Generations) currentLocked(dir string) string {
	name, err := os.Readlink(filepath.Join(dir, currentLink))
	// The link is the cell's own, in a directory only the cell writes;
	// anything but a generation's bare name is not one it made.
	if err != nil || name != filepath.Base(name) || !strings.HasPrefix(name, genPrefix) {
		return ""
	}
	gen := filepath.Join(dir, name)
	if _, err := os.Stat(filepath.Join(gen, "index.json")); err != nil {
		return ""
	}
	return gen
}

// Acquire is the generation of the cache in dir a build reads, held until
// release: "" (and a release that does nothing) when there is none.
func (c *Generations) Acquire(dir string) (gen string, release func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	gen = c.currentLocked(dir)
	if gen == "" {
		return "", func() {}
	}
	c.held[gen]++
	var once sync.Once
	return gen, func() { once.Do(func() { c.release(dir, gen) }) }
}

func (c *Generations) release(dir, gen string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.held[gen]--; c.held[gen] > 0 {
		return
	}
	delete(c.held, gen)
	if c.currentLocked(dir) != gen {
		_ = c.retireLocked(gen)
	}
}

// Promote makes from (a finished build's cache) the current generation of
// dir. The generation it replaces stays while a build reads it.
func (c *Generations) Promote(from, dir string) error {
	if _, err := os.Stat(filepath.Join(from, "index.json")); err != nil {
		return nil // the build wrote no cache
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	c.seq++
	id := strconv.FormatInt(c.clock.Now().UnixNano(), 36) + "-" + strconv.Itoa(c.seq)
	name := genPrefix + id
	if err := os.Rename(from, filepath.Join(dir, name)); err != nil {
		return err
	}
	old := c.currentLocked(dir)
	link := filepath.Join(dir, currentLink+".tmp-"+id)
	if err := os.Symlink(name, link); err != nil {
		return errors.Join(err, c.retireLocked(filepath.Join(dir, name)))
	}
	if err := os.Rename(link, filepath.Join(dir, currentLink)); err != nil {
		return errors.Join(err, os.Remove(link), c.retireLocked(filepath.Join(dir, name)))
	}
	if old != "" && c.held[old] == 0 {
		return c.retireLocked(old)
	}
	return nil
}

// retireLocked takes a generation out of the tree and deletes its bytes in
// the background, off the build's path. They used to wait for the cell's
// sweep, beside the generation that replaced it: a setup's end held the
// environment's cache twice. What a restart interrupts, Sweep removes.
func (c *Generations) retireLocked(gen string) error {
	if err := os.MkdirAll(c.trash, 0o700); err != nil {
		return err
	}
	c.seq++
	to := filepath.Join(c.trash, fmt.Sprintf("%s-%d-%d", filepath.Base(gen), c.clock.Now().UnixNano(), c.seq))
	if err := os.Rename(gen, to); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	c.removing[to] = true
	c.removals.Add(1)
	go func() {
		defer c.removals.Done()
		_ = os.RemoveAll(to) // left in the trash on failure: Sweep retries it
		c.mu.Lock()
		delete(c.removing, to)
		c.mu.Unlock()
	}()
	return nil
}

// WaitRemovals returns once every retired generation's deletion has ended,
// for a caller that must see the disk settled (a test, a cell that stops).
func (c *Generations) WaitRemovals() { c.removals.Wait() }

// Sweep retires what no build holds and no link names under root:
// generations a crash left behind, and the files of the layout before
// generations. Then it removes what is in the trash.
func (c *Generations) Sweep() error {
	root := c.root
	envs, _ := os.ReadDir(root)
	var errs []error
	for _, env := range envs {
		services, _ := os.ReadDir(filepath.Join(root, env.Name()))
		for _, svc := range services {
			errs = append(errs, c.sweepDir(filepath.Join(root, env.Name(), svc.Name())))
		}
	}
	trash, _ := os.ReadDir(c.trash)
	for _, e := range trash {
		p := filepath.Join(c.trash, e.Name())
		c.mu.Lock()
		busy := c.removing[p]
		c.mu.Unlock()
		if !busy {
			errs = append(errs, os.RemoveAll(p))
		}
	}
	return errors.Join(errs...)
}

func (c *Generations) sweepDir(dir string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	current := c.currentLocked(dir)
	var errs []error
	for _, e := range entries {
		p := filepath.Join(dir, e.Name())
		if e.Name() == currentLink || p == current || c.held[p] > 0 {
			continue
		}
		errs = append(errs, c.retireLocked(p))
	}
	return errors.Join(errs...)
}

// Cache is one environment's exported cache of a service that has a current
// generation.
type Cache struct {
	// Dir is the cache's directory (<root>/<env>/<service>); Env the
	// environment's directory name under root.
	Dir, Env string
	// Promoted is when its current generation became current.
	Promoted time.Time
}

// Current lists the caches that have a current generation.
func (c *Generations) Current() []Cache {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []Cache
	envs, _ := os.ReadDir(c.root)
	for _, env := range envs {
		services, _ := os.ReadDir(filepath.Join(c.root, env.Name()))
		for _, svc := range services {
			dir := filepath.Join(c.root, env.Name(), svc.Name())
			if c.currentLocked(dir) == "" {
				continue
			}
			// The link's own time: Promote makes a new link each time.
			info, err := os.Lstat(filepath.Join(dir, currentLink))
			if err != nil {
				continue
			}
			out = append(out, Cache{Dir: dir, Env: env.Name(), Promoted: info.ModTime()})
		}
	}
	return out
}

// Drop takes the current generation of the cache in dir out of the tree and
// removes its bytes, for the disk floor. A generation a build reads stays
// (false), and so does the cache; with none, nothing is done (false).
func (c *Generations) Drop(dir string) (bool, error) {
	c.mu.Lock()
	gen := c.currentLocked(dir)
	if gen == "" || c.held[gen] > 0 {
		c.mu.Unlock()
		return false, nil
	}
	// No build finds the cache from here on: the link goes first.
	if err := os.Remove(filepath.Join(dir, currentLink)); err != nil {
		c.mu.Unlock()
		return false, err
	}
	if err := os.MkdirAll(c.trash, 0o700); err != nil {
		c.mu.Unlock()
		return true, err
	}
	c.seq++
	to := filepath.Join(c.trash, fmt.Sprintf("%s-%d-%d", filepath.Base(gen), c.clock.Now().UnixNano(), c.seq))
	err := os.Rename(gen, to)
	c.mu.Unlock()
	if err != nil {
		return true, err
	}
	// Outside the lock: the bytes may be gigabytes, and the caller measures
	// the disk again right after.
	return true, os.RemoveAll(to)
}
