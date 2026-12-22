# WebSocket 连接复用与二进制路由协议设计

> 状态：已实现（v0.3.0 后的当前协议）
> 关联：`internal/api/ws_handler.go`（`handleWS` 分派两种协议、`wsRouter`
> 与 `virtualConn` 实现多路复用）、
> `internal/session/session.go`（附着与抢占状态机）、
> `internal/terminal/protocol.go`（帧编解码，含 §2.1 的路由帧）、
> `apps/web/src/utils/multiplexer.ts`（浏览器侧单连接）、
> `apps/web/src/utils/session-channel.ts`（浏览器侧逻辑通道 + 编解码）、
> ADR-0001（会话 id 由客户端生成）、ADR-0002（用 Web UI 承载会话管理）、
> ADR-0005（访问令牌姿态）
>
> **与初稿的一处偏差**：§4 原计划「旧的 `/ws?session_id=xxx` 端点移除」，
> 实际采用**双协议并存**——带 `?session_id=` 走旧的单会话路径，不带则走
> 多路复用。前端是本仓库唯一消费者，等新路径稳定后再删旧协议（见 §9）。

## 1. 背景与动机

当前前端为每个会话建立一条 WebSocket（`/ws?session_id=xxx`，每会话单
连接），存在两个问题：

1. **浏览器同域 WebSocket 连接数上限**（约 6 条）：前端升级为
   "v-show 常驻视图"后，每个打开过的会话各占一条连接，实际同时打开
   的会话上限被浏览器卡死，与 `--max-session 10` 的模型冲突。
2. **连接与视图生命周期强耦合**：切换页签（v-show）时连接需常驻，
   但 N 个会话 = N 条 TCP 连接的开销与上限都不划算。

**目标**：浏览器与 GoTTY 之间只保留 **1 条 WebSocket 连接**，连接内
通过二进制帧携带 `session_id` 进行多路路由；会话的"单连接 + 抢占"
语义从"物理连接"提升为"连接内逻辑通道"。

## 2. 协议设计

### 2.1 帧格式

```
+------------------+------+-------+-------------+
| session_id (16B) | type | len(2B BE) | payload |
+------------------+------+-------+-------------+
```

- `session_id`：会话标识，固定 **16 字节 ASCII**（base36 小写 `0-9a-z`。
  由客户端生成，见 ADR-0001；服务端只在缺省时用 `utils.RandomString(16)`
  兜底，入参校验见 `utils.IsValidSessionID`）。`session_id` 全 `0x00`
  表示**连接级消息**。
- `type`：1 字节消息类型（复用既有 webtty 消息类型：`'1'`~`'5'`，
  多路复用新增 `'A'`/`'D'`/`'a'`/`'b'`/`'E'`；`'0'` 是 webtty 既有的
  UnknownInput/UnknownOutput，**不是**本次新增的类型，路由层对它不做
  特殊处理）。
- `len`：payload 长度，2 字节大端（payload ≤ 65535）。
- WebSocket 帧类型仍为 BinaryMessage，子协议仍为 `webtty`。

### 2.2 消息类型

| 层级 | type | 方向 | payload | 说明 |
|---|---|---|---|---|
| 连接级 | `'2'` (0x32) | C→S / S→C | — | Ping / Pong（保活 + RTT 测量） |
| 会话级 | `'A'` (0x41) | C→S | 可选 JSON `{cols,rows}` | **Attach**：附着到指定会话（抢占语义见 §3） |
| 会话级 | `'D'` (0x44) | C→S | — | **Detach**：主动分离（关闭视图时发送） |
| 会话级 | `'a'` (0x61) | S→C | — | Attach OK（此后开始推帧） |
| 会话级 | `'b'` (0x62) | S→C | 原因短语 | Attach 失败（会话不存在/已销毁） |
| 会话级 | `'E'` (0x45) | S→C | 1 字节 status | 会话事件：`0x01`=被抢占，`0x02`=已销毁，`0x03`=进程自行退出 |
| 会话级 | `'1'` (0x31) | C→S / S→C | 原始字节 | Input / Output |
| 会话级 | `'3'` (0x33) | C→S / S→C | JSON / 字符串 | ResizeTerminal / SetWindowTitle |
| 会话级 | `'4'` (0x34) | S→C | JSON | SetPreferences |
| 会话级 | `'5'` (0x35) | S→C | JSON | SetReconnect |
| 会话级 | `'6'` (0x36) | S→C | — | SetReplayDone（附着时输出尾部重放结束的握手标记，客户端据此开启输入上行） |
| 会话级 | `'7'` (0x37) | S→C | JSON 数字(ms) / 空 | SetHostLatency：gossh 服务端 ↔ 主机 RTT；空 payload = 未知（见 §2.4） |

