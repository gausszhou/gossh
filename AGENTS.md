# AGENTS.md

本文件给在本仓库工作的 AI coding agent。它只列入口、命令和容易踩的约束；领域语义以 `CONTEXT.md` 与 `docs/` 为准。

## 项目概览

GoSSH 是一个本地运行的 Go 服务端 + 浏览器 UI 的 SSH 会话管理器。前端（Vue 3 + Vite + xterm.js）构建后经 `go:embed` 内嵌进单一二进制。

- 工具链：Go 1.26（见 `go.mod`）、Node 18+（CI 用 22）、pnpm 11。
- 默认构建与测试均为 `CGO_ENABLED=0`；唯一用到 cgo 的是 Linux 桌面托盘 / AppImage（见 ADR-0006）。

### 目录

| 路径 | 职责 |
|---|---|
| `cmd/` | CLI 子命令（`serve` / `app` / `hosts` / `session` / `known-hosts` / `secrets` / `title` 等）；除 `serve`/`app`/`version` 外都是驱动运行中服务端的无状态客户端 |
| `internal/api` | HTTP/WS 路由、令牌鉴权、主机/会话/转发/粘贴处理器、静态资源嵌入（`embed.go`） |
| `internal/session` | 会话注册表与生命周期：抢占、空闲淘汰、输出尾屏重放 |
| `internal/terminal` | webtty 二进制帧协议（单会话帧 + 多路复用路由帧） |
| `internal/sshtty` | `session.Terminal` 的 SSH 远端 PTY 实现 |
| `internal/localtty` | `session.Terminal` 的本地服务器实现（Unix `/dev/ptmx`、Windows ConPTY） |
| `internal/sshx` | SSH 直连拨号、认证、TOFU 主机密钥、keyring 凭据 |
| `internal/host` | 主机清单与主机级转发模型 |
| `internal/capture` | 屏幕镜像、VT 仿真与 PNG 渲染（Agent 读屏数据源） |
| `apps/web` | 浏览器 UI（页签、主机列表、WS 多路复用、xterm 桥接） |
| `docs/` | ADR（`docs/adr/`）与设计文档（`docs/design/`） |

## 权威文档

- `CONTEXT.md`：领域术语与语义的唯一术语表。改动领域概念时**立即**同步更新（只写术语，不写实现细节）；不要使用其中 `_避免使用_` 列出的词。
- `docs/adr/`：已定架构决策（0001–0008：客户端生成 session id、Web UI、gotty 底座、TOFU、令牌姿态、桌面形态、主机级常驻转发、本地服务器）。按现有最大编号递增命名新 ADR；只在决策难以回退、缺少上下文会令人困惑、且确有真实取舍时才写。
- `docs/design/ws-multiplex.md`：WebSocket 多路复用协议（帧格式、消息类型、Attach/抢占、延迟测量）。改协议或延迟/心跳语义必须同步此文档。
- `docs/design/agent-driving-api.md`：Agent 驱动 REST 契约（读屏/等待/注入输入）与会话 CLI。
- `docs/design/vscode-style-ui-guide.md`：UI 样式指导。
- `README.md` 与 `README.zh.md`：用户文档，用户可见行为或 CLI 变化要成对同步（英文 + 中文）。
- `docs/removed-features.md`：已移除能力，避免误加回来。

## 常用命令

```sh
make install    # pnpm install（workspace）
make build      # 前端构建 → 拷贝到 internal/api/static → ./build/gossh
make static     # 只重建前端并拷贝嵌入资源（不编译 Go）
make test       # go vet + gofmt + go test + 前端 Node 单测
make release    # 五平台二进制 + tar.gz + sha256sums.txt

# 前端
pnpm --filter gossh-frontend build
pnpm --filter gossh-frontend exec vue-tsc --noEmit

# Windows 交叉编译冒烟（CI 会跑）
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o /dev/null .
```

注意事项：

- **干净检出先 `make build` 再 `make test`**：`internal/api/embed.go` 用 `//go:embed all:static`，而 `internal/api/static` 与 `apps/web/dist` 都是构建产物（已 gitignore），不存在时 Go 编译/测试失败。CI 顺序也是先 `make build` 再 `make test`。
- `make test` 的 fmt 只检查 `git ls-files '*.go'`；格式问题直接 `gofmt -w`。
- `pnpm dev:web` 只起 Vite，没有 Go API/WS，不能替代 `make build`；完整前端验证 = 类型检查 + `make build`（或 `make static`）+ `make test`（含前端 Node 单测）。
- 不要手改、不要提交构建产物（`apps/web/dist`、`internal/api/static`），一律重新生成。
- 真实 SSH 端到端冒烟：`scripts/smoke.sh`（需要本机 sshd 在跑）。
- `make test` 还运行前端轻量 Node 单测（`apps/web/test/*.test.mjs`，用 workspace 的 `typescript` 转译纯 TS 辅助模块，无需浏览器）；其余前端行为靠 `vue-tsc --noEmit`、构建和必要的 `scripts/smoke.sh` 验证。

## 不可破坏的约束

### 协议与前端

