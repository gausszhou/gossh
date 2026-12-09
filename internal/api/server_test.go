package api

import (
	"bytes"
	"io"
	"log"
	"os"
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

func TestStartupPrintsTicketURLToConsoleOnly(t *testing.T) {
	var logBuf bytes.Buffer
	oldLog := log.Writer()
	log.SetOutput(&logBuf)
	t.Cleanup(func() { log.SetOutput(oldLog) })

	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	oldErr := os.Stderr
	os.Stderr = w
	t.Cleanup(func() { os.Stderr = oldErr })

	s := &Server{
		options:      &Options{Address: "127.0.0.1", TokenFile: "~/.gossh/token"},
		token:        "durable-token",
		launchTicket: "ticket123",
	}
	s.logStartupURLs("http", "127.0.0.1", "8040")

	os.Stderr = oldErr
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	console, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(console), "http://127.0.0.1:8040/?ticket=ticket123") {
		t.Fatalf("console does not carry the clickable ticket URL:\n%s", console)
	}
	if strings.Contains(logBuf.String(), "ticket123") || strings.Contains(logBuf.String(), "?ticket=") {
		t.Fatalf("log file contains the launch ticket:\n%s", logBuf.String())
	}
	if strings.Contains(logBuf.String(), "durable-token") {
		t.Fatalf("log file contains the access token:\n%s", logBuf.String())
	}
}

func TestStartupTicketURLBracketsIPv6(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	oldErr := os.Stderr
	os.Stderr = w
	t.Cleanup(func() { os.Stderr = oldErr })

	s := &Server{
		options:      &Options{Address: "::1", TokenFile: "~/.gossh/token"},
		launchTicket: "ticket123",
	}
	s.logStartupURLs("http", "::1", "8040")

	os.Stderr = oldErr
	_ = w.Close()
	console, _ := io.ReadAll(r)
	_ = r.Close()
	if !strings.Contains(string(console), "http://[::1]:8040/?ticket=ticket123") {
		t.Fatalf("IPv6 login URL is not bracketed:\n%s", console)
	}
}
