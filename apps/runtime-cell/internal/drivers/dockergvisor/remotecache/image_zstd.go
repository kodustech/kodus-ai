package remotecache

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
)

// ZstdDecoder decompresses the zstd stream src into dst. The cell carries no Go zstd decoder; the
// default one runs the host's zstd binary.
type ZstdDecoder func(ctx context.Context, src io.Reader, dst io.Writer) error

// ErrNoZstd is a host without a zstd binary: a zstd layer stays as it is.
var ErrNoZstd = errors.New("remotecache: no zstd binary on this host")

// HostZstdDecoder is `zstd -dc` of the binary exec.LookPath finds, or ErrNoZstd.
func HostZstdDecoder() (ZstdDecoder, error) {
	bin, err := exec.LookPath("zstd")
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrNoZstd, err)
	}
	return func(ctx context.Context, src io.Reader, dst io.Writer) error {
		var stderr limitedBuf
		cmd := exec.CommandContext(ctx, bin, "-dc", "--memory=2048MB") //nolint:gosec // G204: bin is what LookPath found, the arguments are fixed
		cmd.Stdin, cmd.Stdout, cmd.Stderr = src, dst, &stderr
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("zstd -dc: %w: %s", err, stderr.String())
		}
		return nil
	}, nil
}

type limitedBuf struct{ b []byte }

func (l *limitedBuf) Write(p []byte) (int, error) {
	if room := 512 - len(l.b); room > 0 {
		l.b = append(l.b, p[:min(room, len(p))]...)
	}
	return len(p), nil
}

func (l *limitedBuf) String() string { return string(l.b) }

// ConvertZstdLayers rewrites every zstd layer of the image `docker save` wrote at dir as a gzip layer,
// decompressing it with dec. The containerd image store saves layers as stored, and a layer reused
// from the zstd BuildKit cache is zstd: the secret scan cannot read it and the shards that load the
// image take gzip or plain only. Like CompressImageLayers, each converted layer becomes a blob named
// by the digest of its gzip bytes, the zstd file is removed once the gzip is written, and
// manifest.json points at the new name; the config is untouched, since rootfs.diff_ids are of the
// uncompressed tar. Run it before the scan, so the scan reads the gzip. A nil dec leaves every layer
// as it is and returns ErrNoZstd when there is one to convert.
func ConvertZstdLayers(ctx context.Context, dir string, workers int, run func(func() error) error, dec ZstdDecoder) (CompressStats, error) {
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
	var order []string
	seen := map[string]bool{}
	for _, p := range layers {
		if seen[p] {
			continue
		}
		seen[p] = true
		mt, err := layerMediaType(root, p)
		if err != nil {
			return st, err
		}
		if mt == layerZstd {
			order = append(order, p)
		}
	}
	if len(order) == 0 {
		return st, nil
	}
	if dec == nil {
		return st, ErrNoZstd
	}
	type result struct {
		to      string
		raw, gz int64
	}
	results := map[string]*result{}
	var wg sync.WaitGroup
	var mu sync.Mutex
	sem := make(chan struct{}, max(workers, 1))
	errs := make([]error, len(order))
	for i, p := range order {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			errs[i] = run(func() error {
				to, rawN, gzN, err := gzipBlobFrom(ctx, root, p, i, func(zw io.Writer, src io.Reader) (int64, error) {
					cw := &countWriter{w: zw}
					err := dec(ctx, src, cw)
					return cw.n, err
				})
				if err != nil {
					return fmt.Errorf("remotecache: convert zstd layer %q: %w", p, err)
				}
				mu.Lock()
				results[p] = &result{to: to, raw: rawN, gz: gzN}
				mu.Unlock()
				return nil
			})
		}()
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return st, err
	}
	for i, p := range layers {
		if r := results[p]; r != nil {
			layers[i] = r.to
		}
	}
	for _, p := range order {
		r := results[p]
		st.Layers++
		st.RawBytes += r.raw
		st.GzBytes += r.gz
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
