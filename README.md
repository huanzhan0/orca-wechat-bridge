# WeChat Bridge Panel · orca-wechat-bridge

**English** | [简体中文](docs/README.zh-CN.md)

An Orca sidebar panel that turns the local `orca-im-bridge` WeChat (Weixin, 微信) daemon from a black box into something you can see and operate, in **Simplified Chinese or English** with plain-language copy instead of jargon: a compact, one-screen status grid, a health check in everyday words, and the few actions you actually need — send a message to the owner's WeChat, start a new chat (`/new`), switch models, or (under "More") run `/compact` or `/clear`.

![WeChat Bridge Panel screenshot in Simplified Chinese (demo data, not a real account or chat)](docs/screenshot.png)

> The screenshot uses demo data captured with `orca plugin shot`; it is not a real account, chat or log.

## Features

- **Compact, beginner-friendly layout** — designed to fit a 420 px sidebar in one screen: a tight header, a two-column status grid, a one-line health check when all is well, and collapsed "technical details" / "More actions" sections that stay out of the way until opened. No big empty cards, and no developer logs view (v0.5.0 removed it).
- **Bilingual UI (简体中文 / English)** — the panel follows Orca's UI language by default (`language = auto`), or you can pick `zh-CN` / `en` in Settings → Plugins → WeChat Bridge Panel → 界面语言 / Language. The header also has a small `中文` / `EN` switch: it takes effect immediately and persists to the same `language` setting, so the panel and Settings always agree. Every panel string is translated: headings, labels and values, buttons, input labels and placeholders, notices, health-check explanations, offline titles and next steps, tooltips. Raw error text from the daemon is shown as-is, and an existing notice re-renders when you switch language.
- **Header and meta line** — `WeChat Bridge`, an Online/Offline badge, the `中文` / `EN` switch and Refresh; below it one line for the subtitle and one for `Updated 14:56:28 · Global, independent of the current branch`, because the bridge is machine-wide and the panel shows the same status in every workspace or branch.
- **Running status** — a compact two-column label/value grid: bridge service (online/offline, from the read-only `status` IPC handshake), bot, WeChat account, bound owner (last 4 characters only), current model label and key, current chat (first 8 characters of the Orca session id plus a plain state word such as `Done` / `已完成`, `Working` / `进行中`, `Idle` / `空闲`), context token (Present/None, with an ⓘ tooltip explaining that it is what the bridge uses to reply on WeChat), and the data folder.
- **Health check** — read-only view of `state/sessions.json`. When everything is fine it collapses to a single green `All good` / `一切正常` badge with the explanation in an ⓘ tooltip. When there is a problem (`pending_operations` — a reply from the last turn that Orca has not confirmed yet, possibly stuck; `model_paused`; `model_retry`; or the state file cannot be read) it shows a Callout with a plain title and one sentence on what it means and what to do. The technical "Models and their conversations" / "模型与对话的对应关系" mapping (`model_bindings`) is folded into a collapsed section, closed by default.
- **Actions**:
  - **Send** — the message input and Send button share one row; type Markdown and send it to the bound owner's WeChat as the bot (IPC `send`).
  - **New chat** (换新会话) — the primary button, with a one-line hint: same as sending `/new` in WeChat (`switch_model` on the current model with `force_new=true`), which also clears a stuck unconfirmed reply. When a pending reply exists, a red "1 unconfirmed" / "有 1 条待确认" badge sits right beside it.
  - **Switch model** — input + button on one row, with the preset names and `agent:model[:effort]` format in a small hint; calls `switch_model` with `force_new=false` (the current model's existing chat is reused).
  - **More actions: compact / clear context** — a collapsed section, closed by default, holding **Compact context /compact** (with an optional "what to keep" input) and **Clear context /clear** (kept in the danger colour).
  - **Refresh** (top-right) re-reads status and health check.
- **Plain-language offline help** — when no bridge is set up (`state/bridge.endpoint.json` is missing or the data folder is empty) the panel does not just show a raw error: it says "Weixin bridge not found" / "没检测到本机微信桥" and tells you to install and sign in to `orca-im-bridge` first, then refresh. Other offline causes (service not running, timeout, busy verifying the model, damaged connection file) each get a plain title and a next step.
- **Status bar item** — the manifest text is the brand-neutral `WeChat Bridge`; at runtime the worker updates it in the active language: `微信桥 · 在线` / `微信桥 · 离线` in Chinese, `WeChat Bridge online` / `WeChat Bridge offline` in English, with a warning tone when there is a pending reply, a paused model or a model re-check, and the reason in the tooltip.
- Polls the read-only status every 10 seconds (configurable) and pushes changes to open panels and the status bar item; it does not hammer the daemon every second.
- A Chinese README is available at [docs/README.zh-CN.md](docs/README.zh-CN.md).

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
| `language` | `auto` | Panel language: `auto` follows Orca's UI language, `zh-CN` is Simplified Chinese, `en` is English. Settings shows a picker (Auto (follow Orca) / 简体中文 / English). The `中文` / `EN` switch in the panel header writes this same setting. |
| `dataDir` | empty (→ `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`) | Data directory of the WeChat bridge (contains `state/`). |
| `pollSeconds` | `10` | Background polling interval in seconds (0–300); `0` disables polling, so the panel only reads when opened or refreshed manually. |

**How the language is resolved:** an explicit `zh-CN` / `en` always wins. With `auto`, the panel reads Orca's UI language from the panel API (`env.locale`, a BCP-47 tag such as `zh-CN` or `en-US`) and treats any `zh*` tag as Simplified Chinese, everything else as English; only if the host provides no locale does it fall back to `navigator.language`. The resolved language is sent to the worker with `wechat.refresh` so the status bar can follow it while `auto` is active.

## Permissions and approval

Output of `orca plugin inspect . --json` (version 0.5.0):

- **Execution profile**: `trusted-worker` — Runs its own code in a separate Node.js process on the Orca host, with your user account’s access to that machine.
- **Capabilities**: `settings:own` — Read and change the plugin's own settings
- **Contributions**:
  - `panels`: WeChat Bridge (`id: wechat-panel`, components panel)
  - `statusBarItems`: WeChat Bridge (`id: wechat-status`)
- Settings declared: `language`, `dataDir`, `pollSeconds`.
- It does not need `storage:own`, `agent:read`, `terminal:send` or any other capability. The panel does not read or write Orca terminals or agent sessions; it only talks to the WeChat bridge daemon over its local loopback IPC.

## How it works

- Data directory (default `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`):
  - `state/bridge.endpoint.json` → `{"host":"127.0.0.1","port":<int>,"token":"<hex>"}`, present only while the daemon runs.
  - `state/sessions.json` — the only files the plugin reads.
  - `logs/bridge.log` and `logs/bridge.error.log` still exist for the bridge itself, but the panel no longer reads or shows them (removed in v0.5.0); open them directly when debugging.
- ⚠️ **`config.json` is never read, shown or committed** (it holds credentials). **The IPC token stays inside the worker process**: it is not logged, not sent to the panel, not stored in `orca.storage`, and not included in screenshots or this repository.
- IPC (loopback TCP on Windows): connect to `host:port`, send one JSON line `{"action":"...","token":"...", ...}\n`, and read one JSON line back; one request is capped at 256 KiB. The panel uses `status` (read-only handshake), `send`, `switch_model` (`force_new`), `compact` and `clear`.
- Health diagnostics only read `state/sessions.json`: `pending_operations`, `model_paused`, `model_retry`, `model_bindings`.
- **Language-neutral protocol**: the worker never sends finished sentences in the snapshot. Offline and diagnostics failures carry stable codes (`endpoint_missing`, `connection_refused`, `no_owner`, …), health problems carry a `kind` plus parameters (`pending` with its items, `model_paused`, `model_retry`), and action results carry an `ActionResultKind` plus fields; `src/i18n.ts` (pure, shared by panel and worker) renders them in the panel's current language, so switching language re-renders everything immediately without restarting the worker. The worker still fills an English `message` sentence on each action result for logs and tests. The worker requests are `wechat.state`, `wechat.refresh` (returns the snapshot only), `wechat.send`, `wechat.newSession`, `wechat.switchModel`, `wechat.compact` and `wechat.clear`.
- Polling: the worker performs a read-only `status` + `sessions.json` read every `pollSeconds` (status times out after 20 s and retries once; the daemon briefly holds its lock during a model verification pass). The panel refreshes actively with `plugin.request` when opened; the worker pushes changes to every open panel with `orca.panels.post('wechat.state', ...)`.
- Displayed fields are trimmed before leaving the worker: owner id only shows its last 4 characters (`…xxxx`), session ids only the first 8, and `worktree` only the directory name with long `folder:<uuid>` ids shortened. Full values never leave the worker and are never written to logs or storage.
- `/compact` and `/clear` can wait up to ~195 s on the bridge side, while `plugin.request` is capped at 120 s: if the panel times out, the bridge may still finish the command in the background — click Refresh later to confirm.
- The `中文` / `EN` switch calls the panel's own `settings.set('language', …)`; the worker hears the change through `orca.settings.onDidChange` and updates the status bar. Changing `language` in Settings updates an open panel the same way.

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

- `src/worker.test.ts` starts a fake loopback TCP bridge (`node:net` `createServer`) with fake `state/` in a temp directory, and checks `status` parsing, structured health diagnostics, forwarding of `send` / `switch_model(force_new)` / `compact` / `clear` with their structured result kinds, truthful daemon errors, and status bar localization (`language = zh-CN`, and `auto` following the panel-reported `uiLang` in `wechat.refresh`). It also asserts panel-facing payloads never contain the IPC token, the full owner id or full session ids, and are plain JSON (no `undefined`).
- `src/panel.test.tsx` renders the panel with `mount` + `mockHost({ requests })` and covers the compact grid and header, the one-line "all good" health state, the collapsed bindings and "More actions" sections (opened with `toggle`), English and Chinese rendering, `auto` following the host locale with `zh-CN` / `en` overrides, the header language switch taking effect immediately and persisting to settings, plain-language offline help and disabled states, send / new chat / switch model / compact / clear, worker posts and error notices, and that the logs view is gone.
- `src/i18n.test.ts` covers the pure copy helpers: language resolution (including the `navigator.language` fallback), every offline title/text and diagnostics code, problem titles and details, action result kinds and status bar views in both languages.
- `src/panel.check.ts` renders three scenarios: `offline` (English), `online-pending` (Simplified Chinese) and `online-healthy` (English).
- Pure helpers such as `buildDiagnostics` in `src/bridge.ts` are easy to review.
- **Tests and development never** call `send` / `switch_model` / `compact` / `clear` on the real bridge; only a read-only `status` handshake was used against a real daemon to verify rendering.

## Known limitations / not implemented

- **Login QR code + re-login button are not implemented** (optional in the original scope). Re-login requires stopping the scheduled task (`schtasks /End /TN com.orca.bot.im-bridge.weixin`) → running `orca-im weixin login --open-qr` (writes `state/login-qr.png`, expires after ~8 minutes and refreshes automatically) → starting the service again (`schtasks /Run ...`). Doing that from the panel could kick out a login session in active use, so v0.5.0 leaves it out. `state/login-qr.png` is not read or shown either. Use the commands above manually when you need to re-login.
- **No logs view** — removed in v0.5.0 to keep the panel friendly for non-developers. Read `logs/bridge.log` and `logs/bridge.error.log` in the data folder directly if you need them.
- **Language `auto` and the status bar**: the worker has no host-locale API of its own, so with `language = auto` it uses the language the open panel last reported. Until a panel has reported one (for example before the panel has ever been opened after a worker restart), the status bar stays brand-neutral English (`WeChat Bridge online` / `offline`).
- **Daemon text is not translated**: errors and `/compact` / `/clear` messages returned by the bridge daemon are shown verbatim, in whatever language the daemon used.
- Model list: the panel does not call `orca agent installed` / `orca agent models` to build a dropdown; it only offers a text input (preset name or `agent:model[:effort]`). The bridge validates it with `resolve(name, lookup)` and returns `Unknown model: ...` as-is.
- Only verified on Windows (loopback TCP endpoint); the Unix socket endpoint (`state/bridge.sock`) on macOS/Linux is not supported.
- `dataDir` defaults to `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`; without `LOCALAPPDATA` (or on non-Windows) it falls back to `~/.orca-im/weixin` (untested).

## License

[MIT](LICENSE) © 2026 zrishen
