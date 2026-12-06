package dockergvisor

import (
	"context"
	"errors"
	"maps"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/bakecatalog"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/remotecache"
)

// The PR image in the shared store (docs/runtime/shared-image-store.md section 5).
//
//   - The claim whose grant holds a push right on the PR repository (the Run's PR side) pushes
//     each image it built, by fingerprint, after its builds, off the boot's path, and tells
//     the hub the digests (UpRequest.PRPushed).
//   - A claim whose acquire carries PRImages (a suite shard) pulls an image of its build's
//     fingerprint by the hub's digest instead of building it, and builds as before when the
//     pull fails in any way.
//
// The credential is the claim's own, held in memory and asked for on every request, so a
// renewal reaches a push in flight. The builder runs the code under test and gets neither the
// credential nor a route to the store: the cell moves the files.

// hostLayersTimeout bounds the daemon query that measures the layers the host holds.
var hostLayersTimeout = 15 * time.Second

// PhasePullPRImage is the boot phase of a pull of the PR image (the hub's PHASE_PULL_PR_IMAGE).
const PhasePullPRImage = "pull pr image"

// PhasePRImageMiss is the boot phase of a build that was offered PR images and none had its fingerprint.
// PhasePRImageSkipped plus a fixed code (takePR's reasons) is the one of an offered image that was not taken.
const (
	PhasePRImageMiss    = "pr image miss"
	PhasePRImageSkipped = "pr image not taken: "
)

// PhaseBakeMiss plus a reason is the boot phase of a build the environment's bake gave no image (build.bake.miss).
const (
	PhaseBakeMiss             = "bake miss: "
	BakeMissNoGeneration      = "no_generation"
	BakeMissFingerprintAbsent = "fingerprint_absent"
	BakeMissImageGone         = "image_gone"
)

// prUse is what one machine's builds may do in the store.
type prUse struct {
	creds   *driver.StoreCreds
	pull    map[string]string // fingerprint -> digest of the PR image to pull
	pushed  func(driver.PRPush)
	secrets []string

	mu    sync.Mutex
	built []builtImage // images this machine built (not reused), pushed once the builds end
	// done is closed when the push ends; nil while none runs. A release waits on it (removeBuilt).
	done    chan struct{}
	started bool // the push began (or nothing_built was told): a machine tells PRPushed once
}

// bindPRStore ties the request's store credential and digests to the machine for its builds.
// A request with neither, or a machine that is a spare's, uses none. A machine that has one keeps
// it: a reset brings the same checkout up again, reuses the machine's own images and builds
// nothing, and a fresh binding would forget what the first up built and tell the hub
// "nothing_built" while that build's push still runs.
func (d *Driver) bindPRStore(ref driver.MachineRef, req driver.UpRequest) {
	if req.ImageStore == nil || d.prUseOf(ref.MachineID) != nil {
		return
	}
	u := &prUse{creds: req.ImageStore, pull: map[string]string{}, pushed: req.PRPushed}
	for _, s := range req.PRImages {
		u.pull[s.Fingerprint] = s.Digest
	}
	// What a layer must not hold: the placeholders the build was given and the Run's decoys.
	u.secrets = slices.Sorted(maps.Values(req.BuildSecrets))
	for _, c := range req.Canaries {
		u.secrets = append(u.secrets, c.Value)
	}
	o := d.machineOutput(ref.MachineID)
	d.mu.Lock()
	o.pr = u
	d.mu.Unlock()
}

func (d *Driver) prUseOf(machine string) *prUse {
	d.mu.Lock()
	defer d.mu.Unlock()
	if m := d.machines[machine]; m != nil && m.output != nil {
		return m.output.pr
	}
	return nil
}

func (u *prUse) noteBuilt(im builtImage) {
	u.mu.Lock()
	u.built = append(u.built, im)
	u.mu.Unlock()
}

