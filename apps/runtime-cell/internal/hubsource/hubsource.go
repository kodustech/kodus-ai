// Package hubsource downloads a claim's code from the hub (claim.acquire
// repoSource "hub", feature hubSource): an org whose only forge credential is
// a personal token keeps it in the product, which stores the commit's tarball
// for the hub; the cell reads it over a WebSocket on its mTLS identity and
// never holds a token for it.
package hubsource

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/coder/websocket"
)

// Path is where the hub serves a claim's source (apps/runtime/src/hub/gateway).
const Path = "/cells/source"

// PrimaryRepo names the claim's own repository; another repository of the
// claim is named by its alias.
const PrimaryRepo = "primary"

// frameLimit is the largest binary frame the hub sends (64 KiB).
const frameLimit = 64 << 10

// ErrConfig means the hub URL is not wss://host[:port][/path].
var ErrConfig = errors.New("hubsource: the hub URL must be wss://host[:port]")

// Error is a failed download. Retryable tells a failure another try may
// cure (a dial that got no answer or a 5xx, a close other than 1000 such as
// 1001 on a hub deploy) from one it cannot (a 4xx: the hub refused).
type Error struct {
	msg   string
	retry bool
}

func (e *Error) Error() string { return e.msg }

// Retryable reports whether err is a hub download failure worth one more try.
func Retryable(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.retry
}

// Client opens a claim's source on the hub the cell is enrolled with.
type Client struct {
	base string
	tls  func() *tls.Config
}

// New is a client for the hub at hubURL (the cell's -hub-url: only its host
// is kept), dialing with the cell's client TLS, read again on each dial so a
// renewed certificate is used.
func New(hubURL string, tlsConfig func() *tls.Config) (*Client, error) {
	u, err := url.Parse(hubURL)
	if err != nil || u.Scheme != "wss" || u.Host == "" || u.User != nil || tlsConfig == nil {
		return nil, ErrConfig
	}
	return &Client{base: "wss://" + u.Host + Path, tls: tlsConfig}, nil
}

// Open streams the tarball of repo (PrimaryRepo or an alias) of claimID.
// The body ends with io.EOF when the hub closes normally after the last
// frame; any other close is an error, so a cut download is never extracted
// as a whole one. Closing the body ends the WebSocket.
func (c *Client) Open(ctx context.Context, claimID, repo string) (io.ReadCloser, error) {
	q := url.Values{"claim": {claimID}, "repo": {repo}}
	client := &http.Client{Transport: &http.Transport{Proxy: nil, TLSClientConfig: c.tls().Clone(), ForceAttemptHTTP2: false}}
	ws, resp, err := websocket.Dial(ctx, c.base+"?"+q.Encode(), &websocket.DialOptions{HTTPClient: client, CompressionMode: websocket.CompressionDisabled})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		// Only the status: the hub's URL and the claim stay out of the blocker.
		return nil, &Error{msg: fmt.Sprintf("hubsource: the hub refused the source (%d)", status), retry: status == 0 || status >= 500}
	}
	ws.SetReadLimit(frameLimit)
	return &body{ctx: ctx, ws: ws}, nil
}

// body reads the binary frames of one source download in order. Only a
// normal close (1000) ends it: a hub going away (1001) or any other close
// mid-stream is an error, never a shorter archive.
type body struct {
	ctx context.Context
	ws  *websocket.Conn
	r   io.Reader
}

func (b *body) Read(p []byte) (int, error) {
	for {
		if b.r == nil {
			typ, r, err := b.ws.Reader(b.ctx)
			if err != nil {
				if websocket.CloseStatus(err) == websocket.StatusNormalClosure {
					return 0, io.EOF
				}
				return 0, &Error{msg: fmt.Sprintf("hubsource: download cut (close %d)", websocket.CloseStatus(err)), retry: true}
			}
			if typ != websocket.MessageBinary {
				return 0, errors.New("hubsource: the hub sent a text frame")
			}
			b.r = r
		}
		n, err := b.r.Read(p)
		if errors.Is(err, io.EOF) {
			b.r = nil
			if n > 0 {
				return n, nil
			}
			continue
		}
		return n, err
	}
}

func (b *body) Close() error {
	_ = b.ws.CloseNow()
	return nil
}
