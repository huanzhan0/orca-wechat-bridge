# WeChat Bridge Panel (Unofficial Third-Party)

**English** | [简体中文](docs/README.zh-CN.md)

**Unofficial third-party plugin** — not affiliated with or endorsed by Orca or Tencent.

Chat with any Orca Bot from WeChat on your phone. Scan a QR code once, pick an Orca Bot chat you already have open, and messages flow both ways: what you send in WeChat goes to that chat, and the Bot's reply — plus the desktop side of the conversation — comes back to WeChat.

This is an **Orca-native plugin**: everything runs inside Orca, with **no Python, no scheduled task and no separate bridge app**. If Orca is running, the bridge is running. It talks to Orca only through the public `orca` CLI (`orca bot` / `orca agent`) and the public plugin Host API — never Orca internals.

![WeChat Bridge panel in Simplified Chinese (demo data, not a real account or chat)](docs/screenshot.png)

> The screenshot uses demo data, rendered offline from the `orca plugin shot --scenario` check scenarios; it is not a real account, chat, token or log. In this offline still frame, the Bot avatar images appear as placeholders.

## Features

- **Scan a QR code and go** — sign in from the panel with your phone's WeChat. The QR code refreshes automatically, can be opened as a standard image in your system viewer, or copied as a login link. The sign-in stays on your computer.
- **Chat from WeChat with any open Orca Bot chat** — choose an existing Bot and any open chat under it (its Home chat or a side chat) in a collapsible Bot tree with the real Orca Bot avatars. Pick a chat with one click in the panel, or with `/chat` and `/bot` in WeChat. The bridge never creates a Bot or a new chat.
- **One conversation on desktop and phone** — WeChat and the desktop share the same chat and context. Change model or agent in Orca's chat UI or Bot settings as usual; from WeChat, `/model` and `/effort` set the Bot's **default** model/effort with `orca bot set`, which applies to future chats and chats using the defaults (not to chats with their own per-chat settings).
- **Desktop → WeChat sync** — on by default. New completed replies from the desktop chat are mirrored to WeChat, so you can follow a task from your phone. Old history is never replayed (use `/history` for that), and replies to messages you sent from WeChat are not sent twice.
- **Files, photos and voice in both directions** — send photos, files, video or voice from WeChat and their local paths are passed to the Bot. The Bot can send you local files or images by writing `[WX_FILE:<absolute path>]` in a reply; for safety only files inside the bridge's dedicated `outbox` folder or directories you explicitly allowlist are accepted.
- **Bilingual interface** — Simplified Chinese and English. It follows Orca's UI language by default, and you can switch with the `中文` / `EN` button in the panel header.
- **A quiet panel that fits Orca** — the panel mirrors Orca's Bots sidebar, opens instantly from a cached snapshot while refreshing in the background, shows a connection badge (`已连接` / `未登录` / `登录过期` / `连接中断`), the bound-chat tree, the sync switch and a two-step Sign out button. Only real errors and warnings appear as notices.
- **Status at a glance** — the status bar shows `微信` when connected, or an abnormal state such as `微信 · 未登录`, `微信 · 登录中`, `微信 · 已过期` or `微信 · 重连中` (English: `WeChat`, `WeChat · Not signed in`, `WeChat · Signing in`, `WeChat · Expired`, `WeChat · Reconnecting`). Hover for the current Bot and chat (plus the Bot default model when set through `/model` or `/effort`).
- **Private by default** — sign-in credentials are stored in Orca's encrypted secret store (`secrets:own`) when the OS keyring is available, with a private-file fallback otherwise. The panel, status bar and logs only show masked ids; tokens never appear in them.

## Requirements

- **Orca 1.4.316 or newer** on Windows, macOS or Linux.
- No Python, Node.js, build step or background service to install — Orca loads the plugin directly and runs it.
- Tested primarily on Windows; macOS and Linux are supported but have not been tested as thoroughly.

## Install

