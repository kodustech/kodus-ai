package evidence

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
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
	if !strings.Contains(err.Error(), "request failed (connection_refused)") {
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
