package browser

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// The runner aborts a subresource of the app that failed, timed out or was still pending at the fence (a Firebase
// listener's long-poll), and counts it by outcome and resource type. The cell reads only those closed counts: an unknown
// outcome or type, a negative or huge count is dropped, and nothing of a URL can pass.
func TestCaptureReadsTheSubresourceSummaryAsClosedCounts(t *testing.T) {
	rr := map[string]any{
		"t0Epoch": t0.UnixMilli(),
		"steps": []map[string]any{
			{"index": 0, "kind": "goto", "ok": true, "startMs": 50, "endMs": 300},
			{"index": 1, "kind": "waitFor", "ok": false, "startMs": 300, "endMs": 30_000, "error": "timeout"},
			{"index": 2, "kind": "screenshot", "ok": false, "startMs": 30_000, "endMs": 30_000, "error": "skipped"},
			{"index": 3, "kind": "expectText", "ok": false, "startMs": 30_000, "endMs": 30_000, "error": "skipped"},
		},
		"console": []map[string]any{},
		"network": []map[string]any{}, "networkComplete": true, "networkTruncated": false,
		"failure": "runner failed: fixture",
		"subresources": map[string]any{
			"timed_out":        map[string]any{"fetch": 3, "eventsource": 1, "http://PRIVATE/": 9},
			"failed":           map[string]any{"xhr": -1, "script": 2, "image": 1e9},
			"pending_at_fence": map[string]any{"xhr": 1},
			"PRIVATE_outcome":  map[string]any{"xhr": 1},
		},
	}
	body, _ := json.Marshal(rr)
	r := &fakeRunner{stream: tarOf(t, entry{"result.json", body})}
	out, err := newCapture(r, nil).Run(context.Background(), Request{Probe: ordersProbe(), Spec: RunSpec{ClaimID: "claim-1", Workload: "m-1", Service: "app", Port: 3000}, T0: t0})
	if err != nil {
		t.Fatal(err)
	}
	want := Subresources{"timed_out": {"fetch": 3, "eventsource": 1}, "failed": {"script": 2}, "pending_at_fence": {"xhr": 1}}
	if !reflect.DeepEqual(out.Subresources, want) {
		t.Fatalf("subresources %v want %v", out.Subresources, want)
	}
	attrs := out.Subresources.LogAttrs()
	if n := len(attrs); n < 2 || attrs[n-2] != "total" || attrs[n-1] != int64(7) {
		t.Fatalf("attrs %v", attrs)
	}
	if b, _ := json.Marshal(attrs); strings.Contains(string(b), "PRIVATE") {
		t.Fatal("a key outside the closed lists reached the log")
	}
}

// An old runner sends no summary: nothing is counted, and the log line still says the round had none.
func TestNoSubresourceSummaryLogsAZeroTotal(t *testing.T) {
	var s Subresources
	if got := s.LogAttrs(); !reflect.DeepEqual(got, []any{"total", int64(0)}) {
		t.Fatalf("attrs %v", got)
	}
}