> 旧单会话协议中"会话由 URL `?session_id=` 指定"的语义取消，改为
> Attach 帧显式声明。其余消息类型字节与旧协议完全一致，会话层编解码
> （`internal/terminal/protocol.go` 的 EncodeFrame/DecodeClientFrame
> 与 `Session.bridge`）不需要改动，只在其上加一层路由头。

### 2.3 连接生命周期

```
客户端                         服务端
  │── WS connect (subprotocol webtty) ──→│
  │── '2' Ping(5s 周期) ────────────────→│  RTT = 收到 Pong 的时间差
  │◄── '2' Pong ────────────────────────│
  │── 'A' sid1 ─────────────────────────→│  Attach
  │◄── 'a' sid1 ────────────────────────│  随后推 title/prefs/reconnect
  │── 'A' sid2 ─────────────────────────→│  可并发附着多个会话
  │                ...
  │── WS 关闭 ──────────────────────────→│  所有 Attach 返回,全部会话 → IDLE
```

> 访问控制沿用 ADR-0005:访问令牌(`?token=` / `X-Gossh-Token`)与
> ws-origin 校验都在握手前完成(见 `internal/api/auth.go` 与
> `mux.Handle("GET /ws", ...)`),复用了单会话协议时的同一道门;协议层
> 因此不需要再携带任何凭据。

### 2.4 两段延时测量

工具条展示两段独立的往返延时（RTT，不求和）：

**第一段：浏览器 ↔ gossh 服务端。** 共享 WS 的连接级 `'2'` Ping/Pong
（5 秒周期，建连后立即测一次），RTT 由浏览器 `performance.now()` 测量。
它是整条共享连接的属性，全页只有一个值，显示在顶部页签栏右侧（设置
按钮旁边）的 `WS` 徽标；无连接或未知时显示 `—`。`Multiplexer.onWsLatency`
供页面订阅全局值，不再按会话广播、也不再显示在单个页签里。点击该徽标
打开网络信息弹窗（`NetworkInfoModal`）：连接级统计延迟、抖动（最近 20 个
RTT 样本相邻差值的平均）、上下行速度（最近约 2 秒滑动窗口）与上下行流量
（只含应用层帧字节，不含 TCP/IP 头）；弹窗打开期间 RTT 采样加快到 1 秒，
关闭后恢复 5 秒。

**第二段：gossh 服务端 ↔ 主机。** 每个会话在自己的 SSH 连接上测量：
连接建立后立即发一次连接级 global request `keepalive@openssh.com`
（`wantReply=true`），之后每 5 秒一次；串行且至多一个在途，单次超时
5 秒。`SendRequest` 返回 `err == nil` 即算有效往返（即使 `ok=false`：
对端不支持该扩展但回了 failure）；`err != nil` 或超时报告未知。失败
不关闭 SSH 连接、不销毁会话。该探测同时承担保活，替代旧的 30 秒
session 级 keepalive；无客户端附着时继续探测只缓存。结果经会话级帧
`'7'`（SetHostLatency，payload 为 JSON 数字毫秒；空 payload 表示未知）推给
当前附着者；`Session` 缓存最近值，新附着在 `SetReplayDone` 之前补发，
页面刷新无需等下一个周期。每个会话显示在自己的 `ssh-toolbar` 主机名
右侧的 `SSH` 徽标；本地服务器没有 SSH 连接，不显示该徽标。

两段使用同一套颜色分级（`<30ms` 绿、`<100ms` 黄、`≥100ms` 红），未知
为中性灰。

> 连接级 `'2'` 两个方向共用同一字节（C→S Ping / S→C Pong），因此客户端
> **收到连接级 `'2'` 只能按 Pong 处理、绝不回包**：服务端把任何连接级
> `'2'` 都当 Ping 并回 Pong，一旦客户端也回包，两个方向就会无限反射。

