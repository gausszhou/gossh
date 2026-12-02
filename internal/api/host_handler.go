package api

import (
	"encoding/json"
	"log"
	"net/http"

	"github.com/gausszhou/gossh/internal/host"
)

// handleListHosts implements GET /api/hosts.
// 内置的本地服务器排在首位:它是常驻条目,不是清单记录的视图,
// 因此 List() 不含它,由这里显式拼上(编辑/转发/删除都会被拒绝)。
func (server *Server) handleListHosts(w http.ResponseWriter, r *http.Request) {
	hosts := server.inventory.List()
	writeJSON(w, http.StatusOK, append([]*host.Host{host.Local()}, hosts...))
}

// hostRequest 是 POST/PUT /api/hosts 的请求体:主机字段平铺,
// 外加一次性的密码写入(keyring)。密码绝不进 hosts.json;
// save_password=true 时在保存主机后把密码写入系统 keyring。
type hostRequest struct {
	host.Host
	Password     *string `json:"password,omitempty"`
	SavePassword bool    `json:"save_password,omitempty"`
}

// handleCreateHost implements POST /api/hosts.
func (server *Server) handleCreateHost(w http.ResponseWriter, r *http.Request) {
	var req hostRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	h := req.Host
	if h.ID == "" {
		h.ID = host.NewID()
	}
	if err := server.inventory.Add(&h); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	server.saveHostPassword(&req, &h)
	// 新建主机自带启用的转发:直接交给后台看管拨号,不等第一次会话(Step B)
	if len(h.Forwards) > 0 && !host.IsLocal(h.ID) {
		server.forwardHosts.resume(h.ID, nil)
	}
	log.Printf("Host added: %s (%s@%s)", h.Name, h.User, h.Addr())
	writeJSON(w, http.StatusCreated, h)
}

// handleGetHost implements GET /api/hosts/{id}.
func (server *Server) handleGetHost(w http.ResponseWriter, r *http.Request) {
	h, err := server.inventory.Get(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, "host not found")
		return
	}
	writeJSON(w, http.StatusOK, h)
}

// handleUpdateHost implements PUT /api/hosts/{id} (full replace).
func (server *Server) handleUpdateHost(w http.ResponseWriter, r *http.Request) {
	var req hostRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	h := req.Host
	h.ID = r.PathValue("id")
	// 更新前先取旧记录:凭据身份(addr/user、私钥路径)变化时,据此清理
	// 不再被任何主机引用的 keyring 条目。
	old, _ := server.inventory.Get(h.ID)
	if err := server.inventory.Update(&h); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	// 主机配置变更(含 forwards)立即同步到常驻转发连接(ADR-0007)
	server.forwardHosts.reconcile(h.ID)
	server.saveHostPassword(&req, &h)
	server.forgetReplacedHostSecrets(old, &h)
	log.Printf("Host updated: %s", h.Name)
	writeJSON(w, http.StatusOK, h)
}

// saveHostPassword 在请求携带密码且勾选保存时,把密码写入系统 keyring
// (按 user@addr 键控,与连接时的 keyring 查询一致)。明文不进 hosts.json。
func (server *Server) saveHostPassword(req *hostRequest, h *host.Host) {
	if req == nil || req.Password == nil || *req.Password == "" || !req.SavePassword {
		return
	}
	if err := server.secrets.SetPassword(h.Addr(), h.User, *req.Password); err != nil {
		log.Printf("Failed to save password to keyring for %s@%s: %s", h.User, h.Addr(), err)
		return
	}
	log.Printf("Password saved to keyring for %s@%s", h.User, h.Addr())
}

// handleDeleteHost implements DELETE /api/hosts/{id}.
func (server *Server) handleDeleteHost(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	// 删除前先取记录,删除后清理不再被引用的 keyring 密码/口令。
	old, _ := server.inventory.Get(id)
	if err := server.inventory.Remove(id); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	// 主机删除时释放其常驻转发连接与转发(ADR-0007)
	server.forwardHosts.release(id)
	server.forgetHostSecrets(old)
	log.Printf("Host removed: %s", id)
	w.WriteHeader(http.StatusNoContent)
}
