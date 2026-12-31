package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Share tests exercise the one-way state relay and viewer authorization.

func TestShareExpiryRacesViewerAttach(t *testing.T) {
	for i := 0; i < 200; i++ {
		r := newShareRegistry()
		s := &share{id: "test", registry: r, expiresAt: time.Now().Add(time.Minute), viewerClaimed: true}
		r.shares[s.id] = s
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			s.expire()
		}()
		go func() {
			defer wg.Done()
			<-start
			s.attachViewer(nil)
		}()
		close(start)
		wg.Wait()
		s.mu.Lock()
		used, closed := s.used, s.closed
		s.mu.Unlock()
		if used && closed {
			t.Fatal("expiry closed a share after a viewer attached")
		}
		s.end()
	}
}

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

func readyShareViewer(t *testing.T, view *websocket.Conn) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, data, err := view.Read(ctx)
	if err != nil {
		t.Fatalf("read welcome: %s", err)
	}
	var msg struct {
		Type   string `json:"type"`
		Resume string `json:"resume"`
	}
	if json.Unmarshal(data, &msg) != nil || msg.Type != "welcome" || msg.Resume == "" {
		t.Fatalf("invalid welcome: %s", data)
	}
	if err := view.Write(ctx, websocket.MessageText, []byte(`{"v":1,"type":"ready"}`)); err != nil {
		t.Fatal(err)
	}
	return msg.Resume
}

func readShareGeneration(t *testing.T, pub *websocket.Conn) uint64 {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, data, err := pub.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var msg struct {
		Type       string `json:"type"`
		Generation uint64 `json:"generation"`
	}
	if json.Unmarshal(data, &msg) != nil || msg.Type != "viewer-ready" || msg.Generation == 0 {
		t.Fatalf("invalid viewer-ready: %s", data)
	}
	return msg.Generation
}

func sendShareSnapshot(t *testing.T, pub, view *websocket.Conn, gen uint64) {
	t.Helper()
	payload := []byte(`{"ui":null,"terminals":{}}`)
	messages := []map[string]interface{}{
		{"v": 1, "type": "snapshot-begin", "generation": gen, "seq": 0, "chunks": 1, "bytes": len(payload)},
		{"v": 1, "type": "snapshot-chunk", "generation": gen, "index": 0, "data": base64.StdEncoding.EncodeToString(payload)},
		{"v": 1, "type": "snapshot-end", "generation": gen, "seq": 0},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, msg := range messages {
		data, _ := json.Marshal(msg)
		if err := pub.Write(ctx, websocket.MessageText, data); err != nil {
			t.Fatal(err)
		}
		if _, got, err := view.Read(ctx); err != nil || string(got) != string(data) {
			t.Fatalf("snapshot relay: got %s, err %v", got, err)
		}
	}
}

func TestShareStateRelayAndResume(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)

	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	view := dialShare(t, ts, "/share/watch?code="+code)

	resume := readyShareViewer(t, view)
	gen := readShareGeneration(t, pub)
	sendShareSnapshot(t, pub, view, gen)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	payload, _ := json.Marshal(map[string]interface{}{"v": 1, "type": "delta", "generation": gen, "seq": 1, "changes": []interface{}{map[string]string{"kind": "terminal-remove", "id": "one"}}})
	if err := pub.Write(ctx, websocket.MessageText, payload); err != nil {
		t.Fatalf("write delta: %s", err)
	}
	_, got, err := view.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read delta: %s", err)
	}
	if string(got) != string(payload) {
		t.Fatalf("viewer received %q, want %q", got, payload)
	}
	_ = view.CloseNow()
	// Wait for the server to detach before testing the resume handshake.
	deadline := time.Now().Add(5 * time.Second)
	var resumed *websocket.Conn
	for time.Now().Before(deadline) {
		url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/share/watch?resume=" + resume
		resumed, _, err = websocket.Dial(ctx, url, nil)
		if err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("resume: %s", err)
	}
	defer resumed.CloseNow()
	if got := readyShareViewer(t, resumed); got != resume {
		t.Fatal("resume credential changed")
	}
	if next := readShareGeneration(t, pub); next <= gen {
		t.Fatalf("generation %d after %d", next, gen)
	}
}

// TestShareSignalingViewerFirst: the viewer may open the link before the
// publisher's signaling socket connects. The publisher must still receive
// the viewer-joined notice, and signaling must relay in both directions.
func TestShareViewerFirst(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)

	view := dialShare(t, ts, "/share/watch?code="+code)
	readyShareViewer(t, view)
	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	readShareGeneration(t, pub)
}

func TestShareViewerCannotSendInput(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)
	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	view := dialShare(t, ts, "/share/watch?code="+code)
	readyShareViewer(t, view)
	readShareGeneration(t, pub)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := view.Write(ctx, websocket.MessageText, []byte(`{"v":1,"type":"input","data":"id"}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := view.Read(ctx); err == nil {
		t.Fatal("viewer sending an application message must be disconnected")
	}
}

func TestShareInvalidSequenceClosesBothSides(t *testing.T) {
	ts, _ := newShareTestServer(t, nil)
	id, code := createShareForTest(t, ts)
	pub := dialShare(t, ts, "/share/publish?id="+id+"&token="+testToken)
	view := dialShare(t, ts, "/share/watch?code="+code)
	readyShareViewer(t, view)
	gen := readShareGeneration(t, pub)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	data, _ := json.Marshal(map[string]interface{}{
		"v": 1, "type": "delta", "generation": gen, "seq": 1,
		"changes": []interface{}{map[string]string{"kind": "terminal-remove", "id": "one"}},
	})
	if err := pub.Write(ctx, websocket.MessageText, data); err != nil {
		t.Fatal(err)
	}
	if _, _, err := view.Read(ctx); err == nil {
		t.Fatal("invalid delta must not reach viewer")
	}
	if _, _, err := pub.Read(ctx); err == nil {
		t.Fatal("invalid sequence must terminate the share")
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
	readyShareViewer(t, view)
	gen := readShareGeneration(t, pub)
	sendShareSnapshot(t, pub, view, gen)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	time.Sleep(350 * time.Millisecond)

	offer, _ := json.Marshal(map[string]interface{}{"v": 1, "type": "delta", "generation": gen, "seq": 1, "changes": []interface{}{map[string]string{"kind": "terminal-remove", "id": "one"}}})
	if err := pub.Write(ctx, websocket.MessageText, offer); err != nil {
		t.Fatalf("write offer after ttl: %s", err)
	}
	_, got, err := view.Read(ctx)
	if err != nil {
		t.Fatalf("viewer read after ttl: %s", err)
	}
	if string(got) != string(offer) {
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
	readyShareViewer(t, view)
	readShareGeneration(t, pub)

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
