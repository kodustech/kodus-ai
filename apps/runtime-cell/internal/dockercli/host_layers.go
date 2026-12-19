package dockercli

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/redact"
)

// StoreKind is the image store a Docker daemon keeps its images in.
type StoreKind string

const (
	// StoreClassic is the graph-driver store (overlay2): `docker save` writes each layer plain and
	// `docker load` takes a layer plain or compressed, named by manifest.json, and checks it against
	// the config's diff ids.
	StoreClassic StoreKind = "classic"
	// StoreContainerd is the containerd image store: it keeps blobs by their compressed digest, so a
	// plain layer cannot stand in for one.
	StoreContainerd StoreKind = "containerd"
)

// ImageStoreKind reads which image store the daemon uses from `docker info`: the containerd store
// reports a driver of type io.containerd.snapshotter.*, the classic store a graph driver name
// (overlay2) with its own status lines. An answer it cannot read is an error, not a guess.
func (c CLI) ImageStoreKind(ctx context.Context) (StoreKind, error) {
	out, err := c.run(ctx, nil, "info", "--format", "{{.Driver}}|{{json .DriverStatus}}")
	if err != nil {
		return "", err
	}
	driver, status, ok := strings.Cut(strings.TrimSpace(string(out)), "|")
	if !ok || driver == "" || len(out) > 65536 {
		return "", errors.New("dockercli: docker info names no storage driver")
	}
	if strings.Contains(status, "io.containerd.snapshotter") {
		return StoreContainerd, nil
	}
	return StoreClassic, nil
}

// HostLayerImages maps each layer diff id of the images the daemon lists to the ids of the images
// that hold it, in the order the daemon lists them. Like HostLayerDiffIDs it never pulls and reports
// an error only when no batch of images could be read.
func (c CLI) HostLayerImages(ctx context.Context) (map[string][]string, error) {
	ids, err := c.listImageIDs(ctx)
	if err != nil {
		return nil, err
	}
	index := map[string][]string{}
	var firstErr error
	read := 0
	for len(ids) > 0 {
		n := min(hostLayerBatch, len(ids))
		args := append([]string{"image", "inspect", "--format", "{{.Id}} {{json .RootFS.Layers}}"}, ids[:n]...)
		ids = ids[n:]
		out, err := c.run(ctx, nil, args...)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		read++
		for line := range strings.SplitSeq(strings.TrimSpace(string(out)), "\n") {
			id, rest, ok := strings.Cut(line, " ")
			var layers []string
			if !ok || !strings.HasPrefix(id, "sha256:") || json.Unmarshal([]byte(rest), &layers) != nil {
				continue
			}
			for _, l := range layers {
				if !slices.Contains(index[l], id) {
					index[l] = append(index[l], id)
				}
			}
		}
	}
	if read == 0 && firstErr != nil {
		return nil, firstErr
	}
	return index, nil
}

var diffIDRE = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)

// ExtractHostLayers writes into dir/blobs/sha256/<hex> the plain layers named by want (diff ids) from
// the local images index says hold them, and returns the path of each one it proved: a layer is
// kept only when the sha256 of the bytes `docker save` wrote is its diff id, so a file that is not
// what its name says is dropped. It saves the fewest images (the one holding most of what is still
// wanted first), reads each save as a stream, writes only the layers asked for, and stops a save
// once everything wanted is in. An image whose save fails leaves its layers to the next one; the
// error is returned only when a save failed and nothing was proven. Only the classic image store
// writes plain layers: the caller asks ImageStoreKind first.
func (c CLI) ExtractHostLayers(ctx context.Context, index map[string][]string, want []string, dir string) (map[string]string, error) {
	remaining := map[string]bool{}
	for _, id := range want {
		if diffIDRE.MatchString(id) {
			remaining[id] = true
		}
	}
	got := map[string]string{}
	tried := map[string]bool{}
	var saveErr error
	for len(remaining) > 0 && ctx.Err() == nil {
		best, bestN := "", 0
		covers := map[string]int{}
		for id := range remaining {
			for _, img := range index[id] {
				if !tried[img] {
					covers[img]++
				}
			}
		}
		for img, n := range covers {
			if n > bestN || n == bestN && img < best {
				best, bestN = img, n
			}
		}
		if bestN == 0 {
			break
		}
		tried[best] = true
		if err := c.extractFromSave(ctx, best, remaining, dir, got); err != nil && ctx.Err() == nil {
			saveErr = errors.Join(saveErr, fmt.Errorf("dockercli: save %s: %w", short12(best), err))
		}
	}
	if len(got) == 0 && saveErr != nil {
		return nil, saveErr
	}
	return got, ctx.Err()
}

