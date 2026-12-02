package api

import (
	"log"

	"github.com/gausszhou/gossh/internal/host"
	"github.com/gausszhou/gossh/internal/utils"
)

// Keyring 条目的键是凭据身份,不是主机 id:密码按 user@addr 键控,私钥
// 口令按私钥路径键控(见 sshx.Secrets)。所以删除或改绑主机时,必须确认
// 清单里没有其他主机仍引用同一身份,只有最后一个引用消失才清理 —— 否则
// 两台主机共用同一密码/私钥时会误删仍在使用中的凭据。

// passwordMayBeUsedBy reports whether a host authenticates with a password,
// either explicitly or through the default fallback chain.
func passwordMayBeUsedBy(h *host.Host) bool {
	switch h.Credential.Kind {
	case host.CredPassword, host.CredDefault, "":
		return true
	}
	return false
}

// passwordIdentityReferenced reports whether any remaining host uses the
// same user@addr with password-capable credentials.
func (server *Server) passwordIdentityReferenced(addr, user string) bool {
	for _, h := range server.inventory.List() {
		if h.User == user && h.Addr() == addr && passwordMayBeUsedBy(h) {
			return true
		}
	}
	return false
}

// keyPathReferenced reports whether any remaining key-credential host uses
// the same private key path. Paths are compared after "~/" expansion, which
// is also how the passphrase entries are keyed.
func (server *Server) keyPathReferenced(keyPath string) bool {
	want := utils.Expand(keyPath)
	for _, h := range server.inventory.List() {
		if h.Credential.Kind != host.CredKey || h.Credential.KeyPath == "" {
			continue
		}
		if utils.Expand(h.Credential.KeyPath) == want {
			return true
		}
	}
	return false
}

// forgetPassword removes the keyring password for user@addr once no host
// references that identity any more.
func (server *Server) forgetPassword(addr, user string) {
	if server.passwordIdentityReferenced(addr, user) {
		return
	}
	// 条目可能从未保存过:先确认存在,避免每次改绑/删除都做一次无谓的
	// keyring 删除,日志也不会谎称"已删除"。
	if _, ok, _ := server.secrets.GetPassword(addr, user); !ok {
		return
	}
	if err := server.secrets.DeletePassword(addr, user); err != nil {
		log.Printf("Failed to remove keyring password for %s@%s: %s", user, addr, err)
		return
	}
	log.Printf("Keyring password removed for %s@%s (no host references it)", user, addr)
}

// forgetPassphrase removes the keyring passphrase for keyPath once no host
// references that key any more.
func (server *Server) forgetPassphrase(keyPath string) {
	if keyPath == "" || server.keyPathReferenced(keyPath) {
		return
	}
	if _, ok, _ := server.secrets.GetPassphrase(keyPath); !ok {
		return
	}
	if err := server.secrets.DeletePassphrase(keyPath); err != nil {
		log.Printf("Failed to remove keyring passphrase for %s: %s", keyPath, err)
		return
	}
	log.Printf("Keyring passphrase removed for %s (no host references it)", keyPath)
}

// forgetHostSecrets cleans up after a host record was deleted: both
// identities the record owned are dropped when they are orphaned.
func (server *Server) forgetHostSecrets(old *host.Host) {
	if old == nil || host.IsLocal(old.ID) {
		return
	}
	server.forgetPassword(old.Addr(), old.User)
	server.forgetPassphrase(old.Credential.KeyPath)
}

// forgetReplacedHostSecrets cleans up identities an update moved away from:
// only the password identity (addr/user) and the private key path that
// actually changed are candidates. The reference checks keep anything the
// updated record — or another host — still uses.
func (server *Server) forgetReplacedHostSecrets(old, updated *host.Host) {
	if old == nil || updated == nil || host.IsLocal(old.ID) {
		return
	}
	if old.Addr() != updated.Addr() || old.User != updated.User {
		server.forgetPassword(old.Addr(), old.User)
	}
	if old.Credential.KeyPath != "" && utils.Expand(old.Credential.KeyPath) != utils.Expand(updated.Credential.KeyPath) {
		server.forgetPassphrase(old.Credential.KeyPath)
	}
}
