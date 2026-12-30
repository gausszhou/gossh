package api

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// 分享(Share):把一个会话的画面经 WebRTC 单向发给一个观看者。
//
// 服务端只做信令中继(把 SDP/ICE 原样转给对端),媒体流走两个浏览器
// 之间的 P2P 直连;不配置 STUN/TURN,只交换主机候选(同机/局域网)。
//
// 安全姿态:
//   - 创建与发布方走访问令牌;观看方只凭一次性分享码(128 位随机,
//     单次有效、默认 5 分钟过期,过期后只能重新发起分享)。
//   - 分享码只出现在 URL 片段与 WS 查询串里,不进服务端日志(访问
//     日志只记 Path)。
//   - 信令连接先过 --ws-origin 正则(若配置),再过 coder/websocket 的默认
//     同源 Origin 校验。
//   - 观看方没有访问令牌,能做的只有接收一路视频。

const (
	// defaultShareTTL 是分享码的等待有效期:这段时间内没有观看者连上,
	// 分享自动结束。观看者连上之后分享一直持续到任一方断开。
	defaultShareTTL = 5 * time.Minute

	// shareSignalReadLimit 是信令消息的上限。SDP 通常几 KB,给足余量;
	// 信令只是文本,不需要终端输出那样的 16MB。
	shareSignalReadLimit = 256 << 10

	// shareViewerJoined 是服务端发给发布方的控制消息:观看方已连上,
	// 可以开始发 offer 了。
	shareViewerJoined = `{"type":"viewer-joined"}`
)

// maxActiveShares 同时进行中的分享上限。分享数量本来很少,这个上限只是
// 防止被脚本刷出一张无限增长的表。
const maxActiveShares = 64

var errTooManyShares = errors.New("too many active shares")

// shareRegistry 保存进行中的分享。数量很小(一个人同时分享一两个),
// 用一张表加一把锁即可;过期清理按需在查找时做,另有一个定时器兜底。
type shareRegistry struct {
	mu     sync.Mutex
	shares map[string]*share
}

func newShareRegistry() *shareRegistry {
	return &shareRegistry{shares: make(map[string]*share)}
}

// create 新建一个分享并启动过期定时器。id 是发布方用的内部标识,code 是
// 给观看者的一次性凭据,两者互不推导。
func (r *shareRegistry) create(ttl time.Duration) (*share, error) {
	id, err := randomHexBytes(8)
	if err != nil {
		return nil, err
	}
	code, err := randomHexBytes(16)
	if err != nil {
		return nil, err
	}
	s := &share{
		id:        id,
		code:      code,
		expiresAt: time.Now().Add(ttl),
		registry:  r,
	}
	r.mu.Lock()
	if len(r.shares) >= maxActiveShares {
		r.mu.Unlock()
		return nil, errTooManyShares
	}
	r.shares[id] = s
	r.mu.Unlock()
	time.AfterFunc(ttl, s.expire)
	return s, nil
}

func (r *shareRegistry) byID(id string) *share {
	if id == "" {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.shares[id]
	if s == nil {
		return nil
	}
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return nil
	}
	return s
}

// claimViewer 按一次性分享码原子地预占观看位。检查与预占在同一把锁内
// 完成,并发打开同一链接时只有一个请求能拿到分享;预占成功即消费分享码
// (handleShareWatch 在握手失败时通过 releaseViewerClaim 归还)。比较走
// 常量时间,避免按字节逐位试探。
func (r *shareRegistry) claimViewer(code string) *share {
	if code == "" {
		return nil
	}
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	var found *share
	for _, s := range r.shares {
		if subtle.ConstantTimeCompare([]byte(s.code), []byte(code)) != 1 {
			continue
		}
		s.mu.Lock()
		usable := !s.closed && s.viewer == nil && !s.viewerClaimed && now.Before(s.expiresAt)
		if usable {
			s.viewerClaimed = true
			found = s
		}
		s.mu.Unlock()
	}
	return found
}

