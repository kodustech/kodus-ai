package remotecache

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// Baked images shared across cells (docs/runtime/shared-baked-environments.md).
// What moves here is one image a bake named, as a standard OCI image manifest
// (config and layers), so the customer's registry, `docker pull
// <repo>@<digest>` and cosign all see an ordinary image. The cell pushes it
// after a bake and reads the manifest's digest back; the hub keeps that
// digest; another cell pulls by it, and the manifest's own bytes must hash to
// it before any layer moves. Every layer is checked against its digest on the
// way in, as the build cache's are.

// Media types of a baked image.
const (
	ImageConfigMediaType = "application/vnd.oci.image.config.v1+json"
	layerTar             = "application/vnd.oci.image.layer.v1.tar"
	layerGzip            = "application/vnd.oci.image.layer.v1.tar+gzip"
	layerZstd            = "application/vnd.oci.image.layer.v1.tar+zstd"
	maxImageLayers       = 512
	maxSavedManifest     = 1 << 20
)

// ErrDigestMismatch is a manifest whose bytes are not the digest the cell asked for.
var ErrDigestMismatch = errors.New("remotecache: the manifest is not the digest the hub recorded")

// ImageKey names one baked image: the org, the environment and the build
// fingerprint of the service image (buildfingerprint), the same key a claim
// matches a bake's image by on the cell that baked it.
type ImageKey struct {
	Org, Env, Fingerprint string
	// Repo, when set, is the full repository name the hub's grant names (the PR image's), used
	// as given: the cell never builds a name for a credential it was handed.
	Repo string
}

// Repository is the environment's baked images under prefix:
// <prefix>/o-<org>/b-<org, env>, each a hash. The org's hash is its own path
// segment, as the build cache's, so one access rule per org holds both.
func (k ImageKey) Repository(prefix string) string {
	if k.Repo != "" {
		return k.Repo
	}
	return prefix + "/o-" + hashOf(k.Org) + "/b-" + hashOf(k.Org, k.Env)
}

// Tag is the fingerprint's tag: a hash, since a fingerprint may hold
// characters a tag may not. The tag is a convenience for people; a cell pulls
// by digest only.
func (k ImageKey) Tag() string { return "fp-" + hashOf(k.Fingerprint) }

func (k ImageKey) valid() bool { return k.Org != "" && k.Env != "" && k.Fingerprint != "" }

type savedImage struct {
	Config string   `json:"Config"`
	Layers []string `json:"Layers"`
}

// PushImage pushes the image `docker save` wrote, extracted at dir: the one
// image manifest.json names. It returns the manifest's digest. dir is the
// cell's own export, but every read stays inside it and every blob must hash
// to its name before the first byte leaves the cell.
func (r *Registry) PushImage(ctx context.Context, k ImageKey, dir string) (string, Stats, error) {
	var st Stats
	if !k.valid() {
		return "", st, errors.New("remotecache: image key needs org, environment and fingerprint")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return "", st, fmt.Errorf("remotecache: %w", err)
	}
	defer func() { _ = root.Close() }()
	saved, err := readSaved(root)
	if err != nil {
		return "", st, err
	}
	describe := func(p, mediaType string) (descriptor, error) {
		d, ok := strings.CutPrefix(p, "blobs/sha256/")
		if !ok || !digestRE.MatchString("sha256:"+d) {
			return descriptor{}, fmt.Errorf("remotecache: %q is not a blob", p)
		}
		info, err := root.Lstat(p)
		if err != nil || !info.Mode().IsRegular() {
			return descriptor{}, fmt.Errorf("remotecache: blob %q is not a regular file", p)
		}
		if mediaType == "" {
			mediaType, err = layerMediaType(root, p)
			if err != nil {
				return descriptor{}, err
			}
		}
		return descriptor{MediaType: mediaType, Digest: "sha256:" + d, Size: info.Size()}, nil
	}
	m := manifest{SchemaVersion: 2, MediaType: ManifestMediaType}
	if m.Config, err = describe(saved.Config, ImageConfigMediaType); err != nil {
		return "", st, err
	}
	for _, l := range saved.Layers {
		d, err := describe(l, "")
		if err != nil {
			return "", st, err
		}
		m.Layers = append(m.Layers, d)
	}
	var total int64
	all := append([]descriptor{m.Config}, m.Layers...)
	for _, b := range all {
		if total += b.Size; total > r.maxBytes {
			return "", st, fmt.Errorf("remotecache: the image passes %d bytes", r.maxBytes)
		}
	}
	// Every blob is up before the manifest that names it; a failure stops the rest.
	if err := r.pushBlobs(ctx, k.Repository(r.prefix), all, &st, func(b descriptor) (io.ReadCloser, error) { return openBlob(root, b) }); err != nil {
		return "", st, err
	}
	body, err := json.Marshal(m)
	if err != nil {
		return "", st, err
	}
	digest := digestOf(body)
	resp, err := r.request(ctx, http.MethodPut, "/v2/"+k.Repository(r.prefix)+"/manifests/"+k.Tag(), bytes.NewReader(body), int64(len(body)), map[string]string{"Content-Type": ManifestMediaType})
	if err != nil {
		return "", st, fmt.Errorf("remotecache: manifest: %w", err)
	}
	defer drain(resp)
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return "", st, statusErr("manifest", resp)
	}
	if got := resp.Header.Get("Docker-Content-Digest"); got != "" && got != digest {
		return "", st, fmt.Errorf("%w: the registry stored %s, the cell pushed %s", ErrDigestMismatch, short(got), short(digest))
	}
	return digest, st, nil
}

