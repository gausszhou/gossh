package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// listSessions fetches GET /api/sessions with the test token.
func listSessions(t *testing.T, ts *httptest.Server) (int, sessionListResponse) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/sessions", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("list sessions: %s", err)
	}
	defer resp.Body.Close()

	var out sessionListResponse
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func TestListSessionsReturnsEveryAliveSession(t *testing.T) {
	ts, _, sink := newAgentTestServer(t, true, true)

	first := createAgentSession(t, ts, sink, "one")
	second := createAgentSession(t, ts, sink, "two")

	status, payload := listSessions(t, ts)
	if status != http.StatusOK {
		t.Fatalf("status %d, want 200", status)
	}
	if len(payload.Sessions) != 2 {
		t.Fatalf("got %d sessions, want 2: %v", len(payload.Sessions), payload.Sessions)
	}

	seen := map[string]bool{}
	for _, s := range payload.Sessions {
		seen[s.ID] = true
	}
	if !seen[first] || !seen[second] {
		t.Errorf("listed %v, want both %s and %s", payload.Sessions, first, second)
	}

	// The list is sorted by (created_at, id) so scripts get stable output.
	for i := 1; i < len(payload.Sessions); i++ {
		prev, cur := payload.Sessions[i-1], payload.Sessions[i]
		if prev.CreatedAt > cur.CreatedAt {
			t.Errorf("sessions are not ordered by created_at: %s before %s", prev.CreatedAt, cur.CreatedAt)
		}
		if prev.CreatedAt == cur.CreatedAt && prev.ID > cur.ID {
			t.Errorf("ties are not broken by id: %s before %s", prev.ID, cur.ID)
		}
	}
}

func TestListSessionsEmptyIsAnEmptyArray(t *testing.T) {
	ts, _, _ := newAgentTestServer(t, true, true)

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/sessions", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("list sessions: %s", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d, want 200", resp.StatusCode)
	}
	// Decoding the field raw proves the wire form is [] and not null.
	var raw map[string]json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		t.Fatalf("decode: %s", err)
	}
	if got := string(raw["sessions"]); got != "[]" {
		t.Errorf(`sessions = %s, want "[]" (an empty listing must not be null)`, got)
	}
}

func TestSessionLockEndpoint(t *testing.T) {
	ts, _, _ := newTestServer(t, nil)

	type lockedSession struct {
		ID     string `json:"id"`
		Locked bool   `json:"locked"`
	}
	decode := func(resp *http.Response) lockedSession {
		t.Helper()
		var s lockedSession
		if err := json.NewDecoder(resp.Body).Decode(&s); err != nil {
			t.Fatalf("decode session: %s", err)
		}
		resp.Body.Close()
		return s
	}
	setLocked := func(id string, locked bool, wantStatus int) lockedSession {
		t.Helper()
		body := `{"locked":true}`
		if !locked {
			body = `{"locked":false}`
		}
		resp := doReq(t, ts, http.MethodPut, "/api/sessions/"+id+"/lock", body)
		if resp.StatusCode != wantStatus {
			resp.Body.Close()
			t.Fatalf("lock=%v status = %d, want %d", locked, resp.StatusCode, wantStatus)
		}
		return decode(resp)
	}

	// 创建响应带 locked=false。
	resp := doReq(t, ts, http.MethodPost, "/api/sessions", `{"id":"cccccccccccccccc","host_id":"h1"}`)
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("create status = %d, want 201", resp.StatusCode)
	}
	created := decode(resp)
	id := created.ID
	if id == "" || created.Locked {
		t.Fatalf("new session id=%q locked=%v, want non-empty id and unlocked", id, created.Locked)
	}

	// 默认未锁定。
	resp = doReq(t, ts, http.MethodGet, "/api/sessions/"+id, "")
	if got := decode(resp); got.Locked {
		t.Fatal("new session must start unlocked")
	}

	if got := setLocked(id, true, http.StatusOK); !got.Locked {
		t.Fatal("lock response should report locked=true")
	}

	// GET 详情、status 批量查询与 GET 列表都应暴露 locked。
	resp = doReq(t, ts, http.MethodGet, "/api/sessions/"+id, "")
	if got := decode(resp); !got.Locked {
		t.Fatal("GET session should expose locked=true")
	}
	if status := postStatus(t, ts, []string{id}); !status.Sessions[id].Locked {
		t.Fatal("status batch should expose locked=true")
	}
	statusCode, list := listSessions(t, ts)
	if statusCode != http.StatusOK {
		t.Fatalf("list status = %d, want 200", statusCode)
	}
	found := false
	for _, s := range list.Sessions {
		if s.ID == id {
			found = true
			if !s.Locked {
				t.Fatal("GET session list should expose locked=true")
			}
		}
	}
	if !found {
		t.Fatal("locked session missing from GET /api/sessions")
	}

	// 幂等创建响应也带 locked=true。
	resp = doReq(t, ts, http.MethodPost, "/api/sessions", `{"id":"`+id+`","host_id":"h1"}`)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("idempotent create status = %d, want 200", resp.StatusCode)
	}
	if got := decode(resp); !got.Locked {
		t.Fatal("idempotent create response should expose locked=true")
	}

	// 销毁后历史记录仍可设置锁定；复活响应继承并暴露 locked。
	resp = doReq(t, ts, http.MethodDelete, "/api/sessions/"+id, "")
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete status = %d, want 204", resp.StatusCode)
	}
	if got := setLocked(id, false, http.StatusOK); got.Locked {
		t.Fatal("historical unlock response should report locked=false")
	}
	resp = doReq(t, ts, http.MethodPost, "/api/sessions", `{"id":"`+id+`","host_id":"h1"}`)
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("resurrect status = %d, want 201", resp.StatusCode)
	}
	if got := decode(resp); got.Locked {
		t.Fatal("resurrected session should inherit historical unlock")
	}
	resp = doReq(t, ts, http.MethodDelete, "/api/sessions/"+id, "")
	resp.Body.Close()
	if got := setLocked(id, true, http.StatusOK); !got.Locked {
		t.Fatal("historical lock response should report locked=true")
	}
	resp = doReq(t, ts, http.MethodPost, "/api/sessions", `{"id":"`+id+`","host_id":"h1"}`)
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("resurrect status = %d, want 201", resp.StatusCode)
	}
	if got := decode(resp); !got.Locked {
		t.Fatal("resurrected session should inherit historical lock")
	}

	// 存活会话解锁。
	if got := setLocked(id, false, http.StatusOK); got.Locked {
		t.Fatal("unlock response should report locked=false")
	}
	if status := postStatus(t, ts, []string{id}); status.Sessions[id].Locked {
		t.Fatal("status batch should expose locked=false after unlock")
	}

	// 非法请求体与缺失字段 → 400;未知 id → 404。
	for _, body := range []string{`not-json`, `{}`, `{"locked":null}`} {
		resp = doReq(t, ts, http.MethodPut, "/api/sessions/"+id+"/lock", body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("body %q: status = %d, want 400", body, resp.StatusCode)
		}
	}
	resp = doReq(t, ts, http.MethodPut, "/api/sessions/does-not-exist/lock", `{"locked":true}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown session status = %d, want 404", resp.StatusCode)
	}
}

func TestListSessionsRequiresToken(t *testing.T) {
	ts, _, _ := newAgentTestServer(t, true, true)

	resp, err := http.Get(ts.URL + "/api/sessions")
	if err != nil {
		t.Fatalf("list sessions: %s", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("status %d, want 401 without a token", resp.StatusCode)
	}
}