func (r *shareRegistry) remove(id string, s *share) {
	r.mu.Lock()
	if cur, ok := r.shares[id]; ok && cur == s {
		delete(r.shares, id)
	}
	r.mu.Unlock()
}

// share 是一次分享的信令会话:一个发布方、一个观看方。
type share struct {
	id        string
	code      string
	expiresAt time.Time
	registry  *shareRegistry

	mu            sync.Mutex
	publisher     *websocket.Conn
	viewer        *websocket.Conn
	viewerClaimed bool // 分享码已被某个观看握手预占(见 claimViewer)
	closed        bool
	// notified 记录"已通知发布方观看者就位"。两侧 attach 谁先谁后不确定,
	// 两边都要在对方就位时补发通知,但只能发一次 —— 否则发布方会收到
	// 两条 viewer-joined,把第二条当成信令读。
	notified bool
}

// attachPublisher 登记发布方的信令连接。同一分享只允许一条发布连接。
func (s *share) attachPublisher(conn *websocket.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.publisher != nil {
		return false
	}
	s.publisher = conn
	return true
}

// attachViewer 登记观看方的信令连接。观看位必须已被 claimViewer 预占;
// 成功之后分享码已消费,不会再被匹配。
func (s *share) attachViewer(conn *websocket.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.viewer != nil || !s.viewerClaimed || !time.Now().Before(s.expiresAt) {
		return false
	}
	s.viewer = conn
	return true
}

// releaseViewerClaim 在预占之后握手失败时归还观看位,让分享码仍可使用;
// 分享已结束或已有观看者时不做任何事。
func (s *share) releaseViewerClaim() {
	s.mu.Lock()
	if !s.closed && s.viewer == nil {
		s.viewerClaimed = false
	}
	s.mu.Unlock()
}

func (s *share) viewerConn() *websocket.Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.viewer
}

func (s *share) publisherConn() *websocket.Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.publisher
}

// notifyViewerJoined 告诉发布方观看方已经就位。发布方收到后才创建
// RTCPeerConnection 并发出 offer —— 提前发 offer 会找不到对端。
func (s *share) notifyViewerJoined() {
	s.mu.Lock()
	if s.notified || s.closed || s.publisher == nil || s.viewer == nil {
		s.mu.Unlock()
		return
	}
	s.notified = true
	pub := s.publisher
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := pub.Write(ctx, websocket.MessageText, []byte(shareViewerJoined)); err != nil {
		// 发布方已经走了:结束这次分享,观看方会随之断开。
		s.end()
	}
}

// relay 把 conn 收到的信令原样转发给对端,直到连接断开或分享结束。
// 服务端不理解 SDP/ICE 的内容,只做中继。
func (s *share) relay(ctx context.Context, conn *websocket.Conn, peer func() *websocket.Conn) {
	defer s.end()
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		to := peer()
		if to == nil {
			// 对端还没连上:丢掉。发布方在 viewer-joined 之前不发信令,
			// 观看方在收到 offer 之前也不发。
			continue
		}
		if err := to.Write(ctx, typ, data); err != nil {
			return
		}
	}
}

// expire 是等待期的定时器:到点仍有一方没连上就结束分享(分享码作废)。
// 双方都连上之后,分享持续到任一方断开。
func (s *share) expire() {
	s.mu.Lock()
	waiting := !s.closed && (s.viewer == nil || s.publisher == nil)
	s.mu.Unlock()
	if waiting {
		s.end()
	}
}

// end 结束分享:关闭两侧信令连接并从注册表移除。可重复调用。
func (s *share) end() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	pub, view := s.publisher, s.viewer
	s.publisher, s.viewer = nil, nil
	s.mu.Unlock()

	s.registry.remove(s.id, s)
	closeShareConn(pub)
	closeShareConn(view)
}

func closeShareConn(conn *websocket.Conn) {
	if conn == nil {
		return
	}
	// 用 CloseNow 而不是 Close:Close 会做关闭握手并等对端回帧(默认 5 秒
	// 超时),而这里往往是在对端自己那条连接的读循环里收尾 —— 等它回帧
	// 只会白等 5 秒,还拖住另一侧。分享结束就直接断开。
	_ = conn.CloseNow()
}

