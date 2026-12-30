# GoSSH — an SSH client that lives in your browser

**English** | [简体中文](README.zh.md)

An SSH client built on the Go stack: a small local server runs on your
machine and your browser **is** the terminal UI. Manage a host inventory,
keep multiple sessions in tabs, set up port forwards, and store credentials
in the system keyring.

![GoSSH UI](assets/demo.gif)

```
gossh serve
# HTTP server is listening at: http://127.0.0.1:8040
# Console also prints a one-click login URL:
#   http://127.0.0.1:8040/?ticket=...
# Access token: ~/.gossh/token (printed to stderr in memory-only mode)
```

Click the ticket URL to exchange it for an HttpOnly Cookie; the durable token
never enters the log file or the browser address bar. The server only listens on
`127.0.0.1` and is guarded by an access token — private keys never leave
the process.

## Features

- **Host inventory**: create/update/delete
- **Multi-session tabs**: SSH sessions side by side; drag tabs to
  reorder, order persisted per device in localStorage (`gossh.tabOrder`)
- **Two latency segments**: the browser ↔ gossh server RTT (shared
  WebSocket) appears once next to the top-bar settings button; each SSH
  session also shows its own gossh server ↔ host RTT in its toolbar. Both
  are independent round-trip measurements refreshed every 5s (never summed)
  and show `—` while unknown; the local server has no SSH segment. Click
  the `WS` badge for connection details: latency, jitter, upload/download
  speed and traffic (application-layer bytes only)
- **Resilient connection**: WebSocket drops, server restarts and slow
  networks recover automatically with jittered exponential backoff (0.5s →
  30s, no `--reconnect` needed); hidden tabs pause status polling and
  `online`/visible events wake retries immediately. Terminal traffic uses
  RFC 7692 `permessage-deflate` by default (disable with
  `--ws-compress=false`)
- **Terminal links**: left-click opens http(s) links with
  `noopener,noreferrer` (no Referer leaked); right-click on a link copies
  its URL, while normal terminal areas keep the browser context menu
- **Screen share (WebRTC)**: the share button in the top bar streams the
  current tab's picture to one viewer. The publisher needs the access token;
  the viewer opens a one-time link (`/share#code=…`) with no token and sees a
  read-only `<video>`. Media is peer-to-peer (host candidates only — no
  STUN/TURN, so it works on the same machine or LAN, not across NAT); the
  gossh server only relays SDP/ICE. The code is single-use, expires after
  5 minutes if nobody joins, and can be cancelled at any time. Viewers need
  to reach the gossh port: with the default `127.0.0.1` binding that means
  the same machine, or your own reverse proxy / bind address for LAN.
  The publisher also needs a secure context for `getDisplayMedia`
  (`localhost` counts; over LAN use HTTPS or a reverse proxy)
- **Credentials**: private key paths, ssh-agent, or passwords; passwords
  and key passphrases are stored encrypted in the system keyring
  (Linux Secret Service / macOS Keychain / Windows Credential Manager),
  falling back to in-memory only when no keyring daemon is available
- **Paste images**: Ctrl/Cmd+V with an image on the browser clipboard saves
  it where the session runs (local server or remote host) and pastes its
  absolute path into the terminal
  (images win when the clipboard also carries text, matching opencode's
  clipboard read order). Path-aware TUIs such as opencode turn that path
  into an attachment. Files are staged under `~/.gossh/pasted` (local
  server) or the remote user's `$HOME/.gossh/pasted` (SSH), kept for 7 days
  and pruned opportunistically; PNG/JPEG/GIF/WebP up to 20 MB are accepted.
  SSH staging uses an extra exec channel and requires a POSIX `sh`, a
  writable `$HOME` and `find -exec`; Windows OpenSSH, restricted shells
  (`ForceCommand`) and hosts with `MaxSessions 1` are unsupported and show
  a paste error
- **Host keys**: TOFU trust management (`~/.gossh/known_hosts`); a
  changed key refuses the connection
- **Port forwards**: local / remote / dynamic (SOCKS5); host-level
  forwards run on a dedicated per-host forward connection, outliving any
  interactive session — they reconnect with exponential backoff and are
  restored when the server restarts (see
  [ADR 0007](docs/adr/0007-host-forwards-resident.md))