### 2.5 存活检测与重连探测

**客户端半开检测**（`multiplexer.ts`）：每次心跳发 `'2'` 前先看
`pingsSincePong`；连续 `PONG_MISS_LIMIT`（3）次发出但没收到 Pong 即判定
连接已死（半开/黑洞路由），走与真实 close 相同的 teardown 路径：清心跳、
摘掉 socket、通知所有通道断开、按指数退避重连。用"未回应计数"而
不是墙钟时间，避免后台标签页定时器被节流（合法行为）时误杀健康连接。

**服务端半开检测**（`internal/api/keepalive.go`）：浏览器每 5s 的应用层
心跳只证明 C→S 方向活着。对端没有 FIN 地消失时（合盖、Wi-Fi 切蜂窝、
NAT 静默丢状态），服务端读循环会永远阻塞，会话停在 `RUNNING`，而
`Manager.DestroyExpired` 只回收 `IDLE`（`--timeout` 对它不生效），会话
会泄漏到内核 TCP keepalive 或服务重启。因此服务端用 **WebSocket 控制帧
ping** 看门狗探测：间隔 10s、单次超时 10s、连续 2 次无 pong 即判死并
`CloseNow()`（半开连接上的关闭握手等不到回应）。读循环随后返回 →
`closeAll → detach → IDLE`，空闲淘汰恢复生效。

选控制帧而不是应用层 `'2'`：控制帧 pong 由浏览器/网络栈自动生成，不受
页面定时器节流影响；应用层 `'2'` 也无法反向探活（C→S 是 Ping、S→C 是
Pong，客户端收到必须按 Pong 处理、不回包）。

**重连探测三态**（`api.ts` / `TerminalPane.vue` / `multiplexer.ts`）：
重连前先探测会话，结果分 `alive` / `gone` / `unreachable`。只有服务端
**明确**答复不存在（404，或 destroyed/exited）才判 `gone` 并弹"会话已
销毁"；探测本身失败（断网、服务重启中、5xx、请求超时）是 `unreachable`
——会话状态未知，按 0.5s 起、翻倍、上限 30s（±20% 抖动）退避重试，不能
把一次服务重启变成不可恢复的终态。首次附着同理（`TerminalPane` 的附着期
退避重试）。`api.ts` 的 REST 请求带默认 10s 超时（上传图片 120s），避免
弱网下单次探测永久挂住。

**弱网自动重连**（`multiplexer.ts` / `backoff.ts`）：即使服务端未开
`--reconnect`，底层 WS 断开、首次建连超时（10s）、Attach 等待 ack 超时
（10s）都会按同一 `backoffDelay(attempt, 500ms, 30s)` 策略（带 ±20% 抖动）
自动重试；连接恢复后对每个会话重新走三态探测再 Attach。被抢占
（`'E' 0x01`）与已销毁/退出的通道置抑制/摘除，不随整条 WS 重开被
reattach 复活，避免两客户端互相抢占死循环；断开弹窗的手动"重新连接"会
清除被抢占抑制并复位退避立即探测。`online` / `visibilitychange` 回到
前台时立即唤醒退避中的连接与通道重试并复位计数。

**共享 WS 保活**：页面取得令牌并确认可访问服务端后调用
`Multiplexer.keepAlive()`，即使没有任何会话附着也让这条唯一 WS 保持
在线（顶部 `WS` 徽标持续有值），断线按同一退避策略自动重连。旧服务端
下发的 `SetReconnect`（`'5'`）帧仍被消费但不再决定重连节奏。

**WebSocket 压缩**（`--ws-compress`，默认开）：启用 RFC 7692
`permessage-deflate`（ContextTakeover，>128B 的消息压缩）。终端输出是
ANSI 文本、TUI 整屏重绘重复度高，弱网下明显节省带宽；不支持扩展的
浏览器自动明文传输，可用 `--ws-compress=false` 关闭以省服务端 CPU。
多路复用与旧单会话路径共用同一握手配置。

