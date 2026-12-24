package browser

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestServiceHostIsTheServiceUnderTheCellsSuffix(t *testing.T) {
	if got := ServiceHost("api"); got != "api.svc.kody.internal" {
		t.Fatal(got)
	}
}

func TestPickServicesKeepsValidLowercaseNamesTargetFirstAndBounded(t *testing.T) {
	got := PickServices([]string{"web", "API", "api", "db_1", "-x", "a b", "", strings.Repeat("a", 64), "cache", "app"}, "app")
	if want := []string{"app", "api", "cache", "db_1", "web"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	many := make([]string, 0, 100)
	for i := 0; i < 100; i++ {
		many = append(many, fmt.Sprintf("s%03d", i))
	}
	many = append(many, "zz-target")
	picked := PickServices(many, "zz-target")
	if len(picked) != MaxServices || picked[0] != "zz-target" {
		t.Fatalf("%d services, first %q", len(picked), picked[0])
	}
	if got := PickServices([]string{"web"}, "app"); !reflect.DeepEqual(got, []string{"web"}) {
		t.Fatalf("a target that is not up is not invented: %v", got)
	}
}

func claim(names []string, published map[int]ServicePort) ClaimServices {
	return ClaimServices{Names: names, Published: published}
}

// The precedence: the service that publishes the host port in the compose file, then the exposed http service that
// listens on that port, then (in the runner) the target service at that port.
func TestNetworkForRoutesLoopbackPortsByPublishedPortThenExposeThenTarget(t *testing.T) {
	spec := RunSpec{Service: "web", Port: 3000, Exposed: []ServicePort{{"web", 3000}, {"api", 4000}, {"admin", 8080}}}
	n := NetworkFor(spec, claim([]string{"web", "api", "db", "admin"}, map[int]ServicePort{
		8080: {"api", 3000},
		5432: {"db", 5432},
		3000: {"web", 3000},
	}))
	if n == nil {
		t.Fatal("no network")
	}
	wantServices := map[string]string{"web": "web.svc.kody.internal", "api": "api.svc.kody.internal", "db": "db.svc.kody.internal", "admin": "admin.svc.kody.internal"}
	if !reflect.DeepEqual(n.Services, wantServices) {
		t.Fatalf("services %v", n.Services)
	}
	want := map[string]LoopbackRoute{
		// published host 8080 reaches api:3000, even though admin exposes 8080
		"8080": {Service: "api", Port: 3000},
		"5432": {Service: "db", Port: 5432},
		// api exposes 4000 and nothing publishes it: the exposed service answers
		"4000": {Service: "api", Port: 4000},
	}
	// 3000 -> web:3000 is the target at its own port: the runner's fallback already, not repeated.
	if !reflect.DeepEqual(n.Loopback, want) {
		t.Fatalf("loopback %v", n.Loopback)
	}
}

func TestNetworkForNeverInventsARoute(t *testing.T) {
	spec := RunSpec{Service: "web", Port: 3000, Exposed: []ServicePort{{"api", 4000}, {"worker", 4000}, {"ghost", 6000}}}
	n := NetworkFor(spec, claim([]string{"web", "api", "worker"}, map[int]ServicePort{
		9000:  {"ghost", 9000}, // a service that is not up
		0:     {"api", 1},
		70000: {"api", 1},
		9100:  {"api", 0},
		9101:  {"api", 70000},
	}))
	// two exposed services on 4000 are ambiguous; ghost is not up; every published entry above is unusable
	if len(n.Loopback) != 0 {
		t.Fatalf("loopback %v", n.Loopback)
	}
	if got := NetworkFor(spec, ClaimServices{}); got != nil {
		t.Fatalf("a claim without known services has no network: %+v", got)
	}
}

func TestNetworkForBoundsTheLoopbackMapLowestPortsFirst(t *testing.T) {
	published := map[int]ServicePort{}
	for i := 0; i < 100; i++ {
		published[2000+i] = ServicePort{"api", 3000}
	}
	n := NetworkFor(RunSpec{Service: "web", Port: 3000}, claim([]string{"web", "api"}, published))
	if len(n.Loopback) != MaxLoopback {
		t.Fatalf("%d routes", len(n.Loopback))
	}
	if _, ok := n.Loopback["2000"]; !ok {
		t.Fatal("lowest port dropped")
	}
	if _, ok := n.Loopback[fmt.Sprint(2000+MaxLoopback)]; ok {
		t.Fatal("past the bound")
	}
}

// servicesRunner is a Runner that also knows the claim's services, as the docker-gvisor browser runner does; it is
// given as Capture.Services, as the cell wires it.
type servicesRunner struct {
	fakeRunner
	known ClaimServices
}

func (s *servicesRunner) Services(RunSpec) (ClaimServices, bool) { return s.known, true }

func networkOf(t *testing.T, job []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(job, &m); err != nil {
		t.Fatal(err)
	}
	n, _ := m["network"].(map[string]any)
	return n
}

func TestReplayJobCarriesTheClaimsServices(t *testing.T) {
	r := &servicesRunner{known: claim([]string{"app", "api"}, map[int]ServicePort{8080: {"api", 3000}})}
	r.stream = tarOf(t, entry{"result.json", resultJSON(t, "x")}, entry{"screenshot-0.png", pngOf(t, 10, 10, white)})
	c := newCapture(r, nil)
	c.Services = r
	_, _ = c.Run(context.Background(), Request{Probe: ordersProbe(), Spec: RunSpec{Port: 3000, Service: "app"}, T0: t0})
	n := networkOf(t, r.job)
	services, _ := n["services"].(map[string]any)
	if services["api"] != "api.svc.kody.internal" || services["app"] != "app.svc.kody.internal" {
		t.Fatalf("services %v in %s", services, r.job)
	}
	loopback, _ := n["loopback"].(map[string]any)
	if route, _ := loopback["8080"].(map[string]any); route["service"] != "api" || route["port"] != float64(3000) {
		t.Fatalf("loopback %v in %s", loopback, r.job)
	}
	var m map[string]any
	_ = json.Unmarshal(r.job, &m)
	if m["origin"] != "http://app.kody.internal:3000" {
		t.Fatalf("origin %v", m["origin"])
	}
}

// Nothing changes for a runner that knows nothing of the claim's services (and for its job).
func TestReplayJobWithoutKnownServicesHasNoNetwork(t *testing.T) {
	r := &fakeRunner{stream: tarOf(t, entry{"result.json", resultJSON(t, "x")}, entry{"screenshot-0.png", pngOf(t, 10, 10, white)})}
	_, _ = newCapture(r, nil).Run(context.Background(), Request{Probe: ordersProbe(), Spec: RunSpec{Port: 3000, Service: "app"}, T0: t0})
	if strings.Contains(string(r.job), "network") {
		t.Fatalf("job %s", r.job)
	}
}

func TestExploreJobCarriesTheClaimsServices(t *testing.T) {
	r := &servicesRunner{known: claim([]string{"app", "api"}, map[int]ServicePort{8080: {"api", 3000}})}
	r.stream = tarOf(t, entry{"exploration.json", explorationJSON(t)})
	if _, err := (Explorer{Runner: r, Services: r}).Run(context.Background(), RunSpec{Port: 3000, Service: "app"}, exploreRequest()); err != nil {
		t.Fatal(err)
	}
	n := networkOf(t, r.job)
	services, _ := n["services"].(map[string]any)
	if services["api"] != "api.svc.kody.internal" {
		t.Fatalf("services in %s", r.job)
	}
	var m map[string]any
	_ = json.Unmarshal(r.job, &m)
	if m["origin"] != "http://app.kody.internal:3000" || m["mode"] != "explore" {
		t.Fatalf("job %s", r.job)
	}
}
