package api

import (
	"bytes"
	"log"
	"strings"
	"testing"
)

func TestStartupLogOmitsToken(t *testing.T) {
	var buf bytes.Buffer
	old := log.Writer()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(old) })

	token := "0123456789abcdef0123456789abcdef0123456789abcdef"
	s := &Server{
		options: &Options{Address: "127.0.0.1", TokenFile: "~/.gossh/token"},
		token:   token,
	}
	s.logStartupURLs("http", "127.0.0.1", "8040")

	out := buf.String()
	if strings.Contains(out, token) {
		t.Fatalf("startup log contains the access token:\n%s", out)
	}
	if strings.Contains(out, "?token=") {
		t.Fatalf("startup log contains a token URL:\n%s", out)
	}
	if !strings.Contains(out, "8040") {
		t.Fatalf("startup log does not mention the port:\n%s", out)
	}
}

func TestAccessTokenHintNeverEchoesToken(t *testing.T) {
	token := "0123456789abcdef"
	opts := &Options{Token: token}
	if hint := accessTokenHint(opts); strings.Contains(hint, token) {
		t.Fatalf("accessTokenHint echoed the token: %q", hint)
	}
	opts = &Options{TokenFile: "/home/alice/.gossh/token"}
	if hint := accessTokenHint(opts); !strings.Contains(hint, "/home/alice/.gossh/token") {
		t.Fatalf("accessTokenHint = %q, want the token file path", hint)
	}
}
