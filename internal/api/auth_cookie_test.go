package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRequireTokenAcceptsSessionCookie(t *testing.T) {
	s := &Server{token: "0123456789abcdef", options: &Options{}}
	handler := s.requireToken(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	expiry := time.Now().Add(time.Hour)
	cookie := &http.Cookie{Name: sessionCookieName, Value: s.sessionCookieValue(expiry)}

	cases := []struct {
		name   string
		cookie *http.Cookie
		origin string
		want   int
	}{
		{"valid", cookie, "", http.StatusOK},
		{"valid same origin", cookie, "http://127.0.0.1:8040", http.StatusOK},
		{"valid cross origin", cookie, "https://evil.example", http.StatusForbidden},
		{"no cookie", nil, "", http.StatusUnauthorized},
		{"expired", &http.Cookie{Name: sessionCookieName, Value: s.sessionCookieValue(time.Now().Add(-time.Minute))}, "", http.StatusUnauthorized},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8040/api/hosts", nil)
			if tc.cookie != nil {
				r.AddCookie(tc.cookie)
			}
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Fatalf("status = %d, want %d (body %q)", w.Code, tc.want, w.Body.String())
			}
		})
	}
}

func TestSessionCookieIsBoundToToken(t *testing.T) {
	issuer := &Server{token: "token-a", options: &Options{}}
	verifier := &Server{token: "token-b", options: &Options{}}
	value := issuer.sessionCookieValue(time.Now().Add(time.Hour))
	r := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/api/hosts", nil)
	r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: value})
	if verifier.validSessionCookie(r) {
		t.Fatal("a cookie minted with token-a validated under token-b")
	}
}

func TestLaunchTicketExchange(t *testing.T) {
	s := &Server{
		token:        "0123456789abcdef",
		options:      &Options{},
		launchTicket: "0123456789abcdef0123456789abcdef",
		ticketExpiry: time.Now().Add(time.Minute),
	}

	r := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8040/?ticket="+s.launchTicket, nil)
	w := httptest.NewRecorder()
	s.handleIndex(w, r)

	if w.Code != http.StatusSeeOther {
		t.Fatalf("status = %d, want 303 (body %q)", w.Code, w.Body.String())
	}
	if loc := w.Header().Get("Location"); loc != "./" {
		t.Fatalf("Location = %q, want ./", loc)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	setCookie := w.Header().Get("Set-Cookie")
	for _, want := range []string{sessionCookieName + "=", "HttpOnly", "SameSite=Strict", "Path=/"} {
		if !strings.Contains(setCookie, want) {
			t.Fatalf("Set-Cookie %q does not contain %q", setCookie, want)
		}
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("cookies = %d, want 1", len(cookies))
	}
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8040/api/hosts", nil)
	req.AddCookie(cookies[0])
	if !s.validSessionCookie(req) {
		t.Fatal("cookie minted by the ticket exchange did not validate")
	}
}

func TestLaunchTicketRejectsInvalidAndExpired(t *testing.T) {
	s := &Server{
		token:        "0123456789abcdef",
		options:      &Options{},
		launchTicket: "0123456789abcdef0123456789abcdef",
		ticketExpiry: time.Now().Add(-time.Second),
	}
	for _, target := range []string{
		"http://127.0.0.1:8040/?ticket=wrong",
		"http://127.0.0.1:8040/?ticket=" + s.launchTicket,
	} {
		r := httptest.NewRequest(http.MethodGet, target, nil)
		w := httptest.NewRecorder()
		s.handleIndex(w, r)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("%s: status = %d, want 401", target, w.Code)
		}
		if got := w.Header().Get("Set-Cookie"); got != "" {
			t.Fatalf("%s: unexpected Set-Cookie %q", target, got)
		}
	}
}

func TestTicketExchangeThroughMux(t *testing.T) {
	s := &Server{
		token:        "0123456789abcdef",
		options:      &Options{},
		launchTicket: "0123456789abcdef0123456789abcdef",
		ticketExpiry: time.Now().Add(time.Minute),
	}
	mux := s.setupHandlers()

	r := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8040/?ticket="+s.launchTicket, nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if w.Code != http.StatusSeeOther {
		t.Fatalf("root ticket status = %d, want 303 (body %q)", w.Code, w.Body.String())
	}
	if len(w.Result().Cookies()) != 1 {
		t.Fatalf("cookies = %d, want 1", len(w.Result().Cookies()))
	}

	// The same root without a ticket still serves the page (the browser
	// follows the 303 to "./" and carries the Cookie).
	r = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8040/", nil)
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if w.Code != http.StatusOK || w.Body.Len() == 0 {
		t.Fatalf("clean root status = %d, body %d bytes", w.Code, w.Body.Len())
	}
}
