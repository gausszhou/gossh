#!/bin/sh
#
# gossh 一键安装脚本
#
#   curl -fsSL https://raw.githubusercontent.com/gausszhou/gossh/main/scripts/install.sh | sh
#   # 指定版本 / 安装前缀 / 镜像仓库:
#   #   sh install.sh --version v0.0.2 --prefix ~/.local --repo owner/gossh
#
# 覆盖平台:Linux / macOS / Windows(**Git Bash**、MSYS2、Cygwin 的 sh 环境)。
# 流程:探测平台架构 → 取发布信息(latest 或 --version)→ 下载二进制
# 压缩包(tar.gz,体积小、针对 GitHub 网络慢优化)与 sha256sums.txt →
# 校验压缩包(没有可用的 SHA-256 工具时中止;校验和不一致也中止)→
# 本地解压 → 安装到 --prefix
# (默认 $HOME/.local/bin,用户目录,不请求 sudo)。
#
# 私有部署:GOSSH_UPDATE_URL 指向一个「GitHub release 同形状」的 JSON 索引
# (静态站点可托管),脚本改从该地址取版本与资产 URL。
set -eu

VERSION="${GOSSH_VERSION:-}"
PREFIX="${GOSSH_PREFIX:-$HOME/.local}"
REPO="${GOSSH_REPO:-gausszhou/gossh}"

usage() {
    sed -n '2,14p' "$0"
    echo
    echo "options:"
    echo "  --version <tag>    Target version tag, e.g. v0.0.2 (default: latest release)"
    echo "  --prefix <dir>     Install prefix (default: \$HOME/.local, binary at <prefix>/bin/gossh)"
    echo "  --repo <owner/name> GitHub repository to fetch from (default: gausszhou/gossh)"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --version) VERSION="$2"; shift 2 ;;
        --prefix) PREFIX="$2"; shift 2 ;;
        --repo) REPO="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "unknown option: $1" >&2; usage; exit 1 ;;
    esac
done

# --- 平台/架构探测(与 Makefile 矩阵命名对齐 gossh-{os}-{arch}[.exe]) ---
# Git Bash / MSYS2 / Cygwin 的 uname -s 返回 MINGW64_NT-... / MSYS_NT-... / CYGWIN_NT-...
OS="$(uname -s 2>/dev/null || true)"
case "$OS" in
    Linux) GOOS=linux ;;
    Darwin) GOOS=darwin ;;
    MINGW*|MSYS*|CYGWIN*) GOOS=windows ;;
    *) echo "unsupported OS: $OS (install.sh covers Linux/macOS, and Windows via Git Bash/MSYS2)" >&2; exit 1 ;;
esac
MACH="$(uname -m 2>/dev/null || true)"
case "$MACH" in
    x86_64|amd64) GOARCH=amd64 ;;
    aarch64|arm64) GOARCH=arm64 ;;
    *) echo "unsupported architecture: $MACH (releases cover amd64/arm64)" >&2; exit 1 ;;
esac
PLATFORM="gossh-$GOOS-$GOARCH"
# Windows 的二进制与压缩包资产均带 .exe 后缀(Makefile 的 $$ext 拼接,
# 即 gossh-windows-amd64.exe.tar.gz);安装目标名同样带 .exe
# (否则 Windows 无法执行)。
if [ "$GOOS" = windows ]; then
    PLATFORM="$PLATFORM.exe"
    BIN="gossh.exe"
else
    BIN="gossh"
fi
# 下载资产为 tar.gz 压缩包(体积小、网络友好),本地解压得到二进制
ASSET="$PLATFORM.tar.gz"

# --- 取发布信息 ----------------------------------------------------------
BASE_URL="https://github.com/$REPO/releases"
if [ -n "${GOSSH_UPDATE_URL:-}" ]; then
    # 私有镜像:JSON 形如 { "tag_name": "v0.0.2", "assets": [ { "name": "gossh-windows-amd64.exe.tar.gz", "browser_download_url": "..." } ] }
    RELEASE_JSON="$(curl -fsSL "$GOSSH_UPDATE_URL")"
elif [ -n "$VERSION" ]; then
    RELEASE_JSON="$(curl -fsSL "$BASE_URL/download/$VERSION/release.json" 2>/dev/null || true)"
    [ -n "$RELEASE_JSON" ] || RELEASE_JSON="{\"tag_name\":\"$VERSION\"}"
else
    RELEASE_JSON="$(curl -fsSL "$BASE_URL/latest/download/release.json" 2>/dev/null || true)"
    if [ -z "$RELEASE_JSON" ]; then
        # release 资产未挂 release.json 时,退化为最新 tag API
        RELEASE_JSON="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest")"
    fi
fi

TAG="$(echo "$RELEASE_JSON" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
if [ -z "$TAG" ]; then
    if [ -n "$VERSION" ]; then TAG="$VERSION"; else
        echo "failed to resolve the latest release tag for $REPO" >&2
        exit 1
    fi
fi
echo "installing gossh $TAG ($GOOS/$GOARCH)"

# 从 release.json 解析资产 URL(带 @name 锚点避免误配);没有则回退到标准下载路径
ASSET_URL="$(echo "$RELEASE_JSON" | tr '\n' ' ' | sed -n "s/.*\"name\":\"$ASSET\"[^}]*\"browser_download_url\":\"\([^\"]*\)\".*/\1/p" | head -1)"
if [ -z "$ASSET_URL" ]; then
    ASSET_URL="$BASE_URL/download/$TAG/$ASSET"
    CHECKSUM_URL="$BASE_URL/download/$TAG/sha256sums.txt"
