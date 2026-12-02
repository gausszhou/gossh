package api

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gausszhou/gossh/internal/session"
)

// errPingFailed 模拟一次 pong 没回来的 ping（超时或写失败）；看门狗只看
// 它是不是 error。
var errPingFailed = errors.New("ping failed")

// fakePinger 按脚本逐次返回结果（脚本用完后一律成功），让"连续失败计数/
// 成功清零"的逻辑可以脱离真实连接测试。
type fakePinger struct {
	results []error
	calls   atomic.Int32
}

func (f *fakePinger) Ping(ctx context.Context) error {
	i := int(f.calls.Add(1)) - 1
	if i < len(f.results) {
		return f.results[i]
	}
	return nil
}

func TestKeepaliveOrDefaultUsesDefaultsForZeroValue(t *testing.T) {
	srv := &Server{}
	if got := srv.keepaliveOrDefault(); got != defaultKeepalive {
		t.Fatalf("zero-value config = %+v, want %+v", got, defaultKeepalive)
	}

	custom := keepaliveConfig{interval: time.Millisecond, timeout: 2 * time.Millisecond, misses: 5}
	srv.keepalive = custom
	if got := srv.keepaliveOrDefault(); got != custom {
		t.Fatalf("override = %+v, want %+v", got, custom)
	}
}

func TestWatchConnectionToleratesIsolatedMisses(t *testing.T) {
	// 失败/成功交替：每次成功都把计数清零，因此无论跑多久都不该判死。
	p := &fakePinger{results: []error{errPingFailed, nil, errPingFailed, nil, errPingFailed, nil, errPingFailed, nil, errPingFailed, nil}}
	cfg := keepaliveConfig{interval: time.Millisecond, timeout: time.Millisecond, misses: 2}

	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()

	dead := make(chan int, 1)
	go watchConnection(ctx, p, cfg, func(misses int) { dead <- misses })

	select {
	case misses := <-dead:
		t.Fatalf("isolated misses declared the peer dead (misses=%d)", misses)
	case <-ctx.Done():
	}
	if p.calls.Load() < 4 {
		t.Fatalf("only %d pings issued, the scenario was too short to prove anything", p.calls.Load())
	}
}

func TestWatchConnectionDeclaresDeadAfterConsecutiveMisses(t *testing.T) {
	p := &fakePinger{results: []error{errPingFailed, errPingFailed, errPingFailed}}
	cfg := keepaliveConfig{interval: time.Millisecond, timeout: time.Millisecond, misses: 2}

	dead := make(chan int, 1)
	done := make(chan struct{})
	go func() {
		watchConnection(context.Background(), p, cfg, func(misses int) { dead <- misses })
		close(done)
	}()

	select {
	case misses := <-dead:
		if misses != cfg.misses {
			t.Fatalf("misses = %d, want %d", misses, cfg.misses)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("watchConnection did not report a dead peer")
	}

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("watchConnection did not return after onDead")
	}
	if got := p.calls.Load(); got != int32(cfg.misses) {
		t.Fatalf("pings = %d, want %d (must stop at the limit)", got, cfg.misses)
	}
}

func TestWatchConnectionStopsWhenContextCancelled(t *testing.T) {
	p := &fakePinger{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		// interval 远在未来：只有 ctx 取消能结束它。
		watchConnection(ctx, p, keepaliveConfig{interval: time.Hour, timeout: time.Millisecond, misses: 2}, func(int) {
			t.Error("cancelled watchdog must not declare the peer dead")
		})
		close(done)
	}()

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("watchConnection did not return after ctx cancellation")
	}
}

// TestHalfOpenClientReleasesSession 是服务端存活检测的验收测试：停止读取的
// 客户端也不再应答控制帧 ping（coder/websocket 只在读路径上应答），这正是
// 半开场景。看门狗必须关闭连接，让会话回到 IDLE，从而让空闲淘汰重新生效。
func TestHalfOpenClientReleasesSession(t *testing.T) {
	ts, manager, _, srv := newTestServerWithServer(t, nil)
	srv.keepalive = keepaliveConfig{interval: 30 * time.Millisecond, timeout: 200 * time.Millisecond, misses: 2}

	created := createSession(t, ts, `{"host_id":"h1"}`)
	sid, _ := created["id"].(string)
	if sid == "" {
		t.Fatal("session id must not be empty")
	}

	conn := dialMultiplexed(t, ts)
	attachAndWait(t, conn, sid)

	// 从此刻起不再 Read：没有 pong，连续两次 miss 后服务端应主动关闭
	// 这条半开连接，桥接返回、会话回 IDLE。
	waitFor(t, func() bool {
		return stateOf(t, manager, sid) == session.StateIdle
	}, "session released after half-open client stopped reading")
}

// TestKeepaliveKeepsReadingClientAttached 是控制组：持续读取的客户端会由
// 库自动应答控制帧 ping，不能被误判成半开。
func TestKeepaliveKeepsReadingClientAttached(t *testing.T) {
	ts, manager, _, srv := newTestServerWithServer(t, nil)
	srv.keepalive = keepaliveConfig{interval: 50 * time.Millisecond, timeout: time.Second, misses: 2}

	created := createSession(t, ts, `{"host_id":"h1"}`)
	sid, _ := created["id"].(string)

	conn := dialMultiplexed(t, ts)
	attachAndWait(t, conn, sid)

	// 持续读：控制帧 pong 由客户端库在读路径上自动回应。
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		for {
			if _, _, err := conn.Read(context.Background()); err != nil {
				return
			}
		}
	}()

	// 跑过多个 ping 周期后仍应保持 RUNNING。
	time.Sleep(600 * time.Millisecond)
	if got := stateOf(t, manager, sid); got != session.StateRunning {
		conn.CloseNow()
		<-readDone
		t.Fatalf("session state = %v, want %v: a reading client must not be declared dead", got, session.StateRunning)
	}

	conn.CloseNow()
	<-readDone
}
