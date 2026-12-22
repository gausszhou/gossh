package api

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/gausszhou/gossh/internal/terminal"
)

// TestWebSocketCompressionNegotiation verifies the RFC 7692 option: with
// WSCompress enabled the server accepts permessage-deflate, and with it
// disabled the extension header is absent even when the client offers it.
func TestWebSocketCompressionNegotiation(t *testing.T) {
	cases := []struct {
		name     string
		compress bool
		wantExt  bool
	}{
		{name: "enabled", compress: true, wantExt: true},
		{name: "disabled", compress: false, wantExt: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ts, _, _ := newTestServer(t, func(o *Options) {
				o.WSCompress = tc.compress
			})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws?token=" + testToken
			conn, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
				Subprotocols:    terminal.Protocols,
				CompressionMode: websocket.CompressionContextTakeover,
			})
			if err != nil {
				t.Fatalf("dial: %s", err)
			}
			defer conn.CloseNow()

			ext := resp.Header.Get("Sec-WebSocket-Extensions")
			got := strings.Contains(ext, "permessage-deflate")
			if got != tc.wantExt {
				t.Fatalf("Sec-WebSocket-Extensions = %q, want permessage-deflate=%v", ext, tc.wantExt)
			}
		})
	}
}

// TestWebSocketCompressionCarriesTerminalTraffic exercises a negotiated
// connection end to end: attach handshake, input uplink and output downlink
// all work with permessage-deflate active (compression is transparent above
// the route-frame layer).
func TestWebSocketCompressionCarriesTerminalTraffic(t *testing.T) {
	ts, _, sink := newTestServer(t, func(o *Options) {
		o.WSCompress = true
	})
	id := createSession(t, ts, `{"host_id":"h1"}`)["id"].(string)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws?token=" + testToken
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		Subprotocols:    terminal.Protocols,
		CompressionMode: websocket.CompressionContextTakeover,
	})
	if err != nil {
		t.Fatalf("dial: %s", err)
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4 << 20)

	attachAndWait(t, conn, id)
	sendRouted(t, conn, id, terminal.Input, []byte("compressed-input"))
	term := sink.byIndex(0)
	waitFor(t, func() bool { return strings.Contains(term.writtenText(), "compressed-input") }, "input over compressed transport")

	if err := term.PipeWrite([]byte("compressed-output")); err != nil {
		t.Fatalf("feed output: %s", err)
	}
	f := readRoutedUntil(t, conn, func(f terminal.RoutedFrame) bool {
		return f.SessionID == id && f.Type == terminal.Output &&
			strings.Contains(string(f.Payload), "compressed-output")
	}, "output over compressed transport")
	if !strings.Contains(string(f.Payload), "compressed-output") {
		t.Fatalf("output payload = %q", f.Payload)
	}
}
