package sshx

import (
	"context"
	"net"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestDialDirectBoundsHandshake(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	accepted := make(chan struct{})
	done := make(chan struct{})
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			close(accepted)
			return
		}
		close(accepted)
		// Accept TCP and then stay silent: the client must time out the
		// SSH banner/handshake instead of parking forever.
		<-done
		_ = conn.Close()
	}()
	defer close(done)

	hop := &DialHop{
		Addr:    ln.Addr().String(),
		User:    "tester",
		Timeout: 150 * time.Millisecond,
		HostKey: ssh.InsecureIgnoreHostKey(),
	}
	start := time.Now()
	if _, err := dialDirect(context.Background(), hop); err == nil {
		t.Fatal("dialDirect succeeded against a silent peer, want handshake timeout")
	}
	select {
	case <-accepted:
	default:
		t.Fatal("server never accepted the TCP connection")
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("handshake took %v, want bounded by the 150ms timeout", elapsed)
	}
}
