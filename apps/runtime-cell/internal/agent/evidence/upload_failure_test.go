package evidence

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A request that got no answer names its class, never the grant's URL (which carries the signature).
func TestAFailedUploadRequestNamesItsClassAndNotTheURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	url := srv.URL + "/cast?sig=SECRET"
	srv.Close() // nothing listens: connection refused

	err := collector(true).put(context.Background(), &request(url+"", 1<<20, now.Add(time.Minute)).Uploads[0], "text/plain", []byte("x"))
	if err == nil {
		t.Fatal("want an error")
	}
	if !strings.Contains(err.Error(), "request failed (connection_refused;") {
		t.Fatalf("class missing: %v", err)
	}
	if strings.Contains(err.Error(), "SECRET") || strings.Contains(err.Error(), "127.0.0.1") {
		t.Fatalf("the error leaks the URL: %v", err)
	}
}

func TestRequestFailureClassIsFromAClosedSet(t *testing.T) {
	if got := requestFailureClass(context.DeadlineExceeded); got != "timeout" {
		t.Fatalf("got %s", got)
	}
	if got := requestFailureClass(context.Canceled); got != "canceled" {
		t.Fatalf("got %s", got)
	}
	if got := requestFailureClass(strings.NewReader("").UnreadByte()); got != "other" {
		t.Fatalf("got %s", got)
	}
}

// An upload that failed with no known class still says what failed, by type only (QA 2026-12-13: every upload from the
// hosts logged "request failed (other)" and nothing more, so the cause could not be read anywhere).
func TestAFailedUploadNamesItsFactsButNotTheURL(t *testing.T) {
	err := &url.Error{Op: "Post", URL: "https://bucket.example/?X-Amz-Signature=SECRET", Err: &net.OpError{Op: "write", Net: "tcp", Err: os.NewSyscallError("write", syscall.EPIPE)}}
	if got := requestFailureClass(err); got != "broken_pipe" {
		t.Fatalf("class: got %s", got)
	}
	chain := failureFacts(err)
	if chain != "op=write errno=EPIPE" {
		t.Fatalf("chain: %s", chain)
	}
	if strings.Contains(chain, "SECRET") || strings.Contains(chain, "bucket.example") {
		t.Fatalf("the chain leaks the URL: %s", chain)
	}
}

func TestATLSAlertAndAProxyFailureHaveTheirOwnClass(t *testing.T) {
	alert := &url.Error{Op: "Post", URL: "https://x/", Err: tls.AlertError(40)}
	if got := requestFailureClass(alert); got != "tls_alert" {
		t.Fatalf("alert: got %s", got)
	}
	if chain := failureFacts(alert); chain != "tls_alert=40" {
		t.Fatalf("alert chain: %s", chain)
	}
	proxy := &url.Error{Op: "Post", URL: "https://x/", Err: &net.OpError{Op: "proxyconnect", Net: "tcp", Err: errors.New("x")}}
	if got := requestFailureClass(proxy); got != "proxy" {
		t.Fatalf("proxy: got %s", got)
	}
}

// A real TLS peer that answers the ClientHello with a fatal alert: over TCP the error is a *net.OpError ("remote error"),
// never a tls.AlertError, so the class and the facts must read it from there (review on #3037: "other; no_facts").
func TestARealTLSAlertOverTCPIsNamedWithItsCode(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer func() { _ = c.Close() }()
		buf := make([]byte, 4096)
		_, _ = c.Read(buf)
		// Alert record: content type 21, TLS 1.2, length 2, fatal (2), handshake_failure (40).
		_, _ = c.Write([]byte{21, 3, 3, 0, 2, 2, 40})
	}()
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}}}
	resp, err := client.Post("https://"+ln.Addr().String()+"/upload?X-Amz-Signature=SECRET", "text/plain", strings.NewReader("x"))
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err == nil {
		t.Fatal("expected a TLS alert")
	}
	if got := requestFailureClass(err); got != "tls_alert" {
		t.Fatalf("class: got %s", got)
	}
	if got := failureFacts(err); !strings.Contains(got, "tls_alert=40") || strings.Contains(got, "SECRET") {
		t.Fatalf("facts: got %s", got)
	}
}
