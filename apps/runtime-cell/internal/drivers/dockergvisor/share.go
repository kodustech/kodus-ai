package dockergvisor

import (
	"archive/tar"
	"context"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/remotecache"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// Shared baked environments (docs/runtime/shared-baked-environments.md).
// With Config.BakeShare set:
//
//   - after a bake publishes its generation, the cell saves each of its
//     images, checks every blob for the setup claim's secret values and
//     pushes it to the org's repository (remotecache.ImageKey), off the
//     bake's path; BakeSpec.Shared hears the digests, the agent tells the hub.
//   - a build whose fingerprint has a digest in UpRequest.SharedImages, and
//     no image of it here, pulls it by that digest (from Config.BakeSharePull
//     when set, a mirror near the cell), loads it under this cell's own name
//     for it and takes it as a baked image. Any failure: the build runs.
//
// Only a bake pushes (S-52: the setup's default-branch output); a claim
// only reads, and the digest comes from the hub, never from the registry.

// imageShare is what the driver needs of the org's registry;
// remotecache.Registry implements it.
type imageShare interface {
	PushImage(ctx context.Context, k remotecache.ImageKey, dir string) (string, remotecache.Stats, error)
	PullImage(ctx context.Context, k remotecache.ImageKey, digest, tarball, tag string, opts ...remotecache.PullOption) (remotecache.Stats, error)
}

// maxSavedEntries bounds the archive docker save writes: a few blobs per layer.
const maxSavedEntries = 4096

// sharedRepo is this cell's repository of the environment's images it
// pulled from another cell's bake: kodus-shared/<cell>/<org>/<env>.
func sharedRepo(cell, org, env string) (string, bool) {
	repo, ok := bakeRepo(cell, org, env)
	if !ok {
		return "", false
	}
	return "kodus-shared/" + strings.TrimPrefix(repo, "kodus-bake/"), true
}

// shareGeneration pushes g's images to the org's registry, off the bake's
// path, and gives spec.Shared what it pushed. A failure is logged; the bake
// already succeeded.
func (d *Driver) shareGeneration(ctx context.Context, spec driver.BakeSpec, g bakecatalog.Generation) {
	if d.share == nil || len(g.Images) == 0 {
		return
	}
	c, err := d.catalogFor(ctx)
	if err != nil {
		d.log().Warn("bake.share.skipped", "env", g.Environment, "err", err)
		return
	}
	// The generation stays until its images are saved, even if a newer bake retires it meanwhile.
	_, release, ok := c.Hold(g.ID, g.Org, g.Environment)
	if !ok {
		d.log().Warn("bake.share.skipped", "env", g.Environment, "why", "the generation is gone")
		return
	}
	d.transfers.pushes.Add(1)
	if !d.bg.Go("bake share push", func(life context.Context) error {
		defer d.transfers.pushes.Done()
		defer release()
		ctx, cancel := context.WithTimeout(life, remotePushTimeout)
		defer cancel()
		out := driver.SharedBake{OrgID: g.Org, EnvironmentID: g.Environment, SHA: g.SHA, RefsDigest: g.RefsDigest, RecipeSHA: g.RecipeSHA}
		fps := make([]string, 0, len(g.Images))
		for fp := range g.Images {
			fps = append(fps, fp)
		}
		slices.Sort(fps)
		for i, fp := range fps {
			digest, err := d.pushImage(ctx, g, fp, g.Images[fp], spec.Secrets, i)
			if err != nil {
				alarm := errors.Is(err, remotecache.ErrSecretInImage)
				d.log().Warn("bake.share.push_failed", "env", g.Environment, "fingerprint", short(fp), "alarm", alarm, "err", err)
				continue
			}
			out.Images = append(out.Images, driver.SharedImage{Fingerprint: fp, Digest: digest})
		}
		if len(out.Images) > 0 && spec.Shared != nil {
			spec.Shared(out)
		}
		return nil
	}) {
		d.log().Info("bake.share.skipped", "env", g.Environment, "why", "the driver is closing")
		d.transfers.pushes.Done()
		release()
	}
}

// pushImage saves one baked image, checks it for the claim's secret values
// and pushes it, returning its manifest digest.
func (d *Driver) pushImage(ctx context.Context, g bakecatalog.Generation, fp, image string, secrets []string, i int) (string, error) {
	began := time.Now()
	digest, st, err := d.savePush(ctx, d.share, remotecache.ImageKey{Org: g.Org, Env: g.Environment, Fingerprint: fp}, image, secrets, "push-"+g.Nonce+"-"+strconv.Itoa(i))
	if err != nil {
		return "", err
	}
	d.log().Info("bake.share.pushed", "env", g.Environment, "fingerprint", short(fp), "digest", digest, "blobs", st.Blobs, "bytes", st.Bytes,
		"sentBlobs", st.Moved, "sentBytes", st.MovedBytes, "rawBytes", st.RawBytes,
		"saveMs", st.SaveMs, "extractMs", st.ExtractMs, "scanMs", st.ScanMs, "compressMs", st.CompressMs, "uploadMs", st.UploadMs, "ms", time.Since(began).Milliseconds())
	return digest, nil
}

// pushCompressWorkers bounds the layers gzipped at once: the push runs beside a booting app.
const pushCompressWorkers = 4

// savePush saves image with docker save, checks every layer for the secret
// values and pushes it to reg under key, returning the manifest's digest and
// what moved. scratch names the scratch directory under the cell's work dir.
func (d *Driver) savePush(ctx context.Context, reg imageShare, key remotecache.ImageKey, image string, secrets []string, scratch string) (string, remotecache.Stats, error) {
	var none remotecache.Stats
	dir := filepath.Join(d.workDir(), "share", scratch)
	if err := os.MkdirAll(dir, 0o700); err != nil { //nolint:gosec // G703: scratch names a directory the cell makes under its own work dir (a nonce and an index), no claim input
		return "", none, err
	}
	defer func() { _ = os.RemoveAll(dir) }() //nolint:gosec // G703: scratch names a directory the cell makes under its own work dir (a nonce and an index), no claim input
	tarball := dir + ".tar"
	defer func() { _ = os.Remove(tarball) }() //nolint:gosec // G703: tarball is dir (a directory the cell made under its own work dir) plus .tar, no claim input
	var tm remotecache.Stats
	phase := time.Now()
	lap := func() int64 { ms := time.Since(phase).Milliseconds(); phase = time.Now(); return ms }
	if err := d.d.SaveImage(ctx, image, tarball); err != nil {
		return "", none, err
	}
	tm.SaveMs = lap()
	// Under a low-priority context (the PR image push, beside a booting app) the
	// unpacking, the scan and the compression run on threads at nice 19, as docker save does.
	work := func(f func() error) error { return f() }
	if dockercli.LowPriority(ctx) {
		work = niceThread
	}
	err := work(func() error { return extractSaved(tarball, dir) })
	_ = os.Remove(tarball) //nolint:gosec // G703: scratch names a directory the cell makes under its own work dir (a nonce and an index), no claim input
	if err != nil {
		return "", none, err
	}
	tm.ExtractMs = lap()
	// A zstd layer (reused from the zstd BuildKit cache, saved as stored) becomes gzip before the scan,
	// which cannot read zstd, and for the shards, which load gzip or plain only.
	// On the containerd store docker save writes each layer as the daemon stores it, and a daemon
	// pulling this image skips the blobs it holds by that digest: a zstd layer is pushed as it is and
	// scanned through the host's decoder. A store the cell cannot read is treated as classic, whose
	// load takes gzip or plain only: the zstd layer is rewritten as gzip.
	var dec remotecache.ZstdDecoder
	if kind, kerr := d.d.ImageStoreKind(ctx); kerr == nil && kind == dockercli.StoreContainerd {
		if dec, kerr = zstdDecoder(); kerr != nil {
			dec = nil
		}
	}
	if dec == nil {
		if err := d.convertZstd(ctx, dir, work); err != nil {
			return "", none, err
		}
	}
	if err := work(func() error {
		return remotecache.CheckImageSecretsWith(ctx, dir, func(r io.Reader) (bool, error) { return redact.ReaderContains(r, secrets) }, dec)
	}); err != nil {
		return "", none, err
	}
	tm.ScanMs = lap()
	// The scan read the plain bytes; what goes up is their gzip (the OCI contract keeps the diff ids).
	cs, err := remotecache.CompressImageLayers(ctx, dir, pushCompressWorkers, work)
	if err != nil {
		return "", none, err
	}
	tm.CompressMs = lap()
	digest, st, err := reg.PushImage(ctx, key, dir)
	st.SaveMs, st.ExtractMs, st.ScanMs, st.CompressMs, st.UploadMs = tm.SaveMs, tm.ExtractMs, tm.ScanMs, tm.CompressMs, lap()
	// Bytes is the total after compression; RawBytes the same total as docker save wrote it.
	st.RawBytes = st.Bytes - cs.GzBytes + cs.RawBytes
	return digest, st, err
}

// zstdDecoder finds the host's zstd binary; a test swaps it.
var zstdDecoder = remotecache.HostZstdDecoder

var noZstdOnce sync.Once

// convertZstd gzips the zstd layers of the saved image at dir. A missing binary leaves the layer as it was
// (the scan then refuses it as unscanned); a failed conversion fails the push; a missing binary is logged once.
func (d *Driver) convertZstd(ctx context.Context, dir string, work func(func() error) error) error {
	dec, err := zstdDecoder()
	if err != nil {
		dec = nil
	}
	cs, cerr := remotecache.ConvertZstdLayers(ctx, dir, pushCompressWorkers, work, dec)
	switch {
	case errors.Is(cerr, remotecache.ErrNoZstd):
		noZstdOnce.Do(func() {
			d.log().Warn("build.pr_image.zstd_unconvertible", "reason", "no zstd binary on this host, a zstd layer stays zstd and the secret scan refuses it", "err", err)
		})
	case cerr != nil:
		// Layers already converted lost their zstd source: the image is unusable, the push fails.
		return cerr
	case cs.Layers > 0:
		d.log().Info("build.pr_image.zstd_converted", "layers", cs.Layers, "rawBytes", cs.RawBytes, "gzBytes", cs.GzBytes)
	}
	return nil
}

// extractSaved unpacks the archive docker save wrote into dir: directories
// and regular files only, every name inside dir, bounded in entries.
func extractSaved(tarball, dir string) error {
	f, err := os.Open(tarball) //nolint:gosec // G304: the cell's own docker save output
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	tr := tar.NewReader(f)
	for n := 0; ; n++ {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if n >= maxSavedEntries {
			return errors.New("dockergvisor: the saved image has too many entries")
		}
		name := path.Clean(strings.TrimPrefix(h.Name, "./"))
		switch h.Typeflag {
		case tar.TypeDir:
			if err := root.MkdirAll(name, 0o700); err != nil {
				return err
			}
		case tar.TypeReg:
			if dir := path.Dir(name); dir != "." {
				if err := root.MkdirAll(dir, 0o700); err != nil {
					return err
				}
			}
			w, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return err
			}
			_, err = io.Copy(w, tr) //nolint:gosec // G110: bounded by the image's size, which docker save of the cell's own image wrote
			if err = errors.Join(err, w.Close()); err != nil {
				return err
			}
		default:
			// A link names a blob already in the archive; the push reads blobs only.
		}
	}
}

