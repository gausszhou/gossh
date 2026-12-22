OUTPUT_DIR := ./build
GIT_COMMIT := $(shell git rev-parse HEAD 2>/dev/null | cut -c1-7)
# 版本单一来源:git describe --tags 派生(v2.1.0 格式 tag);非 git 环境兜底 2.0.0。
VERSION    ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo 2.0.0)
LDFLAGS    := -X github.com/gausszhou/gossh/cmd.Version=$(VERSION) -X github.com/gausszhou/gossh/cmd.CommitID=$(GIT_COMMIT)

# 构建矩阵:资产命名 gossh-{os}-{arch}[.exe],与 install.sh / self update 的
# 映射保持一致;windows 输出 .exe。压缩交给 tar.gz 打包(gzip 对未压缩
# 二进制有效;不再使用 UPX——已压过的资产再 gzip 无收益,且 UPX 会破坏
# macOS 签名)。
PLATFORMS := linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64

# Default target: 单平台开发构建;多平台发布请显式执行 `make release`
.DEFAULT_GOAL := build

.PHONY: all build release appimage frontend static test vet fmt clean install checksums

all: frontend static release

build: frontend static
	@mkdir -p $(OUTPUT_DIR)
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS) -s -w" -o $(OUTPUT_DIR)/gossh .

# release 产出:5 平台原始二进制 + 各平台 tar.gz 压缩包(博客与脚本都发布,
# 压缩包供 install.sh 下载,体积小、网络友好;原始二进制供手动下载)。
release: frontend static
	@mkdir -p $(OUTPUT_DIR)
	@for platform in $(PLATFORMS); do \
		os=$${platform%/*}; \
		arch=$${platform#*/}; \
		ext=""; \
		if [ "$$os" = "windows" ]; then ext=".exe"; fi; \
		out=$(OUTPUT_DIR)/gossh-$$os-$$arch$$ext; \
		echo "Building $$os/$$arch..."; \
		CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -trimpath \
			-ldflags "$(LDFLAGS) -s -w" \
			-o $$out .; \
		echo "Packing gossh-$$os-$$arch$$ext.tar.gz..."; \
		tar -czf "$(OUTPUT_DIR)/gossh-$$os-$$arch$$ext.tar.gz" -C "$(OUTPUT_DIR)" "gossh-$$os-$$arch$$ext"; \
	done
	@$(MAKE) checksums
	@echo "Release assets:"; ls -la $(OUTPUT_DIR)

# checksums (re)writes sha256sums.txt for every gossh-* file currently in
# build/. Run it after optional artifacts (e.g. the AppImage) are built, not
# just from `make release`: a manifest generated too early silently omits
# assets that are uploaded later.
checksums:
	@mkdir -p $(OUTPUT_DIR)
	@echo "Writing sha256sums.txt..."; \
	cd $(OUTPUT_DIR) && sha256sum gossh-* > sha256sums.txt

# 桌面形态(Linux AppImage):需要 cgo(GTK/AppIndicator)与 appimagetool
# (见 scripts/build-appimage.sh)。release CI 只构建 amd64——arm64 需要交叉
# 工具链(目标架构 GTK 头 + 交叉 gcc/pkg-config),已暂缓(见 ADR-0006 与
# release.yml 注释)。本 target 两个架构都试,因此 arm64 只在具备交叉工具链
# 的机器上能通过;CI 走的是同一个脚本的 amd64 分支。
appimage: frontend static
	@bash scripts/build-appimage.sh amd64
	@bash scripts/build-appimage.sh arm64

# Install all frontend workspace dependencies (pnpm workspace: apps/web)
install:
	pnpm install

# Build frontend: Vite + Vue 3 + xterm.js v5 + WebGL (apps/web)
frontend:
	pnpm --filter gossh-frontend build

# docs site removed (VitePress): 文档以 Markdown 形式留在 README 与 docs/,
# 不再有站点构建 target

# Copy vite build 产物(含 public/favicon.png)into internal/api/static for go:embed
static: frontend
	@mkdir -p internal/api/static
	cp apps/web/dist/index.html internal/api/static/index.html
	cp apps/web/dist/main.js internal/api/static/main.js
	cp apps/web/dist/favicon.png internal/api/static/favicon.png

# vet/test 固定 CGO_ENABLED=0:desktop 的 cgo 托盘(linux && cgo)需要
# libayatana-appindicator3 头文件,无头文件的机器/CI 上 vet/test 会失败;
# nocgo 桩与所有单测均不依赖 cgo,发布构建(AppImage)走独立 cgo 步骤。
test: vet fmt
	CGO_ENABLED=0 go test ./...
	pnpm --filter gossh-frontend test

# 浏览器引擎端到端测试(需本机有 Chrome/Chromium;CI 不跑,见 ci.yml)
# test-browser removed (browser e2e trimmed)

vet:
	CGO_ENABLED=0 go vet ./...

# 只查本仓「跟踪的」Go 文件,而不是 gofmt -l .:仓库根下可能残留沙箱跑测试
# 时落下的 Go 模块缓存(如 .workbuddy/gomodcache),它不是本仓源码,却会被
# 递归扫进来并计入格式门禁。
GOFMT_FILES := $(shell git ls-files '*.go')

fmt:
	@test -n "$(GOFMT_FILES)" || (echo "no tracked Go files found"; exit 1)
	@test -z "$$(gofmt -l $(GOFMT_FILES))" || (echo "gofmt errors:"; gofmt -l $(GOFMT_FILES); exit 1)

clean:
	rm -rf $(OUTPUT_DIR)
	rm -rf internal/api/static apps/web/dist node_modules apps/web/node_modules