// registryOf is the store the grant names, asked for its token on every request.
func registryOf(creds *driver.StoreCreds) (*remotecache.Registry, error) {
	g := creds.Current()
	u, err := url.JoinPath(g.Endpoint, g.Prefix)
	if err != nil {
		return nil, err
	}
	return remotecache.New(remotecache.Config{URL: u, Token: creds.Token})
}

// takePR gives the claim's build of service the PR image of fingerprint fp, by the hub's digest,
// loaded under the build's own tag. Not taken on any failure, logged: the build runs. The second result is
// the failure's fixed code (not_granted, creds_expired, bad_input, registry, tmpdir, digest_mismatch, pull, load), empty when taken.
func (d *Driver) takePR(ctx context.Context, ref driver.MachineRef, service, fp, digest, tag string, pr *prUse) (bool, string) {
	log := d.log().With("machine", ref.MachineID, "service", service, "fingerprint", short(fp))
	repo, ok := pr.creds.Current().Repo("pr")
	if !ok || !repo.Pull || !pr.creds.Live(d.clock.Now()) || !bakecatalog.IsHex(fp, 64) || !dockercli.ManifestDigest.MatchString(digest) {
		log.Info("build.pr_image.skipped", "granted", ok)
		switch {
		case !ok || !repo.Pull:
			return false, "not_granted"
		case !pr.creds.Live(d.clock.Now()):
			return false, "creds_expired"
		}
		return false, "bad_input"
	}
	reg, err := registryOf(pr.creds)
	if err != nil {
		log.Warn("build.pr_image.failed", "err", err)
		return false, "registry"
	}
	org, env := ref.Tags[driver.TagOrg], ref.Tags[driver.TagEnv]
	d.transfers.mu.Lock()
	d.transfers.seq++
	n := d.transfers.seq
	d.transfers.mu.Unlock()
	tarball := filepath.Join(d.workDir(), "share", "prpull-"+ref.MachineID+"-"+service+"-"+strconv.Itoa(n)+".tar")
	if err := os.MkdirAll(filepath.Dir(tarball), 0o700); err != nil {
		log.Warn("build.pr_image.failed", "err", err)
		return false, "tmpdir"
	}
	defer func() { _ = os.Remove(tarball) }()
	pctx, cancel := context.WithTimeout(ctx, remotecache.DefaultPullTimeout)
	defer cancel()
	began := time.Now()
	var opts []remotecache.PullOption
	// What the host holds, and which image store it keeps it in, are read under their own short
	// deadline: a wedged daemon never holds the pull. A layer the host holds is taken from the host
	// only on the classic store; any other answer, or none, leaves the pull whole, as it was.
	hctx, hcancel := context.WithTimeout(pctx, hostLayersTimeout)
	index, herr := d.d.HostLayerImages(hctx)
	store, serr := d.d.ImageStoreKind(hctx)
	hcancel()
	skip := ""
	key := remotecache.ImageKey{Org: org, Env: env, Fingerprint: fp, Repo: repo.Name}
	// The containerd store pulls natively: dockerd fetches only the blobs its content store lacks, by
	// compressed digest. Anything that goes wrong there leaves the archive pull below, which is the
	// whole image as before; only a store serving other bytes than the hub's digest ends it.
	if serr == nil && store == dockercli.StoreContainerd {
		res, why, nerr := d.pullNative(pctx, reg, key, repo.Name, digest, tag, pr, filepath.Dir(tarball))
		switch {
		case nerr == nil:
			log.Info("build.pr_image.pulled", "digest", digest, "path", "native", "blobs", res.downloaded, "bytes", res.fetchedBytes, "measured", true, "layers", res.layers,
				"hostLayers", res.skipped, "hostBytes", res.skippedBytes, "store", string(store), "skippedLayers", res.skipped, "skippedBytes", res.skippedBytes, "rejectedLayers", 0, "skip", "",
				"ms", time.Since(began).Milliseconds())
			return true, ""
		case errors.Is(nerr, remotecache.ErrDigestMismatch):
			log.Warn("build.pr_image.failed", "digest", digest, "ms", time.Since(began).Milliseconds(), "alarm", true, "err", nerr)
			return false, "digest_mismatch"
		}
		skip = why
		log.Warn("build.pr_image.native_failed", "why", why, "err", nerr)
	}
	if herr == nil {
		set := make(map[string]struct{}, len(index))
		for id := range index {
			set[id] = struct{}{}
		}
		opts = append(opts, remotecache.WithHostLayers(set))
		switch {
		case serr != nil:
			skip, store = "store_unknown", "unknown"
			log.Warn("build.pr_image.store_failed", "err", serr)
		case store != dockercli.StoreClassic:
			if skip == "" {
				skip = "store_not_classic"
			}
		default:
			skip = ""
			opts = append(opts, remotecache.WithHostLayerSource(func(ctx context.Context, want []string, dir string) (map[string]string, error) {
				got, err := d.d.ExtractHostLayers(ctx, index, want, dir)
				if err != nil {
					log.Warn("build.pr_image.hostlayers_failed", "err", err)
				}
				return got, err
			}))
		}
	} else {
		skip = "hostlayers_failed"
		log.Warn("build.pr_image.hostlayers_failed", "err", herr)
	}
	st, err := reg.PullImage(pctx, key, digest, tarball, tag, opts...)
	why := "pull"
	if err == nil {
		if err = d.d.LoadImage(ctx, dockercli.ImageLoad{Tarball: tarball, Tag: tag, MaxBytes: d.maxImageBytes()}); err != nil {
			why = "load"
		}
	} else if errors.Is(err, remotecache.ErrDigestMismatch) {
		why = "digest_mismatch"
	}
	if err != nil {
		// A registry that serves other bytes than the hub's digest is an alarm; a missing one is not.
		log.Warn("build.pr_image.failed", "digest", digest, "ms", time.Since(began).Milliseconds(), "alarm", errors.Is(err, remotecache.ErrDigestMismatch), "err", err)
		return false, why
	}
	// bytes is what crossed the network; skippedBytes is the compressed size of the layers the host
	// supplied instead (zero with skip set: the reason none was).
	log.Info("build.pr_image.pulled", "digest", digest, "path", "archive", "blobs", st.Blobs, "bytes", st.Bytes, "measured", st.Measured, "layers", st.Layers, "hostLayers", st.HostLayers, "hostBytes", st.HostBytes,
		"store", string(store), "skippedLayers", st.Skipped, "skippedBytes", st.SkippedBytes, "rejectedLayers", st.Rejected, "skip", skip, "ms", time.Since(began).Milliseconds())
	return true, ""
}

