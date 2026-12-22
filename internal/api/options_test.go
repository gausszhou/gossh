package api

import (
	"testing"

	"github.com/gausszhou/gossh/internal/config"
)

// TestWebSocketCompressionDefaultsOn 验证 --ws-compress 的默认值来自
// Options 的 default 标签:默认启用压缩,避免默认配置退化回明文。
func TestWebSocketCompressionDefaultsOn(t *testing.T) {
	var opts Options
	if err := config.ApplyDefaultValues(&opts); err != nil {
		t.Fatalf("apply defaults: %s", err)
	}
	if !opts.WSCompress {
		t.Fatal("WSCompress should default to true")
	}
}
