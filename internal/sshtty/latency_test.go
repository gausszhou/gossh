package sshtty

import (
	"errors"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gausszhou/gossh/internal/terminal"
)

type fakeRequester struct {
	calls int32
	fn    func() (bool, []byte, error)
}

func (f *fakeRequester) SendRequest(name string, wantReply bool, payload []byte) (bool, []byte, error) {
	if name != "keepalive@openssh.com" || !wantReply {
		return false, nil, errors.New("unexpected request")
	}
	atomic.AddInt32(&f.calls, 1)
	return f.fn()
}

func waitReport(t *testing.T, ch <-chan terminal.HostLatency) terminal.HostLatency {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for latency report")
		return terminal.HostLatency{}
	}
}

func TestLatencyProbeReportsRTT(t *testing.T) {
	stop := make(chan struct{})
	exited := make(chan struct{})
	defer close(stop)

	req := &fakeRequester{fn: func() (bool, []byte, error) {
		time.Sleep(2 * time.Millisecond)
		return true, nil, nil
	}}
	reports := make(chan terminal.HostLatency, 4)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runLatencyProbes(stop, exited, latencyProbeConfig{interval: time.Hour, timeout: time.Second}, req, func(lat terminal.HostLatency) {
			reports <- lat
		})
	}()

	r := waitReport(t, reports)
	if !r.OK {
		t.Fatal("expected a measured RTT")
	}
	if r.MS < 1 {
		t.Fatalf("RTT = %dms, want >= 1ms", r.MS)
	}
}

// A server that answers the request with failure (ok=false, err=nil) still
// proved the round trip, so it must count as a measured RTT.
func TestLatencyProbeUnsupportedRequestStillMeasures(t *testing.T) {
	stop := make(chan struct{})
	defer close(stop)

	req := &fakeRequester{fn: func() (bool, []byte, error) { return false, nil, nil }}
	reports := make(chan terminal.HostLatency, 1)
	go runLatencyProbes(stop, make(chan struct{}), latencyProbeConfig{interval: time.Hour, timeout: time.Second}, req, func(lat terminal.HostLatency) {
		reports <- lat
	})

	if r := waitReport(t, reports); !r.OK {
		t.Fatal("ok=false with nil error must still report a valid RTT")
	}
}

func TestLatencyProbeErrorReportsUnknown(t *testing.T) {
	stop := make(chan struct{})
	defer close(stop)

	req := &fakeRequester{fn: func() (bool, []byte, error) { return false, nil, errors.New("connection closed") }}
	reports := make(chan terminal.HostLatency, 1)
	go runLatencyProbes(stop, make(chan struct{}), latencyProbeConfig{interval: time.Hour, timeout: time.Second}, req, func(lat terminal.HostLatency) {
		reports <- lat
	})

	if r := waitReport(t, reports); r.OK {
		t.Fatal("transport error must report unknown latency")
	}
}

func TestLatencyProbeTimeoutKeepsAtMostOneInFlight(t *testing.T) {
	stop := make(chan struct{})
	exited := make(chan struct{})
	unblock := make(chan struct{})
	started := make(chan struct{}, 8)
	req := &fakeRequester{fn: func() (bool, []byte, error) {
		started <- struct{}{}
		<-unblock
		return true, nil, nil
	}}
	reports := make(chan terminal.HostLatency, 8)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runLatencyProbes(stop, exited, latencyProbeConfig{interval: 10 * time.Millisecond, timeout: 20 * time.Millisecond}, req, func(lat terminal.HostLatency) {
			reports <- lat
		})
	}()

	<-started
	if r := waitReport(t, reports); r.OK {
		t.Fatal("timed-out probe must report unknown latency")
	}

	// Several intervals elapse while the first request is still blocked:
	// no second request may be sent.
	time.Sleep(60 * time.Millisecond)
	if got := atomic.LoadInt32(&req.calls); got != 1 {
		t.Fatalf("in-flight probes = %d, want 1", got)
	}

	close(unblock)
	close(stop)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("probe loop did not stop")
	}
}

func TestLatencyProbeStopsImmediately(t *testing.T) {
	stop := make(chan struct{})
	exited := make(chan struct{})
	started := make(chan struct{}, 1)
	unblock := make(chan struct{})
	defer close(unblock)
	req := &fakeRequester{fn: func() (bool, []byte, error) {
		started <- struct{}{}
		<-unblock
		return true, nil, nil
	}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		runLatencyProbes(stop, exited, latencyProbeConfig{interval: time.Hour, timeout: time.Hour}, req, func(terminal.HostLatency) {})
	}()

	<-started
	close(stop)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("probe loop did not stop when stopped")
	}
}

// The immediate 5-second probe replaces the legacy 30-second session-level
// keepalive loop; keep the removed symbols from sneaking back in.
func TestDefaultLatencyProbeReplacesLegacyKeepalive(t *testing.T) {
	if defaultLatencyProbe.interval != 5*time.Second || defaultLatencyProbe.timeout != 5*time.Second {
		t.Fatalf("default latency probe = %+v, want 5s interval and timeout", defaultLatencyProbe)
	}
	typ := reflect.TypeOf(&Tty{})
	if _, ok := typ.MethodByName("keepalive"); ok {
		t.Fatal("legacy session-level keepalive method must stay removed")
	}
	if _, ok := typ.Elem().FieldByName("stopKA"); ok {
		t.Fatal("legacy keepalive stop channel must stay removed")
	}
}
