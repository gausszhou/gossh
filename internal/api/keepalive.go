package api

import (
	"context"
	"time"
)

// 服务端 WebSocket 存活探测。
//
// 浏览器每 5s 发一次应用层心跳（连接级的 '2'），但那只能证明 C→S 方向
// 活着。对端没有 FIN 地消失时（合盖、Wi-Fi 切蜂窝、NAT 静默丢状态），
// 服务端的读循环会永远阻塞，会话一直停在 StateRunning —— 而
// Manager.DestroyExpired 只回收 StateIdle（--timeout 对它不生效），
// 这条会话只能等内核 TCP keepalive（Linux 默认 2h）或服务重启才被回收。
//
// 这里用 WebSocket 控制帧 ping（opPing）探测：控制帧的 pong 由浏览器/
// 网络栈自动生成，不受页面定时器节流影响。既不是"要求 N 秒内收到应用层
// 帧"（后台标签页定时器被节流到分钟级是合法行为，会误杀健康连接），
// 也不能用应用层 '2' 反向探活（C→S 是 Ping、S→C 是 Pong，客户端收到
// '2' 必须按 Pong 处理、不回包，见 apps/web/src/utils/multiplexer.ts）。
const (
	// wsPingInterval 是两次控制帧 ping 之间的间隔。
	wsPingInterval = 10 * time.Second
	// wsPingTimeout 限定一次 ping→pong 往返。
	wsPingTimeout = 10 * time.Second
	// wsPingMissLimit 是连续失败的上限：丢一次往返在弱网下很正常，
	// 连续两次说明对端回不来了。
	wsPingMissLimit = 2
)

// pinger 是看门狗需要的最小连接能力。抽出来是为了让"连续失败计数/
// 成功清零"的逻辑能脱离真实连接做单测。
type pinger interface {
	Ping(ctx context.Context) error
}

// keepaliveConfig 保存阈值。零值表示用默认值；只有测试会注入更短的配置。
// 故意不做成 CLI flag：这是存活判定的常量，不是用户该调的东西。
type keepaliveConfig struct {
	interval time.Duration
	timeout  time.Duration
	misses   int
}

var defaultKeepalive = keepaliveConfig{
	interval: wsPingInterval,
	timeout:  wsPingTimeout,
	misses:   wsPingMissLimit,
}

// keepaliveOrDefault 返回本服务端的探测配置（零值走默认）。
func (server *Server) keepaliveOrDefault() keepaliveConfig {
	if server.keepalive.interval <= 0 {
		return defaultKeepalive
	}
	return server.keepalive
}

// watchConnection 周期性地 ping p，连续 cfg.misses 次失败后调用一次
// onDead 并返回；ctx 结束（连接因别的原因结束）时静默返回。
//
// 调用方必须保证同一条连接上有 Read 在飞：coder/websocket 在读路径上
// 处理控制帧、匹配 pong，没有读者时每次 ping 都只会超时。两个协议
// （单会话与多路复用）各自只有一个读循环，正好满足。
//
// 循环是顺序的而不是 ticker 驱动的：写路径被慢客户端堵住时，新的 ping
// 不该在旧 ping 后面堆积；慢但活着的客户端也应按一次往返一次往返地量。
func watchConnection(ctx context.Context, p pinger, cfg keepaliveConfig, onDead func(misses int)) {
	timer := time.NewTimer(cfg.interval)
	defer timer.Stop()

	misses := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}

		pctx, cancel := context.WithTimeout(ctx, cfg.timeout)
		err := p.Ping(pctx)
		cancel()

		if err != nil {
			// ping 等待期间 ctx 被取消：连接已经以别的方式结束，
			// 这不是存活判定。
			if ctx.Err() != nil {
				return
			}
			misses++
			if misses >= cfg.misses {
				onDead(misses)
				return
			}
		} else {
			misses = 0
		}
		timer.Reset(cfg.interval)
	}
}
