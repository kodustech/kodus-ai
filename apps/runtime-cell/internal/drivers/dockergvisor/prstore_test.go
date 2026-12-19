package dockergvisor

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildfingerprint"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/drivers/dockergvisor/remotecache"
)

// The PR image in the shared store (docs/runtime/shared-image-store.md section 5), at the driver: what
// the PR side pushes, what a shard pulls instead of building, and what leaves a claim building as before.

const prToken = "bearer-token-of-the-claim"

// scopedStore is the store's registry as the hub's tokens scope it: every request carries the claim's bearer token
// and names only a repository the token lists, a write only where it has the push right. Anything else is a 401 or 403.
type scopedStore struct {
	inner  *shareRegistry
	mu     sync.Mutex
	denied []string
	pull   map[string]bool
	push   map[string]bool
	token  func() string
}

func (s *scopedStore) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer "+s.token() {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	p := strings.TrimPrefix(r.URL.Path, "/v2/")
	repo := p
	for _, cut := range []string{"/blobs/", "/manifests/"} {
		if i := strings.Index(p, cut); i >= 0 {
			repo = p[:i]
		}
	}
	write := r.Method == http.MethodPut || r.Method == http.MethodPost
	if (write && !s.push[repo]) || (!write && !s.pull[repo] && !s.push[repo]) {
		s.mu.Lock()
		s.denied = append(s.denied, r.Method+" "+repo)
		s.mu.Unlock()
		w.WriteHeader(http.StatusForbidden)
		return
	}
	s.inner.ServeHTTP(w, r)
}

type prFixture struct {
	reg  *shareRegistry
	srv  *scopedStore
	url  string
	repo string
}

func newPRFixture(t *testing.T) *prFixture {
	t.Helper()
	reg := &shareRegistry{}
	f := &prFixture{reg: reg, repo: "kodus-ci/o-aaa/e-bbb/pr-ccc"}
	f.srv = &scopedStore{inner: reg, pull: map[string]bool{}, push: map[string]bool{f.repo: true}, token: func() string { return prToken }}
	f.url = serve(t, f.srv).URL
	return f
}

func (f *prFixture) creds(push bool, expires time.Time) *driver.StoreCreds {
	return driver.NewStoreCreds(driver.StoreGrant{
		Endpoint: f.url, Prefix: "kodus-ci", Token: prToken, ExpiresAt: expires,
		Repos: []driver.StoreRepo{{Scope: "pr", Name: f.repo, Pull: true, Push: push}},
	})
}

// builderPush boots the PR side as Up does (bind, build, push) and returns what its push said.
func builderPush(t *testing.T, d *Driver, creds *driver.StoreCreds, dir string, secrets ...string) driver.PRPush {
	t.Helper()
	got := make(chan driver.PRPush, 1)
	ref := cellMachine(d.cfg.CellID, bakeOrg, "claim-pr-side")
	d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: creds, PRPushed: func(p driver.PRPush) { got <- p }, BuildSecrets: map[string]string{"npm": "placeholder-1"}})
	if _, _, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: dir, Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil); err != nil {
		t.Fatal(err)
	}
	d.startPRPush(ref)
	d.WaitRemotePushes()
	select {
	case p := <-got:
		return p
	case <-time.After(5 * time.Second):
		t.Fatal("the push said nothing")
		return driver.PRPush{}
	}
}

// shardBoot boots a suite shard as Up does and returns what it built.
func shardBoot(t *testing.T, d *Driver, creds *driver.StoreCreds, images []driver.SharedImage, dir string) map[string]string {
	t.Helper()
	ref := cellMachine(d.cfg.CellID, bakeOrg, "claim-shard-0")
	d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: creds, PRImages: images})
	built, _, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: dir, Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	return built
}

func asShared(p driver.PRPush) []driver.SharedImage {
	var out []driver.SharedImage
	for _, im := range p.Images {
		out = append(out, driver.SharedImage{Fingerprint: im.Fingerprint, Digest: im.Digest})
	}
	return out
}

