package dockergvisor

import (
	"context"
	"errors"
	"io"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
)

const browserImage = "kodus/browser-runner@sha256:" + "2aa72c7971cca987809c0b820f6780eb039c6ff0ed639bba109eb0bb965012e8"

type browserCall struct {
	args  []string
	stdin string
}

func browserDriver(t *testing.T) (*Driver, *[]browserCall, func(ctx context.Context, args []string, stdin []byte, out io.Writer) error) {
	t.Helper()
	d, r, err := newDriver(t, `{"runsc":{}}`)
	if err != nil {
		t.Fatal(err)
	}
	d.cfg.Runtime = "runsc"
	r.answers["ps"] = "c0ffee\n"
	d.mu.Lock()
	d.machineLocked("kodus-claim-1-workload").services = map[string]string{"app": "10.213.5.10", "db": "10.213.5.11"}
	d.mu.Unlock()
	var calls []browserCall
	exec := func(_ context.Context, args []string, stdin []byte, out io.Writer) error {
		calls = append(calls, browserCall{args: args, stdin: string(stdin)})
		if args[0] == "run" {
			_, _ = out.Write([]byte("tar"))
		}
		return nil
	}
	return d, &calls, exec
}

// The runner container is the design's: gVisor, the claim network only,
// its own user, a read-only root, no capability, bounded, the app by one
// name, the job on stdin, and a ceiling the sweep honors.
func TestBrowserRunnerStartsAnIsolatedContainerPerRound(t *testing.T) {
	d, calls, exec := browserDriver(t)
	now := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	r := BrowserRunner{Driver: d, Image: browserImage, Exec: exec, Now: func() time.Time { return now }}
	var out strings.Builder
	err := r.Run(context.Background(), browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: 100 * time.Second}, []byte(`{"steps":[]}`), &out)
	if err != nil {
		t.Fatal(err)
	}
	if out.String() != "tar" {
		t.Fatalf("stdout %q", out.String())
	}
	run := strings.Join((*calls)[0].args, " ")
	for _, want := range []string{
		"run --rm -i --name kodus-browser-claim-1-", "--runtime runsc", "--network kodus-claim-1",
		"--add-host app.localhost:10.213.5.10 --add-host app.kody.internal:10.213.5.10", "--read-only", "--tmpfs /tmp:rw,nosuid,nodev,size=1g",
		"--user 10001:10001", "--cap-drop ALL", "--security-opt no-new-privileges:true", "--pids-limit 512",
		"--memory 1g", "--memory-swap 1g", "--cpus 4", "--label kodus.cell=cell-1", "--label kodus.claim=claim-1",
		"--label kodus.hard-expires=2026-11-07T12:01:40Z", browserImage,
	} {
		if !strings.Contains(run, want) {
			t.Fatalf("runner argv lacks %q: %s", want, run)
		}
	}
	for _, never := range []string{"--privileged", "--network host", "--cap-add", "docker.sock", "-p "} {
		if strings.Contains(run, never) {
			t.Fatalf("runner argv has %q: %s", never, run)
		}
	}
	if (*calls)[0].stdin != `{"steps":[]}` {
		t.Fatalf("stdin %q", (*calls)[0].stdin)
	}
	// Removed after the round, whatever ended it.
	if last := (*calls)[len(*calls)-1].args; last[0] != "rm" || last[1] != "-f" || !strings.HasPrefix(last[2], "kodus-browser-claim-1-") {
		t.Fatalf("last call %v", last)
	}
}

// The CPU ceiling never goes above the host's: docker refuses a --cpus the host does not have.
func TestBrowserRunnerCPUsStayWithinTheHosts(t *testing.T) {
	for _, c := range []struct {
		host int
		want string
	}{{0, "4"}, {2, "2"}, {8, "4"}} {
		d, calls, exec := browserDriver(t)
		d.cfg.HostCPUs = c.host
		if err := (BrowserRunner{Driver: d, Image: browserImage, Exec: exec}).Run(context.Background(), browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: time.Minute}, nil, io.Discard); err != nil {
			t.Fatal(err)
		}
		if run := strings.Join((*calls)[0].args, " "); !strings.Contains(run, "--cpus "+c.want+" ") {
			t.Fatalf("host of %d CPUs: %s", c.host, run)
		}
	}
}

// Every service of the claim gets a name in the runner, one --add-host each at the service's fixed address, so a page
// that calls http://db:5432 or localhost:<published port> is fetched from that service and nothing else resolves.
func TestBrowserRunnerNamesEveryServiceOfTheClaim(t *testing.T) {
	d, calls, exec := browserDriver(t)
	d.mu.Lock()
	d.machineLocked("kodus-claim-1-workload").services["Bad_Name"] = "10.213.5.12"
	d.machineLocked("kodus-claim-1-workload").services["api"] = "10.213.5.13"
	d.mu.Unlock()
	r := BrowserRunner{Driver: d, Image: browserImage, Exec: exec}
	if err := r.Run(context.Background(), browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: time.Minute}, nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	run := strings.Join((*calls)[0].args, " ")
	for _, want := range []string{
		"--add-host app.localhost:10.213.5.10 --add-host app.kody.internal:10.213.5.10", "--add-host app.svc.kody.internal:10.213.5.10",
		"--add-host db.svc.kody.internal:10.213.5.11", "--add-host api.svc.kody.internal:10.213.5.13",
	} {
		if !strings.Contains(run, want) {
			t.Fatalf("runner argv lacks %q: %s", want, run)
		}
	}
	if strings.Contains(run, "Bad_Name") || strings.Contains(run, "bad_name") || strings.Contains(run, "10.213.5.12") {
		t.Fatalf("a service name the runner refuses was named: %s", run)
	}
}

