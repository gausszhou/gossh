package session

import (
	"context"
	"encoding/json"
	"io"
	"sync"
	"testing"

	"github.com/gausszhou/gossh/internal/terminal"
)

// latencyStubTerminal is a stubTerminal that also implements the optional
// HostLatencyReporter interface.
type latencyStubTerminal struct {
	*stubTerminal

	mu      sync.Mutex
	latency terminal.HostLatency
	handler func(terminal.HostLatency)
}

func newLatencyStubTerminal() *latencyStubTerminal {
	return &latencyStubTerminal{stubTerminal: newStubTerminal("mock")}
}

func (l *latencyStubTerminal) HostLatency() terminal.HostLatency {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.latency
}

func (l *latencyStubTerminal) SetHostLatencyHandler(fn func(terminal.HostLatency)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.handler = fn
}

func (l *latencyStubTerminal) report(ms int, ok bool) {
	lat := terminal.HostLatency{MS: ms, OK: ok}
	l.mu.Lock()
	l.latency = lat
	fn := l.handler
	l.mu.Unlock()
	if fn != nil {
		fn(lat)
	}
}

func newLatencySession(t *testing.T) (*Session, *latencyStubTerminal) {
	t.Helper()
	stub := newLatencyStubTerminal()
	m := NewManager(WithTerminalFactory(func(ConnectSpec, ...terminal.Option) (Terminal, error) {
		return stub, nil
	}))
	sess, err := m.Create(testSpec("mock"))
	if err != nil {
		t.Fatalf("create session: %s", err)
	}
	return sess, stub
}

func decodeLatencyPayload(t *testing.T, frame []byte) (int, bool) {
	t.Helper()
	if len(frame) == 0 || frame[0] != terminal.SetHostLatency {
		t.Fatalf("not a SetHostLatency frame: %v", frame)
	}
	if len(frame) == 1 {
		return 0, false
	}
	var ms int
	if err := json.Unmarshal(frame[1:], &ms); err != nil {
		t.Fatalf("decode latency payload %q: %s", frame[1:], err)
	}
	return ms, true
}

// drainAttachInit reads the attach init frames up to SetReplayDone and
// returns the latency frame observed along the way, if any.
func drainAttachInit(t *testing.T, out *io.PipeReader) (latency []byte, sawLatency bool) {
	t.Helper()
	for {
		frame := readFrame(t, out)
		if len(frame) == 1 && frame[0] == terminal.SetReplayDone {
			return latency, sawLatency
		}
		if len(frame) > 0 && frame[0] == terminal.SetHostLatency {
			latency, sawLatency = frame, true
		}
	}
}

func TestSessionPublishesHostLatencyToAttachedClient(t *testing.T) {
	sess, stub := newLatencySession(t)

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- sess.Attach(context.Background(), &splitConn{reader: inR, writer: outW}, AttachOptions{})
	}()
	defer func() {
		inW.Close()
		<-done
	}()

	if _, saw := drainAttachInit(t, outR); saw {
		t.Fatal("no latency should be replayed before the first measurement")
	}

	go stub.report(37, true)
	ms, measured := decodeLatencyPayload(t, readFrame(t, outR))
	if !measured || ms != 37 {
		t.Fatalf("got latency (%d, %v), want (37, true)", ms, measured)
	}

	go stub.report(0, false)
	if _, measured := decodeLatencyPayload(t, readFrame(t, outR)); measured {
		t.Fatal("expected an unknown-latency frame after a failed probe")
	}
}

func TestSessionReplaysCachedHostLatencyOnAttach(t *testing.T) {
	sess, stub := newLatencySession(t)
	stub.report(23, true)

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- sess.Attach(context.Background(), &splitConn{reader: inR, writer: outW}, AttachOptions{})
	}()
	defer func() {
		inW.Close()
		<-done
	}()

	frame, saw := drainAttachInit(t, outR)
	if !saw {
		t.Fatal("expected the cached latency to be replayed on attach")
	}
	ms, measured := decodeLatencyPayload(t, frame)
	if !measured || ms != 23 {
		t.Fatalf("got replayed latency (%d, %v), want (23, true)", ms, measured)
	}
}