Install from Orca's plugin browser (Settings → Plugins, search for **WeChat**) or from GitHub with the Orca CLI:

```sh
orca plugin install zrishen/orca-wechat-bridge
# If Orca asks you to approve the plugin, run the same command with --approve <fingerprint>
```

Then open the panel:

```sh
orca plugin open zrishen.wechat-panel --panel wechat-panel
```

You can also open **WeChat Bridge (Unofficial Third-Party)** from Orca's right sidebar. After updating the plugin, reload or re-enable it so Orca starts the new version.

## First use

1. Open the **WeChat Bridge (Unofficial Third-Party)** panel in Orca's right sidebar. While signed out, the panel shows three short steps.
2. Click **Sign in with WeChat** (`登录微信`), scan the QR code with WeChat on your phone and confirm.
   - If the QR code is hard to scan in the panel, click **Open QR code in system viewer** or copy the login link (do not share the link).
3. Choose an **existing** Orca Bot and chat in the **Bound chat** list. The bridge never creates a Bot or a chat; if a Bot has no Home chat yet, open its Home chat in Orca first.
4. Send a message from your own WeChat to the WeChat account you linked. It goes to the selected chat, and the Bot's reply comes back to WeChat. The desktop shows the same conversation.
5. Want desktop replies on your phone too? Leave **Sync desktop chat to WeChat** on, or send `/sync on` in WeChat.