// nativeResult is what a native pull moved and skipped, from the layers its manifest names and the
// layers the daemon's own output says it downloaded.
type nativeResult struct {
	layers, downloaded, skipped int
	fetchedBytes, skippedBytes  int64
}

// pullNative has the daemon pull the PR image by digest (docs/runtime/shared-image-store.md section
// 17.2). The cell reads the manifest first, checked against the hub's digest, so a store serving other
// bytes is refused before the daemon is asked (ErrDigestMismatch); the daemon then checks each blob it
// fetches against that manifest. It gets the claim's token for this pull only (a config directory that
// is removed with the pull). The image it holds must have the digest as its id, which on the containerd
// store is the manifest's digest; it is then named as the build's own tag and the store's name is
// dropped. The second result is the fixed reason for a failure that leaves the archive pull to run.
func (d *Driver) pullNative(ctx context.Context, reg *remotecache.Registry, key remotecache.ImageKey, repoName, digest, tag string, pr *prUse, tmp string) (nativeResult, string, error) {
	var res nativeResult
	layers, err := reg.ImageLayers(ctx, key, digest)
	if err != nil {
		return res, "native_manifest", err
	}
	host := pullHostOf(pr.creds.Current().Endpoint)
	if host == "" {
		return res, "native_endpoint", errors.New("the store's endpoint is not one the daemon can pull from")
	}
	endpoint, err := d.d.DaemonEndpoint(ctx)
	if err != nil {
		return res, "native_failed", err
	}
	ref := host + "/" + repoName + "@" + digest
	// The store's name is dropped whatever happens: the build's own tag is the only name that stays.
	defer func() { _ = d.d.RemoveImage(context.WithoutCancel(ctx), ref) }()
	rep, err := d.d.PullRegistryImage(ctx, dockercli.RegistryPull{Ref: ref, Host: host, Token: pr.creds.Token(), Endpoint: endpoint, TempDir: tmp})
	if err != nil {
		return res, "native_failed", err
	}
	if id, err := d.d.ImageID(ctx, ref); err != nil || id != digest {
		return res, "native_id_mismatch", errors.New("the pulled image is not the hub's digest")
	}
	if err := d.d.TagImage(ctx, ref, tag); err != nil {
		return res, "native_failed", err
	}
	// The store's name goes before the pull is called taken, and the build's tag must survive it.
	if err := d.d.RemoveImage(ctx, ref); err != nil {
		return res, "native_failed", err
	}
	if ok, err := d.d.ImagePresent(ctx, tag); err != nil || !ok {
		return res, "native_failed", errors.New("the build's tag did not survive dropping the store's name")
	}
	res.layers = len(layers)
	counted := map[string]bool{}
	for _, l := range layers {
		if counted[l.Digest] {
			continue
		}
		counted[l.Digest] = true
		if id := strings.TrimPrefix(l.Digest, "sha256:"); len(id) >= 12 && rep.Downloaded[id[:12]] {
			res.downloaded++
			res.fetchedBytes += l.Size
		} else {
			res.skipped++
			res.skippedBytes += l.Size
		}
	}
	return res, "", nil
}

