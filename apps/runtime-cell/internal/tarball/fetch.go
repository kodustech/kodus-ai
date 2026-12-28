package tarball

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/commitsha"
)

// Revoker invalidates the download token once the code is in the cell
// (gitsource.GitHub is one).
type Revoker interface {
	// Accepts refuses, before any download, a token the cell must not hold
	// (a personal access token on a production cell).
	Accepts(token string) error
	Revoke(ctx context.Context, token string) error
}

// Extractor turns a downloaded archive (a gzip tarball or a zip, ExtractFile)
// into a directory.
type Extractor interface {
	Extract(ctx context.Context, tarPath, dest string) (Stats, error)
}

// InProcessExtractor extracts in the cell agent itself. Tests and the fake
// cell only.
type InProcessExtractor struct{ Limits Limits }

func (p InProcessExtractor) Extract(_ context.Context, tarPath, dest string) (Stats, error) {
	return ExtractFile(tarPath, dest, p.Limits)
}

// NetNSExtractor runs the extraction in a child process with no network: on
// Linux in a new network and user namespace. Elsewhere it refuses to run
// unless AllowWithoutNetNS is set (development only).
type NetNSExtractor struct {
	// Command is the child, for example {"/usr/local/bin/cell", "extract"}.
	Command           []string
	AllowWithoutNetNS bool
}