- **Local server**: the first row of the host list is a built-in entry
  (127.0.0.1) that opens a terminal on the machine running gossh — a local
  PTY, no SSH and no credentials. Connect-only: it cannot be edited,
  forwarded or deleted (see [ADR 0008](docs/adr/0008-local-server.md))
- **Detach-surviving sessions**: closing or refreshing the browser does
  not kill the SSH session; it idles out (default 900s) before teardown
- **Session lock**: lock a tab from the top bar to exempt it from idle
  eviction (`--timeout`); manual close, process exit and `--max-session`
  accounting are unchanged. The lock is persisted with the session record
  and kept when the session is resurrected
- **One binary**: the frontend is embedded via `go:embed`; cross-compiles
  with no Node runtime required
- **Desktop mode (Linux + Windows)**: `gossh app` stays resident in the
  system tray with autostart, single-instance locking, auto-opens the
  browser with a process-scoped launch ticket exchanged for an HttpOnly Cookie; Linux releases ship a portable
  AppImage, the Windows binary needs nothing extra

## Installation

```sh
curl -fsSL https://raw.githubusercontent.com/gausszhou/gossh/main/scripts/install.sh | sh
```

The script runs the same flow on every platform: detect OS/arch → download the
platform archive (tar.gz) and verify its sha256 → extract the binary to
`~/.local/bin` → **idempotently** append that dir to `~/.bashrc` (skips when
the same line already exists, so re-runs are safe) → if `~/.profile` exists,
append a `. ~/.bashrc` bridge line idempotently (so login shells like Git Bash
load `~/.bashrc`; only when it does not reference bashrc yet) → prompt
`source ~/.bashrc` to take effect.

Native Windows PowerShell installer (same flow; registers PATH in the
PowerShell profile instead of `.bashrc`):

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

or build from source (Go 1.26+; a frontend build needs Node 18+ / pnpm):

```sh
make build      # frontend + embedded static + ./build/gossh
make release    # 5-platform matrix + sha256sums.txt
```

## Usage

### Serve

```sh
gossh serve                          # 127.0.0.1:8040 by default, prints the token file path
gossh serve --port 0                 # random port
gossh serve --background             # detach; log ~/.gossh/logs/gossh.log
GOSSH_TOKEN=my-token gossh serve     # fixed token
gossh serve --timeout 3600           # seconds a detached session survives (0 = never)
gossh serve --ws-origin '^http://127\.0\.0\.1'   # extra WebSocket origin restriction
```

First-run flow:

1. Add hosts with `gossh hosts add` or through the "new host" form in
   the browser;
2. Hover a host row and click the ▶ button — enter a password / key
   passphrase when asked, optionally "save to keyring";
3. Work in the session tab; port forwards and edit/delete live in the
   host row actions and its right-click menu.

### Desktop mode

```sh
gossh app              # tray-resident server + auto-opens the browser (ticket → HttpOnly Cookie)
gossh app --no-browser # enter the tray without opening the browser (used by autostart)
```

- The server and the tray live in the same process: closing the browser
  does not stop sessions; only the tray "quit" item tears the server down
- Re-running `gossh app` just opens the UI of the running instance
  (single instance: `flock ~/.gossh/app.lock` on Linux, a named mutex
  `Local\gossh-app-<user>` on Windows)
- Tray menu: **open UI / autostart (toggle) / quit**
  - Linux: autostart state is the existence of
    `~/.config/autostart/gossh.desktop`
  - Windows: autostart is the `GoSSH` value under HKCU
    `...\CurrentVersion\Run`; `gossh app` works on the stock
    `make build` Windows binary (pure-Go Win32 tray, no cgo, no
    extra runtime)
- On Linux desktops, grab the **AppImage** from a release: double-click
  to run, no installation
- Linux tray needs GTK/AppIndicator (cgo): a `CGO_ENABLED=0` build (the
  default `make build`) tells you to use `gossh serve` instead; AppImage
  and CI builds carry cgo
- See [ADR 0006](docs/adr/0006-desktop-app.md)

### CLI