// takeShared gives the claim's build of service the image another cell of
// the org baked for fingerprint fp, by digest: this cell's copy when it has
// one, else pulled and loaded under this cell's name for it. False on any
// failure, logged: the build runs as it would have.
func (d *Driver) takeShared(ctx context.Context, ref driver.MachineRef, service, fp, digest, tag string, keep []driver.SharedImage) bool {
	org, env := ref.Tags[driver.TagOrg], ref.Tags[driver.TagEnv]
	repo, ok := sharedRepo(d.cfg.CellID, org, env)
	if d.sharePull == nil || !ok || !bakecatalog.IsHex(fp, 64) || !dockercli.ManifestDigest.MatchString(digest) {
		return false
	}
	name := repo + ":" + fp
	log := d.log().With("machine", ref.MachineID, "service", service, "fingerprint", short(fp))
	if err := d.d.TagImage(ctx, name, tag); err == nil {
		return true
	} else if !errors.Is(err, dockercli.ErrNoSuchImage) {
		log.Warn("build.shared.failed", "err", err)
		return false
	}
	done, ok := d.sharedPullTurn(ctx, name)
	if !ok {
		return false
	}
	defer done()
	// Another claim pulled it while this one waited.
	if err := d.d.TagImage(ctx, name, tag); err == nil {
		return true
	}
	d.transfers.mu.Lock()
	d.transfers.seq++
	tarball := filepath.Join(d.workDir(), "share", "pull-"+ref.MachineID+"-"+service+"-"+strconv.Itoa(d.transfers.seq)+".tar")
	d.transfers.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(tarball), 0o700); err != nil {
		log.Warn("build.shared.pull_failed", "err", err)
		return false
	}
	defer func() { _ = os.Remove(tarball) }()
	pctx, cancel := context.WithTimeout(ctx, remotecache.DefaultPullTimeout)
	defer cancel()
	began := time.Now()
	st, err := d.sharePull.PullImage(pctx, remotecache.ImageKey{Org: org, Env: env, Fingerprint: fp}, digest, tarball, name)
	if err == nil {
		err = d.d.LoadImage(ctx, dockercli.ImageLoad{Tarball: tarball, Tag: name, MaxBytes: d.maxImageBytes()})
	}
	if err == nil {
		err = d.d.TagImage(ctx, name, tag)
	}
	if err != nil {
		// A registry that serves other bytes than the hub's digest is an alarm; a missing one is not.
		log.Warn("build.shared.pull_failed", "digest", digest, "ms", time.Since(began).Milliseconds(), "alarm", errors.Is(err, remotecache.ErrDigestMismatch), "err", err)
		return false
	}
	log.Info("build.shared.pulled", "digest", digest, "blobs", st.Blobs, "bytes", st.Bytes, "ms", time.Since(began).Milliseconds())
	d.pruneShared(ctx, repo, keep)
	return true
}

