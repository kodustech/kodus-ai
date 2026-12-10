package hubsource

import (
	"bytes"
	"context"
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/coder/websocket"
)

// hub serves /cells/source like the hub: it records each request and runs
// serve on the accepted WebSocket.
type hub struct {
	mu   sync.Mutex
	reqs []*http.Request
}

func (h *hub) requests() []*http.Request {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.reqs
}

func start(t *testing.T, status int, serve func(context.Context, *websocket.Conn)) (*Client, *hub) {
	t.Helper()
	h := &hub{}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		h.reqs = append(h.reqs, r)
		h.mu.Unlock()
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		serve(r.Context(), ws)
	}))
	t.Cleanup(srv.Close)
	tlsConfig := srv.Client().Transport.(*http.Transport).TLSClientConfig
	c, err := New("wss"+strings.TrimPrefix(srv.URL, "https")+"/v1/cell", func() *tls.Config { return tlsConfig })
	if err != nil {
		t.Fatal(err)
	}
	return c, h
}

func frames(data []byte, size int, end websocket.StatusCode) func(context.Context, *websocket.Conn) {
	return func(ctx context.Context, ws *websocket.Conn) {
		for len(data) > 0 {
			n := min(size, len(data))
			if err := ws.Write(ctx, websocket.MessageBinary, data[:n]); err != nil {
				return
			}
			data = data[n:]
		}
		_ = ws.Close(end, "")
	}
}

// The tarball arrives whole, from /cells/source with the claim and the
// repository in the query, and no credential is sent but the TLS identity.
func TestOpenReadsEveryFrameUntilANormalClose(t *testing.T) {
	want := bytes.Repeat([]byte("0123456789abcdef"), 10_000) // 160 KB, three 64 KiB frames
	c, h := start(t, 0, frames(want, frameLimit, websocket.StatusNormalClosure))
	body, err := c.Open(context.Background(), "claim-1", "billing")
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(body)
	_ = body.Close()
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("read %d bytes, err %v; want %d", len(got), err, len(want))
	}
	r := h.requests()[0]
	if r.URL.Path != Path || r.URL.Query().Get("claim") != "claim-1" || r.URL.Query().Get("repo") != "billing" {
		t.Fatalf("request %s", r.URL)
	}
	if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
		t.Fatal("a credential was sent to the hub")
	}
}

// A hub that refuses the upgrade is an error naming its status only.
func TestOpenRefusedNamesTheStatus(t *testing.T) {
	c, _ := start(t, http.StatusForbidden, nil)
	_, err := c.Open(context.Background(), "claim-1", "primary")
	if err == nil || !strings.Contains(err.Error(), "(403)") || strings.Contains(err.Error(), "claim-1") {
		t.Fatalf("err %v", err)
	}
}

// A hub that goes away mid-download is an error, never a shorter archive
// read to its end.
func TestADownloadCutByTheHubIsAnError(t *testing.T) {
	c, _ := start(t, 0, frames([]byte("partial"), frameLimit, websocket.StatusGoingAway))
	body, err := c.Open(context.Background(), "claim-1", "primary")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = body.Close() }()
	if _, err := io.ReadAll(body); err == nil {
		t.Fatal("a download cut with 1001 read as complete")
	}
}

// A frame past 64 KiB ends the download.
func TestAFrameLargerThanTheLimitIsRefused(t *testing.T) {
	c, _ := start(t, 0, frames(make([]byte, frameLimit+1), frameLimit+1, websocket.StatusNormalClosure))
	body, err := c.Open(context.Background(), "claim-1", "primary")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = body.Close() }()
	if _, err := io.ReadAll(body); err == nil {
		t.Fatal("a frame past the limit was read")
	}
}

func TestNewRefusesAHubThatIsNotWSS(t *testing.T) {
	for _, u := range []string{"ws://hub/v1/cell", "https://hub", "wss://", "wss://u:p@hub"} {
		if _, err := New(u, func() *tls.Config { return &tls.Config{MinVersion: tls.VersionTLS13} }); err == nil {
			t.Fatalf("accepted %q", u)
		}
	}
}

// A refusal (4xx) is final; a hub that answers 5xx, a dial that reaches
// nothing and a download the hub cut (1001 on a deploy) are worth one more
// try. Before, every failure was the same untyped error and no download was
// tried again.
func TestRetryableTellsATransientFailureFromARefusal(t *testing.T) {
	c, _ := start(t, http.StatusForbidden, nil)
	if _, err := c.Open(context.Background(), "claim-1", "primary"); err == nil || Retryable(err) {
		t.Fatalf("a 403 is retryable: %v", err)
	}
	c, _ = start(t, http.StatusServiceUnavailable, nil)
	if _, err := c.Open(context.Background(), "claim-1", "primary"); err == nil || !Retryable(err) {
		t.Fatalf("a 503 is not retryable: %v", err)
	}
	gone, err := New("wss://127.0.0.1:1/v1/cell", func() *tls.Config { return &tls.Config{MinVersion: tls.VersionTLS13} })
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gone.Open(context.Background(), "claim-1", "primary"); err == nil || !Retryable(err) {
		t.Fatalf("a failed dial is not retryable: %v", err)
	}
	c, _ = start(t, 0, frames([]byte("partial"), frameLimit, websocket.StatusGoingAway))
	body, err := c.Open(context.Background(), "claim-1", "primary")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = body.Close() }()
	if _, err := io.ReadAll(body); err == nil || !Retryable(err) {
		t.Fatalf("a download cut with 1001 is not retryable: %v", err)
	}
}

// A text frame is the hub breaking the protocol, not a blip: no retry.
func TestATextFrameIsNotRetryable(t *testing.T) {
	c, _ := start(t, 0, func(ctx context.Context, ws *websocket.Conn) {
		_ = ws.Write(ctx, websocket.MessageText, []byte("nope"))
		_ = ws.Close(websocket.StatusNormalClosure, "")
	})
	body, err := c.Open(context.Background(), "claim-1", "primary")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = body.Close() }()
	if _, err := io.ReadAll(body); err == nil || Retryable(err) {
		t.Fatalf("a text frame: %v", err)
	}
}