// readSaved is the one image the manifest.json of a `docker save` names.
func readSaved(root *os.Root) (savedImage, error) {
	raw, err := readRegular(root, "manifest.json", maxSavedManifest)
	if err != nil {
		return savedImage{}, fmt.Errorf("remotecache: manifest.json: %w", err)
	}
	var saved []savedImage
	if err := json.Unmarshal(raw, &saved); err != nil || len(saved) != 1 || len(saved[0].Layers) > maxImageLayers {
		return savedImage{}, errors.New("remotecache: manifest.json is not exactly one image")
	}
	return saved[0], nil
}

// ErrSecretInImage is a baked image a blob of which carries one of the
// claim's secret values: it never leaves the cell.
var ErrSecretInImage = errors.New("remotecache: the image carries a secret value of its claim")

// ErrUnscannedLayer is a layer the cell cannot read to check (zstd, which it
// cannot decompress): nothing proves it clean, so it is not pushed.
var ErrUnscannedLayer = errors.New("remotecache: a layer the cell cannot read for secrets")

// CheckImageSecrets reads every blob of the image `docker save` wrote at dir
// (its config and each layer, a gzip layer decompressed) through found, the
// redactor's check of the claim's secret values. A blob found carries one is
// ErrSecretInImage, a zstd layer ErrUnscannedLayer; a read error is returned.
// The tar is read as bytes: file contents, names and headers alike.
func CheckImageSecrets(dir string, found func(io.Reader) (bool, error)) error {
	return CheckImageSecretsWith(context.Background(), dir, found, nil)
}

// CheckImageSecretsWith is CheckImageSecrets that reads a zstd layer through dec, as it is, so the
// layer can be pushed as the daemon stores it (its digest is then the one the host holds, which a pull
// by the daemon skips by). Without a decoder a zstd layer is ErrUnscannedLayer; a decoder that fails
// is the read error. Nothing in dir is rewritten.
func CheckImageSecretsWith(ctx context.Context, dir string, found func(io.Reader) (bool, error), dec ZstdDecoder) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return fmt.Errorf("remotecache: %w", err)
	}
	defer func() { _ = root.Close() }()
	saved, err := readSaved(root)
	if err != nil {
		return err
	}
	for _, p := range append([]string{saved.Config}, saved.Layers...) {
		if err := checkBlob(ctx, root, p, found, dec); err != nil {
			return err
		}
	}
	return nil
}

func checkBlob(ctx context.Context, root *os.Root, p string, found func(io.Reader) (bool, error), dec ZstdDecoder) error {
	f, err := openRegular(root, p)
	if err != nil {
		return fmt.Errorf("remotecache: blob %q: %w", p, err)
	}
	defer func() { _ = f.Close() }()
	head := make([]byte, 4)
	n, _ := io.ReadFull(f, head)
	r := io.MultiReader(bytes.NewReader(head[:n]), f)
	switch {
	case n == 4 && bytes.Equal(head, []byte{0x28, 0xb5, 0x2f, 0xfd}):
		if dec == nil {
			return fmt.Errorf("%w: %s", ErrUnscannedLayer, p)
		}
		pr, pw := io.Pipe()
		dctx, cancel := context.WithCancel(ctx)
		defer cancel()
		src := r
		go func() { pw.CloseWithError(dec(dctx, src, pw)) }()
		defer func() { _ = pr.Close() }()
		r = pr
	case n >= 2 && head[0] == 0x1f && head[1] == 0x8b:
		zr, err := gzip.NewReader(r)
		if err != nil {
			return fmt.Errorf("remotecache: blob %q: %w", p, err)
		}
		defer func() { _ = zr.Close() }()
		r = zr
	}
	hit, err := found(r)
	if err != nil {
		return fmt.Errorf("remotecache: blob %q: %w", p, err)
	}
	if hit {
		return fmt.Errorf("%w: %s", ErrSecretInImage, p)
	}
	return nil
}

