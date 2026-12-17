package sshtty

import (
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/gausszhou/gossh/internal/terminal"
)

// The server-to-host latency probe doubles as the connection keepalive:
// it replaces the old 30-second session-level keepalive with an immediate
// connection-level probe followed by one every 5 seconds.
const (
	latencyProbeInterval = 5 * time.Second
	latencyProbeTimeout  = 5 * time.Second
)

// probeRequester is the part of *ssh.Client needed to send connection-level
// keepalive requests. It is an interface so tests can supply a fake.
type probeRequester interface {
	SendRequest(name string, wantReply bool, payload []byte) (bool, []byte, error)
}

var _ probeRequester = (*ssh.Client)(nil)

type latencyProbeConfig struct {
	interval time.Duration
	timeout  time.Duration
}

var defaultLatencyProbe = latencyProbeConfig{
	interval: latencyProbeInterval,
	timeout:  latencyProbeTimeout,
}

type probeResult struct {
	at  time.Time
	err error
}

// probeLatency runs the connection-level keepalive/latency loop for an SSH
// terminal. Failures are reported as unknown latency and never close the
// SSH connection.
func (t *Tty) probeLatency() {
	runLatencyProbes(t.stopProbes, t.exited, defaultLatencyProbe, t.conn.Target, t.recordHostLatency)
}

// HostLatency returns the latest measured server-to-host RTT. ok is false
// until the first successful probe or after a failed/timed-out probe.
func (t *Tty) HostLatency() terminal.HostLatency {
	t.latencyMu.Lock()
	defer t.latencyMu.Unlock()
	return t.latency
}

// SetHostLatencyHandler registers the callback notified after every probe.
// The session layer uses it to push updates to the attached browser.
func (t *Tty) SetHostLatencyHandler(fn func(terminal.HostLatency)) {
	t.latencyMu.Lock()
	defer t.latencyMu.Unlock()
	t.latencyHandler = fn
}

func (t *Tty) recordHostLatency(lat terminal.HostLatency) {
	t.latencyMu.Lock()
	t.latency = lat
	handler := t.latencyHandler
	t.latencyMu.Unlock()
	if handler != nil {
		handler(lat)
	}
}

// runLatencyProbes probes immediately and then once per interval, always
// serially with at most one request in flight. A response of ok=false with
// no error still proves a round trip and is reported as a valid RTT. A
// timeout or transport error reports an unknown latency and does not start
// another probe until the in-flight request returns.
func runLatencyProbes(stop, exited <-chan struct{}, cfg latencyProbeConfig, req probeRequester, report func(terminal.HostLatency)) {
	if cfg.interval <= 0 {
		cfg.interval = latencyProbeInterval
	}
	if cfg.timeout <= 0 {
		cfg.timeout = latencyProbeTimeout
	}

	for {
		select {
		case <-stop:
			return
		case <-exited:
			return
		default:
		}

		start := time.Now()
		resultCh := make(chan probeResult, 1)
		go func() {
			_, _, err := req.SendRequest("keepalive@openssh.com", true, nil)
			resultCh <- probeResult{at: time.Now(), err: err}
		}()

		timer := time.NewTimer(cfg.timeout)
		select {
		case <-stop:
			timer.Stop()
			return
		case <-exited:
			timer.Stop()
			return
		case r := <-resultCh:
			timer.Stop()
			if r.err != nil {
				report(terminal.HostLatency{})
			} else {
				rtt := r.at.Sub(start)
				report(terminal.HostLatency{MS: int((rtt + time.Millisecond/2) / time.Millisecond), OK: true})
			}
		case <-timer.C:
			report(terminal.HostLatency{})
			// Keep at most one probe in flight: wait for the timed-out
			// request to return and drop its late result.
			select {
			case <-stop:
				return
			case <-exited:
				return
			case <-resultCh:
			}
		}

		if wait := time.Until(start.Add(cfg.interval)); wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-stop:
				timer.Stop()
				return
			case <-exited:
				timer.Stop()
				return
			case <-timer.C:
			}
		}
	}
}
