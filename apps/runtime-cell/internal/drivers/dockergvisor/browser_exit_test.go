package dockergvisor

import (
	"context"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/browser"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/dockercli"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// The runner's exit status says why a round ended: 2 the steps were refused, 20 and up the page broke the network policy
// (one status per category), 3 its own deadline, 125 to 127 docker could not start it, anything else it died.
// A docker client killed because the round's session ended is the deadline, not a runner that died.
func TestBrowserRunnerKilledWithItsContextIsTheDeadline(t *testing.T) {
	d, _, _ := browserDriver(t)
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	exec := func(_ context.Context, args []string, _ []byte, _ io.Writer) error {
		if args[0] == "run" {
			return &dockercli.ExitError{Command: "docker run", Code: -1}
		}
		return nil
	}
	err := BrowserRunner{Driver: d, Image: browserImage, Exec: exec}.Run(ctx, browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: time.Minute}, nil, io.Discard)
	var runner *browser.RunnerError
	if !errors.Is(err, context.DeadlineExceeded) || errors.As(err, &runner) {
		t.Fatalf("err %v", err)
	}
}

func TestBrowserRunnerMapsItsExitStatusToTheReasonTheRoundEnded(t *testing.T) {
	for _, tc := range []struct {
		code int
		kind browser.RunnerKind
		cat  protocol.StepResultBodyBrowserRefusal
		jobR bool
	}{
		{code: 2, jobR: true},
		{code: 20, jobR: true, cat: protocol.StepResultBodyBrowserRefusalForeignHost},
		{code: 21, jobR: true, cat: protocol.StepResultBodyBrowserRefusalServiceHttps},
		{code: 29, jobR: true, cat: protocol.StepResultBodyBrowserRefusalLoginRedirect},
		{code: 30, jobR: true, cat: protocol.StepResultBodyBrowserRefusalNetworkOther},
		{code: 3, kind: browser.RunnerDeadline},
		{code: 1, kind: browser.RunnerCrashed},
		{code: 137, kind: browser.RunnerCrashed},
		{code: 125, kind: browser.RunnerUnavailable},
		{code: 127, kind: browser.RunnerUnavailable},
	} {
		d, _, _ := browserDriver(t)
		exec := func(_ context.Context, args []string, _ []byte, _ io.Writer) error {
			if args[0] == "run" {
				return &dockercli.ExitError{Command: "docker run", Code: tc.code, Stderr: "PRIVATE_STDERR"}
			}
			return nil
		}
		err := BrowserRunner{Driver: d, Image: browserImage, Exec: exec}.Run(context.Background(), browser.RunSpec{ClaimID: "claim-1", Workload: "kodus-claim-1-workload", Service: "app", Port: 3000, Deadline: time.Minute}, nil, io.Discard)
		if got := errors.Is(err, browser.ErrJobRefused); got != tc.jobR {
			t.Fatalf("exit %d: ErrJobRefused=%v, want %v (%v)", tc.code, got, tc.jobR, err)
		}
		var network *browser.NetworkRefusedError
		if errors.As(err, &network) != (tc.cat != "") || (tc.cat != "" && network.Category != tc.cat) {
			t.Fatalf("exit %d: network refusal %v, want %q", tc.code, network, tc.cat)
		}
		var runner *browser.RunnerError
		if errors.As(err, &runner) != (tc.kind != "") || (tc.kind != "" && runner.Kind != tc.kind) {
			t.Fatalf("exit %d: runner error %v, want %q", tc.code, runner, tc.kind)
		}
	}
}
