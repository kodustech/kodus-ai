package agent

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// fetchSubmodules brings each git submodule of claim.acquire submodules into
// its path of the claim's own repository: that repository's tarball at the
// commit the claim's commit pins, downloaded with its own token (revoked
// whatever happens) and extracted with the repository's rules into a fresh
// directory beside the checkout, then moved into the path. The path must be
// inside the repository, reached through real directories only, and empty
// or absent in the checkout (GitHub's tarball leaves a submodule's
// directory empty). The first that fails ends the claim, naming its path.
func (p *preparation) fetchSubmodules(workDir string) error {
	for i, s := range p.acq.Submodules {
		dest, err := submoduleDir(p.repo, s.Path)
		if err != nil {
			return blockerErr(protocol.BlockerKindToolchain, "submodule_fetch", fmt.Errorf("submodule %s: %w", s.Path, err))
		}
		sub := p.acq
		token := s.RepoToken
		sub.Repo, sub.Sha, sub.RepoToken, sub.Repos, sub.Submodules = s.Repo, s.Sha, &token, nil, nil
		sub.RepoSource, sub.RepoSourceSha256, sub.RepoSourceSize, sub.RepoSourceURL = nil, nil, nil, nil
		url, err := p.a.cfg.Repo(sub)
		if err != nil {
			return blockerErr(protocol.BlockerKindPlatform, "submodule_fetch", fmt.Errorf("submodule %s: %w", s.Path, err))
		}
		tmp := filepath.Join(workDir, fmt.Sprintf("submodule-%d", i))
		if err := os.RemoveAll(tmp); err != nil {
			return blockerErr(protocol.BlockerKindPlatform, "workdir", err)
		}
		st, err := p.fetchRepo(url, s.RepoToken, nil, tmp, workDir)
		if err != nil {
			if refusedArchive(err) {
				return blockerErr(protocol.BlockerKindToolchain, "repo_refused", fmt.Errorf("submodule %s (%s): %w", s.Path, s.Repo.FullName, err))
			}
			return blockerErr(protocol.BlockerKindPlatform, "submodule_fetch", fmt.Errorf("submodule %s (%s at %s): %w", s.Path, s.Repo.FullName, short(s.Sha), err))
		}
		p.logSkippedLinks(st, s.Path)
		if err := os.Remove(dest); err != nil && !errors.Is(err, os.ErrNotExist) {
			return blockerErr(protocol.BlockerKindPlatform, "submodule_fetch", fmt.Errorf("submodule %s: %w", s.Path, err))
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return blockerErr(protocol.BlockerKindPlatform, "submodule_fetch", fmt.Errorf("submodule %s: %w", s.Path, err))
		}
		if err := os.Rename(tmp, dest); err != nil {
			return blockerErr(protocol.BlockerKindPlatform, "submodule_fetch", fmt.Errorf("submodule %s: %w", s.Path, err))
		}
		p.c.Log.Info("submodule.fetched", "path", s.Path, "repository", s.Repo.FullName, "sha", short(s.Sha))
	}
	return nil
}

// submoduleDir is where a submodule goes in repo: refused when path leaves
// it, names .git, crosses a link or a file, or is a directory with content.
func submoduleDir(repo, path string) (string, error) {
	if path == "" || filepath.IsAbs(path) || strings.Contains(path, "\\") || filepath.Clean(path) != path || path == "." {
		return "", errors.New("the path is not a plain path inside the repository")
	}
	parts := strings.Split(path, "/")
	for _, part := range parts {
		if part == ".." || part == "." || part == "" || strings.EqualFold(part, ".git") {
			return "", errors.New("the path is not a plain path inside the repository")
		}
	}
	cur := repo
	for i, part := range parts {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			return filepath.Join(repo, path), nil
		}
		if err != nil {
			return "", err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("the path crosses a symbolic link in the repository")
		}
		if !info.IsDir() {
			return "", errors.New("the path is a file in the repository, not a submodule")
		}
		if i == len(parts)-1 {
			empty, err := emptyDir(cur)
			if err != nil {
				return "", err
			}
			if !empty {
				return "", errors.New("the directory already has files in the repository")
			}
		}
	}
	return filepath.Join(repo, path), nil
}

func emptyDir(dir string) (bool, error) {
	f, err := os.Open(dir)
	if err != nil {
		return false, err
	}
	defer f.Close()
	_, err = f.Readdirnames(1)
	if errors.Is(err, io.EOF) {
		return true, nil
	}
	return false, err
}

// missingSubmodules are the paths the recipe lists that the claim brought
// no submodule for: a hub or product older than submodules, or a recipe
// that changed since the tokens were minted. Booting would build with those
// directories empty.
func missingSubmodules(listed []string, acq protocol.ClaimAcquireBody) []string {
	have := map[string]bool{}
	for _, s := range acq.Submodules {
		have[s.Path] = true
	}
	var out []string
	for _, p := range listed {
		if !have[p] {
			out = append(out, p)
		}
	}
	return out
}

func short(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}