func short12(id string) string {
	id = strings.TrimPrefix(id, "sha256:")
	return id[:min(12, len(id))]
}

// extractFromSave runs `docker save image` and keeps the wanted layers of its stream. remaining
// loses each one proven, got gains its path.
func (c CLI) extractFromSave(ctx context.Context, image string, remaining map[string]bool, dir string, got map[string]string) error {
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := c.stream(sctx, pw, "save", image)
		_ = pw.CloseWithError(err)
		done <- err
	}()
	readErr := readSavedLayers(pr, remaining, dir, got)
	// Everything wanted is in, or the stream is broken: the rest of the save is not needed, so the
	// command is stopped (its error then is ours, not a failure). A stream read to its end is only
	// drained of its padding, so a save that finished well is not killed.
	stoppedByUs := len(remaining) == 0 || readErr != nil
	if stoppedByUs {
		cancel()
	} else {
		_, _ = io.Copy(io.Discard, pr)
	}
	_ = pr.Close()
	streamErr := <-done
	if len(remaining) == 0 {
		return nil
	}
	if readErr != nil {
		return readErr
	}
	return streamErr
}

// readSavedLayers reads a docker save stream. A regular file named blobs/sha256/<hex> that is a
// wanted diff id is written to dir under that name; one named layer.tar (the layout before Docker
// 25) is written under a temporary name and given its own hash. Either is kept only when its sha256
// is a wanted diff id. Nothing else in the stream is written, and no file name comes from the stream.
func readSavedLayers(r io.Reader, remaining map[string]bool, dir string, got map[string]string) error {
	tr := tar.NewReader(r)
	blobs := filepath.Join(dir, "blobs", "sha256")
	for n := 0; len(remaining) > 0; n++ {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		name := path.Clean(strings.TrimPrefix(h.Name, "./"))
		var named string
		switch {
		case path.Dir(name) == "blobs/sha256" && remaining["sha256:"+path.Base(name)]:
			named = path.Base(name)
		case path.Base(name) == "layer.tar":
		default:
			continue
		}
		tmp := filepath.Join(blobs, ".host-layer-"+strconv.Itoa(n))
		hash, err := writeHashed(tmp, tr)
		if err != nil {
			_ = os.Remove(tmp)
			return err
		}
		id := "sha256:" + hash
		final := filepath.Join(blobs, hash)
		if !remaining[id] || named != "" && named != hash {
			_ = os.Remove(tmp)
			continue
		}
		if err := os.Rename(tmp, final); err != nil {
			_ = os.Remove(tmp)
			return err
		}
		got[id] = final
		delete(remaining, id)
	}
	return nil
}

// writeHashed copies src into a new file at p and returns the sha256 (hex) of what it copied.
func writeHashed(p string, src io.Reader) (string, error) {
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) //nolint:gosec // G304: a new file under the pull's own directory, named by the cell
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), src)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return hex.EncodeToString(h.Sum(nil)), err
}

// stream runs the docker binary with its stdout written to w as it is produced (Stream when set,
// else the binary under the minimal environment). Output is not bounded here: the caller reads only
// what it asks for and stops the command when it has it.
func (c CLI) stream(ctx context.Context, w io.Writer, args ...string) error {
	bin := c.Bin
	if bin == "" {
		bin = "docker"
	}
	if c.Stream != nil {
		return c.Stream(ctx, w, bin, args...)
	}
	cmd := exec.CommandContext(ctx, bin, args...) //nolint:gosec // G204: the docker binary and argv the cell built; no shell
	cmd.Env = MinimalEnv()
	stderr := &tail{max: stderrTail}
	cmd.Stdout, cmd.Stderr = w, stderr
	if err := cmd.Run(); err != nil {
		msg, _ := redact.Patterns(strings.TrimSpace(stderr.String()))
		return fmt.Errorf("%s %s: %w: %s", bin, strings.Join(args, " "), err, msg)
	}
	return nil
}
