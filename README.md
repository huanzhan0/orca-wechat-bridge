# orca-wechat-bridge

**English** | [简体中文](docs/README.zh-CN.md)

An **Orca-native WeChat (Weixin, 微信) connector** for Orca 1.4.316+. The plugin's own trusted worker contains the iLink client, a QR sign-in flow, long-polling, media transfer and the panel: **no Python, no scheduled task and no external `orca-im-bridge` daemon** are needed. Orca is running, so the bridge is running.

The connector is organised around **Orca Bots and their open chats**: messages from your personal WeChat go to any unclosed chat you pick under an existing local Bot (Home Chat, side chats such as `小黑` / `小go`, etc.), and the desktop shares that same chat and context. Change the model or agent in Orca's chat UI / Bot settings — WeChat follows automatically (every turn re-resolves the current session, including after an agent switch or a session-not-found retry). The connector never creates a Bot or a new chat. The old "new session" action is gone (`/new` and `/reset` now explain the no-new-chat rule and point to `/clear`, `/chat` and `/bot`).

![WeChat Bridge panel in Simplified Chinese (demo data, not a real account or chat)](docs/screenshot.png)

> The screenshot uses demo data (captured with `orca plugin shot`); it is not a real account, chat, token or log.

## Features

- **First-use guidance** — while signed out the login card explains the three steps: sign in with WeChat (scan the QR code and confirm on your phone), pick an existing Orca Bot and chat below, then messages sent to that WeChat go to that chat (Home by default).
- **QR sign-in** — a WeChat login QR code rendered in the panel, automatic QR refresh (counted), "Open QR code in system viewer" (writes a standard `login-qr.png` to the data directory and opens it with the system viewer), the login link (marked "do not share"), and cancel / regenerate. The QR content lives in memory and in the login snapshot only while signing in; it is never written to `state.json`.
- **Optional legacy sign-in import** — when signed out or expired and a readable legacy `orca-im-bridge` login is found, a button **"Import sign-in from legacy orca-im-bridge (no scan)"** appears. It copies the old login read-only into the new data directory (see [Migrating from orca-im-bridge](#migrating-from-orca-im-bridge)). The old data is never modified.
- **Orca Bots sidebar-style minimal panel (v1.4.2)** — mirrors Orca's own Bots sidebar: a compact header with connection status pill (`已连接` / `连接中断`, or `Connected` / `Reconnecting`), a crisp segmented `中文 | EN` switch and refresh icon; a hairline-bordered **Bound chat** tree listing each local Bot with collapsible parent rows (`▾` / `▸`, bound Bot expanded by default, state preserved across refreshes, auto-expanded when switching to another Bot; monogram avatar, name, agent, relative time) and indented unclosed chats (`⌂` Home Chat, `◦` side chats, relative timestamps, rounded active highlight, 1-click direct switch; no Bot or chat is ever created); an always-visible **Sync desktop chat to WeChat** switch card with an explicit `● On` / `○ Off` status indicator; and a quiet ghost **Sign out** footer (two-step confirmation). Routine success banners (`操作完成` / `Done`) are not shown — only errors/warnings (and the legacy-import single-poller safety warning) appear. Closed/missing non-home chats show an inline warning row under their Bot plus a Callout with a one-click **Switch to Home** button (never falling back silently). Account / owner / sign-in time, model / effort controls and activity labels are not shown.
- **Desktop mirror switch** — **Sync desktop chat to WeChat** (on by default) sits directly below the bound-chat tree. Context operations live in WeChat as commands: send `/compact [instructions]` or `/clear` there (see the [command table](#wechat-commands)). The panel has no context-action inputs or buttons.
- **No direct-send box** — the panel no longer sends ad-hoc messages to WeChat; replies from the Home Chat, desktop mirroring and `[WX_FILE:]` attachments are delivered automatically. Model/effort switching and context actions (`/compact`, `/clear`) are available from WeChat with `/model` / `/effort` / `/compact` / `/clear`, or directly in Orca's chat UI.
- **Connection and error guidance** — connection badge turns to `连接中断` with failure count, next retry time and raw error; expired sign-in with a re-login entry; "Cannot reach Orca (make sure Orca is running)"; missing/deleted Bot and missing/closed Home Chat guidance.
- **Bilingual UI (简体中文 / English)** — follows Orca's UI language by default (`language = auto`) or can be pinned to `zh-CN` / `en` in Settings or with the `中文` / `EN` switch in the panel header. Raw errors from the host, Orca or iLink are shown verbatim; every panel string is translated.
- **Status bar item** — `wechat-status` shows `微信在线` / `微信未登录` / `微信登录中` / `微信登录过期` / `微信重连中` (or `WeChat online` / `WeChat not signed in` / `WeChat signing in` / `WeChat sign-in expired` / `WeChat reconnecting`) and always uses the host's neutral default color. Its tooltip (`微信 · 在线` / `WeChat · Online`, plus Bot and model details) never carries tokens, full owner or account ids.
- **WeChat commands** — `/bot`, `/chat` (`/chats`), `/model`, `/effort`, `/status`, `/stop`, `/compact`, `/clear`, `/history`, `/sync` and `/help` work directly from WeChat; send `/help` there for the one-line-per-command list (also see the [command table](#wechat-commands)).
- **Files and media** — replies can attach local files or images with `[WX_FILE:<absolute path>]`; inbound WeChat images, files, video and voice are downloaded and decrypted into the data directory, and their local paths are added to the Home Chat message (see [Files, media and attachments](#files-media-and-attachments)).
- **Privacy by default** — credentials stay in the private data directory; snapshots, status-bar tooltips, logs and the panel only see masked ids (`demo…@im.bot`, `…1234@im.wechat`).

## Requirements

- **Orca `>= 1.4.316`** (the version used for development and testing).
- No separate runtime or build step: Orca loads the `.ts` / `.tsx` sources directly and runs the worker on its built-in Node.
- Primarily verified on Windows. The macOS (`open`) and Linux (`xdg-open`) system-viewer commands and the `~/.orca-wechat-bridge` fallback are implemented but have not been tested on those systems.

## Install and open

Install from GitHub (repository owner `zrishen` → publisher `zrishen`):

```sh
orca plugin install zrishen/orca-wechat-bridge
# If approval is required it prints a fingerprint; re-run with --approve <fingerprint>
orca plugin open zrishen.wechat-panel --panel wechat-panel
```

Install from a local checkout (publisher `local`):

```sh
orca plugin install .
orca plugin open local.wechat-panel --panel wechat-panel
```

The plugin is a `trusted-worker` plugin, so the first install or enable asks for approval (see [Permissions and privacy](#permissions-and-privacy)). After updating from an older version, reload/re-enable the plugin so Orca restarts the worker with the new code.

## First use

1. Open the **WeChat Bridge** panel from Orca's sidebar (or click the `wechat-status` status bar item).
2. On the login card, click **Sign in with WeChat** (`登录微信`). Scan the QR code with WeChat on your phone and confirm. If the QR code is hard to scan in the panel, use **Open QR code in system viewer** (standard PNG) or copy the login link.
   - If you are migrating from `orca-im-bridge`, stop the old scheduled task first and use **Import sign-in from legacy orca-im-bridge (no scan)** instead of scanning (see [Migrating from orca-im-bridge](#migrating-from-orca-im-bridge)).
3. After signing in, open the **Bound Bot** card and choose an **existing** Orca Bot. The card resolves that Bot's Home Chat (`Home`); it never creates a Bot or a chat. If the Bot has no Home Chat, open the Home Chat in Orca first.
4. Send a message from your own WeChat to the WeChat account you linked. The connector delivers it to the selected Bot's Home Chat with a `[微信·主人]` prefix and replies with the assistant's answer. The desktop and WeChat share the same Home Chat.
5. Change the model or agent in Orca's chat UI / Bot settings whenever you like — WeChat keeps working with no restart (it re-resolves the current native session before each turn / command / mirror read and retries once if the old session is gone). From WeChat you can still use `/model` / `/effort`; send `/compact [instructions]` or `/clear` from WeChat for context actions. The panel's **Sync desktop chat to WeChat** switch sits directly below the chat tree.

The panel does not request a QR code automatically when opened; the worker starts polling automatically on activation whenever a stored valid login exists.

## Settings

Open **Settings → Plugins → WeChat Bridge Panel**:

| Key | Default | Description |
| --- | --- | --- |
| `language` | `auto` | UI language: `auto` follows Orca's UI language, `zh-CN` is Simplified Chinese, `en` is English. The `中文` / `EN` switch in the panel header writes this same setting. |
| `dataDir` | empty (→ `%LOCALAPPDATA%\orca-wechat-bridge`) | Data directory of the new Orca-native bridge (`state.json`, `accounts/`, `cache/`, `login-qr.png`). Empty uses the default directory (`~/.orca-wechat-bridge` on non-Windows). Changing it stops the old bridge and rebuilds the bridge in the new directory. |

**How the language is resolved:** an explicit `zh-CN` / `en` always wins. With `auto`, the panel reads Orca's UI language (`env.locale`, a BCP-47 tag such as `zh-CN` or `en-US`) and treats any `zh*` tag as Simplified Chinese, everything else as English; if the host provides no locale it falls back to `navigator.language`. The resolved language is sent to the worker with `wechat.refresh` so the status bar follows it under `auto`. Permission and capability changes are not required for either setting.

## WeChat commands

Send these commands from WeChat as a direct message from the bound owner:

| Command | What it does |
| --- | --- |
| `/help` (or `/start`) | Show the command list, one line per command explaining what it does. |
| `/bot` (or `/b`) | List the existing local Orca Bots (index, name, agent, current chat, open chat count, paused marker). |
| `/bot <index\|name> [first message]` | Switch the Bot bound to WeChat (always binds to that Bot's Home Chat; switches in place, no Bot or chat is created). An optional first message is sent right away. Refused while a WeChat turn is running. |
| `/chat` (or `/chats`) | List all unclosed chats under the currently bound Bot, marking index, `[主聊天]` and `[当前]`. |
| `/chat <index\|name\|home> [first message]` | Switch to a specific open chat (matches index, `home` / `主聊天`, exact id, or case-insensitive title; duplicate titles require an index; closed/missing chats are refused with no fallback to Home). An optional first message is sent right away. |
| `/model` (or `/models`, `/m`) | List the models available to the current chat (same options as Orca's chat UI). |
| `/model <index\|id> [effort]` | Switch the current model (and optionally its effort) in place via `agentSession.setOption`; the desktop sees the same change. Missing model fields / empty effort lists are handled gracefully with a readable reply. |
| `/effort <low\|medium\|high\|xhigh\|max>` | Change the reasoning effort of the current model; the levels a model actually supports are shown by `/model`. |
| `/status` | Show connection, current Bot / chat (`管家 / 小黑` or `管家 / 主聊天`), model and running state (with masked login/chat details, no secrets). |
| `/compact [instructions]` | Compact the current chat's context (optional focus/instructions to keep). Instructions are passed only if the agent supports them; the bridge waits up to ~195 s for the result. |
| `/clear` | Clear the current chat's context. Shared with the desktop, so use with care; refused while the chat is busy. |
| `/stop` | Stop the current reply and clear the pending WeChat queue. Only affects WeChat-originated turns; desktop-initiated turns and queued desktop messages are never cancelled. |
| `/history [N]` (or `/hist`) | Show the latest `N` text messages from the currently bound chat (default `10`, range `1`–`30`; out-of-range input gets a usage hint). Read-only, also works while the chat is `working`. Only user/assistant text messages are shown (reasoning, tool calls/results and turn markers are skipped); the `[微信·主人]` prefix and bridge hint line are stripped, user lines are marked `【你】`, assistant lines `【<Bot>】`, and any single message over 800 characters is truncated with `…（已截断）`. Delivered in order through the normal 2000-character chunking. |
| `/sync` | Show the current chat's desktop-to-WeChat mirror switch state. |
| `/sync on` / `/sync off` | Turn **desktop → WeChat mirroring** on or off (`on` by default). Scoped per `(botId, chatId)`; switching chats or turning it back on starts a fresh baseline, so old messages are never replayed. |
| `/new` / `/reset` | **Retired.** The connector never creates a new chat; use `/clear` to clear context, `/chat` to switch chats, or `/bot` to switch Bots. |

Other messages go to the selected Bot's Home Chat as `[微信·主人] <text>` plus a short hint that the Bot can reply with `[WX_FILE:<absolute path>]` for local attachments. Only direct messages from the bound owner are accepted; group messages and other senders are ignored.

## Files, media and attachments

- **Outbound (`[WX_FILE:<absolute path>]`)**: when an assistant reply contains `[WX_FILE:...]` tags, the connector sends each referenced local file/image/video first (deduplicated within one reply) and then the remaining text. The paths must be absolute, regular files ≤ 100 MiB, and pass the attachment safety checks: no control characters, `..`/empty segments, sensitive folder or filename denylist (`.ssh`, `.aws`, credential stores, the bridge data directories, the legacy `orca-im-bridge` directory and similar), no symlinks/junctions/reparse points along the path, and ownership checks (Windows compares the file owner SID with the current user; POSIX compares uid). Failures are reported in the reply as a short reason without leaking sensitive path details. `NO_REPLY` with attachments sends the files only.
- **Inbound media**: images, files, video and voice messages from the owner are downloaded (with AES-128-ECB decryption when encrypted), saved to `cache/<YYYY-MM-DD>/<uuid>-<sanitized name>`, and their absolute paths are appended to the Home Chat message under `【随消息发来的微信媒体】` (`- 图片 (image/jpeg): \`<path>\`` etc.). Voice text is still read from `voice_item.text` (`[微信语音转文字]: ...`). Per-batch limits: 10 media items, 101 MiB per file, 200 MiB total; over-limit or failed items produce a short notice and the remaining text is still delivered. Quote context (`ref_msg`) is forwarded inline with a `[微信引用，仅作上下文]` header.
- The connector **never copies** `poll.lock`, logs or QR images from the old bridge, and it refuses attachment paths that resolve into its own data directory, the default data directory or a legacy bridge directory.

## Desktop → WeChat mirror sync

Mirroring is **on by default**: while signed in with a selected Bot and mirroring enabled, a background watcher polls the Home Chat journal (about every 2.5 s when idle, 1 s while the desktop is `working`; a few milliseconds per local Orca RPC) and forwards newly **completed** desktop-originated turns to WeChat.

- **What is sent:** only final text. The desktop user input is sent as `【你】<text>` (when non-empty); assistant text is sent as-is (same reply pipeline: `NO_REPLY` is not sent, `[WX_FILE:<absolute path>]` attachments are sent before the text, and long replies are split into 2000-character chunks). Reasoning, tool calls, tool results, turn markers and error notices are never mirrored. Failed or cancelled turns are skipped.
- **Ordering and waits:** turns are mirrored one at a time in order, sharing the serial delivery lock with normal WeChat replies. While the Home Chat is `working`, no turn is mirrored; the completed turn is sent once the turn finishes.
- **No duplicate of WeChat turns:** turns started by a message from WeChat are recorded (`wechatTurnItemIds`) and skipped by the mirror, so the existing reply path remains the only sender.
- **No replay of old history:** every plugin start/restart, first enable, Bot or chat switch (`/bot`, `/chat` or the panel), `/clear`, and re-enabling `/sync on` records the current newest journal position as the baseline. Older turns are never replayed — use `/history` to read them. Mirror scope is tracked per `(botId, chatId, nativeSid)`.
- **Failure handling and persistence:** each mirrored turn id is recorded (capped at 200) and the cursor is saved to `state.json` only after delivery succeeds. If sending fails, the cursor is not advanced; the watcher backs off and retries, so a successful send is not skipped and a failed one is not silently lost.
- **Turning it off:** `/sync off` or the **Sync desktop chat to WeChat** panel switch pauses the watcher. The command `/sync` shows the current state. Re-enabling baselines at the current position (no replay).

## Multi-agent compatibility

The bridge targets the shared Orca `agentSession.*` contract and was verified against both a **Claude** Home Chat and an **Antigravity** Home Chat (read-only probe on the latter; no real chat content or IDs are stored in the repository — tests use sanitized fake fixtures).

- **What stays the same:** `agent.show` still returns the `structured-agent-session-<nativeSid>:<uuid>` pane key; turns still link to their user message via `turn.userItemId`; assistant/reasoning/tool-call items still carry `turnScope` with the turn item id; messages still use `role: "user" | "assistant" | "reasoning"` with `text` blocks.
- **Observed Antigravity differences:** history can contain hyphenated `tool-call` items plus `diff` and `status` items; messages can include non-text `image-ref` blocks; reasoning is a `message` with `role: "reasoning"`; some models have an empty `efforts` list; `compactInstructions` is present and `false`; `acceptsImages` / `steering` are absent.
- **How the bridge handles them:** only `body.kind === 'turn'` and `body.kind === 'message'` with role `user` / `assistant` are read, and only `text` blocks are joined; option lists and fields are treated as optional (empty `/model` list, zero-effort models, unsupported `/clear` / `/compact` and `optionRejected` all produce readable replies). If an agent's journal omits submissions or `turnScope`, turn association falls back to the sent text + a turn's `userItemId` (newer than the pre-send baseline), and assistant extraction falls back to the sequence range between this turn and the next turn. Before every WeChat turn, mirror read and command read the bridge re-resolves the native session via `agent.show`, and retries once after re-resolving when `agentSession.*` reports session-not-found / invalid / closed.

## Permissions and privacy

`orca-plugin inspect . --json` (version 1.4.2):

- **Execution profile**: `trusted-worker` — runs its own code in a separate Node.js process on the Orca host with your user account's access to that machine.
- **Capabilities**: `settings:own` — read and change the plugin's own settings.
- **Contributions**:
  - `panels`: WeChat Bridge (`id: wechat-panel`, `ui: components`)
  - `statusBarItems`: WeChat Bridge (`id: wechat-status`)
- Settings declared: `language`, `dataDir`.
- No `storage:own`, `agent:read`, `terminal:send` or other capability is requested. The trusted worker talks directly to the local Orca runtime RPC (bots, chats, `agentSession.*`) and to the iLink service; the panel only talks to its own worker.

### Data directory

Default `%LOCALAPPDATA%\orca-wechat-bridge` (non-Windows `~/.orca-wechat-bridge`; override with `dataDir`):

```
state.json                         non-secret state: loginState, masked display inputs, selected Bot, Home Chat cache
accounts/<accountId>.json          { token, base_url, user_id, saved_at } — secret credentials
accounts/<accountId>.sync.json     { get_updates_buf } — long-poll cursor
accounts/<accountId>.context-tokens.json  { "<user_id>": "<context_token>" }
cache/<YYYY-MM-DD>/<uuid>-<name>   inbound media cache
login-qr.png                       only written when you click "Open QR code in system viewer"; removed when the QR clears
```

- The data directory is private: Windows restricts it with a current-user DACL (via `icacls`); other platforms use `0700` / `0600`. JSON files are written atomically (temp file + rename) and account files use `0600`.
- **Secrets never reach the panel, status bar, logs or snapshots**: the bot token stays in `accounts/<accountId>.json` and worker memory; owner ids are shown as `…last4`, account ids as `prefix…@domain`, and status-bar tooltips/logs only show short 8-character chat ids (full chat ids are carried in the panel snapshot solely so the chat selector can send `{ botId, chatId }` to `wechat.selectBot`). QR login content exists only in memory / the login snapshot during the sign-in flow. The legacy import reader never places tokens, owner or account ids into errors or snapshots.
- `login-qr.png` is a short-lived login credential in image form. It is written only on explicit request, with `0600` permissions, and deleted when the QR clears, on cancel, logout, data-directory change and shutdown; do not share it.
- The worker logs only short status lines with masked ids. The panel has no log viewer.

## Migrating from orca-im-bridge

### Why switch

`orca-im-bridge` is a Python daemon (usually installed as the Windows scheduled task `com.orca.bot.im-bridge.weixin`) that maps WeChat messages to model-keyed sessions. The Orca-native connector instead routes to **Orca Bots and their Home Chat**, so the Bot, model and context are the same on the desktop and in WeChat, and the bridge lives inside Orca's plugin worker with no separate daemon, scheduled task or Python environment.

> **Single-poller rule:** one WeChat login session (one iLink token) must have **only one long-poller**. Never leave the old scheduled task running while the new bridge is polling the same login — the two pollers steal updates from each other and **messages will be lost**.

### Cutover steps (old bridge → new bridge)

1. **Prepare** — install/update the plugin (version 1.3.1) and note how to restore the old task. Keep the old data directory and scheduled task until the observation period ends; do not delete anything yet.
2. **Stop the old bridge task** (do not delete it):
   ```powershell
   schtasks /End /TN "com.orca.bot.im-bridge.weixin"
   schtasks /Query /TN "com.orca.bot.im-bridge.weixin" /FO LIST
   ```
   Confirm the task is no longer `Running` (you may also disable it: `schtasks /Change /TN "com.orca.bot.im-bridge.weixin" /DISABLE`). Make sure no `pythonw.exe ... orca_im_bridge` process is still running.
3. **Open the new panel** — enable the plugin and open **WeChat Bridge**.
4. **Sign in**:
   - **Option A — import the old login (no scan):** if the panel finds a readable legacy login, the login card shows **Import sign-in from legacy orca-im-bridge (no scan)** (`从旧版 orca-im-bridge 导入登录态（免扫码）`). It reads, read-only, the legacy directory `%LOCALAPPDATA%\orca-im-bridge\bot\weixin` (override for custom setups/tests with `ORCA_IM_BRIDGE_LEGACY_DIR`):
     - `config.json` (`account_id`, `owner_user_id`, `allow_from`, `base_url`),
     - `state/weixin/accounts/<account_id>.json` (`token`, `base_url`, `user_id`, `saved_at`),
     - `<account_id>.sync.json` (`get_updates_buf`) and `<account_id>.context-tokens.json`.

     The importer validates the fields and the base URL (https iLink host; the protocol default host or the legacy config's https base), then copies the account, cursor and context tokens into the new data directory and sets `state.json` to signed in. It does **not** copy `poll.lock`, logs or QR images and never writes to the old directory. If the old bridge's `state/bridge.endpoint.json` is present, the panel shows a stronger warning; the import result always reminds you that the legacy task `com.orca.bot.im-bridge.weixin` must be stopped/disabled or messages will be lost. The old token cannot be checked offline: if it has already expired, the first poll marks the login expired and you simply scan again.
   - **Option B — scan again (default fallback):** click **Sign in with WeChat**, scan the QR code (or use **Open QR code in system viewer** / the login link) and confirm on your phone. This gets a fresh token and does not touch old credentials. Use this if the import fails or the old token is expired.
5. **Choose a Bot** — in **Bound Bot**, select the existing local Bot to use (for example your former default Bot) and confirm the Home Chat is `Home`. The connector never creates a Bot or a new chat.
6. **Acceptance checks (real WeChat)**:
   - From WeChat send `/help` and `/status` (handled by the bridge, not forwarded to Home Chat);
   - Send a normal text such as "hello" → it appears in the desktop Home Chat and the same turn's answer arrives in WeChat;
   - Start a long desktop turn, then send from WeChat → you receive the queued notice and the reply after the previous turn finishes;
   - `/model` lists models → `/model <n>` switches → the desktop Home Chat's model changes too;
   - Reply with `[WX_FILE:...]` and send a photo/file from WeChat to verify both directions;
   - `/compact` and `/clear` (remember they affect the shared desktop context);
   - Restart Orca / the plugin and confirm polling resumes without losing the cursor;
   - Drop and restore the network, and check reconnection and stale-session messages.
7. **Observation period** (a few days): keep the old task stopped or disabled and the old data in place. If you need to roll back, see below.
8. **Clean up after you are satisfied**:
   ```powershell
   schtasks /Delete /TN "com.orca.bot.im-bridge.weixin" /F
   ```
   Confirm there is no leftover `pythonw.exe ... orca_im_bridge` process. Then uninstall the old bridge: delete `%LOCALAPPDATA%\orca-im-bridge-source` (including its `.venv`) and `%LOCALAPPDATA%\orca-im-bridge` (the old login state; back it up first if you might still need it), and remove any old skill / command files you installed for it.

> The import button only appears while signed out or expired and when the legacy data is readable and valid. It reads only the four file kinds above plus a read-only existence check for `state/bridge.endpoint.json`.

### Rollback

If the new bridge has a blocking problem during the observation period:

1. Sign out in the panel (**Sign out** / `退出登录`, two-step confirmation) or disable/remove the new plugin so it stops polling and releases the session.
2. Re-enable or start the old task and restore the old bridge:
   ```powershell
   schtasks /Change /TN "com.orca.bot.im-bridge.weixin" /ENABLE
   schtasks /Run /TN "com.orca.bot.im-bridge.weixin"
   ```
3. If you scanned a new QR code in the new bridge (Option B), the old token may have been invalidated — run the old bridge's login command again. If you only imported the old login (Option A), the old data was never modified and the old task can use it again (messages consumed by the new bridge while the old task was stopped are not replayed).

## Development and testing

No build step: Orca loads `.ts` / `.tsx` directly; typings under `.orca/` are generated by `orca plugin types .` (or `dev watch`) and are not committed.

```sh
orca plugin validate .          # validate orca-plugin.json (version 1.4.2, engines.orca >= 1.4.316)
orca plugin test .              # run src/**/*.test.ts(x) in Node; all external services are faked
orca plugin check .             # render every scenario in src/panel.check.ts; expect 0 issues / 0 warnings
orca plugin inspect . --json    # contributions and access list
orca plugin shot . --scenario online-idle --theme dark --width 504 --height 1000 --out docs/screenshot.png
npm install && npx tsc -p .     # optional type check (needs @types/node and typescript)
```

- **Tests never touch real WeChat / iLink, the real Orca runtime, or the real legacy data directory.** Fake loopback HTTP servers (`src/bridge/test-utils.ts`) stand in for iLink, an in-memory RPC fake stands in for Orca, and legacy-import tests build throwaway directories under the system temp directory with demo values. The real-coordinator worker smoke tests pass a non-existent `legacyDir` so the machine's old bridge directory is not even probed.
- `src/panel.check.ts` renders nine scenarios: `logged-out`, `logged-out-legacy` (import entry), `qr-wait`, `online-idle`, `mirror-off`, `home-chat-closed`, `bound-chat-closed`, `expired` (English) and `runtime-unreachable`.
- Test suite at 1.4.2: **12 test files, 193 tests** (`orca plugin test .`), covering multi-chat routing, `/chat`, closed/missing non-home chat refusal, v1.3.1 `state.json` compatibility, per-`(botId, chatId)` mirror isolation, collapsible Bots sidebar tree with relative times, explicit mirror on/off status text, and suppressed routine success banners.

### Source layout

```
src/
  worker.ts                 trusted worker: settings, bridge lifecycle, panel requests, snapshot pushes, status bar
  panel.tsx                 components panel (header + connection badge, login, bound chat tree, mirror switch, sign out)
  panel-qr.tsx              half-block QR rendering in a monospace Code block
  panel.check.ts            render-check scenarios for `orca plugin check`
  protocol.ts               panel <-> worker protocol v2 (snapshots, ActionResultV2, request/event declarations)
  i18n.ts                   all zh-CN / English copy and result/status-bar helpers
  qr.ts                     dependency-free ISO/IEC 18004 QR encoder + half-block renderer
  qr-png.ts                 minimal grayscale PNG writer (node:zlib + CRC32) for the system-viewer fallback
  bridge/
    coordinator.ts          login lifecycle, polling, Bot/Home Chat routing, commands, turns, activity, legacy import
    ilink.ts                iLink protocol client (QR login, getupdates, send, files, media, typing, errors)
    ilink-format.ts         text extraction / Markdown normalization
    media.ts                AES-128-ECB, CDN validation, upload/download, item construction
    attachments.ts          safe attachment path validation (denylist, symlinks, ownership, size)
    orca-runtime.ts         Orca RuntimeClient wrapper (RPC + spawn fallback) and RPC helpers
    state.ts                atomic private JSON storage, masking, data-directory helpers
    legacy-import.ts        read-only validation of legacy orca-im-bridge login data
docs/
  design-v2.md              full v2 design document and implementation notes
  README.zh-CN.md           Chinese README
  screenshot.png            demo screenshot
```

## Known limitations and notes

- **Unofficial iLink protocol**: the WeChat iLink endpoints and constants are reverse-engineered / undocumented and may change without notice. When WeChat changes them, sign-in, polling or media may need updating. This is a third-party project, not affiliated with Tencent or WeChat.
- **Shared Home Chat**: WeChat messages, `/compact` and `/clear` act on the same Home Chat as the desktop. The Bot's reply may refer to desktop context; clearing or compacting from WeChat also affects the desktop conversation. The bot's model/effort is switched in place on that Home Chat; setting a Bot-wide default model is not offered.
- **One poller per WeChat session**: stop/disable `com.orca.bot.im-bridge.weixin` before using the new bridge (especially before importing the old login). The connector only detects the legacy `state/bridge.endpoint.json` file to show a warning; it does not stop or change the scheduled task for you.
- **Legacy import token expiry**: the token cannot be validated offline; an expired legacy token is reported as "Sign-in expired" on the first poll so you can scan a new QR code. The importer is read-only on the old data but expects the documented field shapes (`config.json`, account, sync cursor, context tokens).
- **Panel QR scannability**: Orca's code block adds small line and letter gaps, so a screenshot of the in-panel half-block QR may not be decoded reliably by some scanners. Use **Open QR code in system viewer** (standard PNG) or copy the login link — both are reliable fallbacks. The encoder itself was verified against a reference implementation and the generated PNGs were decoded successfully in testing.
- **`/new` is removed**: `/new` and `/reset` only explain the shared Home Chat; use `/clear` (clears shared context) or `/bot` (switches Bot). No Bot or chat is ever created by the connector.
- **Context actions live in WeChat (v1.3.1)**: the panel has no `/compact` or `/clear` controls; send `/compact [instructions]` or `/clear` in WeChat instead (the panel keeps only the always-visible desktop-to-WeChat mirror switch).
- **Model / agent switching** — the panel no longer has model or effort controls; change them in Orca's chat UI / Bot settings (WeChat follows automatically) or use `/model` / `/effort` from WeChat (`agentSession.setOption` on the current Home Chat). The panel does not offer "set as Bot default" (`bots.update setupEdit`).
- **Primary verification is on Windows with Orca 1.4.316.** macOS/Linux data paths and system-viewer commands are implemented but untested.
- **No logging UI**: the panel is intentionally compact and beginner-friendly; detailed worker logs go through `orca.log` (short lines with masked ids).
- Media limits (10 items/batch, 101 MiB/file, 200 MiB/batch, 100 MiB outbound) and the attachment path denylist are enforced; modify them in code/tests, not from the panel.

## Acknowledgements and license

- The iLink protocol implementation is original TypeScript derived from the behavior of **`orca-im-bridge`** by less55093-collab (<https://github.com/less55093-collab/orca-im-bridge>, MIT License) and publicly documented protocol details. No Python code is bundled or executed.
- The QR encoder in `src/qr.ts` is an original TypeScript implementation of **ISO/IEC 18004**. Its standard Reed-Solomon block tables and mask penalty rules match the MIT-licensed **`qrcode-generator`** (Kazuhiko Arase) and **`node-qrcode`** (Soldair) implementations; no third-party code is vendored. The PNG fallback uses only Node's `node:zlib` and an original CRC32 implementation.
- Orca is a separate product; WeChat / Weixin is a trademark of Tencent. This plugin is an unofficial third-party connector.
- **Third-party notices (MIT License):** `orca-im-bridge` © less55093-collab (<https://github.com/less55093-collab/orca-im-bridge>); `qrcode-generator` © Kazuhiko Arase (<https://github.com/kazuhikoarase/qrcode-generator>); `node-qrcode` © its authors and contributors (<https://github.com/soldair/node-qrcode>). These projects were used as protocol/standard references and for verification; no third-party source code is vendored in this repository.
- **Bundled mascot avatars (MIT License):** `assets/mascots/*.webp` (20 main 512×512 renders) are copied from [stablyai/orca](https://github.com/stablyai/orca) (`src/shared/bot-mascots/`), © 2026 Lovecast Inc. See [`assets/mascots/LICENSE`](assets/mascots/LICENSE) for the full MIT license text.
- [MIT License](LICENSE) © 2026 zrishen
