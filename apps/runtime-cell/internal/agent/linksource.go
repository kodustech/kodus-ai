package agent

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	neturl "net/url"
	"os"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/checkout"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/hubsource"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tarball"
)

// A repository whose code comes from the forge's own signed archive URL
// (claim.acquire repoSource "link", feature linkSource): the product resolved
// GitHub's tarball redirect with the org's credential, which stays there, and
// the cell downloads the codeload URL straight from GitHub, so the bytes never
// cross the hub. GitHub lets such a URL live five minutes, so every link of a
// claim starts downloading as soon as the preparation starts, beside the
// network and the machines, and the code step only extracts what arrived. The
// URL is never logged, nor put in an error.

// linkClient is the HTTP client of link downloads; nil: the tarball
// package's own. Tests point it at a local server.
var linkClient *http.Client

// linkFetch is one repository's download from its link.
type linkFetch struct {
	sha  string
	done chan struct{}
	path string
	err  error
}

// startLinkFetches starts the download of every link of the claim, by the
// name its fetch goes by (hubsource.PrimaryRepo or the member's alias). Each
// download ends with the preparation, and its file is removed then.
func (p *preparation) startLinkFetches(parent context.Context) {
	start := func(name, url, sha string) {
		if url == "" {
			return
		}
		if p.links == nil {
			p.links = map[string]*linkFetch{}
		}
		ctx, cancel := context.WithCancel(parent)
		f := &linkFetch{sha: sha, done: make(chan struct{})}
		p.links[name] = f
		go func() {
			defer close(f.done)
			f.path, f.err = tarball.DownloadLink(ctx, tarball.LinkFetchOptions{Client: linkClient, URL: url, Host: protocol.SourceLinkHost, SHA: sha, WorkDir: p.a.cfg.WorkDir})
		}()
		p.after = append(p.after, func() {
			cancel()
			<-f.done
			if f.path != "" {
				_ = os.Remove(f.path)
			}
		})
	}
	start(hubsource.PrimaryRepo, checkout.LinkOf(p.acq.RepoSource, p.acq.RepoSourceURL), p.acq.Sha)
	for _, r := range p.acq.Repos {
		start(r.Alias, checkout.LinkOf(r.RepoSource, r.RepoSourceURL), r.Sha)
	}
}

// fetchLink extracts the link download of name into dest once it arrived,
// and checks the archive's top directory names the claim's commit.
func (p *preparation) fetchLink(name, dest string) (tarball.Stats, error) {
	f := p.links[name]
	if f == nil {
		return tarball.Stats{}, errors.New("tarball: no link download for this repository")
	}
	select {
	case <-f.done:
	case <-p.ctx.Done():
		return tarball.Stats{}, p.ctx.Err()
	}
	if f.err != nil {
		return tarball.Stats{}, f.err
	}
	st, err := tarball.ExtractArchive(p.ctx, f.path, dest, p.a.cfg.Extractor)
	if err != nil {
		return st, err
	}
	if !tarball.PrefixNamesCommit(st.Prefix, f.sha) {
		return st, fmt.Errorf("tarball: the link archive is not of commit %s", f.sha)
	}
	return st, nil
}

// claimLinkSecrets are the claim's link URLs and their tokens, which no frame
// leaving the cell may carry (claimKnown).
func claimLinkSecrets(acq protocol.ClaimAcquireBody) []string {
	var out []string
	add := func(raw string) {
		if raw == "" {
			return
		}
		out = append(out, raw)
		if u, err := neturl.Parse(raw); err == nil {
			if token := u.Query().Get("token"); len(token) >= 8 {
				out = append(out, token)
			}
		}
	}
	add(checkout.LinkOf(acq.RepoSource, acq.RepoSourceURL))
	for _, r := range acq.Repos {
		add(checkout.LinkOf(r.RepoSource, r.RepoSourceURL))
	}
	return out
}