// layerMediaType reads a layer's first bytes: docker save writes plain tar
// with the classic store and the registry's compression with containerd's.
func layerMediaType(root *os.Root, p string) (string, error) {
	f, err := openRegular(root, p)
	if err != nil {
		return "", fmt.Errorf("remotecache: blob %q: %w", p, err)
	}
	defer func() { _ = f.Close() }()
	head := make([]byte, 4)
	n, _ := io.ReadFull(f, head)
	switch {
	case n >= 2 && head[0] == 0x1f && head[1] == 0x8b:
		return layerGzip, nil
	case n == 4 && bytes.Equal(head, []byte{0x28, 0xb5, 0x2f, 0xfd}):
		return layerZstd, nil
	default:
		return layerTar, nil
	}
}

// readManifest GETs the image manifest at digest from repo, refuses bytes that do not hash to it
// (ErrDigestMismatch) or that are not a baked image within the byte bound, and returns them with
// the parsed manifest. A manifest the store does not have is ErrNotFound.
func (r *Registry) readManifest(ctx context.Context, repo, digest string) ([]byte, manifest, error) {
	var m manifest
	resp, err := r.request(ctx, http.MethodGet, "/v2/"+repo+"/manifests/"+digest, nil, 0, map[string]string{"Accept": ManifestMediaType})
	if err != nil {
		return nil, m, fmt.Errorf("remotecache: manifest: %w", err)
	}
	if resp.StatusCode == http.StatusNotFound {
		drain(resp)
		return nil, m, ErrNotFound
	}
	if resp.StatusCode != http.StatusOK {
		drain(resp)
		return nil, m, statusErr("manifest", resp)
	}
	body, err := readBounded(resp.Body, maxManifestBytes)
	drain(resp)
	if err != nil {
		return nil, m, fmt.Errorf("remotecache: manifest: %w", err)
	}
	if digestOf(body) != digest {
		return nil, m, ErrDigestMismatch
	}
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, m, fmt.Errorf("remotecache: manifest: %w", err)
	}
	if m.SchemaVersion != 2 || m.MediaType != ManifestMediaType || m.Config.MediaType != ImageConfigMediaType || len(m.Layers) > maxImageLayers {
		return nil, m, errors.New("remotecache: the manifest is not a baked image")
	}
	var total int64
	for _, d := range append([]descriptor{m.Config}, m.Layers...) {
		if !digestRE.MatchString(d.Digest) || d.Size < 0 {
			return nil, m, errors.New("remotecache: the manifest names a blob that is not sha256")
		}
		if total += d.Size; total > r.maxBytes {
			return nil, m, fmt.Errorf("remotecache: the image passes %d bytes", r.maxBytes)
		}
	}
	return body, m, nil
}

// ImageLayer is a layer of a baked image as its manifest names it: the compressed blob's digest and size.
type ImageLayer struct {
	Digest string
	Size   int64
}

// ImageLayers reads the manifest at digest from k's repository (checked against the digest, as
// PullImage does) and returns its layers, reading no blob. It is what a pull made by the daemon itself
// is measured against: the daemon fetches the manifest's blobs it does not hold, checking each.
func (r *Registry) ImageLayers(ctx context.Context, k ImageKey, digest string) ([]ImageLayer, error) {
	if !k.valid() || !digestRE.MatchString(digest) {
		return nil, errors.New("remotecache: a read needs an image key and a sha256 digest")
	}
	_, m, err := r.readManifest(ctx, k.Repository(r.prefix), digest)
	if err != nil {
		return nil, err
	}
	out := make([]ImageLayer, len(m.Layers))
	for i, l := range m.Layers {
		out[i] = ImageLayer{Digest: l.Digest, Size: l.Size}
	}
	return out, nil
}

