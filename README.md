# WeChat Bridge Panel · orca-wechat-bridge

**English** | [简体中文](docs/README.zh-CN.md)

An Orca sidebar panel that turns the local `orca-im-bridge` WeChat (Weixin, 微信) daemon from a black box into something you can see and operate: check whether the daemon is online, inspect model bindings and health diagnostics, send a message to the owner's WeChat, start a new session (`/new`), switch models, run `/compact` or `/clear`, and read the tail of the bridge logs.

![WeChat Bridge Panel screenshot (demo data, not a real account or session)](docs/screenshot.png)

> The screenshot uses demo data captured with `orca plugin shot`; it is not a real account, session or log.

## Features

- **Status card** — whether the local daemon is online (a successful `status` IPC handshake means online), bot name, account, bound owner (last 4 characters only), current model label/key, Orca session id (first 8 characters) and session state, and whether a context token exists. Shows the reason when offline.
- **Health diagnostics** — read-only view of `state/sessions.json`: `pending_operations` (an unconfirmed turn from last time, possibly stuck), `model_paused`, `model_retry`, and `model_bindings` (model → Orca session). Each problem comes with a one-sentence explanation and what to do.
- **Actions**
  - **Send message** — type Markdown and send it to the owner's WeChat (IPC `send`).
  - **New session** — same as `/new` in WeChat: `switch_model` on the current model with `force_new=true`, which also clears a stuck pending operation.
  - **Switch model** — enter a preset name or `agent:model[:effort]`; calls `switch_model` with `force_new=false` (the current model's existing session is reused).
  - **/compact** (with optional instructions), **/clear**, and **Refresh**.
- **Logs** — the last ~80 lines of `logs/bridge.log` and `logs/bridge.error.log` (80 lines by default; lines longer than 400 characters are truncated), shown only in the local panel.
- **Status bar item** — `WeChat Bridge online` / `WeChat Bridge offline`; switches to a warning tone when there is a pending operation, a paused model or a model re-check, with the reason in the tooltip.
- Polls the read-only status every 10 seconds (configurable) and pushes changes to open panels and the status bar item; it does not hammer the daemon every second.
- The panel UI is English-only (v0.3.1). A Chinese README is available at [docs/README.zh-CN.md](docs/README.zh-CN.md).

## Install and open

Requires Orca `>= 1.4.248` (`statusBarItems` has been supported since 1.4.248).

Install from GitHub (repository owner `zrishen` → publisher `zrishen`):

```sh
orca plugin install zrishen/orca-wechat-bridge
# If approval is required it prints a fingerprint; re-run the same command with --approve <fingerprint>
orca plugin open zrishen.wechat-panel --panel wechat-panel
```

Install from a local folder (publisher `local`):

```sh
orca plugin install .
orca plugin open local.wechat-panel --panel wechat-panel
```

The plugin is a `trusted-worker` plugin, so the first load/install asks for approval (see [Permissions and approval](#permissions-and-approval)).

**Renamed in v0.3.0:** the plugin id is now `wechat-panel` (previously `weixin-panel`) and the status bar item id is `wechat-status` (previously `weixin-status`); the setting keys `dataDir` and `pollSeconds` are unchanged. If you installed an earlier version, uninstall `zrishen.weixin-panel` (or `local.weixin-panel`) and install again.

### Settings

In Orca, open Settings → Plugins → WeChat Bridge Panel:

| Key | Default | Description |
| --- | --- | --- |
| `dataDir` | empty (→ `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`) | Data directory of the WeChat bridge (contains `state/` and `logs/`). |
| `pollSeconds` | `10` | Background polling interval in seconds (0–300); `0` disables polling, so the panel only reads when opened or refreshed manually. |

## Permissions and approval

Output of `orca plugin inspect . --json` (version 0.3.1):

- **Execution profile**: `trusted-worker` — Runs its own code in a separate Node.js process on the Orca host, with your user account’s access to that machine.
- **Capabilities**: `settings:own` — Read and change the plugin's own settings
- **Contributions**:
  - `panels`: WeChat Bridge (`id: wechat-panel`, components panel)
  - `statusBarItems`: WeChat Bridge (`id: wechat-status`)
- It does not need `storage:own`, `agent:read`, `terminal:send` or any other capability. The panel does not read or write Orca terminals or agent sessions; it only talks to the WeChat bridge daemon over its local loopback IPC.

## How it works

- Data directory (default `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`):
  - `state/bridge.endpoint.json` → `{"host":"127.0.0.1","port":<int>,"token":"<hex>"}`, present only while the daemon runs.
  - `state/sessions.json`, `logs/bridge.log`, `logs/bridge.error.log`.
- ⚠️ **`config.json` is never read, shown or committed** (it holds credentials). **The IPC token stays inside the worker process**: it is not logged, not sent to the panel, not stored in `orca.storage`, and not included in screenshots or this repository.
- IPC (loopback TCP on Windows): connect to `host:port`, send one JSON line `{"action":"...","token":"...", ...}\n`, and read one JSON line back; one request is capped at 256 KiB. The panel uses `status` (read-only handshake), `send`, `switch_model` (`force_new`), `compact` and `clear`.
- Health diagnostics only read `state/sessions.json`: `pending_operations`, `model_paused`, `model_retry`, `model_bindings`.
- Polling: the worker performs a read-only `status` + `sessions.json` read every `pollSeconds` (status times out after 20 s and retries once; the daemon briefly holds its lock during a model verification pass). The panel refreshes actively with `plugin.request` when opened; the worker pushes changes to every open panel with `orca.panels.post('wechat.state', ...)`.
- Displayed fields are trimmed before leaving the worker: owner id only shows its last 4 characters (`…xxxx`), session ids only the first 8, and `worktree` only the directory name with long `folder:<uuid>` ids shortened. Full values never leave the worker and are never written to logs or storage.
- `/compact` and `/clear` can wait up to ~195 s on the bridge side, while `plugin.request` is capped at 120 s: if the panel times out, the bridge may still finish the command in the background — click Refresh later to confirm.

## Development and testing

No build step: Orca loads `.ts`/`.tsx` directly; typings under `.orca/` are generated by `orca plugin types .` (or `dev watch`) and are not committed.

```sh
orca plugin validate .          # validate orca-plugin.json
orca plugin test .              # run src/*.test.ts(x) (all mocked; never touches a real bridge)
orca plugin check .             # render the panel for each src/panel.check.ts scenario (offline / online-pending / online-healthy)
orca plugin inspect . --json    # show contributions and the access list
orca plugin dev watch . --check --shot .orca/shots --json --approve <fingerprint>
npm install && npx tsc -p .     # optional type check (needs @types/node and typescript in node_modules)
```

Notes on tests:

- `src/worker.test.ts` starts a fake loopback TCP bridge (`node:net` `createServer`) with fake `state/` and `logs/` in a temp directory, and checks `status` parsing, health diagnostics, log/state reads, and forwarding of `send` / `switch_model(force_new)` / `compact` / `clear`, including truthful error surfacing. It also asserts panel-facing payloads never contain the IPC token, the full owner id or full session ids, and are plain JSON (no `undefined`).
- `src/panel.test.tsx` renders the panel with `mount` + `mockHost({ requests })` and covers the status card, offline disabled state, send / new session / switch model / compact / clear, worker posts and error notices.
- Pure helpers such as `buildDiagnostics` in `src/bridge.ts` are easy to review.
- **Tests and development never** call `send` / `switch_model` / `compact` / `clear` on the real bridge; only a read-only `status` handshake was used against a real daemon to verify rendering.

## Known limitations / not implemented

- **Login QR code + re-login button are not implemented** (optional in the original scope). Re-login requires stopping the scheduled task (`schtasks /End /TN com.orca.bot.im-bridge.weixin`) → running `orca-im weixin login --open-qr` (writes `state/login-qr.png`, expires after ~8 minutes and refreshes automatically) → starting the service again (`schtasks /Run ...`). Doing that from the panel could kick out a login session in active use, so v0.3.1 leaves it out. `state/login-qr.png` is not read or shown either. Use the commands above manually when you need to re-login.
- Model list: the panel does not call `orca agent installed` / `orca agent models` to build a dropdown; it only offers a text input (preset name or `agent:model[:effort]`). The bridge validates it with `resolve(name, lookup)` and returns `Unknown model: ...` as-is.
- Only verified on Windows (loopback TCP endpoint); the Unix socket endpoint (`state/bridge.sock`) on macOS/Linux is not supported.
- `dataDir` defaults to `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`; without `LOCALAPPDATA` (or on non-Windows) it falls back to `~/.orca-im/weixin` (untested).

## License

[MIT](LICENSE) © 2026 zrishen
