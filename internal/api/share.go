package api

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// 分享(Share):将发布方的应用与终端状态单向中继给一位只读观看者。
//
// 发布方发送经过筛选的快照和更新,服务端校验协议并中继给观看页。
// 不使用 WebRTC,观看者不附着会话,发布方仍可正常操作。
//
// 安全姿态:
//   - 创建与发布方走访问令牌;观看方只凭一次性分享码(128 位随机,
//     单次有效、默认 5 分钟过期,过期后只能重新发起分享)。
//   - 分享码只出现在 URL 片段与 WS 查询串里,不进服务端日志(访问
//     日志只记 Path)。
//   - /share/watch 先过 --ws-origin 正则(若配置),再接受连接。
//   - 观看方没有访问令牌,只能接收状态,不能向会话输入。

const (
	// defaultShareTTL 是分享码的等待有效期:这段时间内没有观看者连上,
	// 分享自动结束。观看者断线后允许在短时间内恢复。
	defaultShareTTL = 5 * time.Minute

	// shareReadLimit 是分享通道单条消息的字节上限。
	shareReadLimit = 64 << 10

	// shareWriteTimeout 防止慢速观看端无限阻塞分享处理协程。
	shareWriteTimeout = 10 * time.Second

	shareResumeTTL = 30 * time.Second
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
		usable := !s.closed && !s.used && s.viewer == nil && !s.viewerClaimed && now.Before(s.expiresAt)
		if usable {
			s.viewerClaimed = true
			found = s
		}
		s.mu.Unlock()
	}
	return found
}

