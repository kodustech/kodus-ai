package dockercli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// RegistryPull is one `docker pull` of an image by digest from a registry that wants a bearer token:
// the claim's short-lived grant on the shared image store.
type RegistryPull struct {
	// Ref is host/repository@sha256:<digest>; a pull is always by digest, so the daemon checks the
	// manifest against it and every blob against the manifest.
	Ref string
	// Host is the registry's host[:port] as it appears in Ref, with no scheme and no path.
	Host string
	// Token is sent as `Authorization: Bearer` on every request of this pull, and nowhere else.
	Token string
	// Endpoint is the daemon's address (DaemonEndpoint): `--config` hides the docker contexts, so the
	// pull names its daemon.
	Endpoint string
	// TempDir is a directory of the cell's own where the pull's config directory is made and removed.
	TempDir string
}

// PullReport is what the daemon printed of the pull: the layers (by the first 12 hex digits of their
// compressed digest) it had to download. A layer it already held prints nothing.
type PullReport struct {
	Downloaded map[string]bool
}

var (
	pullRefRE   = regexp.MustCompile(`^([a-zA-Z0-9.\-:\[\]]+)/([a-z0-9._/\-]+)@sha256:[a-f0-9]{64}$`)
	pullHostRE  = regexp.MustCompile(`^[a-zA-Z0-9.\-:\[\]]+$`)
	pullLayerRE = regexp.MustCompile(`^([a-f0-9]{12}): (?:Pulling fs layer|Downloading|Download complete|Pull complete)`)
)

// PullRegistryImage pulls r.Ref into the daemon. The token goes to dockerd the way the Engine API
// takes registry credentials (the X-Registry-Auth header, which the docker CLI fills from the
// `registrytoken` of its config): through a config directory made for this pull, mode 0700, that
// holds only this registry's token and is removed when the pull returns. dockerd holds the token for
// the request only; the cell never writes it anywhere else, and no error or output returned here
// carries it. On the containerd image store the daemon skips every blob its content store already
// holds, by compressed digest.
func (c CLI) PullRegistryImage(ctx context.Context, r RegistryPull) (PullReport, error) {
	m := pullRefRE.FindStringSubmatch(r.Ref)
	if m == nil || !pullHostRE.MatchString(r.Host) || m[1] != r.Host || r.Token == "" || r.Endpoint == "" || r.TempDir == "" {
		return PullReport{}, errors.New("dockercli: a registry pull needs a ref by digest on its host, a token and a daemon")
	}
	cfg, err := os.MkdirTemp(r.TempDir, "pullcfg-")
	if err != nil {
		return PullReport{}, fmt.Errorf("dockercli: %w", err)
	}
	defer func() { _ = os.RemoveAll(cfg) }()
	body, err := json.Marshal(map[string]any{"auths": map[string]any{r.Host: map[string]string{"registrytoken": r.Token}}})
	if err != nil {
		return PullReport{}, err
	}
	if err := os.WriteFile(filepath.Join(cfg, "config.json"), body, 0o600); err != nil {
		return PullReport{}, fmt.Errorf("dockercli: %w", err)
	}
	out, err := c.run(ctx, nil, "-H", r.Endpoint, "--config", cfg, "pull", r.Ref)
	if err != nil {
		return PullReport{}, errors.New(strings.ReplaceAll(err.Error(), r.Token, "[redacted]"))
	}
	return PullReport{Downloaded: parsePullOutput(out)}, nil
}

// parsePullOutput is the set of layer ids the pull downloaded.
func parsePullOutput(out []byte) map[string]bool {
	got := map[string]bool{}
	for line := range bytes.SplitSeq(out, []byte("\n")) {
		if m := pullLayerRE.FindSubmatch(line); m != nil {
			got[string(m[1])] = true
		}
	}
	return got
}