// PullImage pulls the image at digest from k's repository into tarball, a
// `docker load` archive whose one name is tag (the name the pulling cell
// gives its generation, which dockercli.LoadImage then checks). The
// manifest's bytes must hash to digest, and each blob to its descriptor;
// either failing removes what was written.
func (r *Registry) PullImage(ctx context.Context, k ImageKey, digest, tarball, tag string, opts ...PullOption) (Stats, error) {
	var st Stats
	var po pullOpts
	for _, o := range opts {
		o(&po)
	}
	if !k.valid() || !digestRE.MatchString(digest) || tag == "" {
		return st, errors.New("remotecache: a pull needs an image key, a sha256 digest and a name")
	}
	repo := k.Repository(r.prefix)
	body, m, err := r.readManifest(ctx, repo, digest)
	if err != nil {
		return st, err
	}
	var diffIDs []string
	if po.host != nil {
		diffIDs = r.measureHostLayers(ctx, repo, m, po.host, &st)
	}
	dir := tarball + ".d"
	if err := os.MkdirAll(filepath.Join(dir, "blobs", "sha256"), 0o700); err != nil {
		return st, err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	saved := savedImage{Config: blobPath(m.Config.Digest)}
	for _, l := range m.Layers {
		saved.Layers = append(saved.Layers, blobPath(l.Digest))
	}
	// The layers the host holds come from the host, not the store; every other blob is fetched.
	todo := []descriptor{m.Config}
	skipped := map[int]bool{}
	if po.source != nil && st.HostLayers > 0 {
		skipped = r.takeHostLayers(ctx, po, m, diffIDs, dir, &saved, &st)
	}
	for i, l := range m.Layers {
		if !skipped[i] {
			todo = append(todo, l)
		}
	}
	if err := r.fetchBlobs(ctx, repo, todo, dir, &st); err != nil {
		return st, err
	}
	if err := os.WriteFile(filepath.Join(dir, blobPath(digest)), body, 0o600); err != nil {
		return st, err
	}
	if err := writeLoadable(dir, tarball, tag, digest, int64(len(body)), saved, len(skipped) > 0); err != nil {
		_ = os.Remove(tarball)
		return st, err
	}
	return st, nil
}

// writeLoadable writes dir as one archive docker load takes with either image
// store: manifest.json (the classic store) and an OCI index naming the
// manifest under tag (containerd's).
//
// legacyOnly writes manifest.json alone: an image whose layers the host supplied plain is not the
// OCI manifest's (that one names the compressed blobs the pull did not fetch), so no index.json
// points at it. Only the classic store takes such an archive; the pull never skips for another.
func writeLoadable(dir, tarball, tag, digest string, size int64, saved savedImage, legacyOnly bool) error {
	saved.Layers = append([]string{}, saved.Layers...)
	m, err := json.Marshal([]map[string]any{{"Config": saved.Config, "RepoTags": []string{tag}, "Layers": saved.Layers}})
	if err != nil {
		return err
	}
	_, refName, _ := strings.Cut(tag, ":")
	idx, err := json.Marshal(map[string]any{"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": []map[string]any{{
		"mediaType": ManifestMediaType, "digest": digest, "size": size,
		"annotations": map[string]string{"io.containerd.image.name": fullName(tag), "org.opencontainers.image.ref.name": refName},
	}}})
	if err != nil {
		return err
	}
	f, err := os.OpenFile(tarball, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) //nolint:gosec // G304: a new file in the cell's own work directory
	if err != nil {
		return err
	}
	tw := tar.NewWriter(f)
	add := func(name string, b []byte) error {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(b)), Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		_, err := tw.Write(b)
		return err
	}
	if legacyOnly {
		err = add("manifest.json", m)
	} else {
		err = errors.Join(add("oci-layout", []byte(`{"imageLayoutVersion":"1.0.0"}`)), add("index.json", idx), add("manifest.json", m))
	}
	if err == nil {
		err = tw.WriteHeader(&tar.Header{Name: "blobs/", Mode: 0o755, Typeflag: tar.TypeDir})
	}
	if err == nil {
		err = tw.WriteHeader(&tar.Header{Name: "blobs/sha256/", Mode: 0o755, Typeflag: tar.TypeDir})
	}
	entries, rerr := os.ReadDir(filepath.Join(dir, "blobs", "sha256"))
	err = errors.Join(err, rerr)
	for _, e := range entries {
		if err != nil {
			break
		}
		err = addFile(tw, filepath.Join(dir, "blobs", "sha256", e.Name()), "blobs/sha256/"+e.Name())
	}
	return errors.Join(err, tw.Close(), f.Close())
}

// fullName is tag as the containerd image store keeps it: an image of no
// registry is docker.io's, and a name loaded without that prefix is listed
// but not found by its tag.
func fullName(tag string) string {
	first, _, ok := strings.Cut(tag, "/")
	if ok && (strings.ContainsAny(first, ".:") || first == "localhost") {
		return tag
	}
	if !ok {
		return "docker.io/library/" + tag
	}
	return "docker.io/" + tag
}

func addFile(tw *tar.Writer, path, name string) error {
	f, err := os.Open(path) //nolint:gosec // G304: a blob this pull wrote and checked
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: info.Size(), Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	_, err = io.Copy(tw, f)
	return err
}

