package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/checkout"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent/claims"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/hubsource"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tarball"
)

// A claim of several repositories (claim.acquire repos, feature workspace)
// is laid out as claim/ws/<alias>/, the claim's own repository under its
// alias too. ws is the sandbox root: the compose project, in ws/<primary>,
// may build and bind ../<alias> and nothing outside ws. Each repository is
// fetched at its commit with its own token, extracted with no network, and
// its token revoked; a token the claim never used is revoked as well.

// laysOutWorkspaces is whether this cell boots a claim of several
// repositories (and so names the workspace feature): only through a driver
// that boots the compose project itself, whose sandbox keeps every host
// path of the project inside the workspace (sandbox.Options.Root). On any
// other cell a claim boots its own repository only, as it always did.
func (a *Agent) laysOutWorkspaces() bool { return a.cfg.Parts.Composer != nil }

// claimWorkspace is c's layout of several repositories: nil for a claim of
// one, or on a cell that does not lay workspaces out.
func (a *Agent) claimWorkspace(c *claims.Claim) (*checkout.Workspace, error) {
	if !a.laysOutWorkspaces() || len(c.Acquire.Repos) == 0 {
		return nil, nil //nolint:nilnil // documented: nil is the layout of a one-repository claim, not a failure
	}
	dir, err := claims.WorkDir(a.cfg.WorkDir, c.ID)
	if err != nil {
		return nil, err
	}
	return checkout.PlanWorkspace(dir, c.Acquire)
}

// workspaceRoot is the sandbox root of c's compose project: claim/ws for a
// claim of several repositories, "" for one (the project directory is then
// the root).
func (a *Agent) workspaceRoot(c *claims.Claim) string {
	ws, err := a.claimWorkspace(c)
	if err != nil || ws == nil {
		return ""
	}
	return ws.Root
}

// claimTokens are every download token c was given: its own repository's
// and each of claim.acquire repos'. A repository from the hub (repoSource)
// has none.
func claimTokens(acq protocol.ClaimAcquireBody) []string {
	var out []string
	if acq.RepoToken != nil {
		out = append(out, *acq.RepoToken)
	}
	for _, r := range acq.Repos {
		if r.RepoToken != nil {
			out = append(out, *r.RepoToken)
		}
	}
	for _, s := range acq.Submodules {
		out = append(out, s.RepoToken)
	}
	return out
}

// fetchWorkspace brings every repository of the workspace in, the claim's
// own first (at url), each into its directory. The first that fails ends
// it, with its alias in the blocker; the tokens of the ones after it are
// revoked when the preparation ends (revokeUnfetched).
func (p *preparation) fetchWorkspace(workDir, url string) error {
	a := p.a
	if err := os.MkdirAll(p.ws.Root, 0o700); err != nil {
		return blockerErr(protocol.BlockerKindPlatform, "workdir", err)
	}
	p.c.Log.Info("claim.workspace", "primary", p.ws.Primary, "repositories", len(p.ws.Members))
	for i := range p.ws.Members {
		m := &p.ws.Members[i]
		src := url
		if !m.Primary && !m.HubSource && m.LinkURL == "" {
			var err error
			if src, err = a.cfg.Repo(memberAcquire(p.acq, *m)); err != nil {
				return blockerErr(protocol.BlockerKindPlatform, "repo_source", inRepository(m.Alias, err))
			}
		}
		var hub *hubRepo
		if m.LinkURL != "" {
			hub = &hubRepo{name: m.Alias, link: true}
			if m.Primary {
				hub.name = hubsource.PrimaryRepo
			}
		} else if m.HubSource {
			hub = &hubRepo{name: m.Alias, sha256: m.SourceSHA256, size: m.SourceSize}
			if m.Primary {
				hub.name = hubsource.PrimaryRepo
			}
		}
		st, err := p.fetchRepo(repoAt{m.Repo, m.SHA}, src, m.Token, hub, m.Dir, workDir)
		if err != nil {
			if refusedArchive(err) {
				return blockerErr(protocol.BlockerKindToolchain, "repo_refused", inRepository(m.Alias, err))
			}
			return blockerErr(protocol.BlockerKindPlatform, "repo_fetch", inRepository(m.Alias, err))
		}
		p.logSkippedLinks(st, m.Alias)
	}
	return nil
}

// logSkippedLinks names the links to an absolute path the extractor left out
// of a repository (alias empty for a claim of one repository): never created,
// so a build that needed one fails on the missing path, and this says why.
func (p *preparation) logSkippedLinks(st tarball.Stats, alias string) {
	if len(st.SkippedLinks) == 0 {
		return
	}
	p.c.Log.Warn("repo.links_skipped", "reason", "absolute_target", "repository", alias, "links", st.SkippedLinks)
}