**status 轮询自适应**（`App.vue`）：轮询用 single-flight（同刻最多一个
在途请求）与 8s 超时；连续失败按 2s/4s/8s/15s/30s（±20% 抖动）退避；
页面隐藏暂停、`online`/可见立即刷新、focus 仅在数据过期（>10s）时补刷。
清单中每个会话都有已连接的常驻页签时，正常周期从 2s 拉长到 15s ——
进程退出由下文的 `'E' 0x03` 即时清理，空闲淘汰只作用于未附着会话。

## 3. 会话附着与抢占

### 3.1 虚拟连接（SessionChannel）

每条 Attach 对应一个**逻辑通道**（"虚拟连接"），实现既有
`io.ReadWriter` 接口，插入 `Session.Attach(ctx, conn, opts)` 不变：

- **读**：从单连接收帧循环按 `session_id` 分发到该通道的队列，
  通道 `Read(p)` 取出一段完整会话级帧（`[type][payload]`）。
- **写**：通道 `Write(b)` 将 `b[0]` 作为 type、`b[1:]` 作为 payload，
  包裹 `[sid]` 路由头后写回单条 WS。

### 3.2 单会话单"连接"与抢占

沿用既有规则（每会话同窗口期只有 1 个附着者，新附着抢占旧附着）：

1. `Session.Attach` 锁内检查：若会话已 `RUNNING`（被其他连接附着），
   **新 Attach 立即接管**：关闭旧通道（`io.Closer`），`attachEpoch++`
   作为所有权令牌；
2. 旧通道被关闭 → 旧桥接循环退出，其 `defer` 仅在**自己仍是当前
   owner**（`attachEpoch` 未变）时才把状态退回 `IDLE` —— 杜绝抢占瞬间
   旧 Attach 误改新 Attach 状态；
3. 被抢占的旧通道在其同一 WS 连接上收到 `'E' status=0x01`
   （被抢占）事件帧；前端据此显示"会话已被其他客户端接管"弹窗，
   **且不自动重连**（防止两个客户端来回抢占死循环）；
4. 会话已销毁：Attach 返回 `'b'`（原因"会话已销毁/不存在"）。

> 注意:抢占的"双读窗口"在既有实现里已经不存在 —— 会话自创建起就
> 只有一个 PTY 读循环(`Session.outputPump`,读归属会话;客户端连接只是
> 可替换的写槽位,见 `internal/session/session.go`),不会出现两个
> goroutine 同时读 PTY、抢占瞬间丢输出。本步只需在其上加一层按 `sid`
> 的路由头。

## 4. 服务端架构

```
internal/api/ws_handler.go
  └── handleWS: 单连接收帧循环
        ├── 连接级: 认证、Ping→Pong
        ├── Attach:  (复用会话不存在→'b';存在→go session.Attach(通道))
        ├── Detach:  关闭该通道
        └── 会话级帧: 按 sid 投递到通道队列
  每条 ws 连接一个 wsRouter: map[sid]*virtualConn + 写锁
```

- `handleWS` 从"每连接处理一个会话"改为按 URL 分派：带 `?session_id=`
  走 `handleWSSingle`（旧路径，一行未改），不带则交给
  `handleWSMultiplexed`（`wsRouter` 管理 N 个会话通道）；
- 会话注册表/状态机/历史持久化（REST 侧）完全不变；
- 旧的 `/ws?session_id=xxx` **暂时保留**（双协议并存），待多路复用稳定后
  删除 —— 见 §9。子协议名 `webtty` 两种路径共用。

## 5. 前端架构

```
utils/multiplexer.ts          单 WS 连接:令牌/帧编解码/Ping/按 sid 分发
                                 attach(sid)→SessionChannel;'E'/'b' 回调;
                                 keepAlive() 保活;全局 RTT 订阅 onWsLatency
utils/session-channel.ts      路由帧编解码 + 每个 attach 一条逻辑通道
                                 (SessionChannel:按 sid 编码写、事件回调)
utils/ws.ts                   在会话通道上收发:输入/输出/重连/上行输入
                                 门控;解析会话级 '7' SetHostLatency(第二段)
utils/latency.ts              两段延时的共用阈值/文案/SetHostLatency payload 解码
components/TerminalPane.vue   改用全局 Multiplexer.attach(sid) 建立通道,
                                 断开/抢占/销毁事件 → 既有弹窗状态机
components/SshView.vue        会话 ssh-toolbar:主机名 + SSH 徽标(第二段)
components/TabBar.vue         顶部右侧:WS 徽标(第一段) + 设置按钮
```

