package injector

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/url"

	"github.com/coder/websocket"
)

// HubRelayPath is where the hub relays a cell's stream to OpenBao
// (apps/runtime/src/hub/gateway/vault-relay.ts).
const HubRelayPath = "/cells/vault"

// HubRelayDialer dials OpenBao through the hub instead of directly: each
// connection is one WebSocket on the hub's HubRelayPath, opened with the
// cell's mTLS identity (tlsConfig), that the hub pipes to the one OpenBao
// address it is configured with. The address the caller asks for is not sent:
// a cell cannot choose the destination. The TLS to OpenBao (its certificate
// check, the client certificate) still runs inside, end to end, so the hub
// handles only ciphertext.
func HubRelayDialer(hub string, tlsConfig *tls.Config) (func(ctx context.Context, network, addr string) (net.Conn, error), error) {
	u, err := url.Parse(hub)
	if err != nil || u.Scheme != "wss" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return nil, ErrVaultConfig
	}
	target := "wss://" + u.Host + HubRelayPath
	client := &http.Client{Transport: &http.Transport{Proxy: nil, TLSClientConfig: tlsConfig.Clone(), ForceAttemptHTTP2: false}}
	return func(ctx context.Context, _, _ string) (net.Conn, error) {
		ws, resp, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPClient: client, CompressionMode: websocket.CompressionDisabled})
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			status := 0
			if resp != nil {
				status = resp.StatusCode
			}
			// The error text may name the hub's URL only; never a token (none is sent here).
			return nil, fmt.Errorf("%w: hub relay refused (%d)", ErrVaultUnavailable, status)
		}
		ws.SetReadLimit(64 << 10)
		// The connection outlives the dial's context: http.Transport keeps it.
		return websocket.NetConn(context.WithoutCancel(ctx), ws, websocket.MessageBinary), nil
	}, nil
}
