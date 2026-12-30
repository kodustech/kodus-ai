package gitsource

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/commitsha"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tarball"
)

// Delta is how two commits of one repository differ, asked of the forge with
// the host's git: trees first (a clone with no blobs, one commit deep), then,
// in one request, the blobs head has and base does not. It costs no API call
// and no request per file, and git checks every object against its id. The
// token goes to git in its environment, never in an argument, a file or the
// state directory.
type Delta struct {
	// URL is the repository's clone URL, with no credential.
	URL string
	// Git is the git binary; empty: git in PATH.
	Git string
}

// DeltaFor is the delta source of the claim's repository, or nil when the
// cell cannot use one for it (not this GitHub, not owner/repo, no git here).
func (g GitHub) DeltaFor(repo protocol.RepoRef) tarball.DeltaSource {
	if _, err := g.TarballURL(repo, strings.Repeat("0", 40)); err != nil {
		return nil
	}
	if _, err := exec.LookPath("git"); err != nil {
		return nil
	}
	base, err := g.base()
	if err != nil {
		return nil
	}
	clone := cloneBase(base)
	if clone == nil {
		return nil
	}
	return &Delta{URL: clone.JoinPath(repo.FullName + ".git").String()}
}

// cloneBase is where an API base's repositories are cloned from: github.com
// for api.github.com, a GitHub Enterprise server for its own /api/v3.
func cloneBase(api *url.URL) *url.URL {
	if api.Host == "api.github.com" && (api.Path == "" || api.Path == "/") {
		return &url.URL{Scheme: "https", Host: "github.com"}
	}
	if strings.TrimRight(api.Path, "/") == "/api/v3" {
		return &url.URL{Scheme: api.Scheme, Host: api.Host}
	}
	return nil
}

// git runs one git command in dir. Nothing of the host's git configuration
// applies, no hook or helper runs, and only http(s) is spoken.
func (d *Delta) git(ctx context.Context, token, dir string, stdin io.Reader, args ...string) *exec.Cmd {
	bin := d.Git
	if bin == "" {
		bin = "git"
	}
	c := exec.CommandContext(ctx, bin, append([]string{"--git-dir", dir}, args...)...) //nolint:gosec // G204: fixed subcommands; commit ids are checked and nothing else of the claim is an argument
	c.Stdin = stdin
	conf := [][2]string{{"core.hooksPath", os.DevNull}, {"protocol.allow", "never"}, {"protocol.https.allow", "always"}, {"protocol.http.allow", "always"}, {"gc.auto", "0"}, {"maintenance.auto", "false"}, {"http.followRedirects", "false"}, {"credential.helper", ""}}
	if token != "" {
		conf = append(conf, [2]string{"http." + d.URL + ".extraHeader", "Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:"+token))})
	}
	c.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + dir, "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_TERMINAL_PROMPT=0", "GIT_NO_REPLACE_OBJECTS=1", "GIT_CONFIG_COUNT=" + strconv.Itoa(len(conf))}
	if token == "" {
		c.Env = append(c.Env, "GIT_NO_LAZY_FETCH=1")
	}
	for i, kv := range conf {
		c.Env = append(c.Env, fmt.Sprintf("GIT_CONFIG_KEY_%d=%s", i, kv[0]), fmt.Sprintf("GIT_CONFIG_VALUE_%d=%s", i, kv[1]))
	}
	return c
}

func (d *Delta) run(ctx context.Context, token, dir string, stdin io.Reader, args ...string) ([]byte, error) {
	c := d.git(ctx, token, dir, stdin, args...)
	var out, errs bytes.Buffer
	c.Stdout, c.Stderr = &out, &errs
	if err := c.Run(); err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		line, _, _ := strings.Cut(strings.TrimSpace(errs.String()), "\n")
		return nil, fmt.Errorf("git %s: %w: %s", args[0], err, line)
	}
	return out.Bytes(), nil
}

