package api

import (
	"net/http"
	"testing"

	"github.com/gausszhou/gossh/internal/host"
)

func TestCreateSessionRejectsHostIDMismatch(t *testing.T) {
	ts, _, _, srv := newTestServerWithServer(t, nil)
	_ = srv.inventory.Add(&host.Host{
		ID:      "h2",
		Name:    "other",
		Address: "10.0.0.2",
		Port:    22,
		User:    "alice",
	})

	const id = "aaaaaaaaaaaaaaaa"
	first := doReq(t, ts, http.MethodPost, "/api/sessions",
		`{"id":"`+id+`","host_id":"h1"}`)
	if first.StatusCode != http.StatusCreated {
		t.Fatalf("first create status = %d, want 201", first.StatusCode)
	}
	first.Body.Close()

	// Same live id, but the body now claims a different host and asks to
	// save the password. The request must be rejected before any keyring
	// write can land under h2.
	second := doReq(t, ts, http.MethodPost, "/api/sessions",
		`{"id":"`+id+`","host_id":"h2","password":"pw-for-h1","save_password":true}`)
	defer second.Body.Close()
	if second.StatusCode != http.StatusConflict {
		t.Fatalf("mismatched create status = %d, want 409", second.StatusCode)
	}
	if _, ok, _ := srv.secrets.GetPassword("10.0.0.2:22", "alice"); ok {
		t.Fatal("password was saved under the request body's host h2")
	}
}

func TestCreateSessionUsesResolvedHostForSavedSecret(t *testing.T) {
	ts, _, _, srv := newTestServerWithServer(t, nil)

	const id = "bbbbbbbbbbbbbbbb"
	first := doReq(t, ts, http.MethodPost, "/api/sessions",
		`{"id":"`+id+`","host_id":"h1"}`)
	if first.StatusCode != http.StatusCreated {
		t.Fatalf("first create status = %d, want 201", first.StatusCode)
	}
	first.Body.Close()

	// host_id is omitted: the existing session's host (h1) is what the
	// manager actually dials, so that is where the saved password belongs.
	second := doReq(t, ts, http.MethodPost, "/api/sessions",
		`{"id":"`+id+`","password":"pw-for-real-host","save_password":true}`)
	defer second.Body.Close()
	if second.StatusCode != http.StatusOK {
		t.Fatalf("idempotent create status = %d, want 200", second.StatusCode)
	}
	if _, ok, _ := srv.secrets.GetPassword("127.0.0.1:22", "root"); !ok {
		t.Fatal("password was not saved under the resolved host h1")
	}
}