Every command group below drives a **running** server (`gossh serve` /
`gossh app`), which owns the host inventory, the trust store, the keyring and
the sessions — so the CLI is a stateless client and never touches the files
underneath a live server. The address and token come from the same config
file `gossh serve` reads (default `~/.gossh/config.json`, so a stock setup
needs no flags); `--server` / `--token -` (or `GOSSH_SERVER` / `GOSSH_TOKEN`)
override them. Literal `--token VALUE` is rejected because argv is visible to
other local processes; use stdin, the env var, or the token file. On a TTY you get a human table; piped or redirected you get
JSON, so `... | jq` works for free.

Host inventory:

```sh
gossh hosts ls                                  # the built-in local server is the first row
gossh hosts add --name prod --address 10.0.0.5 --user root --key ~/.ssh/id_ed25519
gossh hosts add --name bastion --address 1.2.3.4 --user ops --password --secret -
gossh hosts show prod                           # by id or by name
gossh hosts edit prod --name production         # only the flags you pass change
gossh hosts rm prod
gossh version
```

`--secret -` reads the secret from stdin; without it nothing is written to the
keyring. A `--secret` value typed inline is visible in the process list.

Resident port forwards (configured on the host record, applied by the host's
own forward connection — they outlive any session, reconnect on their own and
recover when the server restarts, see
[ADR 0007](docs/adr/0007-host-forwards-resident.md)):

```sh
gossh hosts forwards ls   prod                  # config + runtime status (running/pending/failed/disabled)
gossh hosts forwards add  prod --kind local --bind 127.0.0.1:8080 --target localhost:80
gossh hosts forwards rm   prod --bind 127.0.0.1:8080
```

Trust store, keyring and the deployment-wide page title:

```sh
gossh known-hosts ls                            # pinned TOFU fingerprints
gossh known-hosts forget 10.0.0.5:22            # forget it → trusted again on the next connect
gossh secrets set --kind password --addr 10.0.0.5:22 --user root --secret -
gossh secrets set --kind passphrase --key ~/.ssh/id_ed25519 --secret -
gossh secrets rm  --kind password --addr 10.0.0.5:22 --user root
gossh title get
gossh title set "My fleet"
gossh title clear                               # back to the built-in title
```

#### Driving sessions (`gossh session`)

`gossh session` is the command-line face of the [agent-driving API](docs/design/agent-driving-api.md)
(`GET /screen`, `POST /wait`, `POST /keys`). It is a **stateless, one-shot
HTTP client** — the sessions live in a server you already have running
(`gossh serve` / `gossh app`), and the CLI never opens a PTY of its own. The
design follows [terminal-use](https://github.com/flipbit03/terminal-use):
`--session` targeting, named keys, and "human text on a TTY, JSON when piped".

```sh
gossh session ls                          # sessions on the running server
gossh session create --host prod          # connect a host, print the id
gossh session type "ls -la" --enter       # type text (--enter submits it)
gossh session wait --text 'password:'     # block until the screen matches
gossh session screen                      # read the rendered screen
gossh session screen --png -o shot.png    # render a PNG
gossh session press Ctrl+C                # send named keys
gossh session press Escape : w q Enter    # …as one sequence
gossh session rename deploy-window        # title, persisted on the server
gossh session resize --cols 200 --rows 50 # resize the PTY (drives screen/PNG size)
gossh session signal SIGTERM              # signal the session's process
gossh session forwards ls                 # the session's own temporary forwards
gossh session forwards add --kind local --bind 127.0.0.1:9000 --target localhost:80
gossh session forwards rm <forward-id>
gossh session destroy                     # alias: kill
gossh session usage                       # one-screen reference
```

- **Targeting.** `-s/--session` takes a full id, a unique id prefix, or a
  title/host name. Omit it and the only live session is used; with several
  live sessions the CLI lists them and asks you to pick.
- **Output.** On a TTY you get a human table / plain text; piped or redirected
  you get JSON, so an agent gets structured output for free. `--json` forces
  either mode (`screen --png` is the one exception — an image has no JSON form).
- **Named keys.** `type` sends literal text; `press` sends named keys —
  `Enter`, `Tab`, `Escape`, arrows, `PageUp`/`PageDown`, `F1`–`F12`, modifiers
  (`Ctrl+C`, `Alt+f`, `Shift+Tab`, `Ctrl+Shift+Up`) and any single character.
  The server takes **raw bytes** on purpose (no key-name translation), so the
  client does the mapping.
- **Prerequisites.** Reading a screen needs the server's screen mirror
  (`--mirror`, on by default); writing needs `--permit-write` (also on by
  default). A read-only deployment answers writes with 403 and the CLI says so.
- **Address & token** come from the same config file `gossh serve` reads
  (default `~/.gossh/config.json`), so a stock setup needs no flags;
  `--server` / `--token -` (or `GOSSH_SERVER` / `GOSSH_TOKEN`) override it; literal
`--token VALUE` is rejected because argv is visible to other local processes.
- **Two levels of forwards.** `gossh session forwards` are temporary and ride
  the session's SSH connection (a local-server session has none, and the CLI
  says so); `gossh hosts forwards` live on the host record and outlive
  sessions.