else
    CHECKSUM_URL="$(echo "$RELEASE_JSON" | tr '\n' ' ' | sed -n 's/.*"name":"sha256sums.txt"[^}]*"browser_download_url":"\([^"]*\)".*/\1/p' | head -1)"
    [ -n "$CHECKSUM_URL" ] || CHECKSUM_URL="$BASE_URL/download/$TAG/sha256sums.txt"
fi

# --- 下载与校验 ----------------------------------------------------------
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "downloading $ASSET ..."
curl -fL --retry 3 --retry-delay 1 -o "$TMP/$ASSET" "$ASSET_URL"
curl -fsSL -o "$TMP/sha256sums.txt" "$CHECKSUM_URL" || true

# sha256_of prints the SHA-256 of one file using whichever portable tool is
# available: GNU coreutils (Linux/Git Bash), macOS shasum, or openssl. A
# missing tool must abort rather than silently install an unverified archive.
sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
    elif command -v openssl >/dev/null 2>&1; then
        openssl dgst -sha256 "$1" | awk '{print $NF}'
    else
        echo "no SHA-256 tool found (need sha256sum, shasum, or openssl)" >&2
        return 1
    fi
}

VERIFIED=false
if [ -s "$TMP/sha256sums.txt" ]; then
    EXPECTED="$(awk -v asset="$ASSET" '$2 == asset {print $1} $1 == asset && NF == 2 {print $2}' "$TMP/sha256sums.txt" | head -1)"
    if [ -z "$EXPECTED" ]; then
        echo "checksum file exists but has no entry for $ASSET; aborting (do not install unverified binaries)" >&2
        exit 1
    fi
    if ! ACTUAL="$(sha256_of "$TMP/$ASSET")"; then
        echo "cannot verify $ASSET without a SHA-256 tool; aborting" >&2
        exit 1
    fi
    if [ "$EXPECTED" != "$ACTUAL" ]; then
        echo "checksum mismatch for $ASSET:" >&2
        echo "  expected: $EXPECTED" >&2
        echo "  actual:   $ACTUAL" >&2
        exit 1
    fi
    VERIFIED=true
    echo "checksum verified"
else
    echo "WARNING: sha256sums.txt unavailable (offline mirror?); skipping verification" >&2
fi
if [ "$VERIFIED" = false ]; then
    echo "WARNING: installing without checksum verification. Confirm the release URL is trustworthy." >&2
fi

# --- 解压并安装 --------------------------------------------------------
BINDIR="$PREFIX/bin"
mkdir -p "$BINDIR"
# tar 在 Linux/macOS/Git Bash 均可用;解压出平台二进制。
# 包内成员名为 gossh-{os}-{arch}[.exe],与 $BIN(gossh/gossh.exe)不同,
# 按前缀找到实际文件再安装。
echo "extracting $ASSET ..."
tar -xzf "$TMP/$ASSET" -C "$TMP"
BINARY="$(find "$TMP" -maxdepth 1 -type f -name 'gossh-*' | head -1)"
if [ -z "$BINARY" ] || [ ! -f "$BINARY" ]; then
    echo "installed archive contains no gossh binary; aborting" >&2
    exit 1
fi
chmod +x "$BINARY" || true   # Git Bash 下对 .exe 执行 chmod 可能是 no-op
mv -f "$BINARY" "$BINDIR/$BIN"

# --- 4. PATH 注册到 ~/.bashrc(幂等:同一行已存在则跳过) ------------------
BASHRC="${HOME}/.bashrc"
LINE="export PATH=\"${BINDIR}:\$PATH\""
if grep -qsF -- "$LINE" "$BASHRC" 2>/dev/null; then
    echo "PATH 已注册:$LINE(已存在于 $BASHRC,跳过)"
else
    if printf '\n# gossh: 安装目录加入 PATH\n%s\n' "$LINE" >> "$BASHRC" 2>/dev/null; then
        echo "已把 $LINE 写入 $BASHRC"
    else
        echo "warning: 无法写入 $BASHRC,请手动添加:$LINE" >&2
    fi
fi

# --- 4b. 保证 login shell 也加载 ~/.bashrc(幂等) ------------------------
# Git Bash 等以 login shell 启动:若用户已有 ~/.profile 而没有
# ~/.bash_profile,登录时只读 ~/.profile,~/.bashrc 里的 PATH 不会生效
# (Git Bash 默认只在「仅有 ~/.bashrc」时自动生成桥接 ~/.bash_profile)。
# 这里若 ~/.profile 存在,则幂等补一行 . ~/.bashrc(仅当其未引用 bashrc 时)。
PROFILE="${HOME}/.profile"
if [ -f "$PROFILE" ]; then
    if grep -qs 'bashrc' "$PROFILE"; then
        echo "~/.profile 已引用 .bashrc,跳过"
    elif printf '\n# gossh: login shell 加载 ~/.bashrc\n. "$HOME/.bashrc"\n' >> "$PROFILE" 2>/dev/null; then
        echo "已在 $PROFILE 补一行 . ~/.bashrc"
    else
        echo "warning: 无法写入 $PROFILE,请手动添加:. \"\$HOME/.bashrc\"" >&2
    fi
fi

# --- 5. 提示生效 ----------------------------------------------------------
"$BINDIR/$BIN" version

cat <<EOF

installed: $BINDIR/$BIN ($TAG)

使用:
  gossh serve            # 启动并打印带令牌的 URL,浏览器打开即用
  gossh hosts add ...    # 添加主机(或浏览器里填表)

PATH 已注册到 $BASHRC,新开终端即生效;当前终端手动生效:
  source ~/.bashrc
EOF