// fetchCommit brings a commit and its trees, one commit deep and with no blob.
func (d *Delta) fetchCommit(ctx context.Context, token, dir, sha string) error {
	_, err := d.run(ctx, token, dir, nil, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--depth=1", "--filter=blob:none", "origin", sha)
	return err
}

// Seed makes sha the commit Diff starts from.
func (d *Delta) Seed(ctx context.Context, token, dir, sha string) error {
	if !commitsha.Valid(sha) {
		return errors.New("not a full commit id")
	}
	if _, err := os.Stat(filepath.Join(dir, "HEAD")); err != nil {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		init := []string{"init", "--quiet", "--bare", "--template="}
		if commitsha.IsSHA256(sha) {
			// A git repository holds one object format, SHA-1 unless told: a fetch from a SHA-256 one would fail.
			init = append(init, "--object-format=sha256")
		}
		if _, err := d.run(ctx, "", dir, nil, init...); err != nil {
			return err
		}
		for _, kv := range [][2]string{{"remote.origin.url", d.URL}, {"remote.origin.promisor", "true"}, {"remote.origin.partialclonefilter", "blob:none"}} {
			if _, err := d.run(ctx, "", dir, nil, "config", kv[0], kv[1]); err != nil {
				return err
			}
		}
	}
	if err := d.fetchCommit(ctx, token, dir, sha); err != nil {
		return err
	}
	_, err := d.run(ctx, "", dir, nil, "update-ref", "refs/kodus/"+sha, sha)
	return err
}

// Diff is what makes base's tree head's. A submodule that comes or goes and
// any other mode are errors; a submodule
// that only moves is no difference, since an archive leaves it empty.
func (d *Delta) Diff(ctx context.Context, token, dir, base, head string) (*tarball.Difference, error) {
	if !commitsha.Valid(base) || !commitsha.Valid(head) {
		return nil, errors.New("not full commit ids")
	}
	if _, err := os.Stat(filepath.Join(dir, "HEAD")); err != nil {
		return nil, errors.New("the cached commit has no trees here")
	}
	if err := d.fetchCommit(ctx, token, dir, head); err != nil {
		return nil, err
	}
	raw, err := d.run(ctx, "", dir, nil, "diff-tree", "-r", "-z", "--no-renames", base, head)
	if err != nil {
		return nil, err
	}
	ops, err := parseDiff(raw)
	if err != nil {
		return nil, err
	}
	entries, err := d.run(ctx, "", dir, nil, "ls-tree", "-r", "-z", head)
	if err != nil {
		return nil, err
	}
	// The attributes decide what an archive holds, so their files are read too.
	var need, paths []string
	for _, e := range strings.Split(string(entries), "\x00") {
		meta, p, _ := strings.Cut(e, "\t")
		paths = append(paths, p)
		if m := strings.Fields(meta); len(m) == 3 && (p == ".gitattributes" || strings.HasSuffix(p, "/.gitattributes")) {
			need = append(need, m[2])
		}
	}
	markAlone(ops, paths)
	attributes := len(need) > 0
	want := blobsOf(ops)
	if need = append(need, want...); len(need) > 0 {
		if _, err := d.run(ctx, token, dir, lines(need), "-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", "origin"); err != nil {
			return nil, err
		}
	}
	if attributes {
		if ops, err = d.archived(ctx, dir, head, ops); err != nil {
			return nil, err
		}
		want = blobsOf(ops)
	}
	return &tarball.Difference{Ops: ops, Blobs: func(ctx context.Context, each func(id string, size int64, r io.Reader) error) error {
		return d.blobs(ctx, dir, want, each)
	}}, nil
}

// markAlone marks each changed .gitattributes whose directory holds, in head,
// nothing the ops do not touch (it came or went with everything in it).
func markAlone(ops []tarball.FileOp, head []string) {
	touched := make(map[string]bool, len(ops))
	for _, op := range ops {
		touched[op.Path] = true
	}
	// Sorted, a directory's paths are one run that starts where its prefix would be: one search per file, not one walk of head.
	left := make([]string, 0, len(head))
	for _, p := range head {
		if !touched[p] {
			left = append(left, p)
		}
	}
	slices.Sort(left)
	for i := range ops {
		dir, ok := strings.CutSuffix(ops[i].Path, "/.gitattributes")
		if !ok {
			continue
		}
		at, _ := slices.BinarySearch(left, dir+"/")
		ops[i].Alone = at == len(left) || !strings.HasPrefix(left[at], dir+"/")
	}
}

// parseDiff reads git diff-tree -r -z.
func parseDiff(raw []byte) ([]tarball.FileOp, error) {
	var ops []tarball.FileOp
	fields := strings.Split(strings.TrimSuffix(string(raw), "\x00"), "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		m := strings.Fields(strings.TrimPrefix(fields[i], ":")) // old mode, new mode, old id, new id, status
		p := fields[i+1]
		if len(m) != 5 {
			return nil, fmt.Errorf("git diff-tree: unexpected line %q", fields[i])
		}
		switch before, after := m[0], m[1]; {
		case before == "160000" && after == "160000":
		case before == "160000" || after == "160000":
			return nil, fmt.Errorf("%s: a submodule comes or goes", p)
		case after == "000000":
			ops = append(ops, tarball.FileOp{Path: p, Delete: true})
		case after == "100644":
			ops = append(ops, tarball.FileOp{Path: p, Blob: m[3], Mode: 0o644})
		case after == "100755":
			ops = append(ops, tarball.FileOp{Path: p, Blob: m[3], Mode: 0o755})
		case after == "120000":
			ops = append(ops, tarball.FileOp{Path: p, Blob: m[3], Mode: fs.ModeSymlink})
		default:
			return nil, fmt.Errorf("%s has mode %s", p, after)
		}
	}
	return ops, nil
}

// blobsOf are the blobs the ops write, once each.
func blobsOf(ops []tarball.FileOp) []string {
	var out []string
	seen := map[string]bool{}
	for _, op := range ops {
		if !op.Delete && !seen[op.Blob] {
			seen[op.Blob] = true
			out = append(out, op.Blob)
		}
	}
	return out
}

func lines(ids []string) io.Reader { return strings.NewReader(strings.Join(ids, "\n") + "\n") }

// archived are the ops for head's archive: git says which paths an
// export-ignore leaves out, theirs or a directory's above them, and those are
// removed, since base's archive may hold them. A path the archive writes converted is an error, since the op holds the blob as it is.
func (d *Delta) archived(ctx context.Context, dir, head string, ops []tarball.FileOp) ([]tarball.FileOp, error) {
	var ask strings.Builder
	asked := map[string]bool{}
	for _, op := range ops {
		for p := op.Path; p != "" && !asked[p]; {
			asked[p] = true
			ask.WriteString(p + "\x00")
			i := strings.LastIndexByte(strings.TrimSuffix(p, "/"), '/')
			p = p[:i+1]
		}
	}
	if len(asked) == 0 {
		return ops, nil
	}
	raw, err := d.run(ctx, "", dir, strings.NewReader(ask.String()), "check-attr", "--source="+head, "-z", "--stdin", "export-ignore", "export-subst", "ident", "filter", "eol", "working-tree-encoding")
	if err != nil {
		return nil, err
	}
	left := map[string]bool{}
	converted := map[string]string{}
	f := strings.Split(strings.TrimSuffix(string(raw), "\x00"), "\x00") // path, attribute, value
	for i := 0; i+2 < len(f); i += 3 {
		switch p, name, value := f[i], f[i+1], f[i+2]; {
		case value == "unspecified" || value == "unset" || name == "eol" && value != "crlf":
		case name == "export-ignore":
			left[p] = true
		default:
			converted[p] = name
		}
	}
	kept := ops[:0:0]
next:
	for _, op := range ops {
		for p := op.Path; p != ""; p = p[:strings.LastIndexByte(strings.TrimSuffix(p, "/"), '/')+1] {
			if left[p] {
				kept = append(kept, tarball.FileOp{Path: op.Path, Delete: true})
				continue next
			}
		}
		if name := converted[op.Path]; name != "" && !op.Delete {
			return nil, fmt.Errorf("%s has %s, which an archive applies", op.Path, name)
		}
		kept = append(kept, op)
	}
	return kept, nil
}

// blobs reads the fetched blobs through one git cat-file.
func (d *Delta) blobs(ctx context.Context, dir string, ids []string, each func(id string, size int64, r io.Reader) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c := d.git(ctx, "", dir, lines(ids), "cat-file", "--batch")
	pipe, err := c.StdoutPipe()
	if err != nil {
		return err
	}
	if err := c.Start(); err != nil {
		return err
	}
	defer func() { cancel(); _ = c.Wait() }()
	r := bufio.NewReaderSize(pipe, 1<<20)
	for range ids {
		line, err := r.ReadString('\n')
		if err != nil {
			return fmt.Errorf("git cat-file: %w", err)
		}
		f := strings.Fields(line) // id, type, size; or id, "missing"
		if len(f) != 3 || f[1] != "blob" {
			return fmt.Errorf("git cat-file: %s", strings.TrimSpace(line))
		}
		size, err := strconv.ParseInt(f[2], 10, 64)
		if err != nil {
			return fmt.Errorf("git cat-file: %w", err)
		}
		body := io.LimitReader(r, size)
		if err := each(f[0], size, body); err != nil {
			return err
		}
		if _, err := io.Copy(io.Discard, body); err != nil {
			return err
		}
		if _, err := r.Discard(1); err != nil {
			return fmt.Errorf("git cat-file: %w", err)
		}
	}
	return nil
}
