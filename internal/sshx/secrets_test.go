package sshx

import (
	"testing"

	"github.com/gausszhou/gossh/internal/utils"
)

// 口令的键必须与拨号时查找的路径一致:auth.go 会用展开后的路径去取,
// 因此 "~/" 写法与展开写法要落到同一条目。
func TestPassphraseTildeKeyIsNormalized(t *testing.T) {
	s := &Secrets{} // 内存实现:不依赖 OS keyring,测试在 CI/无 D-Bus 环境同样成立
	raw := "~/.ssh/id_ed25519"
	abs := utils.Expand(raw)

	if err := s.SetPassphrase(raw, "pp"); err != nil {
		t.Fatalf("set: %s", err)
	}
	if got, ok, err := s.GetPassphrase(abs); err != nil || !ok || got != "pp" {
		t.Fatalf("lookup by expanded path: %q %v %v", got, ok, err)
	}
	if got, ok, _ := s.GetPassphrase(raw); !ok || got != "pp" {
		t.Fatalf("lookup by raw path: %q %v", got, ok)
	}

	// 写入应只落在规范化键上,不再新增字面 "~/" 条目。
	if _, ok, _ := s.get(passphraseKeyPrefix + raw); ok {
		t.Fatalf("literal %q key must not be written any more", raw)
	}
	if _, ok, _ := s.get(passphraseKeyPrefix + abs); !ok {
		t.Fatalf("canonical key %q missing", abs)
	}
}

// 旧版本按字面路径写入的条目仍应能读到,并在删除时一起清掉。
// 拨号侧始终用展开后的绝对路径查找,所以这里验证的正是"旧 ~/ 条目、
// 新绝对路径查询"这一迁移场景。
func TestPassphraseLegacyLiteralEntryStillResolves(t *testing.T) {
	t.Setenv("HOME", "/home/testuser")
	s := &Secrets{}
	raw := "~/.ssh/id_ed25519"
	abs := utils.Expand(raw)
	if err := s.set(passphraseKeyPrefix+raw, "legacy"); err != nil {
		t.Fatalf("seed legacy entry: %s", err)
	}

	if got, ok, _ := s.GetPassphrase(abs); !ok || got != "legacy" {
		t.Fatalf("legacy entry must still resolve: %q %v", got, ok)
	}

	if err := s.DeletePassphrase(abs); err != nil {
		t.Fatalf("delete: %s", err)
	}
	if _, ok, _ := s.get(passphraseKeyPrefix + raw); ok {
		t.Fatalf("legacy literal entry must be swept on delete")
	}
	if _, ok, _ := s.get(passphraseKeyPrefix + abs); ok {
		t.Fatalf("canonical entry must be gone")
	}
}