func (r *shareRegistry) claimResume(token string) *share {
	if token == "" {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.shares {
		s.mu.Lock()
		ok := !s.closed && s.used && s.resume != "" &&
			subtle.ConstantTimeCompare([]byte(s.resume), []byte(token)) == 1 &&
			s.viewer == nil && !s.viewerClaimed && time.Now().Before(s.resumeUntil)
		if ok {
			s.viewerClaimed = true
			s.mu.Unlock()
			return s
		}
		s.mu.Unlock()
	}
	return nil
}

func (r *shareRegistry) remove(id string, s *share) {
	r.mu.Lock()
	if cur, ok := r.shares[id]; ok && cur == s {
		delete(r.shares, id)
	}
	r.mu.Unlock()
}

// share 是一次分享:一个发布方状态连接、一个观看方输出流。
type share struct {
	id        string
	code      string
	expiresAt time.Time
	registry  *shareRegistry

	mu            sync.Mutex
	publisher     *websocket.Conn
	viewer        *websocket.Conn
	viewerClaimed bool // 分享码已被某个观看握手预占(见 claimViewer)
	used          bool
	resume        string
	resumeUntil   time.Time
	generation    uint64
	ready         bool
	closed        bool
	// notified 记录"已通知发布方观看者就位"。两侧 attach 谁先谁后不确定,
	// 两边都要在对方就位时补发通知,但只能发一次。
	notified bool
}

// attachPublisher 登记发布方的状态连接。同一分享只允许一条发布连接。
func (s *share) attachPublisher(conn *websocket.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.publisher != nil {
		return false
	}
	s.publisher = conn
	return true
}

// attachViewer 登记观看方的输出连接。观看位必须已被 claimViewer 预占;
// 成功之后分享码已消费,不会再被匹配。
func (s *share) attachViewer(conn *websocket.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.viewer != nil || !s.viewerClaimed ||
		(!s.used && !time.Now().Before(s.expiresAt)) ||
		(s.used && !time.Now().Before(s.resumeUntil)) {
		return false
	}
	s.viewer = conn
	s.viewerClaimed = false
	s.used = true
	s.ready = false
	s.generation++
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

// notifyViewerJoined 告诉发布方观看方已经就位,UI 可从"等待"切到"已连接"。
func (s *share) notifyViewerJoined() {
	s.mu.Lock()
	if s.notified || s.closed || s.publisher == nil || s.viewer == nil || !s.ready {
		s.mu.Unlock()
		return
	}
	s.notified = true
	pub := s.publisher
	generation := s.generation
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	msg, _ := json.Marshal(map[string]interface{}{"v": 1, "type": "viewer-ready", "generation": generation})
	if err := pub.Write(ctx, websocket.MessageText, msg); err != nil {
		// 发布方已经走了:结束这次分享,观看方会随之断开。
		s.end()
	}
}

// expire 是等待期的定时器:到点仍有一方没连上就结束分享(分享码作废)。
// 双方都连上之后,分享持续到任一方断开。
func (s *share) expire() {
	s.mu.Lock()
	if s.closed || s.used {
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

// end 结束分享:关闭两侧连接并从注册表移除。可重复调用。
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

// handleCreateShare implements POST /api/shares: 为指定会话新建一次分享,
// 返回内部 id 与给观看者的一次性分享码。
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
// 发布方发送经过校验的状态，断开时结束分享。
func (server *Server) handleSharePublish(w http.ResponseWriter, r *http.Request) {
	s := server.shares.byID(r.URL.Query().Get("id"))
	if s == nil {
		http.Error(w, "share not found", http.StatusNotFound)
		return
	}
	if !server.checkWSOrigin(w, r) {
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		log.Printf("Failed to accept share publisher from %s: %s", r.RemoteAddr, err)
		return
	}
	conn.SetReadLimit(shareReadLimit)
	defer conn.CloseNow()

	if !s.attachPublisher(conn) {
		return
	}
	defer s.end()
	s.notifyViewerJoined()

	// 发布方仅向当前已就绪的观看方单向转发状态消息。
	var validator *shareProtocolValidator
	for {
		typ, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var msg struct {
			Version    int    `json:"v"`
			Type       string `json:"type"`
			Generation uint64 `json:"generation"`
		}
		if typ != websocket.MessageText || json.Unmarshal(data, &msg) != nil || msg.Version != 1 {
			return
		}
		s.mu.Lock()
		view := s.viewer
		valid := s.ready && msg.Generation == s.generation
		s.mu.Unlock()
		if valid && view != nil {
			if validator == nil || validator.generation != msg.Generation {
				validator = &shareProtocolValidator{generation: msg.Generation}
			}
			if err := validator.accept(data); err != nil {
				// 不能继续转发无效序列：结束分享，观看者不会提交不完整的快照。
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), shareWriteTimeout)
			err = view.Write(ctx, websocket.MessageText, data)
			cancel()
			if err != nil {
				_ = view.CloseNow()
			}
		}
	}
}

// handleShareWatch implements GET /share/watch?code=... (只看一次性分享码):
// 观看方只读状态流；观看方没有访问令牌，也不能发送输入。
func (server *Server) handleShareWatch(w http.ResponseWriter, r *http.Request) {
	resuming := r.URL.Query().Get("resume") != ""
	var s *share
	if resuming {
		s = server.shares.claimResume(r.URL.Query().Get("resume"))
	} else {
		s = server.shares.claimViewer(r.URL.Query().Get("code"))
	}
	if s == nil {
		http.Error(w, "share not found or expired", http.StatusNotFound)
		return
	}
	if !server.checkWSOrigin(w, r) {
		s.releaseViewerClaim()
		return
	}
	acceptOpts := &websocket.AcceptOptions{}
	if server.options.WSCompress {
		acceptOpts.CompressionMode = websocket.CompressionContextTakeover
	}
	conn, err := websocket.Accept(w, r, acceptOpts)
	if err != nil {
		log.Printf("Failed to accept share viewer from %s: %s", r.RemoteAddr, err)
		s.releaseViewerClaim()
		return
	}
	conn.SetReadLimit(shareReadLimit)
	defer conn.CloseNow()

	if !s.attachViewer(conn) {
		s.releaseViewerClaim()
		return
	}
	defer s.detachViewer(conn)
	s.mu.Lock()
	if !resuming {
		s.resume, err = randomHexBytes(16)
	}
	token := s.resume
	s.mu.Unlock()
	if err != nil {
		s.end()
		return
	}
	welcome, _ := json.Marshal(map[string]interface{}{"v": 1, "type": "welcome", "resume": token, "resumed": resuming})
	ctx, cancel := context.WithTimeout(r.Context(), shareWriteTimeout)
	err = conn.Write(ctx, websocket.MessageText, welcome)
	cancel()
	if err != nil {
		return
	}
	typ, data, err := conn.Read(r.Context())
	var ready struct {
		Version int    `json:"v"`
		Type    string `json:"type"`
	}
	if err != nil || typ != websocket.MessageText || shareDecodeExact(data, &ready, "v", "type") != nil || ready.Version != 1 || ready.Type != "ready" {
		return
	}
	s.mu.Lock()
	s.ready = true
	s.mu.Unlock()
	s.notifyViewerJoined()
	for {
		// 不接收观看者输入或其他应用消息。
		if _, _, err := conn.Read(r.Context()); err != nil {
			return
		}
		return
	}
}

func (s *share) detachViewer(conn *websocket.Conn) {
	s.mu.Lock()
	if s.closed || s.viewer != conn {
		s.mu.Unlock()
		return
	}
	s.viewer = nil
	s.ready = false
	s.notified = false
	gen := s.generation
	s.resumeUntil = time.Now().Add(shareResumeTTL)
	s.mu.Unlock()
	time.AfterFunc(shareResumeTTL, func() {
		s.mu.Lock()
		expired := !s.closed && s.viewer == nil && s.generation == gen && !time.Now().Before(s.resumeUntil)
		if expired {
			s.closed = true
			pub := s.publisher
			s.publisher = nil
			s.mu.Unlock()
			s.registry.remove(s.id, s)
			closeShareConn(pub)
			return
		}
		s.mu.Unlock()
	})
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