// The driver tells the browser package what it knows: the services that are up and the host ports the checkout's
// compose file published (read before the Up dropped them).
func TestBrowserRunnerListsTheClaimsServicesAndPublishedPorts(t *testing.T) {
	d, _, _ := browserDriver(t)
	d.mu.Lock()
	d.machineLocked("kodus-claim-1-workload").published = map[int]compose.HostBinding{8080: {Service: "db", Port: 5432}}
	d.mu.Unlock()
	known, ok := (BrowserRunner{Driver: d, Image: browserImage}).Services(browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000})
	if !ok {
		t.Fatal("no services")
	}
	if want := []string{"app", "db"}; !slices.Equal(slices.Sorted(slices.Values(known.Names)), want) {
		t.Fatalf("names %v", known.Names)
	}
	if got := known.Published[8080]; got != (browser.ServicePort{Service: "db", Port: 5432}) {
		t.Fatalf("published %v", known.Published)
	}
	if _, ok := (BrowserRunner{Driver: d, Image: browserImage}).Services(browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-nobody", Service: "app"}); ok {
		t.Fatal("a machine that is not up has services")
	}
}

// What the boot records is read from the compose file the agent gave Up, the one that still has the checkout's ports
// (the sandbox drops them from what compose runs); a file that does not parse names nothing.
func TestPublishedPortsReadsTheFileTheAgentGaveUp(t *testing.T) {
	got := publishedPorts([]byte("services:\n  api:\n    ports: [\"8080:3000\"]\n  web:\n    ports: [\"3000\"]\n"))
	if want := (map[int]compose.HostBinding{8080: {Service: "api", Port: 3000}}); !maps.Equal(got, want) {
		t.Fatalf("got %v", got)
	}
	if got := publishedPorts([]byte("services: [unclosed")); got != nil {
		t.Fatalf("an unreadable file named %v", got)
	}
}

func TestBrowserRunnerRefusesWhatItCannotRunSafely(t *testing.T) {
	d, _, exec := browserDriver(t)
	spec := browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: time.Minute}
	if err := (BrowserRunner{Driver: d, Image: "kodus/browser-runner:latest", Exec: exec}).Run(context.Background(), spec, nil, io.Discard); err == nil {
		t.Fatal("an image not pinned by digest ran")
	}
	other := spec
	other.Service = "worker"
	if err := (BrowserRunner{Driver: d, Image: browserImage, Exec: exec}).Run(context.Background(), other, nil, io.Discard); err == nil {
		t.Fatal("a service the project did not bring up was targeted")
	}
	bad := spec
	bad.ClaimID = "../claim"
	if err := (BrowserRunner{Driver: d, Image: browserImage, Exec: exec}).Run(context.Background(), bad, nil, io.Discard); err == nil {
		t.Fatal("an invalid claim id was accepted")
	}
}

func TestBrowserRunnerMapsTheRunnersRefusal(t *testing.T) {
	d, _, _ := browserDriver(t)
	exec := func(_ context.Context, args []string, _ []byte, _ io.Writer) error {
		if args[0] == "run" {
			return &dockercli.ExitError{Command: "docker run", Code: exitJobRefused}
		}
		return nil
	}
	err := BrowserRunner{Driver: d, Image: browserImage, Exec: exec}.Run(context.Background(), browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: time.Minute}, nil, io.Discard)
	if !errors.Is(err, browser.ErrJobRefused) {
		t.Fatalf("err %v", err)
	}
}

// A cancelled docker run used to start unbounded cleanup with WithoutCancel.
func TestBrowserCleanupSurvivesCancellationButHasFiniteDeadline(t *testing.T) {
	d, _, _ := browserDriver(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cleaned := false
	run := func(call context.Context, args []string, _ []byte, _ io.Writer) error {
		if args[0] == "run" {
			cancel()
			return context.Canceled
		}
		cleaned = true
		if call.Err() != nil {
			t.Fatal("cleanup inherited round cancellation")
		}
		deadline, ok := call.Deadline()
		if !ok || time.Until(deadline) <= 0 || time.Until(deadline) > 5*time.Second {
			t.Fatal("cleanup has no finite 5-second deadline")
		}
		// A hung daemon is terminated by that context; its timeout cannot replace cancellation.
		return context.DeadlineExceeded
	}
	err := (BrowserRunner{Driver: d, Image: browserImage, Exec: run}).Run(ctx, browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: time.Minute}, nil, io.Discard)
	if !cleaned || !errors.Is(err, context.Canceled) {
		t.Fatalf("cleanup=%v err=%v", cleaned, err)
	}
}

// An image built on the host (the agent37 base builds the runner there) has no
// repo digest: its content-addressed id pins it as firmly, and the cell's own
// flag check takes it. A tag still moves under the cell and stays refused.
func TestCheckBrowserImageTakesALocalImageIDAndRefusesATag(t *testing.T) {
	id := "sha256:" + strings.Repeat("8a", 32)
	if err := CheckBrowserImage(id); err != nil {
		t.Fatalf("a local image id was refused: %v", err)
	}
	if err := CheckBrowserImage("kodus/runtime-browser@" + id); err != nil {
		t.Fatalf("a repo digest was refused: %v", err)
	}
	for _, ref := range []string{"kodus/runtime-browser:dev-amd64", "sha256:abc", "sha256:" + strings.Repeat("A", 64), ""} {
		if CheckBrowserImage(ref) == nil {
			t.Fatalf("%q was taken as pinned", ref)
		}
	}
}
