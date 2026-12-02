package api

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/gausszhou/gossh/internal/host"
	"github.com/gausszhou/gossh/internal/session"
	"github.com/gausszhou/gossh/internal/sshx"
)

// newHostSecretsTestServer builds a server with an empty inventory and a
// memory-backed secret store (no keyring daemon needed) plus the Secrets
// handle, so tests can inspect what is left after host writes.
func newHostSecretsTestServer(t *testing.T) (*httptest.Server, *sshx.Secrets) {
	t.Helper()

	options := &Options{
		Address:     "127.0.0.1",
		Port:        "0",
		TitleFormat: "test-title",
		PermitWrite: true,
		Token:       testToken,
	}
	inv, err := host.LoadInventory(filepath.Join(t.TempDir(), "hosts.json"))
	if err != nil {
		t.Fatalf("inventory: %s", err)
	}
	kh, err := sshx.LoadKnownHosts(filepath.Join(t.TempDir(), "known_hosts"))
	if err != nil {
		t.Fatalf("known hosts: %s", err)
	}
	secrets := sshx.NewSecrets()

	srv, err := New(session.NewManager(), options, inv, kh, secrets)
	if err != nil {
		t.Fatalf("failed to create server: %s", err)
	}
	ts := httptest.NewServer(srv.setupHandlers())
	t.Cleanup(ts.Close)
	return ts, secrets
}

func createHostForTest(t *testing.T, ts *httptest.Server, body string) {
	t.Helper()
	resp := doReq(t, ts, http.MethodPost, "/api/hosts", body)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create host: status %d", resp.StatusCode)
	}
}

func updateHostForTest(t *testing.T, ts *httptest.Server, id, body string) {
	t.Helper()
	resp := doReq(t, ts, http.MethodPut, "/api/hosts/"+id, body)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("update host: status %d", resp.StatusCode)
	}
}

func deleteHostForTest(t *testing.T, ts *httptest.Server, id string) {
	t.Helper()
	resp := doReq(t, ts, http.MethodDelete, "/api/hosts/"+id, "")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete host: status %d", resp.StatusCode)
	}
}

func hasPassword(t *testing.T, secrets *sshx.Secrets, addr, user string) bool {
	t.Helper()
	_, ok, err := secrets.GetPassword(addr, user)
	if err != nil {
		t.Fatalf("get password: %s", err)
	}
	return ok
}

func hasPassphrase(t *testing.T, secrets *sshx.Secrets, keyPath string) bool {
	t.Helper()
	_, ok, err := secrets.GetPassphrase(keyPath)
	if err != nil {
		t.Fatalf("get passphrase: %s", err)
	}
	return ok
}

func TestDeleteHostForgetsOrphanedPassword(t *testing.T) {
	ts, secrets := newHostSecretsTestServer(t)
	createHostForTest(t, ts, `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","password":"pw","save_password":true}`)
	if !hasPassword(t, secrets, "10.0.0.5:22", "root") {
		t.Fatal("password should be stored when save_password is set")
	}

	deleteHostForTest(t, ts, "h1")
	if hasPassword(t, secrets, "10.0.0.5:22", "root") {
		t.Fatal("password must be removed once no host references it")
	}
}

func TestDeleteHostKeepsSharedPassword(t *testing.T) {
	ts, secrets := newHostSecretsTestServer(t)
	createHostForTest(t, ts, `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","password":"pw","save_password":true}`)
	// 同一 user@addr 的另一条记录:删除其中一条不能带走仍在使用的密码。
	createHostForTest(t, ts, `{"id":"h2","name":"b","address":"10.0.0.5","port":22,"user":"root","credential":{"kind":"default"}}`)

	deleteHostForTest(t, ts, "h1")
	if !hasPassword(t, secrets, "10.0.0.5:22", "root") {
		t.Fatal("password shared with another host must be kept")
	}

	deleteHostForTest(t, ts, "h2")
	if hasPassword(t, secrets, "10.0.0.5:22", "root") {
		t.Fatal("password must be removed with the last referencing host")
	}
}

