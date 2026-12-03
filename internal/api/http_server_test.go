package api

import (
	"net/http"
	"testing"
)

func TestNewHTTPServerHasRequestDeadlines(t *testing.T) {
	srv := newHTTPServer(http.NotFoundHandler())
	if srv.ReadHeaderTimeout <= 0 {
		t.Error("ReadHeaderTimeout must be set")
	}
	if srv.IdleTimeout <= 0 {
		t.Error("IdleTimeout must be set")
	}
	if srv.MaxHeaderBytes <= 0 {
		t.Error("MaxHeaderBytes must be set")
	}
	// WebSocket connections are hijacked and keep their own deadlines.
	if srv.ReadTimeout != 0 || srv.WriteTimeout != 0 {
		t.Errorf("ReadTimeout/WriteTimeout = %v/%v, want 0", srv.ReadTimeout, srv.WriteTimeout)
	}
}