- 全局唯一 `Multiplexer`（每页一条 WS），多个常驻 `TerminalPane`
  共享；页面取得令牌后 `keepAlive()` 使连接在所有页签关闭后仍保留
  （§2.5），WS 断线时所有通道 `onClose`；
- 连接级断线 → 所有通道 `onClose` → 各视图弹"连接已断开"；
- 被抢占 → `'E' 0x01` → "会话已被其他客户端接管"弹窗，且**不自动重连**
  （否则两个客户端互相踢）；手动"重新连接"可清除该抑制并重新探测附着；
- 会话销毁（`'E' 0x02`）或进程自行退出（`'E' 0x03`）→ `onGone` → 立即移除
  清单与页签（`TerminalPane` 同时弹"会话已销毁"态）。

> 初稿写的"被抢占 → `onClose(4000)`"没有落地：多路复用下不能靠关闭码
> 表达单个会话的命运（一条连接上还有别的会话），改用了 `'E'` 事件帧。
> 延时展示也不按通道广播：第一段提升为页面级全局值（顶部 `WS` 徽标），
> 第二段是会话级 `'7'` 帧（会话 `ssh-toolbar` 的 `SSH` 徽标）。

## 6. 边界与异常

| 场景 | 行为 |
|---|---|
| 服务重启 / 网络断开 | 单连接断 → 所有视图弹断开弹窗，随后按 0.5s 起、上限 30s 退避自动重连（无需 `--reconnect`；online/可见即时唤醒） |
| 重连时服务端不可达 | 探测分三态：**确认**会话消失才判 gone；探测失败按 0.5s 起、上限 30s 退避重试，不判死（§2.5） |
| 会话进程自行退出（已附着） | 服务端在同一 WS 通道发 `'E' 0x03`；前端立即移除清单与页签，不等下一次 status 轮询（全页签已附着时轮询拉长到约 15s） |
| WebSocket 压缩（`--ws-compress`，默认开） | 协商 RFC 7692 `permessage-deflate`（ContextTakeover；>128B 消息压缩）；不支持扩展的浏览器或 `--ws-compress=false` 时自动明文 |
| 半开连接（对端消失、TCP 无 FIN） | 双向检测：客户端连续 3 个心跳无 Pong（前台约 15s）主动断开；服务端控制帧 ping（10s 间隔/10s 超时/连续 2 次）判死后 `CloseNow()` → 会话回 IDLE、`--timeout` 恢复生效（§2.5） |
| Attach 不存在的会话 | `'b'` 错误 → 视图显示"会话已销毁或不存在" |
| 同一连接重复 Attach 同一 sid | 幂等：直接返回 `'a'`（不产生第二次桥接） |
| 视图关闭（✕/弹窗关闭） | 发送 `'D'`，服务端释放通道；会话保留在服务端 |
| 页签销毁 | REST DELETE（既有），服务端向当前通道发 `'E' 0x02`，视图移除 |
| payload > 65535 | 帧编码层拒绝（输入/输出按 32KB 分块，不会触发） |
| 第二段 SSH 探测超时/失败 | 该段显示 `—`（中性灰）；不关闭 SSH 连接、不销毁会话；串行等待在途请求返回后再发下一发 |
| 本地服务器会话 | 没有第二段：只显示顶部 `WS` 徽标，`ssh-toolbar` 不显示 `SSH` 徽标 |
| 没有打开任何页签 | 共享 WS 由 `keepAlive()` 保持在线，`WS` 徽标持续刷新；断线按退避自动重连 |

## 7. 测试计划

以下均已落地，见 `internal/api/ws_multiplex_test.go`：

- **单元**：帧编解码（路由头 round-trip、连接级/会话级、长度越界、
  sid 长度、空会话帧）；
  `Session.Attach` 抢占（旧通道被关、owner 校验、状态不串）；
  `sshtty` 探测循环（成功 RTT、`ok=false` 仍算 RTT、错误/超时报告未知、
  超时后不叠加在途请求、停止/退出）；`Session` 缓存宿主延时、附着补发
  与实时推送。