func (i NetNSExtractor) Extract(ctx context.Context, tarPath, dest string) (Stats, error) {
	if len(i.Command) == 0 {
		return Stats{}, errors.New("tarball: isolated extractor without a command")
	}
	args := append(append([]string{}, i.Command[1:]...), "--src", tarPath, "--dest", dest)
	cmd := exec.CommandContext(ctx, i.Command[0], args...) //nolint:gosec // G204: the extractor argv is the cell's own wiring; the tarball paths are passed as arguments, never through a shell
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	if err := isolate(cmd, i.AllowWithoutNetNS); err != nil {
		return Stats{}, err
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		var refused RefusedError
		if errors.As(err, &exit) && exit.ExitCode() == exitRefused && json.Unmarshal(stdout.Bytes(), &refused) == nil {
			return Stats{}, fmt.Errorf("tarball: extractor: %w", &refused)
		}
		return Stats{}, fmt.Errorf("tarball: extractor: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	var st Stats
	if err := json.Unmarshal(stdout.Bytes(), &st); err != nil {
		return Stats{}, fmt.Errorf("tarball: extractor output: %w", err)
	}
	return st, nil
}

// exitRefused is the child's status for a refused archive; its stdout then
// holds the RefusedError as JSON, so the parent gets the type back.
const exitRefused = 3

// RunExtractChild is the extractor process: cell extract --src x --dest y.
func RunExtractChild(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("extract", flag.ContinueOnError)
	fs.SetOutput(stderr)
	src := fs.String("src", "", "tarball path")
	dest := fs.String("dest", "", "empty destination directory")
	if err := fs.Parse(args); err != nil || *src == "" || *dest == "" {
		fmt.Fprintln(stderr, "usage: extract --src file.tar.gz --dest dir")
		return 2
	}
	st, err := InProcessExtractor{}.Extract(context.Background(), *src, *dest)
	if err != nil {
		fmt.Fprintln(stderr, err)
		var refused *RefusedError
		if errors.As(err, &refused) {
			_ = json.NewEncoder(stdout).Encode(refused)
			return exitRefused
		}
		return 1
	}
	_ = json.NewEncoder(stdout).Encode(st)
	return 0
}

type FetchOptions struct {
	Client    *http.Client
	URL       string // e.g. https://api.github.com/repos/o/r/tarball/<sha>
	Token     string
	Dest      string
	WorkDir   string
	MaxBytes  int64 // compressed download cap
	Extractor Extractor
	Revoker   Revoker
	// Cache keeps the downloaded tarball by RepoKey (the repository's
	// identity) and SHA (the commit URL names), so another claim of the
	// repository on this host, or on one made from its template, starts from
	// it: the same commit extracts it, another one downloads only what
	// differs (Delta). Nil: every fetch downloads the whole tarball.
	Cache   *RepoCache
	RepoKey string
	SHA     string
	Delta   DeltaSource
	// Whole downloads a commit the cache does not hold instead of taking its
	// difference, and keeps it: a setup's, since later claims start from it
	// and a difference grows with every commit since.
	Whole bool
}

// revokeAttempts and revokeBackoff: a revocation is tried again on a
// network blip (the code is already in the cell by then), and still fails
// the fetch when every try does: a token left valid is never let go
// silently (S-05).
var (
	revokeAttempts = 3
	revokeBackoff  = time.Second
)

// Revoke invalidates a download token the cell will not use (or used), with
// the tries FetchExtractRevoke gives its own: a claim of several
// repositories that stops before fetching one still revokes its token. It
// runs past ctx's end, never past ten seconds a try.
func Revoke(ctx context.Context, r Revoker, token string) error {
	var rerr error
	for i := 0; i < revokeAttempts; i++ {
		if i > 0 {
			time.Sleep(revokeBackoff << (i - 1))
		}
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		rerr = r.Revoke(rctx, token)
		cancel()
		if rerr == nil {
			return nil
		}
	}
	return fmt.Errorf("token revocation (%d tries): %w", revokeAttempts, rerr)
}

// FetchExtractRevoke downloads, extracts and revokes. The token is revoked
// on every path, including a refused archive or a failed download.
func FetchExtractRevoke(ctx context.Context, o FetchOptions) (st Stats, err error) {
	defer func() {
		if rerr := Revoke(ctx, o.Revoker, o.Token); rerr != nil {
			err = errors.Join(err, rerr)
		}
	}()
	if err := o.Revoker.Accepts(o.Token); err != nil {
		return st, err // never sent to the forge; the deferred revocation refuses it too
	}
	if o.MaxBytes == 0 {
		o.MaxBytes = 2 << 30
	}
	cached := o.Cache != nil && o.RepoKey != "" && commitsha.Valid(o.SHA)
	fallback := ""
	if cached {
		defer o.Cache.lock(o.RepoKey)()
		if err := os.MkdirAll(o.Dest, 0o755); err != nil { //nolint:gosec // G301: as extractInto's
			return st, err
		}
		dest, _ := filepath.Abs(o.Dest)
		got, ok, why := fromCache(ctx, o, dest)
		if ok {
			return got, nil
		}
		fallback = why
	}
	c := o.Client
	if c == nil {
		c = &http.Client{Timeout: 10 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, o.URL, nil)
	if err != nil {
		return st, err
	}
	req.Header.Set("Authorization", "Bearer "+o.Token)
	resp, err := downloadArchive(c, req)
	if err != nil {
		return st, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return st, fmt.Errorf("tarball: download status %d", resp.StatusCode)
	}
	if !cached {
		return saveExtract(ctx, resp.Body, o.Dest, o.WorkDir, o.MaxBytes, o.Extractor, nil)
	}
	st, err = saveExtract(ctx, resp.Body, o.Dest, o.WorkDir, o.MaxBytes, o.Extractor, func(path string) {
		// A cache that cannot keep it costs the next fetch, not this one.
		if o.Cache.put(o.RepoKey, o.SHA, path) == nil && o.Delta != nil {
			if err := o.Delta.Seed(ctx, o.Token, o.Cache.stateDir(o.RepoKey), o.SHA); err != nil && fallback == "" {
				fallback = "seed: " + err.Error()
			}
		}
	})
	st.Source, st.Fallback = SourceDownload, fallback
	return st, err
}

// Retry a transient forge response before writing anything or revoking the
// token. Restart at the original URL, never at a redirect's signed URL.
func downloadArchive(client *http.Client, req *http.Request) (*http.Response, error) {
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		if resp.Header.Get("Retry-After") != "" {
			return resp, nil
		}
		_ = resp.Body.Close()
		select {
		case <-req.Context().Done():
			return nil, req.Context().Err()
		case <-time.After(time.Second):
			return client.Do(req.Clone(req.Context()))
		}
	default:
		return resp, nil
	}
}

// HubFetchOptions is a download from the hub (claim.acquire repoSource "hub",
// feature hubSource): Open streams the commit's tarball the hub holds for
// the claim. There is no token, so nothing to accept or revoke.
type HubFetchOptions struct {
	Open func(ctx context.Context) (io.ReadCloser, error)
	// SHA256 (lower-case hex) and Size are the staged tarball's digest
	// (claim.acquire repoSourceSha256 and repoSourceSize): a download that
	// does not match both is never extracted.
	SHA256    string
	Size      int64
	Dest      string
	WorkDir   string
	MaxBytes  int64 // compressed download cap
	Extractor Extractor
	// Retryable says whether a failed download is worth one more try (a
	// dial that never reached the hub, a hub going away mid-stream); nil:
	// never. The retry waits RetryBackoff (default two seconds).
	Retryable    func(error) bool
	RetryBackoff time.Duration
	// Cache keeps the downloaded archive on the host by its digest, so the
	// same commit is downloaded from the hub once per host; nil: every fetch
	// downloads into WorkDir and removes the file after extracting.
	Cache SourceCache
	// Log is the claim's logger, for the cache's line about this fetch.
	Log *slog.Logger
}

// SourceCache is a host's archives by digest (internal/sourcecache.Cache).
// Fetch returns a file of exactly size bytes with SHA-256 sha, the one kept
// or the one download writes into dir (checked against both); release is
// called once the file was extracted.
type SourceCache interface {
	Fetch(ctx context.Context, log *slog.Logger, sha string, size int64, download func(ctx context.Context, dir string) (string, error)) (path string, release func(), err error)
}

// ErrDigestMismatch means the hub's download is not the tarball the worker staged
// (its size or SHA-256 differ). Nothing was extracted.
var ErrDigestMismatch = errors.New("tarball: the hub source does not match its digest")

// hubDownloadAttempts: a hub download is tried at most twice (one retry).
const hubDownloadAttempts = 2

// FetchExtract downloads a tarball from the hub and extracts it the way
// FetchExtractRevoke does a forge's: the same temp file, cap, extractor and
// limits, within the same ten minutes. The file's size and SHA-256 are
// checked against the claim's digest before anything is extracted.
func FetchExtract(ctx context.Context, o HubFetchOptions) (Stats, error) {
	if o.MaxBytes == 0 {
		o.MaxBytes = 2 << 30
	}
	if o.RetryBackoff == 0 {
		o.RetryBackoff = 2 * time.Second
	}
	want, err := hex.DecodeString(o.SHA256)
	if err != nil || len(want) != sha256.Size || o.Size <= 0 {
		return Stats{}, errors.New("tarball: the hub source has no digest")
	}
	if o.Size > o.MaxBytes {
		return Stats{}, fmt.Errorf("tarball: download larger than %d bytes", o.MaxBytes)
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	download := func(ctx context.Context, dir string) (string, error) { return downloadHubRetrying(ctx, o, want, dir) }
	if o.Cache != nil {
		path, release, err := o.Cache.Fetch(ctx, o.Log, o.SHA256, o.Size, download)
		if err != nil {
			return Stats{}, err
		}
		defer release()
		return extractInto(ctx, path, o.Dest, o.Extractor)
	}
	path, err := download(ctx, o.WorkDir)
	if err != nil {
		return Stats{}, err
	}
	defer func() { _ = os.Remove(path) }()
	return extractInto(ctx, path, o.Dest, o.Extractor)
}

// downloadHubRetrying is downloadHub into dir, tried once more when
// o.Retryable says the failure is worth it.
func downloadHubRetrying(ctx context.Context, o HubFetchOptions, want []byte, dir string) (path string, err error) {
	for attempt := 1; ; attempt++ {
		path, err = downloadHub(ctx, o, want, dir)
		if err == nil || attempt == hubDownloadAttempts || o.Retryable == nil || !o.Retryable(err) {
			return path, err
		}
		select {
		case <-ctx.Done():
			return "", errors.Join(err, ctx.Err())
		case <-time.After(o.RetryBackoff):
		}
	}
}

// downloadHub writes one hub download to a temp file in dir, hashing it as
// it is written, and returns the file only when it is exactly o.Size bytes
// with SHA-256 want; on any error the file is gone.
func downloadHub(ctx context.Context, o HubFetchOptions, want []byte, dir string) (path string, err error) {
	body, err := o.Open(ctx)
	if err != nil {
		return "", err
	}
	defer func() { _ = body.Close() }()
	tmp, err := os.CreateTemp(dir, "repo-*.tar.gz")
	if err != nil {
		return "", err
	}
	defer func() {
		if err != nil {
			_ = os.Remove(tmp.Name())
		}
	}()
	h := sha256.New()
	// One byte past the digest's size is enough to tell a longer download.
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(body, o.Size+1))
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return "", err
	}
	if n != o.Size || !bytes.Equal(h.Sum(nil), want) {
		return "", ErrDigestMismatch
	}
	return tmp.Name(), nil
}

// saveExtract writes at most maxBytes of body to a temp file in workDir and
// extracts it into dest with ex; a body past maxBytes extracts nothing. keep,
// when set, gets the file once it extracted, and may move it away.
func saveExtract(ctx context.Context, body io.Reader, dest, workDir string, maxBytes int64, ex Extractor, keep func(path string)) (st Stats, err error) {
	tmp, err := os.CreateTemp(workDir, "repo-*.tar.gz")
	if err != nil {
		return st, err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	n, err := io.Copy(tmp, io.LimitReader(body, maxBytes+1))
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return st, err
	}
	if n > maxBytes {
		return st, fmt.Errorf("tarball: download larger than %d bytes", maxBytes)
	}
	st, err = extractInto(ctx, tmp.Name(), dest, ex)
	if err == nil && keep != nil {
		keep(tmp.Name())
	}
	return st, err
}

// extractInto extracts the tarball at path into dest (created) with ex.
func extractInto(ctx context.Context, path, dest string, ex Extractor) (Stats, error) {
	if err := os.MkdirAll(dest, 0o755); err != nil { //nolint:gosec // G301: keeps today's mode; the checkout is read by the build and service users, not only the cell's
		return Stats{}, err
	}
	abs, _ := filepath.Abs(dest)
	return ex.Extract(ctx, path, abs)
}
