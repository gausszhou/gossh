# 服务端口仅监听本机,访问需出示令牌(Jupyter 式)

gossh 默认只监听 `127.0.0.1`,启动时生成(或从 `~/.gossh/token` 加载)一个随机访问令牌;之后每个 `/api/*` 请求与 WebSocket 连接都必须出示令牌(常量时间比较),静态页面本身无需令牌。另有 `--ws-origin` 正则兜底阻止跨站 WebSocket。

> 2026-12 修订:启动日志不再输出 `?token=<t>` URL(日志持久化且曾为 0644)。`gossh app` 改为 DSH 式两步登录:启动时生成进程级、进程存活期间有效的 `?ticket=`,只把它交给浏览器启动器;根路径校验 ticket 后 `303` 到 `./` 并设置 `HttpOnly; SameSite=Strict` 的 `gossh_session` Cookie(Cookie 值按访问令牌 HMAC,令牌轮换即失效),之后页面/API/WS 都用 Cookie。长期访问令牌不再进入 argv、地址栏或日志。`gossh serve` 不自动开浏览器,仍可从 `~/.gossh/token` 粘贴令牌。

理由:
- GoSSH 是 SSH **客户端**,本地进程持有私钥/密码;把服务暴露到局域网等于把全部 SSH 身份暴露给任何能到达端口的人。gotty 的默认(`0.0.0.0` + 允许写入)对"运行已选命令"的工具尚可辩护,对 GoSSH 不可接受。
- 仅本机监听 + 令牌/Cookie:防局域网偷渡(其他设备连不上);Cookie 用 `SameSite=Strict` 并由服务端校验 `Origin`,跨站页面既拿不到 Cookie 也不能伪造同源请求。
- 令牌持久化到文件后重启不漂移,仍可被用户以 `GOSSH_TOKEN` 或令牌文件显式替换(字面量 `--token VALUE` 会被拒绝，因为 argv 对同机其他进程可见);浏览器会话由 HttpOnly Cookie 维持,`gossh app` 首次打开无需粘贴。

代价:新增 Cookie 会话层,需要 `SameSite=Strict` + `Origin` 校验来维持 CSRF 防护;Cookie 的签名密钥来自访问令牌,轮换令牌会让旧浏览器会话失效。

备选:仅监听本机不带令牌(本地恶意进程本可读密钥文件,增益小但体验好——牺牲了防恶意网页/浏览器漏洞的纵深)、`0.0.0.0` 暴露靠 TLS 反向代理自加固(风险前置,已否决)。