// The goal: the PR side builds once and pushes its image by digest; a shard on another host, which never built it,
// pulls that digest instead of building, and the registry only ever saw the claim's own token on its own repository.
func TestAShardPullsThePRImageTheBuilderPushedAndDoesNotBuild(t *testing.T) {
	f := newPRFixture(t)
	dir := project(t)
	pr, dockerPR := cell(t, "cell-pr", nil, nil)
	pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), dir)
	if !pushed.OK || len(pushed.Images) != 1 || len(dockerPR.builds) != 1 {
		t.Fatalf("push %+v, builds %d", pushed, len(dockerPR.builds))
	}

	shard, dockerShard := cell(t, "cell-shard", nil, nil)
	built := shardBoot(t, shard, f.creds(false, time.Now().Add(time.Hour)), asShared(pushed), dir)
	if len(dockerShard.builds) != 0 {
		t.Fatalf("the shard built %d times", len(dockerShard.builds))
	}
	if got := dockerShard.layers[built["api"]]; got == "" || got != dockerPR.layers[builtTag("kodus-claim-pr-side-workload", "api")] {
		t.Fatalf("the shard's image holds %q", got)
	}
	if len(f.srv.denied) != 0 {
		t.Fatalf("the registry refused %v", f.srv.denied)
	}
}

// A shard whose digest is not the registry's bytes, whose token expired, or whose store is down builds the image
// itself: the store only makes a boot faster and never fails one.
func TestAShardThatCannotPullTheImageBuildsItItself(t *testing.T) {
	dir := project(t)
	for name, c := range map[string]struct {
		prep    func(*prFixture)
		expires time.Duration
	}{
		"store down":        {func(f *prFixture) { f.reg.down = true }, time.Hour},
		"digest mismatch":   {func(f *prFixture) { f.reg.tamper = true }, time.Hour},
		"token expired":     {func(*prFixture) {}, -time.Minute},
		"the token refused": {func(f *prFixture) { f.srv.token = func() string { return "another" } }, time.Hour},
	} {
		t.Run(name, func(t *testing.T) {
			f := newPRFixture(t)
			pr, _ := cell(t, "cell-pr", nil, nil)
			pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), dir)
			c.prep(f)
			shard, dockerShard := cell(t, "cell-shard", nil, nil)
			built := shardBoot(t, shard, f.creds(false, time.Now().Add(c.expires)), asShared(pushed), dir)
			if len(dockerShard.builds) != 1 || !dockerShard.images[built["api"]] {
				t.Fatalf("the shard built %d times, holds %v", len(dockerShard.builds), dockerShard.images[built["api"]])
			}
		})
	}
}

// A shard offered no digest for its build (the builder pushed another fingerprint, or none) builds it.
func TestAShardWithNoDigestForItsBuildBuildsIt(t *testing.T) {
	f := newPRFixture(t)
	shard, dockerShard := cell(t, "cell-shard", nil, nil)
	other := []driver.SharedImage{{Fingerprint: strings.Repeat("9", 64), Digest: "sha256:" + strings.Repeat("8", 64)}}
	shardBoot(t, shard, f.creds(false, time.Now().Add(time.Hour)), other, project(t))
	if len(dockerShard.builds) != 1 {
		t.Fatalf("built %d times", len(dockerShard.builds))
	}
}

// A claim whose grant has no push right on the PR repository pushes nothing, even when it built.
func TestAClaimWithoutAPushRightPushesNothing(t *testing.T) {
	f := newPRFixture(t)
	pr, _ := cell(t, "cell-pr", nil, nil)
	ref := cellMachine("cell-pr", bakeOrg, "claim-pr-side")
	told := false
	pr.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: f.creds(false, time.Now().Add(time.Hour)), PRPushed: func(driver.PRPush) { told = true }})
	if _, _, err := pr.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil); err != nil {
		t.Fatal(err)
	}
	pr.startPRPush(ref)
	pr.WaitRemotePushes()
	if told || f.reg.uploads != 0 {
		t.Fatalf("told %v, %d blobs reached the store", told, f.reg.uploads)
	}
}

// An image with one of the claim's secret values in a layer is never pushed, and the push says why.
func TestAnImageWithASecretInALayerIsNotPushed(t *testing.T) {
	f := newPRFixture(t)
	pr, docker := cell(t, "cell-pr", nil, nil)
	docker.layerPrefix = "NPM_TOKEN=placeholder-1\n"
	got := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), project(t))
	if got.OK || got.Reason != "secret_in_image" || f.reg.uploads != 0 {
		t.Fatalf("push %+v, %d blobs reached the store", got, f.reg.uploads)
	}
}

// A store that is down at push time leaves the builder's boot as it was: the push reports failed, and the hub
// tells the shards to build.
func TestAPushToAStoreThatIsDownReportsFailed(t *testing.T) {
	f := newPRFixture(t)
	f.reg.down = true
	pr, docker := cell(t, "cell-pr", nil, nil)
	got := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), project(t))
	if got.OK || !strings.HasPrefix(got.Reason, "push_failed: registry_503") || len(docker.builds) != 1 {
		t.Fatalf("push %+v, builds %d", got, len(docker.builds))
	}
}