// pullHostOf is the registry host (host[:port]) a daemon pulls from for a grant's endpoint: https
// anywhere, plain http only on loopback (what dockerd takes without an insecure-registry setting), and
// only a registry at the root of its host, as a docker reference can name no path before the repository.
// Empty: not one the daemon can pull from.
func pullHostOf(endpoint string) string {
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" {
		return ""
	}
	switch u.Scheme {
	case "https":
		return u.Host
	case "http":
		if ip := net.ParseIP(u.Hostname()); u.Hostname() == "localhost" || ip != nil && ip.IsLoopback() {
			return u.Host
		}
	}
	return ""
}

// logPRMiss says that a build was offered PR images and none has its fingerprint. Only what feeds the fingerprint and is not a
// secret: the Dockerfile path, the target, the context path and the build-arg names (never a value, a file or a secret id).
func (d *Driver) logPRMiss(ref driver.MachineRef, b sandbox.Build, fp string, pr *prUse) {
	offered := make([]string, 0, len(pr.pull))
	for f := range pr.pull {
		offered = append(offered, short(f))
	}
	slices.Sort(offered)
	args := slices.Sorted(maps.Keys(b.Args))
	d.log().Warn("build.pr_image.miss", "machine", ref.MachineID, "service", b.Service, "fingerprint", short(fp), "offered", offered,
		"dockerfile", b.Dockerfile, "target", b.Target, "argNames", args, "context", b.Context)
}

// prPushAttempts is how many times one image's push is tried; prPushBackoff the wait before each retry
// (a test shortens it).
const prPushAttempts = 3

// prPushBudget is the ONE total a machine's PR image push may take, every image and every attempt
// sharing it, counted from when the push starts. The push starts when the boot ends, so it ends
// at most prPushBudget after the release; the hub's hold on that push (PR_IMAGE_PUSH_HOLD_MS in
// libs/runtime/fleet/image-store.ts, 25 min) must stay above prPushHoldMax.
var prPushBudget = 22 * time.Minute

// prPushHoldMax bounds how long a machine's release holds its built images for a push still reading
// them. It covers the whole budget (the push has begun by the release, so it has at most prPushBudget
// left) plus a minute to settle, and stays under the hub's 25 min hold.
var prPushHoldMax = prPushBudget + time.Minute

