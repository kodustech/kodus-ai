package tarball

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/commitsha"
)

// LinkFetchOptions is a download from the forge's own short-lived signed
// archive URL (claim.acquire repoSource "link", feature linkSource): GitHub's
// codeload URL the product resolved with the org's credential, which never
// reaches the cell. The URL is a secret for its few minutes: it is never put
// in an error, a log line or a file name.
type LinkFetchOptions struct {
	Client *http.Client
	URL    string
	// Host is the only host the URL may name (protocol.SourceLinkHost).
	Host string
	// SHA is the claim's commit: the URL's tarball path must end in it.
	SHA      string
	WorkDir  string
	MaxBytes int64 // compressed download cap
}

// ErrLinkRefused means the link is not an https URL of the allowed host
// pinned to the claim's commit: nothing was requested.
var ErrLinkRefused = errors.New("tarball: the link source is not a signed archive URL of the claim's commit")

// DownloadLink writes the link's archive to a temp file in o.WorkDir and
// returns its path; on any error the file is gone. No Authorization header is
// sent and no redirect is followed: the signed URL answers the archive itself.
func DownloadLink(ctx context.Context, o LinkFetchOptions) (path string, err error) {
	if !linkAllowed(o.URL, o.Host, o.SHA) {
		return "", ErrLinkRefused
	}
	if o.MaxBytes == 0 {
		o.MaxBytes = 2 << 30
	}
	c := &http.Client{Timeout: 10 * time.Minute}
	if o.Client != nil {
		copied := *o.Client
		c = &copied
	}
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, o.URL, nil)
	if err != nil {
		return "", ErrLinkRefused
	}
	resp, err := c.Do(req)
	if err != nil {
		return "", fmt.Errorf("tarball: link download: %w", withoutURL(err))
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		// 404 is also what an expired link answers (GitHub: five minutes).
		return "", fmt.Errorf("tarball: link download status %d", resp.StatusCode)
	}
	tmp, err := os.CreateTemp(o.WorkDir, "link-*.tar.gz")
	if err != nil {
		return "", err
	}
	defer func() {
		if err != nil {
			_ = os.Remove(tmp.Name())
		}
	}()
	n, err := io.Copy(tmp, io.LimitReader(resp.Body, o.MaxBytes+1))
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return "", fmt.Errorf("tarball: link download: %w", withoutURL(err))
	}
	if n > o.MaxBytes {
		return "", fmt.Errorf("tarball: download larger than %d bytes", o.MaxBytes)
	}
	return tmp.Name(), nil
}

// ExtractArchive extracts a downloaded archive at path into dest with ex,
// with the same rules and limits as every other fetch.
func ExtractArchive(ctx context.Context, path, dest string, ex Extractor) (Stats, error) {
	return extractInto(ctx, path, dest, ex)
}

// PrefixNamesCommit reports whether GitHub's top-level directory of a
// tarball (owner-repo-<abbreviated sha>) names sha: the archive the link
// served is of the claim's commit as far as the cell can tell.
func PrefixNamesCommit(prefix, sha string) bool {
	prefix = strings.TrimSuffix(prefix, "/")
	i := strings.LastIndexByte(prefix, '-')
	if i < 0 {
		return false
	}
	short := prefix[i+1:]
	return len(short) >= 7 && strings.HasPrefix(sha, short)
}

// linkAllowed: https, exactly host (no port, no user info, no fragment),
// GitHub's tarball path ending in sha, and no query but GitHub's token.
func linkAllowed(raw, host, sha string) bool {
	if host == "" || !commitsha.Valid(sha) {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host != host || u.User != nil || u.Fragment != "" || u.Opaque != "" {
		return false
	}
	if !strings.HasSuffix(u.Path, "/legacy.tar.gz/"+sha) || strings.Count(u.Path, "/") != 4 {
		return false
	}
	for k := range u.Query() {
		if k != "token" {
			return false
		}
	}
	return true
}

// withoutURL drops the URL net/http puts in its errors (it carries the
// link's token): the cause alone.
func withoutURL(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return fmt.Errorf("%s: %w", ue.Op, ue.Err)
	}
	return err
}