// flakyStore fails the first n blob uploads (a PUT) with a 500 and counts every request.
type flakyStore struct {
	inner http.Handler
	mu    sync.Mutex
	n     int
	reqs  int
}

func (s *flakyStore) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	s.reqs++
	fail := r.Method == http.MethodPut && strings.Contains(r.URL.Path, "/blobs/uploads/") && s.n > 0
	if fail {
		s.n--
	}
	s.mu.Unlock()
	if fail {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	s.inner.ServeHTTP(w, r)
}

func fastRetries(t *testing.T) {
	t.Helper()
	old := prPushBackoff
	prPushBackoff = []time.Duration{time.Millisecond, time.Millisecond}
	t.Cleanup(func() { prPushBackoff = old })
}

// A push that fails once on a blob upload is tried again and the image reaches the store.
func TestAPushThatFailsOnceIsRetriedAndSucceeds(t *testing.T) {
	fastRetries(t)
	f := newPRFixture(t)
	f.url = serve(t, &flakyStore{inner: f.srv, n: 1}).URL
	pr, _ := cell(t, "cell-pr", nil, nil)
	got := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), project(t))
	if !got.OK || len(got.Images) != 1 {
		t.Fatalf("push %+v", got)
	}
}

// A push that keeps failing is tried three times, then reports the error class and a short message,
// without the store's address, a path or the token.
func TestAPushThatKeepsFailingIsTriedThreeTimesAndSaysWhy(t *testing.T) {
	fastRetries(t)
	f := newPRFixture(t)
	fl := &flakyStore{inner: f.srv, n: 1000}
	f.url = serve(t, fl).URL
	pr, _ := cell(t, "cell-pr", nil, nil)
	got := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), project(t))
	if got.OK || !strings.HasPrefix(got.Reason, "push_failed: registry_500: ") {
		t.Fatalf("push %+v", got)
	}
	host := strings.TrimPrefix(f.url, "http://")
	for _, bad := range []string{host, "http://", prToken, "/v2/", f.repo} {
		if strings.Contains(got.Reason, bad) {
			t.Fatalf("the reason leaks %q: %s", bad, got.Reason)
		}
	}
	if len(got.Reason) > prReasonMax {
		t.Fatalf("reason is %d bytes", len(got.Reason))
	}
	fl.mu.Lock()
	left := fl.n
	fl.mu.Unlock()
	// Each attempt fails at its first upload; blobs that were up at the same time fail with it, so an
	// attempt counts for one to remotecache.DefaultConcurrency failed uploads.
	if failed := 1000 - left; failed < prPushAttempts || failed > prPushAttempts*remotecache.DefaultConcurrency {
		t.Fatalf("%d uploads failed, want %d attempts of at most %d each", failed, prPushAttempts, remotecache.DefaultConcurrency)
	}
}

// The attempts of one push share one budget: when it is spent no retry waits out its backoff or starts.
func TestThePushAttemptsShareOneBudget(t *testing.T) {
	oldB, oldBudget := prPushBackoff, prPushBudget
	prPushBackoff = []time.Duration{3 * time.Second, 3 * time.Second}
	prPushBudget = 150 * time.Millisecond
	t.Cleanup(func() { prPushBackoff, prPushBudget = oldB, oldBudget })
	f := newPRFixture(t)
	f.url = serve(t, &flakyStore{inner: f.srv, n: 1000}).URL
	pr, _ := cell(t, "cell-pr", nil, nil)
	began := time.Now()
	got := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), project(t))
	if got.OK {
		t.Fatalf("push %+v", got)
	}
	if took := time.Since(began); took > 2*time.Second {
		t.Fatalf("the push ran %s past its %s budget", took, prPushBudget)
	}
}

// The cell's hold covers the whole budget and ends before the hub's (PR_IMAGE_PUSH_HOLD_MS, 25 min).
func TestThePushHoldCoversTheBudgetAndEndsBeforeTheHubs(t *testing.T) {
	if prPushBudget > 22*time.Minute {
		t.Fatalf("budget %s", prPushBudget)
	}
	if prPushHoldMax <= prPushBudget || prPushHoldMax >= 25*time.Minute {
		t.Fatalf("hold %s, budget %s: the hold must cover the budget and stay under the hub's 25 min", prPushHoldMax, prPushBudget)
	}
}