func randomHexBytes(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// shareTTLOrDefault 返回分享码的等待有效期(测试会调短它)。
func (server *Server) shareTTLOrDefault() time.Duration {
	if server.shareTTL > 0 {
		return server.shareTTL
	}
	return defaultShareTTL
}

// handleCreateShare implements POST /api/shares: 新建一次分享,返回内部 id
// 与给观看者的一次性分享码。
func (server *Server) handleCreateShare(w http.ResponseWriter, r *http.Request) {
	s, err := server.shares.create(server.shareTTLOrDefault())
	if err != nil {
		if errors.Is(err, errTooManyShares) {
			writeError(w, http.StatusTooManyRequests, "too many active shares")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to create share")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]interface{}{
		"id":         s.id,
		"code":       s.code,
		"expires_at": s.expiresAt.UTC().Format(time.RFC3339),
	})
}

// handleDeleteShare implements DELETE /api/shares/{id}: 发布方主动取消分享。
func (server *Server) handleDeleteShare(w http.ResponseWriter, r *http.Request) {
	s := server.shares.byID(r.PathValue("id"))
	if s == nil {
		writeError(w, http.StatusNotFound, "share not found")
		return
	}
	s.end()
	w.WriteHeader(http.StatusNoContent)
}

// handleSharePublish implements GET /share/publish?id=... (需要访问令牌):
// 发布方的信令连接。
func (server *Server) handleSharePublish(w http.ResponseWriter, r *http.Request) {
	s := server.shares.byID(r.URL.Query().Get("id"))
	if s == nil {
		http.Error(w, "share not found", http.StatusNotFound)
		return
	}
	server.serveShareSignaling(w, r, s, "publisher", s.attachPublisher, s.viewerConn, nil)
}

// handleShareWatch implements GET /share/watch?code=... (只看一次性分享码):
// 观看方的信令连接。观看方没有任何访问令牌。
func (server *Server) handleShareWatch(w http.ResponseWriter, r *http.Request) {
	s := server.shares.claimViewer(r.URL.Query().Get("code"))
	if s == nil {
		http.Error(w, "share not found or expired", http.StatusNotFound)
		return
	}
	server.serveShareSignaling(w, r, s, "viewer", s.attachViewer, s.publisherConn, s.releaseViewerClaim)
}

// serveShareSignaling 是发布方与观看方共用的信令握手与中继:
// ws-origin 校验 → Accept → 登记连接 → 通知发布方 → 原样转发信令。
// cleanup 在握手/登记失败时归还本次预占(发布方传 nil)。
func (server *Server) serveShareSignaling(
	w http.ResponseWriter,
	r *http.Request,
	s *share,
	role string,
	attach func(*websocket.Conn) bool,
	peer func() *websocket.Conn,
	cleanup func(),
) {
	if !server.checkWSOrigin(w, r) {
		if cleanup != nil {
			cleanup()
		}
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		log.Printf("Failed to accept share signaling %s from %s: %s", role, r.RemoteAddr, err)
		if cleanup != nil {
			cleanup()
		}
		return
	}
	conn.SetReadLimit(shareSignalReadLimit)
	defer conn.CloseNow()

	if !attach(conn) {
		if cleanup != nil {
			cleanup()
		}
		return
	}
	// 对端可能先到(链接被提前打开 / 发布方先连):立即通知发布方可以发 offer。
	s.notifyViewerJoined()
	s.relay(r.Context(), conn, peer)
}

// handleSharePage serves the viewer page at GET /share. It is the same
// embedded bundle as the main page: main.js picks the viewer component from
// the path, so the viewer needs no access token and no separate build.
func (server *Server) handleSharePage(w http.ResponseWriter, r *http.Request) {
	content, err := fs.ReadFile(staticFiles, "static/index.html")
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Write(content)
}
