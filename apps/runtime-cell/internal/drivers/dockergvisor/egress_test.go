package dockergvisor

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver/drivertest"
)

func withEgress(t *testing.T) (*Driver, *memDocker) {
	t.Helper()
	docker := newMemDocker()
	docker.plant(dockercli.Container{ID: "cegress", Name: "kodus-egress", Networks: map[string]string{"kodus-cell": "10.9.0.2"}})
	d, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir(), EgressContainer: "kodus-egress"})
	if err != nil {
		t.Fatal(err)
	}
	recordChowns(d)
	return d, docker
}

// A claim network has no route out; the egress joins it and leaves with it.
func TestClaimNetworkGetsTheEgress(t *testing.T) {
	d, docker := withEgress(t)
	ctx := context.Background()
	n, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	if n.EgressAddress == "" || docker.containers["kodus-egress"].Networks[n.WorkloadGroupID] != n.EgressAddress {
		t.Fatalf("network %+v, egress on %v", n, docker.containers["kodus-egress"].Networks)
	}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	spec.ExpiresAt, spec.HardExpiresAt = time.Now().Add(10*time.Minute), time.Now().Add(time.Hour)
	ref, err := d.Create(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	// Release detaches the egress first: Docker removes no network with an
	// endpoint on it.
	if err := d.Destroy(ctx, ref); err != nil {
		t.Fatal(err)
	}
	if err := d.ReleaseClaim(ctx, n); err != nil {
		t.Fatal(err)
	}
	if _, ok := docker.networks[n.WorkloadGroupID]; ok {
		t.Fatal("the claim network is still there")
	}
	if _, on := docker.containers["kodus-egress"].Networks[n.WorkloadGroupID]; on {
		t.Fatal("the egress is still on the released network")
	}
}

// An egress that cannot join refuses the claim and leaves no network behind:
// a claim never boots half wired.
func TestClaimIsRefusedWhenTheEgressCannotJoin(t *testing.T) {
	docker := newMemDocker()
	d, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir(), EgressContainer: "kodus-egress"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"}); err == nil {
		t.Fatal("a claim was prepared with no egress to join")
	}
	if len(docker.networks) != 0 {
		t.Fatalf("networks left behind: %v", docker.networks)
	}
}

// The claim's machines resolve through the cell resolver alone, by a file
// the cell writes next to its own state and removes with the network.
func TestClaimResolvNamesTheEgressAndGoesWithTheNetwork(t *testing.T) {
	d, _ := withEgress(t)
	ctx := context.Background()
	n, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(d.resolvPath(n.WorkloadGroupID))
	if err != nil || !strings.HasPrefix(string(b), "nameserver "+n.EgressAddress+"\n") {
		t.Fatalf("resolv.conf %q, %v", b, err)
	}
	if err := d.ReleaseClaim(ctx, n); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(d.resolvPath(n.WorkloadGroupID)); !os.IsNotExist(err) {
		t.Fatalf("resolv.conf left behind: %v", err)
	}
}

// A resolver file gone between PrepareClaim and the first create (a dev Run
// lost one, cause not found) is written again from the egress's address while
// the egress is still on the network; the claim boots.
func TestAMissingClaimResolverIsWrittenAgainWhileTheEgressIsOnTheNetwork(t *testing.T) {
	d, _ := withEgress(t)
	ctx := context.Background()
	n, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(d.resolvPath(n.WorkloadGroupID)); err != nil {
		t.Fatal(err)
	}
	spec := drivertest.BaseSpec("cell-1", "claim-1", n)
	spec.ExpiresAt, spec.HardExpiresAt = time.Now().Add(10*time.Minute), time.Now().Add(time.Hour)
	if _, err := d.Create(ctx, spec); err != nil {
		t.Fatalf("a claim whose resolver file went missing did not boot: %v", err)
	}
	b, err := os.ReadFile(d.resolvPath(n.WorkloadGroupID))
	if err != nil || !strings.HasPrefix(string(b), "nameserver "+n.EgressAddress+"\n") {
		t.Fatalf("resolv.conf after rewrite %q, %v", b, err)
	}
}

