package remotecache

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"sync"
)

// CompressStats is what CompressImageLayers did: how many layers it gzipped, and the bytes of those
// layers before and after.
type CompressStats struct {
	Layers   int
	RawBytes int64
	GzBytes  int64
}

// CompressImageLayers gzips every plain-tar layer of the image `docker save` wrote at dir, after the
// secret scan has read the uncompressed bytes. The classic image store saves layers uncompressed and
// the registry takes them as is, so an image moves its full size both ways. Each plain layer becomes a
// new blob named by the digest of its gzip bytes, the plain file is removed once the gzip is written
// (peak disk does not double), and manifest.json points at the new name; PushImage then labels it
// `application/vnd.oci.image.layer.v1.tar+gzip` by its magic. The config is not touched: its
// rootfs.diff_ids stay the uncompressed digests, which is what the OCI contract says. A layer that is
// already gzip (or zstd) is left as it is. At most workers layers compress at once; run wraps each one
// (the caller's low-priority thread), and may be nil.
func CompressImageLayers(ctx context.Context, dir string, workers int, run func(func() error) error) (CompressStats, error) {
	var st CompressStats
	root, err := os.OpenRoot(dir)
	if err != nil {
		return st, fmt.Errorf("remotecache: %w", err)
	}
	defer func() { _ = root.Close() }()
	raw, err := readRegular(root, "manifest.json", maxSavedManifest)
	if err != nil {
		return st, fmt.Errorf("remotecache: manifest.json: %w", err)
	}
	var doc []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc) != 1 {
		return st, errors.New("remotecache: manifest.json is not exactly one image")
	}
	var layers []string
	if err := json.Unmarshal(doc[0]["Layers"], &layers); err != nil || len(layers) > maxImageLayers {
		return st, errors.New("remotecache: manifest.json has no layer list")
	}
	if run == nil {
		run = func(f func() error) error { return f() }
	}
	workers = max(workers, 1)
	// One job per distinct path: a layer an image names twice is compressed once.
	type result struct {
		to       string
		raw, gz  int64
		compress bool
	}
	results := map[string]*result{}
	var order []string
	for _, p := range layers {
		if _, ok := results[p]; !ok {
			results[p] = &result{}
			order = append(order, p)
		}
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, workers)
	errs := make([]error, len(order))
	for i, p := range order {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			errs[i] = run(func() error {
				mt, err := layerMediaType(root, p)
				if err != nil {
					return err
				}
				if mt != layerTar {
					return nil
				}
				to, rawN, gzN, err := gzipBlob(ctx, root, p, i)
				if err != nil {
					return fmt.Errorf("remotecache: compress %q: %w", p, err)
				}
				*results[p] = result{to: to, raw: rawN, gz: gzN, compress: true}
				return nil
			})
		}()
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return st, err
	}
	changed := false
	for i, p := range layers {
		if r := results[p]; r.compress {
			layers[i] = r.to
			changed = true
		}
	}
	for _, p := range order {
		if r := results[p]; r.compress {
			st.Layers++
			st.RawBytes += r.raw
			st.GzBytes += r.gz
		}
	}
	if !changed {
		return st, nil
	}
	if doc[0]["Layers"], err = json.Marshal(layers); err != nil {
		return st, err
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return st, err
	}
	return st, writeManifest(root, out)
}

// writeManifest rewrites manifest.json whole under a temporary name, then renames it over the old one.
func writeManifest(root *os.Root, out []byte) error {
	const tmp = "manifest.json.tmp"
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err = f.Write(out); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return root.Rename(tmp, "manifest.json")
}

// gzipBlob writes p's gzip next to it as blobs/sha256/<digest of the gzip bytes>, removes p and
// returns the new path with the plain and gzip sizes.
func gzipBlob(ctx context.Context, root *os.Root, p string, n int) (string, int64, int64, error) {
	return gzipBlobFrom(ctx, root, p, n, func(zw io.Writer, src io.Reader) (int64, error) { return io.Copy(zw, src) })
}

// gzipBlobFrom is gzipBlob with the step that fills the gzip writer from the layer's bytes: a plain
// copy for a tar layer, a decompressor for a zstd one. fill returns the uncompressed size.
func gzipBlobFrom(ctx context.Context, root *os.Root, p string, n int, fill func(zw io.Writer, src io.Reader) (int64, error)) (string, int64, int64, error) {
	src, err := openRegular(root, p)
	if err != nil {
		return "", 0, 0, err
	}
	defer func() { _ = src.Close() }()
	tmp := "blobs/sha256/.gz-" + strconv.Itoa(n) + ".tmp"
	dst, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return "", 0, 0, err
	}
	h := sha256.New()
	cw := &countWriter{w: io.MultiWriter(dst, h)}
	zw, err := gzip.NewWriterLevel(cw, gzip.BestSpeed)
	if err != nil {
		_ = dst.Close()
		_ = root.Remove(tmp)
		return "", 0, 0, err
	}
	rawN, err := fill(zw, &ctxReader{ctx: ctx, r: src})
	err = errors.Join(err, zw.Close(), dst.Close())
	if err != nil {
		_ = root.Remove(tmp)
		return "", 0, 0, err
	}
	to := blobPath("sha256:" + hex.EncodeToString(h.Sum(nil)))
	if to == p {
		_ = root.Remove(tmp)
		return "", 0, 0, errors.New("a gzip layer has the name of its plain tar")
	}
	if err := root.Rename(tmp, to); err != nil {
		_ = root.Remove(tmp)
		return "", 0, 0, err
	}
	if err := root.Remove(p); err != nil {
		return "", 0, 0, err
	}
	return to, rawN, cw.n, nil
}

type countWriter struct {
	w io.Writer
	n int64
}

func (c *countWriter) Write(b []byte) (int, error) {
	n, err := c.w.Write(b)
	c.n += int64(n)
	return n, err
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c *ctxReader) Read(b []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(b)
}
