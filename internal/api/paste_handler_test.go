package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gausszhou/gossh/internal/host"
	"github.com/gausszhou/gossh/internal/session"
)

// localSession creates a session bound to the built-in local server. The
// test server's stub terminal never touches a real PTY; only the session
// spec (host id = local) matters to the paste handler.
func localSession(t *testing.T, manager *session.Manager) *session.Session {
	t.Helper()
	sess, err := manager.Create(session.ConnectSpec{HostID: host.LocalID, Name: "local"})
	if err != nil {
		t.Fatalf("create local session: %s", err)
	}
	return sess
}

func postImage(t *testing.T, url string, data []byte) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url+"/paste-image", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("Content-Type", "image/png")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestHandlePasteImageStoresOnLocalHost(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	ts, manager, _, _ := newTestServerWithServer(t, nil)
	sess := localSession(t, manager)

	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	resp := postImage(t, ts.URL+"/api/sessions/"+sess.ID(), png)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var out struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode response: %s", err)
	}

	dir := filepath.Join(home, ".gossh", "pasted")
	if filepath.Dir(out.Path) != dir {
		t.Errorf("saved path %q is not under %q", out.Path, dir)
	}
	if !strings.HasPrefix(filepath.Base(out.Path), "paste-") || !strings.HasSuffix(out.Path, ".png") {
		t.Errorf("unexpected pasted image name %q", filepath.Base(out.Path))
	}
	got, err := os.ReadFile(out.Path)
	if err != nil {
		t.Fatalf("read saved image: %s", err)
	}
	if !bytes.Equal(got, png) {
		t.Error("saved image bytes differ from the uploaded bytes")
	}
	info, err := os.Stat(out.Path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0o077 != 0 {
		t.Errorf("saved image mode = %o, want no group/other bits", info.Mode().Perm())
	}
}

func TestHandlePasteImagePrunesOldFiles(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	// A stale file from this endpoint and an unrelated file that must stay.
	dir := filepath.Join(home, ".gossh", "pasted")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(dir, "paste-old.png")
	keep := filepath.Join(dir, "notes.txt")
	for _, p := range []string{old, keep} {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	oldTime := time.Now().Add(-pastedImageRetention - time.Hour)
	if err := os.Chtimes(old, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	ts, manager, _, _ := newTestServerWithServer(t, nil)
	sess := localSession(t, manager)
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("y", 32))
	resp := postImage(t, ts.URL+"/api/sessions/"+sess.ID(), png)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("stale pasted image was not pruned (stat err = %v)", err)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Errorf("unrelated file was removed: %v", err)
	}
}

func TestHandlePasteImageRejectsUnsupportedType(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	ts, manager, _, _ := newTestServerWithServer(t, nil)
	sess := localSession(t, manager)
	resp := postImage(t, ts.URL+"/api/sessions/"+sess.ID(), []byte("<script>alert(1)</script>"))
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("status = %d, want 415", resp.StatusCode)
	}
	if entries, _ := os.ReadDir(filepath.Join(home, ".gossh", "pasted")); len(entries) != 0 {
		t.Errorf("unsupported upload wrote %d file(s)", len(entries))
	}
}

func TestHandlePasteImageHonorsPermitWrite(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	ts, manager, _, _ := newTestServerWithServer(t, func(o *Options) { o.PermitWrite = false })
	sess := localSession(t, manager)
	resp := postImage(t, ts.URL+"/api/sessions/"+sess.ID(), []byte("\x89PNG\r\n\x1a\n"+strings.Repeat("z", 16)))
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", resp.StatusCode)
	}
}

func TestHandlePasteImageUnknownSession(t *testing.T) {
	ts, _, _, _ := newTestServerWithServer(t, nil)
	resp := postImage(t, ts.URL+"/api/sessions/does-not-exist", []byte("\x89PNG\r\n\x1a\n"))
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
}