// With the egress no longer on the network there is nothing to write: the
// claim is refused as before.
func TestAMissingClaimResolverWithNoEgressOnTheNetworkStillRefuses(t *testing.T) {
	d, docker := withEgress(t)
	ctx := context.Background()
	n, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(d.resolvPath(n.WorkloadGroupID)); err != nil {
		t.Fatal(err)
	}
	delete(docker.containers["kodus-egress"].Networks, n.WorkloadGroupID)
	if _, err := d.claimResolv(ctx, n.WorkloadGroupID); err == nil || !strings.Contains(err.Error(), "no resolver") {
		t.Fatalf("claimResolv = %v, want no resolver", err)
	}
}

// A /24 another network holds is skipped, not shared.
func TestClaimNetworkSkipsATakenSubnet(t *testing.T) {
	docker := newMemDocker()
	docker.subnets["someone-else"] = "10.213.0.0/24"
	d, err := New(context.Background(), docker, Config{
		CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir(),
		ClaimSubnets: netip.MustParsePrefix("10.213.0.0/23"),
	})
	if err != nil {
		t.Fatal(err)
	}
	n, err := d.PrepareClaim(context.Background(), driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-1"})
	if err != nil {
		t.Fatal(err)
	}
	if got := docker.subnets[n.WorkloadGroupID]; got != "10.213.1.0/24" {
		t.Fatalf("claim network on %s, want the free 10.213.1.0/24", got)
	}
}

// A claim pool that holds no /24 is refused when the cell starts. It used to
// pass New and panic on a negative shift at the first claim (an IPv6 pool on
// As4).
func TestAClaimPoolWithoutARoomFor24IsRefusedAtStart(t *testing.T) {
	for _, pool := range []string{"10.213.0.0/25", "fd00::/64"} {
		_, err := New(context.Background(), newMemDocker(), Config{
			CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir(),
			ClaimSubnets: netip.MustParsePrefix(pool),
		})
		if err == nil {
			t.Fatalf("pool %s accepted", pool)
		}
	}
}

// A host bound to one org (BakeAdoptOrg: it may run that org's code under
// runc) refuses another org's claim before it makes a network. The hub
// places by the bound key; this is the cell's own check. Before, the cell
// took any org's claim the hub sent.
func TestBoundHostRefusesAnotherOrgsClaim(t *testing.T) {
	docker := newMemDocker()
	d, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir(), BakeAdoptOrg: "org-a"})
	if err != nil {
		t.Fatal(err)
	}
	recordChowns(d)
	ctx := context.Background()
	if _, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-b", ClaimID: "claim-1"}); !errors.Is(err, ErrWrongOrgHost) {
		t.Fatalf("another org's claim: err = %v, want ErrWrongOrgHost", err)
	}
	if _, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "", ClaimID: "claim-2"}); !errors.Is(err, ErrWrongOrgHost) {
		t.Fatalf("a claim with no org: err = %v, want ErrWrongOrgHost", err)
	}
	if _, err := d.PrepareClaim(ctx, driver.ClaimNetworkSpec{CellID: "cell-1", OrgID: "org-a", ClaimID: "claim-3"}); err != nil {
		t.Fatalf("the bound org's claim: %v", err)
	}
}

// CVE-2024-29018: on Docker before 26 an internal network's embedded DNS forwards names to the host's resolvers, a
// path around the cell's egress. preflight reported it, but the driver started anyway; it refuses to now, and an
// engine whose version cannot be read is refused too.
func TestDriverRefusesDockerOlderThan26AtStart(t *testing.T) {
	for _, v := range []string{"25.0.5", "24.0.9", "garbage"} {
		docker := newMemDocker()
		docker.engineVersion = v
		_, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir()})
		if err == nil || !strings.Contains(err.Error(), "CVE-2024-29018") {
			t.Fatalf("engine %s: err = %v, want a refusal naming CVE-2024-29018", v, err)
		}
	}
	for _, v := range []string{"26.0.0", "28.1.1+dfsg"} {
		docker := newMemDocker()
		docker.engineVersion = v
		if _, err := New(context.Background(), docker, Config{CellID: "cell-1", HolderImage: "kodus/holder@sha256:abc", WorkDir: t.TempDir()}); err != nil {
			t.Fatalf("engine %s refused: %v", v, err)
		}
	}
}
