package injector

import (
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A host that shows a request header back in a body and honours Range would
// hand the VM a secret's value in pieces the mask cannot match. Requests to a
// host with a readable secret go out without Range, and a 206 is refused.
// Synthetic values only (the rig's fixtures).
func TestARangeRequestToASecretsHostGoesOutWhole(t *testing.T) {
	var ranges []string
	r := newSecretRig(t, fullStore(), func(w http.ResponseWriter, req *http.Request) {
		ranges = append(ranges, req.Header.Get("Range")+"|"+req.Header.Get("If-Range"))
		http.ServeContent(w, req, "echo.txt", time.Time{}, strings.NewReader(req.Header.Get("X-Npm-Token")))
	})
	half := len(npmValue) / 2
	var got string
	for _, rng := range []string{"bytes=0-" + strconv.Itoa(half-1), "bytes=" + strconv.Itoa(half) + "-"} {
		status, body := r.do(t, http.MethodGet, "https://"+npmHost+"/echo", http.Header{"X-Npm-Token": {r.npm.Placeholder}, "Range": {rng}})
		r.upstreamSaw(t)
		if status != http.StatusOK {
			t.Fatalf("range %s: status %d, want 200 (the whole body, masked)", rng, status)
		}
		if strings.Contains(body, npmValue[:half]) || strings.Contains(body, npmValue[half:]) {
			t.Fatalf("range %s: the VM read a piece of the value", rng)
		}
		got += body
	}
	if got == npmValue || strings.Contains(got, npmValue) {
		t.Fatal("the pieces the VM read join into the stored value")
	}
	// If-Range goes with it: alone it would turn the next request into a ranged one.
	r.do(t, http.MethodGet, "https://"+npmHost+"/echo", http.Header{"X-Npm-Token": {r.npm.Placeholder}, "Range": {"bytes=0-3"}, "If-Range": {`"etag"`}})
	r.upstreamSaw(t)
	for _, seen := range ranges {
		if seen != "|" {
			t.Fatalf("the host was asked for a range: %q", seen)
		}
	}
}

func TestAPartialAnswerFromASecretsHostIsRefused(t *testing.T) {
	r := newSecretRig(t, fullStore(), func(w http.ResponseWriter, req *http.Request) {
		v := req.Header.Get("X-Npm-Token")
		w.Header().Set("Content-Range", "bytes 0-9/"+strconv.Itoa(len(v)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write([]byte(v[:10])) //nolint:gosec // G705: fake upstream echoes a partial token to verify the injector refuses it
	})
	status, body := r.do(t, http.MethodGet, "https://"+npmHost+"/echo", http.Header{"X-Npm-Token": {r.npm.Placeholder}})
	r.upstreamSaw(t)
	if status != http.StatusBadGateway {
		t.Fatalf("status %d, want 502", status)
	}
	if strings.Contains(body, npmValue[:10]) {
		t.Fatal("the VM read a piece of the value")
	}
}

// A host served with a vault credential is asked for whole bodies too: a
// ranged or resumed download from it used to go out with its Range, earn a
// 206 and end in the 502 that refuses a partial answer.
func TestARangeRequestToACredentialHostGoesOutWhole(t *testing.T) {
	r := newRig(t)
	for _, h := range []http.Header{
		{"Range": {"bytes=0-9"}},
		{"Range": {"bytes=100-"}, "If-Range": {`"etag"`}},
		{"If-Range": {`"etag"`}},
	} {
		req, _ := http.NewRequest(http.MethodGet, "https://"+host+"/ranged", nil)
		for k, vs := range h {
			req.Header[k] = vs
		}
		resp, err := r.vm.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		seen := <-r.seen
		if got := seen.Get("Range") + "|" + seen.Get("If-Range"); got != "|" {
			t.Fatalf("request %v: the host was asked for a range: %q", h, got)
		}
		if seen.Get("Authorization") != secret {
			t.Fatalf("request %v: the host did not get the credential", h)
		}
		if resp.StatusCode != http.StatusOK || len(body) != 4096 {
			t.Fatalf("request %v: status %d with %d bytes, want 200 with the whole 4096", h, resp.StatusCode, len(body))
		}
	}
}

// The refusal of a partial answer stays behind it: a credential host that
// answers 206 unasked is not relayed.
func TestAPartialAnswerFromACredentialHostIsRefused(t *testing.T) {
	r := newRig(t)
	req, _ := http.NewRequest(http.MethodGet, "https://"+host+"/partial-unasked", nil)
	resp, err := r.vm.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	<-r.seen
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("status %d, want 502", resp.StatusCode)
	}
	if strings.Contains(string(body), secret[:10]) {
		t.Fatal("the VM read a piece of the credential")
	}
}