// A secret in a layer is not retried: the same layer would carry it again.
func TestASecretInALayerIsNotRetried(t *testing.T) {
	fastRetries(t)
	f := newPRFixture(t)
	fl := &flakyStore{inner: f.srv}
	f.url = serve(t, fl).URL
	pr, docker := cell(t, "cell-pr", nil, nil)
	docker.layerPrefix = "NPM_TOKEN=placeholder-1\n"
	got := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), project(t))
	if got.OK || got.Reason != "secret_in_image" {
		t.Fatalf("push %+v", got)
	}
}

// A grant never reaches a log line: its String says no token.
func TestAGrantFormatsWithoutItsToken(t *testing.T) {
	g := driver.StoreGrant{Token: prToken}
	if s := g.String(); strings.Contains(s, prToken) {
		t.Fatal(s)
	}
	c := driver.NewStoreCreds(g)
	if strings.Contains(c.String(), prToken) {
		t.Fatal("creds")
	}
}

// A reset brings the PR side up again on the same machine: it binds and builds once more (the build is the
// machine's own image, nothing new), and must neither forget what the first up built nor tell the hub a second
// time. A second "nothing_built" raced the first up's push and the hub recorded it as the PR image's failure.
func TestAResetOfThePRSideTellsThePushOnceAndKeepsWhatItBuilt(t *testing.T) {
	f := newPRFixture(t)
	d, docker := cell(t, "cell-pr", nil, nil)
	creds := f.creds(true, time.Now().Add(time.Hour))
	dir := project(t)
	told := make(chan driver.PRPush, 4)
	ref := cellMachine("cell-pr", bakeOrg, "claim-pr-side")
	up := func() {
		d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: creds, PRPushed: func(p driver.PRPush) { told <- p }})
		if _, _, err := d.build(context.Background(), ref, []sandbox.Build{{Service: "api", Context: dir, Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil); err != nil {
			t.Fatal(err)
		}
		d.startPRPush(ref)
	}
	up()
	up() // the reset
	d.WaitRemotePushes()
	if len(docker.builds) != 1 {
		t.Fatalf("%d builds, want 1: the reset reuses the machine's image", len(docker.builds))
	}
	if n := len(told); n != 1 {
		t.Fatalf("the hub was told %d times, want once", n)
	}
	if got := <-told; !got.OK || len(got.Images) != 1 {
		t.Fatalf("push %+v, want the first up's image", got)
	}
}

// shardBootSteps is shardBoot with the boot's phases and the log, for what a shard says about its PR image.
func shardBootSteps(t *testing.T, d *Driver, creds *driver.StoreCreds, images []driver.SharedImage, b sandbox.Build) ([]driver.BootPhase, string) {
	t.Helper()
	var logs bytes.Buffer
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	ref := cellMachine(d.cfg.CellID, bakeOrg, "claim-shard-0")
	d.bindPRStore(ref, driver.UpRequest{Ref: ref, ImageStore: creds, PRImages: images})
	_, steps, err := d.build(context.Background(), ref, []sandbox.Build{b}, "net", "resolv", bakeSubnet, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	return steps.Phases, logs.String()
}

func phaseNamed(phases []driver.BootPhase, name string) bool {
	for _, p := range phases {
		if p.Name == name {
			return true
		}
	}
	return false
}

// An offered fingerprint that matches takes the pull path: the phase says so, nothing is built, and no miss is reported.
func TestAShardWhoseFingerprintMatchesPullsAndSaysSo(t *testing.T) {
	f := newPRFixture(t)
	dir := project(t)
	pr, _ := cell(t, "cell-pr", nil, nil)
	pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), dir)
	shard, docker := cell(t, "cell-shard", nil, nil)
	phases, logs := shardBootSteps(t, shard, f.creds(false, time.Now().Add(time.Hour)), asShared(pushed), sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"})
	if len(docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) || phaseNamed(phases, PhasePRImageMiss) || strings.Contains(logs, "build.pr_image.miss") {
		t.Fatalf("builds %d, phases %v, log %s", len(docker.builds), phases, logs)
	}
}