// PullOption tunes PullImage without changing what it moves.
type PullOption func(*pullOpts)

type pullOpts struct {
	host   map[string]struct{}
	source HostLayerSource
}

// HostLayerSource writes into dir (under blobs/sha256/) the plain, uncompressed layers whose diff ids
// it is asked for and the host holds, and returns the path of each by diff id. It may return fewer
// than asked for. PullImage trusts none of it: each file must be a regular file inside dir whose
// sha256 is the diff id, or that layer is fetched from the store as if the host did not hold it.
type HostLayerSource func(ctx context.Context, diffIDs []string, dir string) (map[string]string, error)

// WithHostLayerSource makes the pull take the layers WithHostLayers says the host holds from the
// source instead of the store, which then moves none of their bytes. Only for a host whose docker
// load takes an archive of plain layers named by manifest.json (the classic image store): the
// caller decides that. Without WithHostLayers it does nothing.
func WithHostLayerSource(src HostLayerSource) PullOption {
	return func(o *pullOpts) { o.source = src }
}

// takeHostLayers asks the source for the held layers and keeps each one it proves: a regular file
// inside dir whose sha256 is the config's diff id. It returns the indexes of the layers taken, which
// saved now names by their plain file. A source that fails, or a file that does not prove, leaves
// those layers to the store (a mismatch is counted in st.Rejected); nothing here fails the pull.
func (r *Registry) takeHostLayers(ctx context.Context, po pullOpts, m manifest, diffIDs []string, dir string, saved *savedImage, st *Stats) map[int]bool {
	var want []string
	asked := map[string]bool{}
	for _, id := range diffIDs {
		if _, ok := po.host[id]; ok && !asked[id] {
			asked[id] = true
			want = append(want, id)
		}
	}
	got, err := po.source(ctx, want, dir)
	if err != nil {
		return nil
	}
	proven := map[string]string{}
	for _, id := range want {
		path, ok := got[id]
		if !ok {
			continue
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		if !fileHashesTo(path, id) {
			if _, serr := os.Lstat(path); serr == nil {
				st.Rejected++
				_ = os.Remove(path)
			}
			continue
		}
		proven[id] = rel
	}
	skipped := map[int]bool{}
	counted := map[string]bool{}
	for i, id := range diffIDs {
		rel, ok := proven[id]
		if !ok {
			continue
		}
		skipped[i] = true
		saved.Layers[i] = rel
		// Layers of one digest are fetched once, so they are skipped once.
		if d := m.Layers[i]; !counted[d.Digest] {
			counted[d.Digest] = true
			st.Skipped++
			st.SkippedBytes += d.Size
		}
	}
	return skipped
}

// fileHashesTo says path is a regular file (not a link) whose sha256 is digest.
func fileHashesTo(path, digest string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	f, err := os.Open(path) //nolint:gosec // G304: a path the pull checked is inside its own directory
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	return "sha256:"+hex.EncodeToString(h.Sum(nil)) == digest
}

// WithHostLayers gives the diff ids (sha256 of each uncompressed layer) the host's Docker already
// holds. The pull still moves every blob; it only reports in Stats how many layers and compressed
// bytes of the image the host had (Stats.HostLayers, Stats.HostBytes), so a live Run shows what a
// layer-aware pull could skip (docs/runtime/shared-image-store.md, section 5).
func WithHostLayers(diffIDs map[string]struct{}) PullOption {
	return func(o *pullOpts) { o.host = diffIDs }
}

// measureHostLayers reads the image config (its digest is checked by fetchBytes) and counts the
// layers whose diff id the host holds, and returns the config's diff ids (nil when not measured).
// Measurement only: any failure leaves the counts at zero.
func (r *Registry) measureHostLayers(ctx context.Context, repo string, m manifest, host map[string]struct{}, st *Stats) []string {
	if m.Config.Size > maxManifestBytes {
		return nil
	}
	b, err := r.fetchBytes(ctx, repo, m.Config)
	if err != nil {
		return nil
	}
	var c struct {
		RootFS struct {
			DiffIDs []string `json:"diff_ids"`
		} `json:"rootfs"`
	}
	if json.Unmarshal(b, &c) != nil || len(c.RootFS.DiffIDs) != len(m.Layers) {
		return nil
	}
	st.Measured = true
	st.Layers = len(m.Layers)
	for i, id := range c.RootFS.DiffIDs {
		if _, ok := host[id]; ok && digestRE.MatchString(id) {
			st.HostLayers++
			st.HostBytes += m.Layers[i].Size
		}
	}
	return c.RootFS.DiffIDs
}