// sharedPullTurn keeps one pull per name at a time: a second claim waits for
// the first and then takes what it loaded. False: ctx ended while waiting.
func (d *Driver) sharedPullTurn(ctx context.Context, name string) (func(), bool) {
	for {
		d.transfers.mu.Lock()
		if d.transfers.pulling == nil {
			d.transfers.pulling = map[string]chan struct{}{}
		}
		wait, busy := d.transfers.pulling[name]
		if !busy {
			done := make(chan struct{})
			d.transfers.pulling[name] = done
			d.transfers.mu.Unlock()
			return func() {
				d.transfers.mu.Lock()
				delete(d.transfers.pulling, name)
				d.transfers.mu.Unlock()
				close(done)
			}, true
		}
		d.transfers.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, false
		}
	}
}

// pruneShared drops this cell's copies of the environment's shared images
// the hub no longer names (keep: the claim's sharedImages, the hub's last
// bakes). A claim holds its image under its own name, which stays.
func (d *Driver) pruneShared(ctx context.Context, repo string, keep []driver.SharedImage) {
	refs, err := d.d.ImageRefs(ctx, repo)
	if err != nil {
		return
	}
	for _, r := range refs {
		fp := strings.TrimPrefix(r, repo+":")
		if slices.ContainsFunc(keep, func(s driver.SharedImage) bool { return s.Fingerprint == fp }) {
			continue
		}
		if err := d.d.RemoveImage(ctx, r); err != nil {
			d.log().Warn("build.shared.prune_failed", "image", r, "err", err)
		}
	}
}

// sharedDigest is the digest the claim's shared images name for fp, or "".
func sharedDigest(shared []driver.SharedImage, fp string) string {
	for _, s := range shared {
		if s.Fingerprint == fp {
			return s.Digest
		}
	}
	return ""
}

// sharePullWhere is where pulls of shared images go, for the start log.
func (d *Driver) sharePullWhere() string {
	if r, ok := d.sharePull.(*remotecache.Registry); ok {
		return r.Where()
	}
	return ""
}