- 浏览器只开**一条共享 WebSocket**（`apps/web/src/utils/multiplexer.ts`），帧头为 `16B session_id + 1B type + 2B len + payload`；`session_id` 全 0 表示连接级。每个会话对应一个逻辑 `SessionChannel`（`session-channel.ts`）。唯一例外是屏幕分享信令 `/share/publish` 与 `/share/watch`（见 ADR-0009）：观看页没有访问令牌、无法复用 `/ws`，这两条窄通道只中继 SDP/ICE，不得再新增其它 WebSocket。
- 服务端 `internal/terminal/protocol.go` 与浏览器 `apps/web/src/utils/session-channel.ts` 是同一协议的两端，必须同步改；有跨语言夹具测试（`internal/api/ws_multiplex_test.go` 的 `TestGoDecodesWhatTheBrowserEncodes` 等）与浏览器解码单测（`apps/web/test/latency.test.mjs`，经 `pnpm --filter gossh-frontend test` 运行），新增/修改帧类型必须补两端测试。
- 连接级 `'2'` 两个方向共用同一字节：浏览器发 Ping，服务端回 Pong；浏览器收到连接级 `'2'` 只能当 Pong，**绝不回包**（否则两边互相回 Pong 形成无限反射）。
- 旧单会话路径 `/ws?session_id=` 是有意保留的过渡兼容路径（见 `ws-multiplex.md` §9）；除非任务明确要求，不要删除。
- 终端初始化顺序、`SetReplayDone` 与上行输入门控（`apps/web/src/utils/ws.ts`）、输出重放（`internal/session/session.go`）互相耦合；改输入/输出/重放路径先读对应注释与测试，别提前打开上行输入。
- 前端是 Vue 3 `<script setup lang="ts">`。用户可见文案统一放 `apps/web/src/utils/i18n.ts`，中文和英文都要补齐；API 调用走 `apps/web/src/utils/api.ts`（令牌由 `getToken` 提供）；除 ADR-0009 的屏幕分享信令外不要另开 WebSocket。

### 领域与后端

- 主机清单是唯一事实来源：`hosts.json` 由服务端持有，浏览器与 CLI 一律经 HTTP API 修改；不要直接读写 `~/.gossh` 下的文件或绕过 API。
- 本地服务器是内置虚拟记录（id 为 `local`）：不落盘进 `hosts.json`，不可编辑/转发/删除，只能连接。它没有 SSH 连接；任何涉及 SSH、转发或主机侧能力的代码路径都必须显式处理它，不要当作普通主机。
- 主机级端口转发常驻在每台主机的独立转发连接上，不随会话生灭；会话级转发挂在会话自己的 SSH 连接上（见 ADR-0007）。不要混淆两者的生命周期。
- 凭据：密码与私钥口令只进系统 keyring 或内存，绝不持久化明文；CLI 拒绝字面量 `--token VALUE`（用 `--token -`、`GOSSH_TOKEN` 或令牌文件）；密钥类输入优先 `--secret -` 从 stdin 读，不要鼓励把密钥放进命令行参数。
- 主机密钥走 TOFU（`~/.gossh/known_hosts`）；指纹不匹配必须拒绝连接。
- 鉴权：API 与 WS 都要求访问令牌（`Authorization: Bearer` / `X-Gossh-Token` / `?token=`，或由 launch ticket 换取的 HttpOnly 会话 Cookie；令牌常量时间比较）；配置 `--ws-origin` 后 WS 握手额外校验 Origin；默认仅监听 `127.0.0.1`。不要把令牌写进日志或放宽默认值来方便调试。默认值/安全模型见 README 安全模型与 ADR-0004、ADR-0005。
- 本地服务器会在运行 gossh 的机器上执行任意命令，这是已知设计；不要新增绕过令牌的本地接口。
- 会话生命周期（抢占通知 `'E' 0x01` 且不自动重连、销毁 `'E' 0x02`、空闲淘汰、输出环重放）由 `internal/session` 管理，改动前先读 `ws_multiplex_test.go`、`manager_test.go`、`session_test.go` 和源码注释。
- `internal/session` 不直接 import `internal/capture`，通过 `ScreenMirror` 接口由 api 层注入；保持分层方向 `internal/api → internal/session → internal/terminal`，不要引入循环依赖。
- 平台差异写在带 build tag 后缀的文件里（`*_windows.go` / `*_unix.go` 等），并保持 Windows 交叉编译通过（CI 有专门步骤）。
- `~/.gossh` 下已有数据（`hosts.json`、`known_hosts`、`sessions.json`、`title.json`、`config.json`）要保持向后兼容；新增字段要让旧数据以零值正常工作。

## 提交规范

采用约定式提交：`<type>(<scope>): <描述>`。

- `type` 用英文小写：`feat` / `fix` / `docs` / `test` / `refactor` / `perf` / `build` / `ci` / `chore`。
- `scope` 可选，用英文小写标识模块（如 `web`、`api`、`cli`、`session`）。
- 描述部分优先使用中文（例如 `feat(web): 侧栏折叠状态持久化`）；已有英文提交可保持原样，不要求回改历史。
- 正文（可选）用中文分条说明动机与影响。

## 编码与工作方式

- Go 代码必须 gofmt；注释与领域文档多为中文，保持同风格。新行为要有测试：Go 单测与实现同包，HTTP/WS 集成测试用 `httptest` + `coder/websocket`（参考 `internal/api/ws_multiplex_test.go`）。
- 不做任务无关的重构或格式化。删除兼容路径（例如旧单会话 WS 协议）、改默认值、改磁盘格式都属于需要先和用户确认的变更。
- 新增依赖前先确认必要性，并保证 `CGO_ENABLED=0` 下跨平台可编译、不破坏单一二进制交付。
- 改动用户可见行为时同步文档：`README.md` + `README.zh.md`；涉及协议/语义时同步 `docs/design/`、相关 ADR 与 `CONTEXT.md`。
- 除非用户明确要求，不要 `git commit`、`git push` 或改写 git 历史。
- 完成任务前按改动范围运行构建与测试；因环境原因（缺静态资源、网络、sshd）无法验证的部分要如实说明。
