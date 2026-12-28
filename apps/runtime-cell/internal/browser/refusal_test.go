package browser

import (
	"context"
	"errors"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// The runner (network-guard.mjs) and the cell name a network denial by the same position in one list: a category added on
// one side only would be read as another reason.
func TestNetworkDenialCategoriesAreTheRunnersInTheSameOrder(t *testing.T) {
	src, err := os.ReadFile("../../browser-runner/network-guard.mjs")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`NETWORK_DENIAL_CATEGORIES=\[([^\]]+)\]`).FindSubmatch(src)
	if m == nil {
		t.Fatal("the runner names no denial categories")
	}
	var runner []string
	for _, w := range strings.Split(string(m[1]), ",") {
		runner = append(runner, strings.Trim(strings.TrimSpace(w), "'"))
	}
	if len(runner) != len(networkDenials) {
		t.Fatalf("runner %v, cell %v", runner, networkDenials)
	}
	for i, c := range networkDenials {
		if string(c) != runner[i] {
			t.Fatalf("position %d: runner %s, cell %s", i, runner[i], c)
		}
		got, ok := NetworkDenialFromExit(NetworkDenialExitBase + i)
		if !ok || got != c {
			t.Fatalf("exit %d: %v %v", NetworkDenialExitBase+i, got, ok)
		}
	}
	if _, ok := NetworkDenialFromExit(NetworkDenialExitBase - 1); ok {
		t.Fatal("exit 19 is not a denial")
	}
	if _, ok := NetworkDenialFromExit(NetworkDenialExitBase + len(networkDenials)); ok {
		t.Fatal("an exit past the list is not a denial")
	}
}

// A denial reaches the cell as itself, not as a refusal of the steps: the cell says which category the page broke.
func TestCaptureKeepsTheRunnersNetworkDenial(t *testing.T) {
	denial := &NetworkRefusedError{Category: protocol.StepResultBodyBrowserRefusalForeignHost}
	_, err := newCapture(&fakeRunner{err: denial}, nil).Run(context.Background(), Request{Probe: ordersProbe(), Spec: RunSpec{Port: 3000}, T0: t0})
	var got *NetworkRefusedError
	if !errors.As(err, &got) || got.Category != protocol.StepResultBodyBrowserRefusalForeignHost {
		t.Fatalf("err %v", err)
	}
	if !errors.Is(err, ErrJobRefused) {
		t.Fatal("a denial is still a refusal of the job for the explorer")
	}
	if strings.Contains(err.Error(), "http") {
		t.Fatalf("the error names a URL: %v", err)
	}
}