- **集成（httptest + coder/websocket）**：
  - 单 WS 连接并发附着 2~3 个会话，输入输出独立回显、互不串台；
  - 第二个 WS 连接 Attach 同一会话 → 第一个连接收到 `'E' preempted`
    且状态回 IDLE，新连接收到 `'a'`；
  - WS 关闭 → 所有已附着会话回 IDLE；
  - 进程自行退出 → 已附着通道收到 `'E' EventExited`；
  - WebSocket 压缩：`--ws-compress` 开关协商 `permessage-deflate`，压缩开启时
    附着/输入/输出端到端正常（`ws_compress_test.go`）；
  - Attach 已销毁/不存在的会话 → `'b'`；
  - 同一连接重复 Attach 同一 sid → 幂等，仍在用的桥接不受影响；
  - Detach → 该会话回 IDLE，同连接上的其他会话不受影响；
  - 连接级 Ping → Pong（会话级 Ping 也仍然可用）；
  - 宿主延时：附着补发缓存的 `'7'` 帧、实时推送更新、超时发送空
    payload 清空显示；
  - 半开客户端（停止读、不再应答控制帧 ping）→ 看门狗关闭连接、会话回
    IDLE；持续读取的客户端跨多个 ping 周期保持 `RUNNING`
    （`keepalive_test.go`）。
- **跨语言契约**：`TestGoDecodesWhatTheBrowserEncodes` 用 TypeScript
  编码器（`session-channel.ts` 经 tsc 编译后）实际产出的字节作为十六进制
  夹具，由 Go 解码器验证——防止两端悄悄漂移。
- **第二段帧契约**：S→C 的 `'7'`（SetHostLatency）由 Go
  `TestEncodeHostLatency` 验证编码、浏览器
  `apps/web/test/latency.test.mjs` 验证 `decodeLatencyPayload`（数值、空
  payload、非法值）与两段共用的阈值/文案；不把 S→C 帧混进浏览器编码夹具。
- **前端**：`vue-tsc --noEmit` + `vite build`；`make test` 运行纯 TS Node 单测
  （`apps/web/test/backoff.test.mjs` 指数退避/抖动边界、延迟与网络统计）。
  人工验证项：页签切换（v-show 常驻）、两段延时显示（顶部 `WS` 徽标、会话
  `SSH` 徽标、本地服务器无第二段、未知 `—`）、抢占/断线/自动重连弹窗、
  终端链接左键 `noopener,noreferrer` 打开与右键复制 URL。

## 8. 分步实施

1. `internal/terminal/protocol.go`：路由帧编解码 + 新类型常量；
2. `internal/session/session.go`：抢占（`attachEpoch` owner 机制，
   既有实现，本步无需改动）；
3. `internal/api/ws_handler.go`：单连接路由循环 + virtualConn，并按
   `?session_id=` 与否分派新旧协议；
4. 服务端测试（§7）；
5. 前端：`multiplexer.ts` + `session-channel.ts`，`ws.ts` /
   `TerminalPane` 适配；
6. 文档与冒烟验证。

以上 1~6 均已完成；`internal/session/session.go` 如预期未改动。

## 9. 过渡：双协议并存与后续清理

初次实现没有按 §4 初稿移除旧端点，而是让两种协议共用 `/ws`：

| 请求 | 路径 |
|---|---|
| `/ws?session_id=xxx&token=…` | `handleWSSingle`：旧的单会话一条连接 |
| `/ws?token=…`（无 `session_id`） | `handleWSMultiplexed`：`wsRouter` 多路复用 |

理由：多路复用一旦有 bug，终端就是**全部**连不上，而旧路径是现成的退路；
鉴权（令牌 + ws-origin）是两者共用的同一道门，保留旧路径不引入新的攻击面。

前端已随本次改造重建（`apps/web/dist` → `internal/api/static`），因此新
路径是默认路径；旧路径只为「未重建的旧浏览器产物」和排查问题留存。

**后续清理**：确认新路径稳定后，删掉 `handleWSSingle` 与 `wsConn`，
`handleWS` 只保留多路复用分支，并同步更新本文档 §4 与 ADR 相关表述。
删除前需确认没有别的消费者（当前只有前端和 `internal/api` 的测试）。
