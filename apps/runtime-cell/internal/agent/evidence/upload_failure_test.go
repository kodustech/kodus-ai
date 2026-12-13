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
func TestAFailedUploadNamesTheErrorChainButNotTheURL(t *testing.T) {
	err := &url.Error{Op: "Post", URL: "https://bucket.example/?X-Amz-Signature=SECRET", Err: &net.OpError{Op: "write", Net: "tcp", Err: os.NewSyscallError("write", syscall.EPIPE)}}
	if got := requestFailureClass(err); got != "broken_pipe" {
		t.Fatalf("class: got %s", got)
	}
	chain := errorChain(err)
	if !strings.Contains(chain, "*url.Error>net.OpError:write>*os.SyscallError>errno:broken_pipe") {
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
	if chain := errorChain(alert); !strings.Contains(chain, "tls.alert:") {
		t.Fatalf("alert chain: %s", chain)
	}
	proxy := &url.Error{Op: "Post", URL: "https://x/", Err: &net.OpError{Op: "proxyconnect", Net: "tcp", Err: errors.New("x")}}
	if got := requestFailureClass(proxy); got != "proxy" {
		t.Fatalf("proxy: got %s", got)
	}
}
