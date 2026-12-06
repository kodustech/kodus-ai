package dockercli

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

// ImageLabels reads only cached image metadata. It never pulls or starts it.
func (c CLI) ImageLabels(ctx context.Context, ref string) (map[string]string, error) {
	out, err := c.run(ctx, nil, "image", "inspect", "--format", "{{json .Config.Labels}}", ref)
	if err != nil {
		return nil, err
	}
	if len(out) > 65536 {
		return nil, errors.New("dockercli: image labels exceed bound")
	}
	var labels map[string]string
	if err := json.Unmarshal(out, &labels); err != nil {
		return nil, errors.New("dockercli: invalid image label metadata")
	}
	return labels, nil
}

// ImagePresent says whether the daemon holds ref now. It never pulls: an
// image the daemon does not have is false, any other failure an error.
func (c CLI) ImagePresent(ctx context.Context, ref string) (bool, error) {
	if _, err := c.run(ctx, nil, "image", "inspect", "--format", "{{.Id}}", ref); err != nil {
		if NoSuchImage(err) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// ImageID is a local image's content id (sha256:<64 hex>), which names its
// bytes whatever tag or digest reference pointed at it. It never pulls.
func (c CLI) ImageID(ctx context.Context, ref string) (string, error) {
	out, err := c.run(ctx, nil, "image", "inspect", "--format", "{{.Id}}", ref)
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(out))
	if !imageID.MatchString(id) {
		return "", errors.New("dockercli: image id is not sha256:<64 hex>")
	}
	return id, nil
}

var imageID = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)

// hostLayerBatch is how many images one `docker image inspect` is given.
const hostLayerBatch = 50

// listImageIDs is the id of every image the daemon lists, each once.
func (c CLI) listImageIDs(ctx context.Context) ([]string, error) {
	out, err := c.run(ctx, nil, "image", "ls", "--no-trunc", "--format", "{{.ID}}")
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var ids []string
	for _, id := range strings.Fields(string(out)) {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	return ids, nil
}

// HostLayerDiffIDs is the set of layer diff ids (sha256 of each uncompressed layer) of every image
// the daemon lists (dangling ones included, intermediate build images not: they share their layers
// with an image that is listed). It never pulls. An image that disappears between the list and the
// inspect fails only its batch of hostLayerBatch; the error is returned when no batch was read.
func (c CLI) HostLayerDiffIDs(ctx context.Context) (map[string]struct{}, error) {
	ids, err := c.listImageIDs(ctx)
	if err != nil {
		return nil, err
	}
	set := map[string]struct{}{}
	var firstErr error
	read := 0
	for len(ids) > 0 {
		n := min(hostLayerBatch, len(ids))
		args := append([]string{"image", "inspect", "--format", "{{json .RootFS.Layers}}"}, ids[:n]...)
		ids = ids[n:]
		out, err := c.run(ctx, nil, args...)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		read++
		for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			var layers []string
			if json.Unmarshal([]byte(line), &layers) == nil {
				for _, l := range layers {
					set[l] = struct{}{}
				}
			}
		}
	}
	if read == 0 && firstErr != nil {
		return nil, firstErr
	}
	return set, nil
}