// A shard offered images none of which has its fingerprint builds, and says why it could not tell: the miss line names the
// computed and offered fingerprints and the inputs (names of build args, never a value), and a phase carries it to the hub.
func TestAShardOfferedOnlyOtherFingerprintsLogsTheMissRecordsThePhaseAndBuilds(t *testing.T) {
	f := newPRFixture(t)
	dir := project(t)
	shard, docker := cell(t, "cell-shard", nil, nil)
	other := []driver.SharedImage{{Fingerprint: strings.Repeat("9", 64), Digest: "sha256:" + strings.Repeat("8", 64)}}
	b := sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile", Target: "runtime", Args: map[string]string{"NPM_TOKEN": "s3cr3t-value", "A_FLAG": "on"}}
	phases, logs := shardBootSteps(t, shard, f.creds(false, time.Now().Add(time.Hour)), other, b)
	if len(docker.builds) != 1 || !phaseNamed(phases, PhasePRImageMiss) || phaseNamed(phases, PhasePullPRImage) {
		t.Fatalf("builds %d, phases %v", len(docker.builds), phases)
	}
	fp, err := buildfingerprint.Of(b, shard.cfg.BuilderImage)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"msg":"build.pr_image.miss"`, `"service":"api"`, `"fingerprint":"` + fp[:12] + `"`, `"offered":["999999999999"]`, `"dockerfile":"Dockerfile"`, `"target":"runtime"`, `"argNames":["A_FLAG","NPM_TOKEN"]`, `"context":"` + dir + `"`} {
		if !strings.Contains(logs, want) {
			t.Fatalf("the miss line lacks %s: %s", want, logs)
		}
	}
	if strings.Contains(logs, "s3cr3t-value") || strings.Contains(logs, fp[:13]) {
		t.Fatalf("the log holds a build arg value or more than 12 characters of the fingerprint: %s", logs)
	}
}

// A matched image that cannot be taken is told with a fixed code in the phase name, and the shard builds.
func TestAShardThatCannotTakeTheOfferedImageNamesTheCodeInThePhase(t *testing.T) {
	f := newPRFixture(t)
	dir := project(t)
	pr, _ := cell(t, "cell-pr", nil, nil)
	pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), dir)
	f.reg.tamper = true
	shard, docker := cell(t, "cell-shard", nil, nil)
	phases, _ := shardBootSteps(t, shard, f.creds(false, time.Now().Add(time.Hour)), asShared(pushed), sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"})
	if len(docker.builds) != 1 || !phaseNamed(phases, PhasePRImageSkipped+"digest_mismatch") {
		t.Fatalf("builds %d, phases %v", len(docker.builds), phases)
	}
	shard2, _ := cell(t, "cell-shard2", nil, nil)
	phases, _ = shardBootSteps(t, shard2, f.creds(false, time.Now().Add(-time.Minute)), asShared(pushed), sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"})
	if !phaseNamed(phases, PhasePRImageSkipped+"creds_expired") {
		t.Fatalf("phases %v", phases)
	}
}

// The host-layer measurement never decides the pull: a daemon query that fails, or hangs past its own
// deadline, leaves the pull taken, unmeasured, and says so in the log.
func TestAPullIsTakenWhenTheHostLayerQueryFailsOrHangs(t *testing.T) {
	for name, set := range map[string]func(*memDocker){
		"error": func(m *memDocker) { m.hostLayersErr = errors.New("docker wedged") },
		"hang":  func(m *memDocker) { m.hostLayersHang = true },
	} {
		t.Run(name, func(t *testing.T) {
			old := hostLayersTimeout
			hostLayersTimeout = 50 * time.Millisecond
			t.Cleanup(func() { hostLayersTimeout = old })
			f := newPRFixture(t)
			dir := project(t)
			pr, _ := cell(t, "cell-pr", nil, nil)
			pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), dir)
			shard, docker := cell(t, "cell-shard", nil, nil)
			set(docker)
			phases, logs := shardBootSteps(t, shard, f.creds(false, time.Now().Add(time.Hour)), asShared(pushed), sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"})
			if len(docker.builds) != 0 || !phaseNamed(phases, PhasePullPRImage) || !strings.Contains(logs, "build.pr_image.hostlayers_failed") || !strings.Contains(logs, `"measured":false`) {
				t.Fatalf("builds %d, phases %v, log %s", len(docker.builds), phases, logs)
			}
		})
	}
}

// A taken pull logs the measurement fields next to blobs and bytes.
func TestATakenPullLogsTheHostLayerFields(t *testing.T) {
	f := newPRFixture(t)
	dir := project(t)
	pr, _ := cell(t, "cell-pr", nil, nil)
	pushed := builderPush(t, pr, f.creds(true, time.Now().Add(time.Hour)), dir)
	shard, _ := cell(t, "cell-shard", nil, nil)
	_, logs := shardBootSteps(t, shard, f.creds(false, time.Now().Add(time.Hour)), asShared(pushed), sandbox.Build{Service: "api", Context: dir, Dockerfile: "Dockerfile"})
	for _, k := range []string{"build.pr_image.pulled", `"measured"`, `"layers"`, `"hostLayers"`, `"hostBytes"`} {
		if !strings.Contains(logs, k) {
			t.Fatalf("log lacks %s: %s", k, logs)
		}
	}
}