var prPushBackoff = []time.Duration{2 * time.Second, 6 * time.Second}

// prReasonMax bounds the reason image.pushed carries.
const prReasonMax = 240

// startPRPush pushes the images the machine built to the PR repository its grant names, off the
// boot's path, and tells PRPushed. Nothing happens for a claim without a push right on it.
// The push runs under the driver's own life, not the boot step's context, and asks the claim for
// its token on every request.
func (d *Driver) startPRPush(ref driver.MachineRef) {
	pr := d.prUseOf(ref.MachineID)
	if pr == nil || pr.pushed == nil {
		return
	}
	repo, ok := pr.creds.Current().Repo("pr")
	if !ok || !repo.Push {
		return
	}
	pr.mu.Lock()
	if pr.started {
		pr.mu.Unlock()
		return
	}
	pr.started = true
	pr.done = make(chan struct{})
	built := slices.Clone(pr.built)
	pr.mu.Unlock()
	if len(built) == 0 {
		pr.pushed(driver.PRPush{Reason: "nothing_built"})
		return
	}
	d.transfers.pushes.Add(1)
	if !d.bg.Go("pr image push", func(life context.Context) error {
		defer d.transfers.pushes.Done()
		defer close(pr.done)
		pr.pushed(d.pushPRImages(life, ref, pr, repo, built))
		return nil
	}) {
		d.transfers.pushes.Done()
		close(pr.done)
		pr.pushed(driver.PRPush{Reason: "cell_closing"})
	}
}

// pushPRImages pushes each built image, retrying one that fails up to prPushAttempts times. The
// attempts share prPushBudget, and each resolves a registry anew (its token is read on every request).
// When nothing is pushed the reason names the error class and a short, scrubbed message of the last
// failure, so it survives the host (the cell's own log does not).
func (d *Driver) pushPRImages(life context.Context, ref driver.MachineRef, pr *prUse, repo driver.StoreRepo, built []builtImage) driver.PRPush {
	org, env := ref.Tags[driver.TagOrg], ref.Tags[driver.TagEnv]
	var out driver.PRPush
	var last error
	alarm := false
	// One budget for the whole push: attempts and images draw on it, none has a deadline of its own.
	life, stop := context.WithTimeout(life, prPushBudget)
	defer stop()
	for i, im := range built {
		if im.fp == "" {
			continue
		}
		key := remotecache.ImageKey{Org: org, Env: env, Fingerprint: im.fp, Repo: repo.Name}
		var digest string
		var st remotecache.Stats
		var err error
		began := time.Now()
		for attempt := 1; attempt <= prPushAttempts; attempt++ {
			digest, st, err = d.pushPRAttempt(life, pr, key, im.tag, "prpush-"+ref.MachineID+"-"+strconv.Itoa(i)+"-"+strconv.Itoa(attempt))
			if err == nil || !retryablePush(err) || attempt == prPushAttempts || life.Err() != nil {
				break
			}
			d.log().Warn("build.pr_image.push_retry", "machine", ref.MachineID, "service", im.service, "fingerprint", short(im.fp), "attempt", attempt, "class", pushErrClass(err), "err", err)
			wait := prPushBackoff[min(attempt-1, len(prPushBackoff)-1)]
			select {
			case <-life.Done():
			case <-time.After(wait):
			}
		}
		if err != nil {
			last = err
			if errors.Is(err, remotecache.ErrSecretInImage) {
				alarm = true
			}
			d.log().Warn("build.pr_image.push_failed", "machine", ref.MachineID, "service", im.service, "fingerprint", short(im.fp), "alarm", errors.Is(err, remotecache.ErrSecretInImage), "class", pushErrClass(err), "err", err)
			continue
		}
		ms := time.Since(began).Milliseconds()
		d.log().Info("build.pr_image.pushed", "machine", ref.MachineID, "service", im.service, "fingerprint", short(im.fp), "digest", digest, "blobs", st.Blobs, "bytes", st.Bytes, "rawBytes", st.RawBytes, "sentBytes", st.MovedBytes,
			"saveMs", st.SaveMs, "extractMs", st.ExtractMs, "scanMs", st.ScanMs, "compressMs", st.CompressMs, "uploadMs", st.UploadMs, "ms", ms)
		out.Images = append(out.Images, driver.PushedImage{Fingerprint: im.fp, Digest: digest, Bytes: st.Bytes, PushMs: ms})
	}
	if len(out.Images) == 0 {
		out.Reason = pushReason(last, alarm, pr)
		return out
	}
	out.OK = true
	return out
}

