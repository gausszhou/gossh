package api

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	// sessionCookieName is the HttpOnly browser session minted by the
	// launch-ticket exchange at GET /?ticket=.
	sessionCookieName = "gossh_session"
	// sessionCookieTTL matches the durable browser session; the cookie is
	// bound to the access token, so rotating the token invalidates it.
	sessionCookieTTL = 30 * 24 * time.Hour
)

// tokenFromRequest extracts the presented token from the Authorization
// header (Bearer), the X-Gossh-Token header, or the ?token= query param.
func tokenFromRequest(r *http.Request) string {
	if auth := r.Header.Get("Authorization"); len(auth) > 7 && auth[:7] == "Bearer " {
		return auth[7:]
	}
	if t := r.Header.Get("X-Gossh-Token"); t != "" {
		return t
	}
	return r.URL.Query().Get("token")
}

// requireToken wraps an http.Handler with constant-time token checks.
// The access token may arrive as a Bearer/X-Gossh-Token/?token= value, or
// as the HttpOnly session Cookie minted by the launch-ticket exchange.
// Cookie-authenticated state-changing requests must also be same-origin.
func (server *Server) requireToken(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		presented := tokenFromRequest(r)
		switch {
		case presented != "":
			if !server.tokenMatches(presented) {
				http.Error(w, "unauthorized: missing or invalid access token", http.StatusUnauthorized)
				return
			}
		case server.validSessionCookie(r):
			if !sameOriginRequest(r) {
				http.Error(w, "forbidden: cross-origin Cookie request", http.StatusForbidden)
				return
			}
		default:
			http.Error(w, "unauthorized: missing or invalid access token", http.StatusUnauthorized)
			return
		}
		h.ServeHTTP(w, r)
	})
}

func (server *Server) tokenMatches(presented string) bool {
	return len(presented) == len(server.token) &&
		subtle.ConstantTimeCompare([]byte(presented), []byte(server.token)) == 1
}

// validLaunchTicket reports whether t is the process-scoped ticket planted
// by the desktop handoff. Like DSH's launch token it remains reusable for
// the process lifetime (and is replaced on restart): a one-shot or
// one-shot ticket lets a local argv reader burn the operator's login.
func (server *Server) validLaunchTicket(t string) bool {
	if server.launchTicket == "" || len(t) != len(server.launchTicket) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(t), []byte(server.launchTicket)) == 1
}

// issueSessionCookie mints the HttpOnly Cookie after a valid ticket. The
// value is an expiry plus an HMAC keyed by the access token, so a Cookie
// cannot be forged and a token rotation invalidates every older Cookie.
func (server *Server) issueSessionCookie(w http.ResponseWriter) {
	expiry := time.Now().Add(sessionCookieTTL)
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    server.sessionCookieValue(expiry),
		Path:     "/",
		Expires:  expiry,
		MaxAge:   int(sessionCookieTTL.Seconds()),
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   server.options.EnableTLS,
	})
}

func (server *Server) sessionCookieValue(expiry time.Time) string {
	mac := hmac.New(sha256.New, []byte(server.token))
	fmt.Fprintf(mac, "gossh-session:%d", expiry.Unix())
	return strconv.FormatInt(expiry.Unix(), 10) + "." + hex.EncodeToString(mac.Sum(nil))
}

func (server *Server) validSessionCookie(r *http.Request) bool {
	c, err := r.Cookie(sessionCookieName)
	if err != nil || len(c.Value) > 128 {
		return false
	}
	parts := strings.SplitN(c.Value, ".", 2)
	if len(parts) != 2 {
		return false
	}
	expiry, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || !time.Now().Before(time.Unix(expiry, 0)) {
		return false
	}
	expected := server.sessionCookieValue(time.Unix(expiry, 0))
	return hmac.Equal([]byte(c.Value), []byte(expected))
}

// sameOriginRequest rejects Cookie-authenticated requests whose Origin
// names another authority. SameSite=Strict already blocks cross-site
// subrequests; this is the explicit server-side half.
func sameOriginRequest(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	return strings.EqualFold(u.Host, r.Host)
}

// generateToken creates a new random access token.
func generateToken() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("failed to generate access token: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

// ResolveToken decides the effective access token: an explicitly
// configured one wins; otherwise a token is loaded from TokenFile or
// generated and persisted there. 导出供 cmd(app 模式拼 UI URL)复用。
func ResolveToken(options *Options) (string, error) {
	if options.Token != "" {
		return options.Token, nil
	}
	tokenFile := ""
	if options.TokenFile != "" {
		tokenFile = options.TokenFile
		if len(tokenFile) >= 2 && tokenFile[:2] == "~/" {
			home, _ := os.UserHomeDir()
			tokenFile = home + tokenFile[1:]
		}
	}
	if tokenFile != "" {
		if data, err := os.ReadFile(tokenFile); err == nil && len(data) > 0 {
			// Older releases may have left the file 0644; narrow it on read.
			_ = os.Chmod(tokenFile, 0o600)
			return string(data), nil
		}
	}
	token, err := generateToken()
	if err != nil {
		return "", err
	}
	if tokenFile != "" {
		if err := os.MkdirAll(filepath.Dir(tokenFile), 0o700); err != nil {
			return "", err
		}
		if err := os.WriteFile(tokenFile, []byte(token), 0o600); err != nil {
			return "", err
		}
		// WriteFile's mode only applies on creation.
		if err := os.Chmod(tokenFile, 0o600); err != nil {
			return "", err
		}
	}
	return token, nil
}
