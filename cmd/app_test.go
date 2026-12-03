package cmd

import (
	"strings"
	"testing"

	"github.com/gausszhou/gossh/internal/api"
)

func TestUIURLFromOptionsOmitsToken(t *testing.T) {
	old := appOptions
	t.Cleanup(func() { appOptions = old })
	appOptions = &api.Options{Port: "8040", Address: "127.0.0.1"}

	u, err := uiURLFromOptions()
	if err != nil {
		t.Fatalf("uiURLFromOptions: %v", err)
	}
	if strings.Contains(u, "token") {
		t.Fatalf("UI URL carries a token: %q", u)
	}
	if u != "http://127.0.0.1:8040/" {
		t.Fatalf("UI URL = %q, want http://127.0.0.1:8040/", u)
	}
}

func TestUIURLFromOptionsWildcardHost(t *testing.T) {
	old := appOptions
	t.Cleanup(func() { appOptions = old })
	appOptions = &api.Options{Port: "8040", Address: "0.0.0.0"}

	u, err := uiURLFromOptions()
	if err != nil {
		t.Fatalf("uiURLFromOptions: %v", err)
	}
	if u != "http://127.0.0.1:8040/" {
		t.Fatalf("UI URL = %q, want the loopback form", u)
	}
}

func TestUIURLFromOptionsRandomPort(t *testing.T) {
	old := appOptions
	t.Cleanup(func() { appOptions = old })
	appOptions = &api.Options{Port: "0", Address: "127.0.0.1"}

	if _, err := uiURLFromOptions(); err == nil {
		t.Fatal("uiURLFromOptions accepted --port 0")
	}
}

func TestTrayURLFromLaunch(t *testing.T) {
	cases := map[string]string{
		"http://127.0.0.1:8040/?ticket=abc": "http://127.0.0.1:8040/",
		"http://127.0.0.1:8040/":            "http://127.0.0.1:8040/",
	}
	for in, want := range cases {
		if got := trayURLFromLaunch(in); got != want {
			t.Errorf("trayURLFromLaunch(%q) = %q, want %q", in, got, want)
		}
	}
}