// pushPRAttempt is one try, under the push's budget, with a registry resolved from the grant as it is now.
func (d *Driver) pushPRAttempt(life context.Context, pr *prUse, key remotecache.ImageKey, tag, work string) (string, remotecache.Stats, error) {
	if !pr.creds.Live(d.clock.Now()) {
		return "", remotecache.Stats{}, errTokenExpired
	}
	reg, err := registryOf(pr.creds)
	if err != nil {
		return "", remotecache.Stats{}, err
	}
	// Low priority: the push runs beside the app it is built for. The deadline is life's: the push's budget.
	return d.savePush(dockercli.WithLowPriority(life), reg, key, tag, pr.secrets, work)
}

var errTokenExpired = errors.New("the store token expired")

// retryablePush is a failure another try can fix: not a secret in a layer, a layer the cell cannot
// read, an expired token (a renewal is not waited for here) or a driver that is closing.
func retryablePush(err error) bool {
	return !errors.Is(err, remotecache.ErrSecretInImage) && !errors.Is(err, remotecache.ErrUnscannedLayer) &&
		!errors.Is(err, errTokenExpired) && !errors.Is(err, context.Canceled)
}

var (
	statusRE = regexp.MustCompile(`registry answered (\d{3})`)
	urlRE    = regexp.MustCompile(`[A-Za-z][A-Za-z0-9+.-]*://\S+`)
	pathRE   = regexp.MustCompile(`(?:/[\w.@=+-]+){2,}`)
)

// pushErrClass names what kind of failure err is.
func pushErrClass(err error) string {
	if err == nil {
		return ""
	}
	var ne net.Error
	msg := err.Error()
	switch {
	case errors.Is(err, remotecache.ErrSecretInImage):
		return "secret_in_image"
	case errors.Is(err, remotecache.ErrUnscannedLayer):
		return "unscanned_layer"
	case errors.Is(err, errTokenExpired):
		return "token_expired"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, remotecache.ErrDigestMismatch):
		return "digest_mismatch"
	case statusRE.MatchString(msg):
		return "registry_" + statusRE.FindStringSubmatch(msg)[1]
	case errors.As(err, &ne):
		return "network"
	case strings.Contains(msg, "digest") || strings.Contains(msg, "than its size"):
		return "blob_verify"
	case strings.Contains(msg, "docker") || strings.Contains(msg, "No such image"):
		return "save"
	default:
		return "other"
	}
}

// pushReason is the image.pushed reason: "secret_in_image" as before for a secret, else
// "push_failed: <class>: <message>", the message without URLs, paths or any secret, bounded.
func pushReason(err error, alarm bool, pr *prUse) string {
	if alarm {
		return "secret_in_image"
	}
	if err == nil {
		return "push_failed"
	}
	msg := urlRE.ReplaceAllString(err.Error(), "<url>")
	msg = pathRE.ReplaceAllString(msg, "<path>")
	for _, s := range append([]string{pr.creds.Token()}, pr.secrets...) {
		if s != "" {
			msg = strings.ReplaceAll(msg, s, "<redacted>")
		}
	}
	msg = strings.Join(strings.Fields(msg), " ")
	r := "push_failed: " + pushErrClass(err) + ": " + msg
	if len(r) > prReasonMax {
		r = strings.ToValidUTF8(r[:prReasonMax], "")
	}
	return r
}