- **`signal` is not `destroy`.** `gossh session signal SIGTERM` signals the
  process behind the session; `gossh session destroy` (alias `kill`) tears the
  whole session down on the server.

A typical agent drive loop:

```sh
id=$(gossh session create --host prod --json | jq -r .id)
gossh session wait   -s "$id" --text 'login:' --timeout 20000
gossh session type   -s "$id" 'deploy' --enter
gossh session wait   -s "$id" --stable 2000
gossh session screen -s "$id"
gossh session destroy -s "$id"
```

See the [agent-driving API reference](docs/design/agent-driving-api.md) for the
HTTP contract the CLI wraps.

## Security model

- Listens on `127.0.0.1` only; a random access token gates every
  `/api/*` call and the WebSocket (`Authorization: Bearer` /
  `X-Gossh-Token` / `?token=`), compared in constant time — see
  [ADR 0005](docs/adr/0005-access-token-posture.md)
- Passwords and passphrases go to the system keyring only, never to disk
  in plain text; nothing is persisted when the keyring is unavailable
- TOFU host-key verification applies to every hop, including jump
  hosts; a fingerprint mismatch refuses the connection
- Data never leaves the local process, except a screen share you start
  yourself (the video goes peer-to-peer to the viewer; the server relays
  only SDP/ICE). A viewer joins with a one-time share code — single use,
  expired after 5 minutes — needs no access token, and gets a read-only
  view that calls no `/api` endpoint. The code lives in the URL fragment,
  so it is never sent to the server and never logged. If you expose the
  server to the network, terminate TLS via a reverse proxy and use
  `--ws-origin`
- The built-in local server runs commands on the machine hosting gossh:
  anyone holding the access token can execute anything as that user. Keep
  the loopback default; the local shell defaults to Git Bash on Windows
  (then PowerShell) and to `$SHELL` on Unix — `GOSSH_LOCAL_SHELL` overrides it

## Architecture

```
internal/api        HTTP/WS routing, token, hosts/forwards handlers
internal/session    session registry and lifecycle (idempotent create,
                    preemption, idle expiry — ported from gotty)
internal/terminal   browser binary frame protocol ("webtty", ported from gotty)
internal/sshtty     the session.Terminal implementation over SSH (remote PTY shell)
internal/localtty   the session.Terminal implementation for the local server
                    (local PTY: /dev/ptmx on Unix, ConPTY on Windows)
internal/sshx       direct dialing, credential resolution, TOFU trust store,
                    keyring
internal/host       host inventory (hosts.json)
apps/web            Vue3 + Vite + xterm.js (tabs / host inventory)
```

See `docs/adr/` (0001–0008), `CONTEXT.md` (domain glossary) and
`docs/design/` (agent-driving API, WebSocket multiplexing, UI style guide).

## Development

```sh
make install   # pnpm install
make build     # frontend + static + ./build/gossh
make test      # go vet + gofmt + go test + frontend latency unit test
make release   # linux/amd64+arm64, darwin/amd64+arm64, windows/amd64
scripts/build-local.ps1   # Windows: build + install to ~/.local/bin in one go
scripts/build-local.sh    # same, in sh: Git Bash / Linux / macOS
scripts/smoke.sh   # end-to-end smoke against a local sshd
```

## License

MIT.
