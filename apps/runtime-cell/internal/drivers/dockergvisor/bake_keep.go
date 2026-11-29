package dockergvisor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
)

// A boat saved snapshot keeps a host's files, the cell's state directory among
// them, but not Docker's image store: boat writes some images as tarballs by
// rules of its own and loads them back on the new host. On dev (2026-11-29) it
// left a template's bake image out, so every Run host made from the template
// found the catalog naming an image Docker did not have, retired the bake and
// built the environment again (20 min instead of seconds). A template's cell
// therefore keeps its bakes' images itself, docker save tarballs next to the
// catalog, before its host is sealed (KeepBakeImages), and a host that adopts
// the catalog loads the ones its Docker lacks (loadKeptImages).

// bakeCatalogRoot is the directory of the bake catalog: the state directory's
// bakes, else the work directory's.
func (d *Driver) bakeCatalogRoot() string {
	if d.cfg.BakeStateDir != "" {
		return d.cfg.BakeStateDir
	}
	return filepath.Join(d.workDir(), "bake-catalog")
}

// keptImagesDir holds a template's bake images, one tarball per image.
func (d *Driver) keptImagesDir() string {
	return filepath.Join(d.bakeCatalogRoot(), "images")
}

// keptImageFile names an image's tarball by a hash of its ref: a ref holds
// slashes and a colon.
func keptImageFile(ref string) string {
	sum := sha256.Sum256([]byte(ref))
	return hex.EncodeToString(sum[:16]) + ".tar"
}

// KeepBakeImages writes a tarball of every image the catalog's bakes name that
// has none yet, and removes the tarballs (and unfinished writes) of images no
// bake names any more. It returns how many tarballs it wrote.
func (d *Driver) KeepBakeImages(ctx context.Context) (int, error) {
	c, err := d.catalogFor(ctx)
	if err != nil {
		return 0, err
	}
	want := map[string]string{}
	if err := c.Each(func(g bakecatalog.Generation, _ bool) error {
		for _, ref := range g.Images {
			want[keptImageFile(ref)] = ref
		}
		return nil
	}); err != nil {
		return 0, err
	}
	dir := d.keptImagesDir()
	if err := d.dirs.privateRoot(dir); err != nil {
		return 0, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, fmt.Errorf("dockergvisor: kept bake images: %w", err)
	}
	for _, e := range entries {
		if _, ok := want[e.Name()]; !ok {
			if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
				return 0, fmt.Errorf("dockergvisor: kept bake images: %w", err)
			}
		}
	}
	wrote := 0
	for file, ref := range want {
		path := filepath.Join(dir, file)
		if _, err := os.Stat(path); err == nil {
			continue
		}
		part := path + ".part"
		if err := d.d.SaveImage(ctx, ref, part); err != nil {
			_ = os.Remove(part)
			return wrote, fmt.Errorf("dockergvisor: keep bake image %s: %w", ref, err)
		}
		if err := os.Rename(part, path); err != nil {
			_ = os.Remove(part)
			return wrote, fmt.Errorf("dockergvisor: keep bake image %s: %w", ref, err)
		}
		wrote++
	}
	return wrote, nil
}

// loadKeptImages loads, from the template's tarballs, the bake images an
// adopted catalog names (want: repository to refs) that Docker does not hold.
// An image with no tarball, or one that fails to load, is left to the disk
// wait and then to recovery, which retires its bake: never a reason to stop.
func (d *Driver) loadKeptImages(ctx context.Context, want map[string][]string) {
	dir := d.keptImagesDir()
	for repo, refs := range want {
		have, err := d.d.ImageRefs(ctx, repo)
		if err != nil {
			d.log().Warn("bake.image.load_failed", "repo", repo, "err", err)
			continue
		}
		listed := map[string]bool{}
		for _, r := range have {
			listed[r] = true
		}
		for _, ref := range refs {
			if listed[ref] {
				continue
			}
			path := filepath.Join(dir, keptImageFile(ref))
			if _, err := os.Stat(path); err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					d.log().Warn("bake.image.load_failed", "image", ref, "err", err)
				}
				continue
			}
			at := d.clock.Now()
			if err := d.d.LoadImage(ctx, dockercli.ImageLoad{Tarball: path, Tag: ref, MaxBytes: d.maxImageBytes()}); err != nil {
				d.log().Warn("bake.image.load_failed", "image", ref, "err", strings.TrimSpace(err.Error()))
				continue
			}
			d.log().Info("bake.image.loaded", "image", ref, "ms", d.clock.Now().Sub(at).Milliseconds())
		}
	}
}
