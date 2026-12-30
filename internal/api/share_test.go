package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Tests for screen sharing: the server only relays WebRTC signaling. The
// publisher creates a share with the access token, the viewer joins with a
// one-time code, and the server forwards SDP/ICE between them without
// looking at the payload.

func newShareTestServer(t *testing.T, modify func(*Options)) (*httptest.Server, *Server) {
	t.Helper()
	ts, _, _, srv := newTestServerWithServer(t, modify)
	return ts, srv
}

// createShareForTest creates a share through the REST API and returns its id
// and code.
func createShareForTest(t *testing.T, ts *httptest.Server) (id, code string) {
	t.Helper()
	resp := doReq(t, ts, http.MethodPost, "/api/shares", "")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create share status = %d, want 201", resp.StatusCode)
	}
	var body struct {
		ID   string `json:"id"`
		Code string `json:"code"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode share: %s", err)
	}
	if body.ID == "" || body.Code == "" {
		t.Fatalf("share response missing id/code: %+v", body)
	}
	return body.ID, body.Code
}

func dialShare(t *testing.T, ts *httptest.Server, path string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + path
	conn, _, err := websocket.Dial(context.Background(), wsURL, nil)
	if err != nil {
		t.Fatalf("dial %s: %s", path, err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}

// TestShareSignalingRelaysBetweenPublisherAndViewer is the happy path: the
// publisher's offer reaches the viewer and the viewer's answer comes back,
// byte for byte, with the viewer-joined notice in between.
func TestShareSignalingRelaysBetweenPublisherAndViewer(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)

	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	view := dialShare(t, ts, "/share/watch?code="+code)

	// The publisher is told the viewer joined, which is what triggers the
	// offer. The notice is a text control message, not relayed payload.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	typ, data, err := pub.Read(ctx)
	if err != nil {
		t.Fatalf("read viewer-joined: %s", err)
	}
	if typ != websocket.MessageText || !strings.Contains(string(data), "viewer-joined") {
		t.Fatalf("viewer-joined notice = %q (%v), want a text message", data, typ)
	}

	offer := `{"sdp":{"type":"offer","sdp":"v=0 fake offer"}}`
	if err := pub.Write(ctx, websocket.MessageText, []byte(offer)); err != nil {
		t.Fatalf("write offer: %s", err)
	}
	_, got, err := view.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read offer: %s", err)
	}
	if string(got) != offer {
		t.Fatalf("viewer received %q, want %q", got, offer)
	}

	answer := `{"sdp":{"type":"answer","sdp":"v=0 fake answer"}}`
	if err := view.Write(ctx, websocket.MessageText, []byte(answer)); err != nil {
		t.Fatalf("write answer: %s", err)
	}
	_, got, err = pub.Read(ctx)
	if err != nil {
		t.Fatalf("publisher read answer: %s", err)
	}
	if string(got) != answer {
		t.Fatalf("publisher received %q, want %q", got, answer)
	}
}

// TestShareSignalingViewerFirst: the viewer may open the link before the
// publisher's signaling socket connects. The publisher must still receive
// the viewer-joined notice, and signaling must relay in both directions.
func TestShareSignalingViewerFirst(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)

	view := dialShare(t, ts, "/share/watch?code="+code)
	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	typ, data, err := pub.Read(ctx)
	if err != nil {
		t.Fatalf("read viewer-joined: %s", err)
	}
	if typ != websocket.MessageText || !strings.Contains(string(data), "viewer-joined") {
		t.Fatalf("viewer-joined notice = %q (%v), want a text message", data, typ)
	}

	offer := `{"sdp":{"type":"offer","sdp":"v=0 viewer-first"}}`
	if err := pub.Write(ctx, websocket.MessageText, []byte(offer)); err != nil {
		t.Fatalf("write offer: %s", err)
	}
	_, got, err := view.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read offer: %s", err)
	}
	if string(got) != offer {
		t.Fatalf("viewer received %q, want %q", got, offer)
	}
}

// TestShareSurvivesTTLAfterViewerJoins: the TTL only applies while waiting
// for a viewer; once both sides are attached the share stays alive.
func TestShareSurvivesTTLAfterViewerJoins(t *testing.T) {
	ts, srv := newShareTestServer(t, func(o *Options) {})
	srv.shareTTL = 200 * time.Millisecond

	id, code := createShareForTest(t, ts)
	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	view := dialShare(t, ts, "/share/watch?code="+code)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := pub.Read(ctx); err != nil {
		t.Fatalf("read viewer-joined: %s", err)
	}
	time.Sleep(350 * time.Millisecond)

	offer := `{"sdp":{"type":"offer","sdp":"v=0 after ttl"}}`
	if err := pub.Write(ctx, websocket.MessageText, []byte(offer)); err != nil {
		t.Fatalf("write offer after ttl: %s", err)
	}
	_, got, err := view.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read after ttl: %s", err)
	}
	if string(got) != offer {
		t.Fatalf("viewer received %q, want %q", got, offer)
	}
}

// TestShareClaimViewerIsAtomic: concurrent attempts to redeem the same
// one-time code leave exactly one winner, so two viewers cannot both get a
// signaling socket.
func TestShareClaimViewerIsAtomic(t *testing.T) {
	ts, srv := newShareTestServer(t, nil)
	_, code := createShareForTest(t, ts)

	const attempts = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make(chan *share, attempts)
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			results <- srv.shares.claimViewer(code)
		}()
	}
	close(start)
	wg.Wait()
	close(results)

	claimed := 0
	for s := range results {
		if s != nil {
			claimed++
			s.releaseViewerClaim()
		}
	}
	if claimed != 1 {
		t.Fatalf("concurrent claims = %d, want exactly 1", claimed)
	}
}

// TestShareSignalingHonorsWSOrigin: the --ws-origin regex also gates share
// signaling, and a rejected watch handshake must not consume the code.
func TestShareSignalingHonorsWSOrigin(t *testing.T) {
	ts, _ := newShareTestServer(t, func(o *Options) {
		o.WSOrigin = `^http://allowed\.test$`
	})
	id, code := createShareForTest(t, ts)
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	// A rejected Origin gets 403 before the WebSocket handshake, and the
	// claimed viewer slot is released so the code remains usable.
	_, resp, err := websocket.Dial(context.Background(), wsBase+"/share/watch?code="+code, &websocket.DialOptions{
		Host:       "allowed.test",
		HTTPHeader: http.Header{"Origin": []string{"http://evil.test"}},
	})
	if err == nil {
		t.Fatal("watch with a disallowed Origin must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusForbidden {
		t.Fatalf("watch status = %d, want 403", resp.StatusCode)
	}

	_, resp, err = websocket.Dial(context.Background(), wsBase+"/share/publish?id="+id+"&token="+testToken, &websocket.DialOptions{
		Host:       "allowed.test",
		HTTPHeader: http.Header{"Origin": []string{"http://evil.test"}},
	})
	if err == nil {
		t.Fatal("publish with a disallowed Origin must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusForbidden {
		t.Fatalf("publish status = %d, want 403", resp.StatusCode)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, resp, err := websocket.Dial(ctx, wsBase+"/share/watch?code="+code, &websocket.DialOptions{
		Host:       "allowed.test",
		HTTPHeader: http.Header{"Origin": []string{"http://allowed.test"}},
	})
	if err != nil {
		if resp != nil {
			t.Fatalf("allowed watch failed with status %d: %s", resp.StatusCode, err)
		}
		t.Fatalf("allowed watch failed: %s", err)
	}
	defer conn.CloseNow()
}

// TestShareCodeIsOneTime: a second viewer cannot reuse the code.
func TestShareCodeIsOneTime(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)

	dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	dialShare(t, ts, "/share/watch?code="+code)

	// Second watch with the same code must be rejected at the handshake.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/share/watch?code=" + code
	_, resp, err := websocket.Dial(context.Background(), wsURL, nil)
	if err == nil {
		t.Fatal("second viewer with a spent code must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
}

// TestShareRequiresTokenToPublish: without the access token the publisher
// cannot open the signaling socket.
func TestShareRequiresTokenToPublish(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, _ := createShareForTest(t, ts)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/share/publish?id=" + id
	_, resp, err := websocket.Dial(context.Background(), wsURL, nil)
	if err == nil {
		t.Fatal("publisher without a token must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
}

// TestShareExpiresWhileWaiting: a share nobody joins is gone after its TTL.
func TestShareExpiresWhileWaiting(t *testing.T) {
	ts, srv := newShareTestServer(t, func(o *Options) {})
	srv.shareTTL = 50 * time.Millisecond

	id, code := createShareForTest(t, ts)
	time.Sleep(120 * time.Millisecond)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/share/watch?code=" + code
	_, resp, err := websocket.Dial(context.Background(), wsURL, nil)
	if err == nil {
		t.Fatal("an expired share code must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}

	// The publisher's own signaling is gone too.
	wsURL = "ws" + strings.TrimPrefix(ts.URL, "http") + "/share/publish?id=" + id + "&token=" + testToken
	_, resp, err = websocket.Dial(context.Background(), wsURL, nil)
	if err == nil {
		t.Fatal("publishing to an expired share must be rejected")
	}
	if resp != nil && resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
}

// TestDeleteShareEndsSignaling: DELETE /api/shares/{id} closes both sockets.
func TestDeleteShareEndsSignaling(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)

	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	view := dialShare(t, ts, "/share/watch?code="+code)

	// Wait until the viewer has joined so both sockets are live.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := pub.Read(ctx); err != nil {
		t.Fatalf("read viewer-joined: %s", err)
	}

	resp := doReq(t, ts, http.MethodDelete, "/api/shares/"+id, "")
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete share status = %d, want 204", resp.StatusCode)
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelRead()
	if _, _, err := view.Read(readCtx); err == nil {
		t.Fatal("viewer socket must be closed when the share ends")
	}
}

// TestShareViewerPageIsPublic: the viewer page needs no access token.
func TestShareViewerPageIsPublic(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	resp, err := http.Get(ts.URL + "/share")
	if err != nil {
		t.Fatalf("get /share: %s", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /share status = %d, want 200", resp.StatusCode)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if rp := resp.Header.Get("Referrer-Policy"); rp != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", rp)
	}
}