// hubRepo is a repository whose code comes from the hub: its name there
// (hubsource.PrimaryRepo or its alias) and the staged tarball's digest.
type hubRepo struct {
	name   string
	sha256 string
	size   int64
	// link: the code comes from the forge's signed URL instead (repoSource
	// "link"), downloaded since the preparation started (linksource.go).
	link bool
}

// repoAt is the repository and commit a fetch is of.
type repoAt struct {
	repo protocol.RepoRef
	sha  string
}

// fetchRepo brings one repository into dest: from the hub when hub is set,
// with no token, accept or revoke, the download checked against hub's digest
// and tried once more on a transient failure; else from url with token,
// which is revoked whatever happens. Both write the same temp file and
// extract with the same extractor and limits.
func (p *preparation) fetchRepo(at repoAt, url, token string, hub *hubRepo, dest, workDir string) (tarball.Stats, error) {
	a := p.a
	if hub != nil && hub.link {
		return p.fetchLink(hub.name, dest)
	}
	if hub != nil {
		if a.cfg.HubSource == nil {
			return tarball.Stats{}, errors.New("hubsource: this cell does not download from the hub")
		}
		claimID := p.c.ID
		return tarball.FetchExtract(p.ctx, tarball.HubFetchOptions{
			Open:      func(ctx context.Context) (io.ReadCloser, error) { return a.cfg.HubSource.Open(ctx, claimID, hub.name) },
			SHA256:    hub.sha256,
			Size:      hub.size,
			Dest:      dest,
			WorkDir:   workDir,
			Extractor: a.cfg.Extractor,
			Retryable: hubsource.Retryable,
			Cache:     a.cfg.SourceCache,
			Log:       p.c.Log,
		})
	}
	p.markFetched(token)
	o := tarball.FetchOptions{URL: url, Token: token, Dest: dest, WorkDir: workDir, Extractor: a.cfg.Extractor, Revoker: a.cfg.Revoker}
	if a.cfg.RepoCache != nil {
		o.Cache, o.RepoKey, o.SHA = a.cfg.RepoCache, string(at.repo.Provider)+" "+at.repo.APIBase+" "+at.repo.FullName, at.sha
		if a.cfg.Delta != nil {
			o.Delta = a.cfg.Delta(at.repo)
		}
		o.Whole = p.acq.Consumer == protocol.ConsumerSetup
	}
	began := time.Now()
	st, err := tarball.FetchExtractRevoke(p.ctx, o)
	if err == nil && st.Source != "" {
		p.c.Log.Info("repo.fetched", "source", st.Source, "ms", time.Since(began).Milliseconds(), "deltaBase", short(st.DeltaBase), "deltaFiles", st.DeltaFiles, "fallback", st.Fallback)
	}
	return st, err
}

func (p *preparation) markFetched(token string) {
	if p.fetched == nil {
		p.fetched = map[string]bool{}
	}
	p.fetched[token] = true
}

// revokeUnfetched revokes the download tokens of the claim that no fetch
// took (each fetch revokes its own): the claim stopped before it reached
// them, its layout was refused, or this cell does not lay workspaces out and
// fetches its own repository alone. A claim of one repository is no
// exception: its token is revoked when the preparation ends before the fetch.
func (p *preparation) revokeUnfetched() {
	for _, token := range claimTokens(p.acq) {
		if token == "" || p.fetched[token] {
			continue
		}
		p.markFetched(token)
		if err := tarball.Revoke(p.ctx, p.a.cfg.Revoker, token); err != nil {
			p.c.Log.Error("claim.token.revoke_failed", "alarm", true, "err", err)
		}
	}
}

// revokeUnprepared revokes every download token of a claim whose preparation
// never began (the claim was released first): no fetch will take them, and
// no preparation ends to revoke them (revokeUnfetched).
func (a *Agent) revokeUnprepared(ctx context.Context, c *claims.Claim) {
	revoked := map[string]bool{}
	for _, token := range claimTokens(c.Acquire) {
		if token == "" || revoked[token] {
			continue
		}
		revoked[token] = true
		if err := tarball.Revoke(ctx, a.cfg.Revoker, token); err != nil {
			c.Log.Error("claim.token.revoke_failed", "alarm", true, "err", err)
		}
	}
}

// memberAcquire is the acquire RepoSource reads for one member: its
// repository at its commit, everything else the claim's.
func memberAcquire(acq protocol.ClaimAcquireBody, m checkout.Member) protocol.ClaimAcquireBody {
	acq.Repo, acq.Sha, acq.RepoToken, acq.RepoSource, acq.Repos = m.Repo, m.SHA, nil, nil, nil
	return acq
}

// inRepository names the repository of the workspace an error is about, so
// the blocker says which one broke.
func inRepository(alias string, err error) error {
	return fmt.Errorf("repository %s: %w", alias, err)
}