func TestDeleteHostKeepsSharedPassphrase(t *testing.T) {
	ts, secrets := newHostSecretsTestServer(t)
	resp := doReq(t, ts, http.MethodPost, "/api/secrets", `{"kind":"passphrase","key_path":"~/.ssh/id_ed25519","secret":"pp"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("save passphrase: status %d", resp.StatusCode)
	}

	// 两台主机引用同一个私钥(浏览器常以 "~/" 写法保存路径)。
	createHostForTest(t, ts, `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","credential":{"kind":"key","key_path":"~/.ssh/id_ed25519"}}`)
	createHostForTest(t, ts, `{"id":"h2","name":"b","address":"10.0.0.6","port":22,"user":"root","credential":{"kind":"key","key_path":"~/.ssh/id_ed25519"}}`)

	deleteHostForTest(t, ts, "h1")
	if !hasPassphrase(t, secrets, "~/.ssh/id_ed25519") {
		t.Fatal("passphrase shared with another key host must be kept")
	}

	deleteHostForTest(t, ts, "h2")
	if hasPassphrase(t, secrets, "~/.ssh/id_ed25519") {
		t.Fatal("passphrase must be removed with the last key host")
	}
}

func TestUpdateHostForgetsMovedPassword(t *testing.T) {
	ts, secrets := newHostSecretsTestServer(t)
	createHostForTest(t, ts, `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","password":"pw","save_password":true}`)

	updateHostForTest(t, ts, "h1", `{"id":"h1","name":"a","address":"10.0.0.6","port":22,"user":"root","credential":{"kind":"password"}}`)
	if hasPassword(t, secrets, "10.0.0.5:22", "root") {
		t.Fatal("password for the old address must be removed after the move")
	}
	if hasPassword(t, secrets, "10.0.0.6:22", "root") {
		t.Fatal("the moved host must not inherit the old password")
	}
}

func TestUpdateHostForgetsReplacedKeyPath(t *testing.T) {
	ts, secrets := newHostSecretsTestServer(t)
	resp := doReq(t, ts, http.MethodPost, "/api/secrets", `{"kind":"passphrase","key_path":"~/.ssh/id_old","secret":"pp"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("save passphrase: status %d", resp.StatusCode)
	}
	createHostForTest(t, ts, `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","credential":{"kind":"key","key_path":"~/.ssh/id_old"}}`)

	updateHostForTest(t, ts, "h1", `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","credential":{"kind":"key","key_path":"~/.ssh/id_new"}}`)
	if hasPassphrase(t, secrets, "~/.ssh/id_old") {
		t.Fatal("passphrase for the replaced key path must be removed")
	}
	if hasPassphrase(t, secrets, "~/.ssh/id_new") {
		t.Fatal("the new key path has no saved passphrase")
	}
}

func TestUpdateHostKeepsPassphraseStillReferenced(t *testing.T) {
	ts, secrets := newHostSecretsTestServer(t)
	resp := doReq(t, ts, http.MethodPost, "/api/secrets", `{"kind":"passphrase","key_path":"~/.ssh/id_shared","secret":"pp"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("save passphrase: status %d", resp.StatusCode)
	}
	createHostForTest(t, ts, `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","credential":{"kind":"key","key_path":"~/.ssh/id_shared"}}`)
	createHostForTest(t, ts, `{"id":"h2","name":"b","address":"10.0.0.6","port":22,"user":"root","credential":{"kind":"key","key_path":"~/.ssh/id_shared"}}`)

	updateHostForTest(t, ts, "h1", `{"id":"h1","name":"a","address":"10.0.0.5","port":22,"user":"root","credential":{"kind":"key","key_path":"~/.ssh/id_other"}}`)
	if !hasPassphrase(t, secrets, "~/.ssh/id_shared") {
		t.Fatal("passphrase still referenced by h2 must be kept")
	}
}