> **Coming from the older `orca-im-bridge`?** Stop or disable its scheduled task first — one WeChat login must have only one bridge running, or messages can be lost. Then sign in with a QR code, or use **Import sign-in from legacy orca-im-bridge (no scan)** if the login card offers it. See [Switching from orca-im-bridge](#switching-from-orca-im-bridge).

## WeChat commands

Send these as a direct message from the owner who signed in. The bridge answers them itself instead of forwarding them to the Bot.

| Command | What it does |
| --- | --- |
| `/help` (or `/start`) | Show the command list. |
| `/bot` (or `/b`) | List your local Orca Bots, their current chat and how many chats are open. |
| `/bot <number\|name> [message]` | Switch to that Bot's Home chat (optional first message is sent right away). |
| `/chat` (or `/chats`) | List every open chat under the current Bot. |
| `/chat <number\|title\|home> [message]` | Switch to a specific open chat (optional first message is sent right away). |
| `/model` (or `/m`) | List the models available for the selected Bot's Agent. |
| `/model <number\|id> [effort]` | Set the **Bot default** model (and optionally its default effort) with `orca bot set`. This only changes the Bot default and takes effect on future chats and chats using the defaults — it does not change a chat's own per-chat settings, and a running chat may keep its current settings until its next turn. |
| `/effort <low\|medium\|high\|xhigh\|max>` | Set the **Bot default** reasoning effort; available levels follow the reference model shown by `/model`. Same Bot-default scope as `/model`. |
| `/status` | Show the connection, current Bot / chat, Bot default set through `/model` or `/effort`, and running state (with masked ids). |
| `/compact` | Compact the current chat's context. Only the bare command is supported; send extra compaction instructions from the Orca desktop chat instead. |
| `/clear` | Removed — the public CLI cannot clear a remote chat. Clear the context from the Orca desktop chat. |
| `/stop` | Clear the local pending WeChat queue. A running turn cannot be cancelled from WeChat or the public CLI — stop it in the Orca desktop chat; its final result is still returned when it finishes. |
| `/history [N]` | Show the latest `N` text messages from the current chat (default `10`, range `1`–`30`) using `orca agent read`. Read-only, and works while the chat is busy. Long messages are shortened; only the latest 100 entries returned by the CLI are searched. |
| `/sync` | Show whether desktop-to-WeChat sync is on for the current chat. |
| `/sync on` / `/sync off` | Turn desktop-to-WeChat sync on or off for the current chat. |
| `/new` / `/reset` | Retired — the bridge never creates a new chat. Clear context in Orca desktop, or use `/chat` / `/bot`. |

Any other message is sent to the selected chat, marked as coming from WeChat, together with a reminder that the Bot can attach local files with `[WX_FILE:<absolute path>]` from the outbox or an allowlisted directory. Only direct messages from the signed-in owner are accepted; group messages and other senders are ignored.

## Files, photos and attachments

- **From WeChat to Orca:** photos, files, video and voice messages from the owner are saved to the plugin's local cache folder and their paths are added to the message for the Bot. Voice messages include their transcribed text. Quoted messages are passed along as context.
- **From Orca to WeChat:** when a reply contains `[WX_FILE:<absolute path>]`, the bridge sends each referenced local file, image or video first, then the rest of the text. Paths must be absolute and point to a regular file of at most 100 MiB **inside an allowed directory**:
  - the dedicated outbox `outbox` folder inside `dataDir` (shown in the bot prompt, e.g. `%LOCALAPPDATA%\orca-wechat-bridge\outbox`), or
  - directories you explicitly add in the `attachmentDirs` plugin setting (absolute paths, one per line; `;` on Windows or `:` on POSIX also separates entries).
  Paths outside these directories are refused with a clear hint to move the file into the outbox or allowlist its directory. The bridge canonicalizes with `realpath`, rejects `..` segments and symlinks/junctions below an allowed directory (OS-level symlink ancestors above it, such as macOS `/var` and `/tmp`, and an allowed directory that is itself a symlink are resolved canonically), refuses sensitive names (such as `.ssh` or credential stores) and the bridge's own data folders on both the supplied and canonical paths, and checks ownership/regular-file/size to avoid TOCTOU escapes. Failures report a short reason without exposing private paths.
- **Limits:** up to 10 incoming media items per message, 101 MiB per file and 200 MiB per batch. If an item is too large or fails, the rest of the message is still delivered.

## Desktop sync to WeChat

**Sync desktop chat to WeChat** is on by default. While you are signed in and have selected a chat, the bridge watches that chat with `orca agent read` (about every 2.5 seconds when idle, every second while the desktop is working) and forwards newly completed turns to WeChat.

- **What is sent:** final text only. Your desktop message is shown as `【你】<text>` when present, followed by the Bot's reply. Reasoning, tool calls, tool results and error notices are never sent, and failed or cancelled turns are skipped.
- **Order and timing:** turns are sent one at a time, in order. While the chat is still working, nothing is mirrored until the turn finishes. The public CLI returns entries rather than turn/journal metadata, so the mirror tracks the tail entry fingerprints (up to the latest 100 entries) to detect new turns.
- **No duplicates:** replies to messages that started in WeChat use the normal reply path and are skipped by the mirror.
- **No old history:** starting or restarting the plugin, switching Bots or chats, and turning sync back on all start from the newest message. If the chat history is replaced (for example after clearing or compacting in Orca desktop), the mirror detects the mismatch and resets its baseline without replaying. Older messages can be read with `/history`.
- **Never lost silently:** the cursor advances only after delivery succeeds; if sending fails, the bridge retries later.
- **Turning it off:** use `/sync off` in WeChat or the **Sync desktop chat to WeChat** switch in the panel. `/sync` shows the current setting.

## Settings

Open **Settings → Plugins → WeChat Bridge Panel (Unofficial Third-Party)**:

| Setting | Default | What it does |
| --- | --- | --- |
| `language` | `auto` | Interface language: `auto` follows Orca's UI language, `zh-CN` is Simplified Chinese, `en` is English. The `中文` / `EN` switch in the panel writes the same setting. |
| `dataDir` | empty (`%LOCALAPPDATA%\orca-wechat-bridge` on Windows; `~/.orca-wechat-bridge` elsewhere) | Where sign-in data, cached media, the `outbox` folder and state are kept. Changing it restarts the bridge in the new folder. |
| `attachmentDirs` | empty (outbox only) | Extra absolute directories whose files may be sent to WeChat through `[WX_FILE:<path>]`. Put one directory per line (or separate with `;` on Windows / `:` on POSIX). Relative paths and malformed entries are ignored; files in `dataDir\outbox` are always allowed. Changing it restarts the bridge. |

## Privacy and permissions

- The plugin asks only for **its own settings** (`settings:own`) and **its own secrets** (`secrets:own`) — no access to your workspaces, terminals or other plugins' data.
- WeChat tokens (the account token and per-chat context tokens) are stored in Orca's encrypted secret store via `orca.secrets` when the OS keyring is available. Only metadata (account id, base URL, timestamps) is written to JSON in the private data folder (`%LOCALAPPDATA%\orca-wechat-bridge` by default; only your user account can open it). If the encrypted store is unavailable, the bridge logs a warning and falls back to private token files in that folder; existing plaintext tokens are migrated into secrets on load when possible.
- The login QR code stays in memory while signing in and is never written to `state.json`. Cached media lives in the same private data folder.
- The panel, status bar and logs show masked account and owner ids only (for example `demo…@im.bot`, `…1234@im.wechat`). There is no telemetry.
- `login-qr.png` is created only if you click **Open QR code in system viewer**, and is removed when the QR code ends or you sign out. Treat it like a password while it exists.
- The plugin runs locally with your user account's permissions, like other Orca plugins that connect to external services. It talks to Orca only through public interfaces: `execFile` calls to the public `orca` CLI (`orca bot list|chats|chats open|set`, `orca agent show|read|send|wait|models`) and the public plugin Host API. It does not import Orca's internal `RuntimeClient`, read `app.asar`, or call private RPC methods.

## Switching from orca-im-bridge

`orca-im-bridge` is an older Python bridge, usually installed as the Windows scheduled task `com.orca.bot.im-bridge.weixin`. This plugin replaces it with an Orca-native bridge that shares Orca Bots and their chats.

> **One WeChat login, one bridge.** Never leave the old task running while this plugin is signed in to the same WeChat account: the two would compete for messages and you could lose them.

1. Stop the old task (do not delete it yet):
   ```powershell
   schtasks /End /TN "com.orca.bot.im-bridge.weixin"
   ```
   Make sure no `pythonw.exe ... orca_im_bridge` process is still running.
2. Install and open this plugin, then sign in:
   - If the panel finds a readable old login, it shows **Import sign-in from legacy orca-im-bridge (no scan)** (`从旧版 orca-im-bridge 导入登录态（免扫码）`). It copies the login read-only, never copies logs, locks or QR images, and never changes the old folder.
   - Otherwise click **Sign in with WeChat** and scan a new QR code. The old login token cannot be checked in advance; if it has expired, the first check will mark it expired and you can scan again.
3. Pick an existing Orca Bot and chat, then test from WeChat with `/help`, `/status`, a normal message, `/model`, a photo or file, and a desktop turn.
4. After a few days without problems, delete the old task and old folders:
   ```powershell
   schtasks /Delete /TN "com.orca.bot.im-bridge.weixin" /F
   ```
   The old data is in `%LOCALAPPDATA%\orca-im-bridge` and `%LOCALAPPDATA%\orca-im-bridge-source`.

**Rolling back:** sign out in the panel or disable/remove this plugin, then re-enable and start the old task. If you scanned a new QR code, the old login token may no longer work, so you may need to sign in to the old bridge again.

## Good to know

- **Unofficial third-party plugin:** this project is not affiliated with or endorsed by Orca or Tencent. It relies on the undocumented WeChat ClawBot / iLink bot channel; WeChat can change it at any time, and sign-in, messaging or media may need an update.
- **Public API limits:** because the plugin uses only public interfaces, some desktop-only actions are not available from WeChat: `/clear` is removed (use Orca desktop), `/compact` accepts only the bare command, `/stop` only clears the local pending WeChat queue (stop a running turn in Orca desktop), and the bridge cannot read a chat's per-chat model/options or Orca's queued-message count. `/model` and `/effort` set the Bot default through `orca bot set`.
- **The panel lives in the right sidebar.** On Orca 1.4.316 the plugin SDK does not support opening a popup by clicking the status bar item, so use the right sidebar to open the panel.
- **Shared chat:** WeChat messages, `/compact`, and clearing or compacting in Orca desktop all act on the same chat as the desktop.
- **No new chats:** the bridge only uses Bots and chats that already exist in Orca. `/new` and `/reset` only show a reminder.
- **Model and agent switching:** use Orca's chat UI or Bot settings for per-chat control, or `/model` and `/effort` from WeChat to change the **Bot default** (future chats and chats using defaults).
- **Panel QR codes:** Orca's code block adds small gaps, so some phone scanners may struggle with the QR code shown inside the panel. Use **Open QR code in system viewer** or copy the login link for a reliable scan.
- **No log viewer:** the panel stays simple; short status lines go to Orca's plugin logs (`orca plugin logs zrishen.wechat-panel`).
- **Media limits and safety checks** (10 items per batch, 101 MiB per incoming file, 200 MiB per batch, 100 MiB outbound) are fixed in code and cannot be changed from the panel.

## Development

No build step: Orca loads the `.ts` / `.tsx` sources directly. Type definitions under `.orca/` are generated by `orca plugin types .` and are not committed.

```sh
npm run validate        # orca plugin validate .
npm run typecheck       # tsc -p .
npm test                # orca plugin test . — 14 test files, 187 tests, all services faked
orca plugin check .     # render every panel scenario; expect 0 issues / 0 warnings
orca plugin inspect . --json
orca plugin shot . --scenario online-idle --theme dark --width 504 --height 1000 --out docs/screenshot.png
```

- Tests never touch real WeChat, a real Orca runtime or a real `orca-im-bridge` folder; they use fake local services, a fake public `orca` CLI runner and temporary demo data.
- `src/panel.check.ts` renders nine scenarios: `logged-out`, `logged-out-legacy`, `qr-wait`, `online-idle`, `mirror-off`, `home-chat-closed`, `bound-chat-closed`, `expired` and `runtime-unreachable`.
- The full design notes are in [docs/design-v2.md](docs/design-v2.md).

Key files:

```
orca-plugin.json          plugin manifest (name, description, version, panel and status bar entries)
src/worker.ts             background worker: settings, bridge lifecycle, panel requests, status bar
src/panel.tsx             right-sidebar panel
src/i18n.ts               all Chinese / English copy
src/snapshot-cache.ts     cached snapshot for instant panel open
src/bridge/               WeChat connection, Bot/chat routing, commands, media, desktop sync
src/bridge/orca-runtime.ts public `orca` CLI wrapper (execFile) — bot/agent commands and JSON normalizers
assets/mascots/           bundled Orca mascot avatars (MIT)
docs/design-v2.md         design and implementation notes
```

## Credits and license

- The WeChat connection code is original TypeScript based on the behavior of **`orca-im-bridge`** by less55093-collab (<https://github.com/less55093-collab/orca-im-bridge>, MIT License) and publicly available protocol details. No Python code is included or run.
- The QR encoder in `src/qr.ts` implements **ISO/IEC 18004**; its Reed-Solomon block tables and mask penalty rules match the MIT-licensed **`qrcode-generator`** (Kazuhiko Arase) and **`node-qrcode`** (Soldair) implementations. No third-party code is vendored; the PNG fallback uses only Node's `node:zlib` and an original CRC32 implementation.
- **Bundled Bot avatars (MIT License):** `assets/mascots/*.webp` are copied from [stablyai/orca](https://github.com/stablyai/orca) (`src/shared/bot-mascots/`), © 2026 Lovecast Inc. See [`assets/mascots/LICENSE`](assets/mascots/LICENSE).
- Orca is a separate product; WeChat / Weixin is a trademark of Tencent. This plugin is an unofficial third-party connector.
- [MIT License](LICENSE) © 2026 zrishen
