# orca-wechat-bridge v2 设计文档：Orca 原生微信连接器

> **v1.4.7 重要变更（优先于下文所有历史设计）：** 为满足 plugin review issue #1，连接器已**完全移除**
> 对 Orca 内部 `RuntimeClient`、`app.asar` / `app.asar.unpacked` 与私有 RPC（`agentSession.*`、`bots.*` 等）的
> 导入和调用。现在所有 Orca 交互只通过公开接口：`execFile` 调用公开 `orca` CLI（`orca bot list|chats|chats open|set`、
> `orca agent show|read|send|wait|models`）以及公开插件 Host API；桌面同步 / `/history` / `/status` 基于
> `orca agent read` 返回的条目；`/compact` 只支持不带参数的 `/compact`；`/clear` 已移除（请在 Orca 桌面端清空）；
> `/stop` 只清空微信本地待发队列并提示到 Orca 桌面端停止；`/model` 与 `/effort` 通过 `orca bot set` 修改 Bot 默认值。
> 出站 `[WX_FILE:]` 附件改为只允许 `dataDir/outbox` 与 `attachmentDirs` 白名单目录（`realpath` 规范化与包含校验）；
> 微信令牌优先存入 Orca 加密密钥（`secrets:own`）。**下文 §1–§12 中关于 RuntimeClient / 私有 RPC / `agentSession.*`
> 的章节仅作为历史调研记录保留，不再代表当前实现或推荐做法。**

> 状态：已实现（插件 1.4.2，Implemented in 1.0.0；v1–v4 实施备注及 v1.0.1 / v1.1.0 / v1.2.0 / v1.3.0 / v1.3.1 / v1.4.0 / v1.4.1 / v1.4.2 备注见 §9；最初为设计 + 可行性调研）
> 日期：2026-12-21
> 分支：`zrishen/wechat-bridge-v2`（基于 v0.4.0 `992256c`；`main` 上已有 v0.5.0 `9b35504`（移除日志区），实施前先合并 / rebase `main`）
> 目标版本：插件 v1.0.0（文档中按里程碑 v1 / v2 / v3 / v4 拆分）

**调研性质与脱敏声明**

- 本文所有上游协议结论来自对本机只读副本
  `C:\Users\小黑猪\AppData\Local\orca-im-bridge-source\src\orca_im_bridge\` 的阅读（仓库
  `https://github.com/less55093-collab/orca-im-bridge`，MIT License，版权归原作者；本文只描述接口与算法，不复制其代码）。
- Orca 运行时结论来自对本机 Orca 1.4.316 的只读实测：
  `orca bot list --json`、`orca bot chats --bot <name> --json`、`orca agent show ... --json`，
  以及在单独的 Node/Orca 进程里用 `RuntimeClient` 调用只读 RPC：`bots.roster`、`bots.chats`、`agent.show`、
  `agentSession.options`、`agentSession.history`、`agentSession.item`，并阅读了 `app.asar` / `app.asar.unpacked`
  内的相关实现（见 §12 参考）。
- 本次**没有**调用 `agentSession.send` / `setOption` / `conversationCommand` / `cancel` 等写操作，**没有**访问真实 iLink 服务，
  **没有**修改 `%LOCALAPPDATA%\orca-im-bridge\*` 或计划任务 `com.orca.bot.im-bridge.weixin`（实测其状态为 Running，本次未动）。
- 文中所有真实账号 / 令牌 / 主人 id / Bot id / 会话 id 均已省略或脱敏为 `<...>`，不包含任何凭据。

---

## 1. 背景与已拍板决定

1. 不再依赖 Python 上游 `orca-im-bridge`（venv + Windows 计划任务 + 本机 IPC）。在 `orca-wechat-bridge`
   插件（`trusted-worker`，Node/TS 常驻 worker）里**自己实现 iLink 协议**（扫码登录、长轮询、收发文本 / 文件 / 媒体）。
   Orca 开着，桥就在跑；不再需要独立守护进程。
2. 路由单位 = **Orca Bot**（`orca bot list` 里的本机 Bot，如「管家」「语言助手」…），不是「模型」。
   微信里用 `/bot`（列表 / 序号 / 名称）或面板选择**已有 Bot**，**绝不新建 Bot，也不新建聊天会话**。
3. 方案 A（已确认）：微信消息进入所选 Bot 的 **Home Chat**（`orca bot chats --bot <name>` 中 `home: true` 的 chat）。
   桌面与微信共享同一个 Home Chat 上下文。
4. 模型切换 = 原地修改当前 chat（Home Chat）的模型 / 推理强度（`agentSession.options` / `agentSession.setOption`），
   或设为 Bot 默认（`orca bot set` / `bots.update setupEdit`）——**不新建 chat、不改 Bot 的 agent**。
5. 旧桥先保留不动；新桥验证通过后再停任务、卸载 Python 桥与计划任务。

---

## 2. 目标、非目标与约束

**目标**

- 在插件 worker 内实现完整 iLink 客户端：扫码登录（面板内二维码 + 状态）、长轮询收消息、发文本、发文件（`[WX_FILE:]`）、
  收图片 / 文件（下载解密并交给模型）、输入中提示、去重 / 去抖 / 分片、断线重连、登录过期处理。
- 通过 Orca 运行时 RPC 直接读写本机 Bot 的 Home Chat：读 / 发用户消息、读回复、切模型、`/clear`、`/compact`、`/stop`。
- 面板 v2：登录二维码与登录状态、Bot 选择器、当前 Home Chat / 模型 / 活动状态、发消息、切模型、上下文操作、断线提示。
  沿用现有组件、双语（zh-CN / en）与 `language` 设置；无日志区。
- 提供从旧桥迁移（复用登录态或重新扫码）与割接步骤。

**非目标（本期不做）**

- 不新建 Bot、不新建普通 chat、不调用 `bots.create` / `bots.chat.reset` / `agent.launch`。
- 不做群聊（沿用 DM-only + 主人白名单）。
- 不做异步「桌面端回复同步到微信」（可选后续能力，且默认关闭，避免把桌面其他会话内容泄到微信）。
- 不依赖 Python、计划任务、pip 包、原 `orca-im-bridge` 目录。

**约束**

- 插件 `trusted-worker` 以用户账号运行（可读写文件、可联网、可 require 本机 Orca 安装目录下的 CJS 模块）。
- 插件 worker 生命周期由 Orca 管理（见 §5.10）：Orca 退出即桥停止；插件禁用 / 更新 / Orca 重启时 worker 会被停止并重新加载。
- 面板 `plugin.request` 超时上限 120 s；`plugin.post` ≤256 KiB、每 10 s 最多 200 条。长时间操作（扫码等待、/compact）必须后台执行 + 推送状态。
- 隐私与安全：token / owner id 只在 worker 内使用；不进面板、不进日志、不进仓库；落盘文件仅当前用户可读；下载 / 上传的 CDN 域名走白名单。

---

## 3. 总体架构

```
┌────────────┐   HTTPS (iLink/ClawBot 协议)   ┌───────────────────────────────────────────────┐
│ 手机微信   │ ◀────────────────────────────▶ │  Orca 插件 worker（trusted-worker, Node 24）   │
│ (个人号)   │   长轮询 getupdates / sendmessage│  ┌──────────────┐   ┌──────────────────────┐  │
└────────────┘   媒体 CDN (AES-128-ECB)         │  │ iLink 客户端 │   │ 桥核心 coordinator   │  │
                                                │  │ (TS 自实现)  │◀─▶│ 去抖/队列/命令/轮次  │  │
┌────────────┐                                 │  └──────┬───────┘   └──────────┬───────────┘  │
│ 微信开发者 │                                 │         │ 状态文件             │ RuntimeClient    │
│ (旧桥)     │  [割接后停用/卸载]               │         ▼ (LOCALAPPDATA)      ▼ 直接 require    │
└────────────┘                                 │  ┌──────────────┐   ┌──────────────────────┐  │
                                                │  │ 状态/凭据/缓存│   │ 本机 Orca Runtime RPC │  │
┌────────────┐  plugin.request / post          │  └──────────────┘   │ agentSession.*        │  │
│ 插件面板    │ ◀─────────────────────────────▶ │                     │ bots.roster/chats.*   │  │
│ (components)│   wechat.state 推送             │                     │ agent.show            │  │
└────────────┘                                 └─────────────────────┴──────────┬───────────┘  │
                                                                                ▼              │
                                                                   ┌──────────────────────┐   │
                                                                   │ Bot 的 Home Chat     │   │
                                                                   │ (Orca 桌面共享上下文) │   │
                                                                   └──────────────────────┘   │
```

**模块划分（建议放在 `src/bridge/`，旧 `src/bridge.ts` 的旧 IPC 读取逻辑在 v2 整体替换）**

| 模块 | 职责 |
| --- | --- |
| `ilink.ts` | iLink HTTP 客户端：请求头、`base_info`、各 endpoint、长轮询循环、同步游标、去重、context_token、typing、发送文本分片、媒体加解密 / 上传下载、QR 登录状态机 |
| `ilink-media.ts` | AES-128-ECB/PKCS7、CDN URL 校验 / 白名单、item 构造与解析 |
| `orca-runtime.ts` | 加载 `RuntimeClient`（直接 require，回退 spawn）；封装 `bots.roster` / `bots.chats` / `bots.chats.open` / `agent.show` / `agentSession.*`；`canonicalJson` + envelope 构造 |
| `state.ts` | 数据目录、私有权限、原子写、状态 schema、凭据文件、缓存文件 |
| `coordinator.ts` | 入站去抖 / 队列 / 命令路由（`/bot` `/model` `/status` `/help` `/stop` `/clear` `/compact`）、Bot→Home Chat 解析、发送与轮次跟踪、`[WX_FILE:]` 提取、并发与「正在忙」提示 |
| `qr.ts` | 纯 TS QR 编码（vendored 小型 MIT 实现，或自写）→ 面板块字符渲染 + PNG 落盘（供系统查看器打开） |
| `worker.ts` | `activate` 启动桥、维护快照并 `panels.post('wechat.state')`、状态栏更新；`deactivate` 迅速中止长轮询并落盘 |
| `panel.tsx` + `protocol.ts` + `i18n.ts` | 面板 v2（见 §8）与双语文案 |

---

## 4. 上游 iLink / ClawBot 协议规格（够用 TS 从零实现）

> 出处：上游 `weixin/ilink.py`（下称 `ilink.py`）、`weixin/bridge.py`（`bridge.py`）、`orca.py`、`config.py`、`winservice.py`、`ipc.py`、`discovery.py`、`weixin/retry.py`、`weixin/stream_retry.py`、`attachments.py`、`privacy.py`。
> 行号见 §12。协议为上游逆向所得的非官方接口，字段名与拼写（例如状态 `scaned`、字段 `encrypt_query_param` / `aeskey`）必须逐字一致。

### 4.1 基础常量

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `ILINK_BASE_URL` | `https://ilinkai.weixin.qq.com` | API base；登录后 `confirmed` 可返回 `baseurl`（需校验 host） |
| `WEIXIN_CDN_BASE_URL` | `https://novac2c.cdn.weixin.qq.com/c2c` | 媒体上传 / 下载 base |
| `ILINK_APP_ID` | `bot` | 请求头 `iLink-App-Id` |
| `CHANNEL_VERSION` | `2.2.0` | 每个 POST body 的 `base_info.channel_version` |
| `ILINK_APP_CLIENT_VERSION` | `131584`（`(2<<16)|(2<<8)|0`） | 请求头 `iLink-App-ClientVersion` |
| 长轮询默认超时 | 35 000 ms | 响应里的 `longpolling_timeout_ms` 若为正整数则覆盖 |
| API 超时 | 15 000 ms（getconfig / sendtyping 10 000 ms；QR 35 000 ms） | |
| 附件上限 | 发送 100 MiB；下载 101 MiB | |
| 文本上限 | 2000 字符 / 条；Markdown 行宽包装 120 字符 | 见 §4.7 |
| 去重 TTL | 300 s（无 id 时按内容哈希 7 s） | |
| 严重错误码 | `-14` 会话过期（需重新登录）；`-2` 限流 / stale session | 见 §4.4 |

> 上游对所有请求都设置 `allow_redirects=False`；Node 侧用 `redirect: 'manual'` 并拒绝 3xx。

### 4.2 请求头

**带 token 的 POST**（getupdates / sendmessage / sendtyping / getconfig / getuploadurl）：

```
Content-Type: application/json
AuthorizationType: ilink_bot_token
Content-Length: <utf8 body 字节数>
X-WECHAT-UIN: base64(十进制字符串(uint32 随机整数))
iLink-App-Id: bot
iLink-App-ClientVersion: 131584
Authorization: Bearer <token>
```

`X-WECHAT-UIN` 每次请求随机生成（`secrets.token_bytes(4)` 大端转整数、转十进制字符串、UTF-8 后 base64）。

**无 token 的 GET**（二维码）：

```
iLink-App-Id: bot
iLink-App-ClientVersion: 131584
```

**POST body** 统一为 `{ ...payload, "base_info": {"channel_version": "2.2.0"} }`，紧凑 JSON（`separators=(",",":")`，UTF-8 不转义非 ASCII）。

### 4.3 Endpoint 表

| 方法 | 路径 | 鉴权 | 请求 | 响应关键字段 |
| --- | --- | --- | --- | --- |
| GET | `/ilink/bot/get_bot_qrcode?bot_type=3` | 无 | — | `{qrcode, qrcode_img_content}`（`qrcode` 为轮询凭据；`qrcode_img_content` 为二维码内容，可能为空则退回 `qrcode`） |
| GET | `/ilink/bot/get_qrcode_status?qrcode=<qrcode>` | 无 | — | `{status, redirect_host?, ilink_bot_id?, bot_token?, baseurl?, ilink_user_id?}` |
| POST | `/ilink/bot/getupdates` | Bearer | `{get_updates_buf}` | `{ret, errcode, errmsg?, msgs?, get_updates_buf?, longpolling_timeout_ms?}` |
| POST | `/ilink/bot/sendmessage` | Bearer | `{msg}` | `{ret, errcode, errmsg?, message_id?}` |
| POST | `/ilink/bot/getconfig` | Bearer | `{ilink_user_id, context_token?}` | `{typing_ticket?}` |
| POST | `/ilink/bot/sendtyping` | Bearer | `{ilink_user_id, typing_ticket, status}` | `{ret, errcode}` |
| POST | `/ilink/bot/getuploadurl` | Bearer | `{filekey, media_type, to_user_id, rawsize, rawfilemd5, filesize, no_need_thumb, aeskey}` | `{upload_param?, upload_full_url?}` |
| POST | `<CDN>/upload?encrypted_query_param=...&filekey=...` | 无（URL 自带） | 二进制密文（`Content-Type: application/octet-stream`） | HTTP 200 + 响应头 `x-encrypted-param` |
| GET | `<CDN>/download?encrypted_query_param=...` 或 `full_url` | 无 | — | 密文二进制 |

所有 API 响应需同时检查 `ret` 与 `errcode`：两者均为 `0` 或缺失才算成功（`ret` / `errcode` 都可能是 `null`）。

### 4.4 错误码、重试与登录过期

- **stale session / 限流**：`ret == -2` 或 `errcode == -2`。
  - 若 `errmsg`（或响应 `msg`）为 `"unknown error"` 或 `"prepare failed"` → 视为 **stale session**（上下文 / 会话尚未就绪，通常需要用户先给 Bot 发一条消息）。
  - 否则视为限流：发送侧冷却 5 s，等待 `3s * attempt` 再试（上游最多重试 4 次，`send_text` 每片）。
- **会话过期**：`ret == -14` 或 `errcode == -14`（或上面的 stale session 判定）。**不得**像上游那样原地睡 600 s；v2 应把登录标记为 `expired`，停止轮询，面板提示重新扫码，同时给主人微信发不了消息（只能等重扫后由主人先发消息）。
- **发送时 context_token 失效**：`sendmessage` 返回 `-14`（或 stale session）且带了 `context_token` 时，丢弃缓存的 `context_token` 并**不带 token 重试一次**。
- **长轮询**：
  - 超时（35 s 无返回）视为正常空响应：`{ret: 0, msgs: [], get_updates_buf: 当前游标}`，不算失败。
  - 其它失败：连续失败 < 3 次等 2 s，`>= 3` 次等 30 s；成功后连续失败计数清零，并可重建连接（上游会换一个 HTTP session）。
  - 失败后不要推进游标。
- 所有 HTTP 状态码非 2xx 直接抛错；上传 / 下载检查具体状态码。

### 4.5 扫码登录状态机

1. `GET get_bot_qrcode?bot_type=3`（base 固定 `ILINK_BASE_URL`）→ 取 `qrcode`、`qrcode_img_content`（优先编码后者，为空用 `qrcode`）。整体登录窗口上游 480 s。
2. 每 1 s `GET get_qrcode_status?qrcode=<qrcode>`，base 使用 `current_base_url`（初始 `ILINK_BASE_URL`，可被 `scaned_but_redirect` 改写）：
   - `wait`：继续。
   - `scaned`：已扫码，等手机确认。
   - `scaned_but_redirect`：要求 `redirect_host`，切换 `current_base_url = https://<redirect_host>`（必须通过 `ilink_host` 校验：https、默认端口、无 path/query/userinfo，且匹配 `*.weixin.qq.com`）。
   - `expired`：重置 `current_base_url = ILINK_BASE_URL`，最多自动刷新 3 次（重新 `get_bot_qrcode`）；超过 3 次失败结束。
   - `confirmed`：读取 `ilink_bot_id`（accountId）、`bot_token`、`baseurl`（缺省 `ILINK_BASE_URL`，必须过 host 校验）、`ilink_user_id`（owner）。校验：`ilink_user_id` 非空且若配置了 `expected_owner` 必须相等；`ilink_bot_id` 非空、不含 `/ \ :`；`bot_token` 非空。保存
     `{token, base_url, user_id, saved_at}`。
   - 其它未知状态按 `wait` 处理；GET 超时继续轮询；其它网络错误睡 1 s 再试。
3. 轮询请求本身超时 35 s（上游 `QR_TIMEOUT_MS`），在面板内需后台执行，不能占着 `plugin.request`。
4. `confirmed` 后 `saved_at` 用 `YYYY-MM-DDTHH:mm:ssZ`（UTC）。

**账号 / 主人绑定**：登录二维码的扫码者即主人（`ilink_user_id`）。桥只接受 `from_user_id == owner_user_id` 的私聊；其它人忽略（日志只记脱敏 id）。`allow_from` 固定为 `[owner]`。

### 4.6 长轮询与入站消息

**轮询循环**（`ilink.py:898-976`）：

```
syncBuf = 读取持久化的 get_updates_buf（初始空串）
loop:
  resp = POST getupdates {get_updates_buf: syncBuf}
  if 超时: resp = {ret:0, msgs:[], get_updates_buf: syncBuf}
  if resp.longpolling_timeout_ms > 0: 更新轮询超时
  if ret/errcode 非 0: 按 §4.4 处理（过期 / 退避）
  for msg in resp.msgs: 处理消息（保持到达顺序）
  newBuf = resp.get_updates_buf
  if newBuf 非空且 != syncBuf: syncBuf = newBuf; 原子写盘
```

- 游标文件：`<account_id>.sync.json` 内容 `{"get_updates_buf": "..."}`。
- 上游把每条消息交给后台任务，但用 `_incoming` 锁保证**按到达顺序串行处理**（含慢速媒体下载）。v2 v1 直接串行处理即可（单主人 DM）。
- **入站消息字段**（`getupdates` 的 `msgs[]`）：
  - `from_user_id`、`message_id`、`to_user_id`、`msg_type`（`1` = 普通用户消息）、`context_token`、`room_id` / `chat_room_id` / `group_id`、`item_list[]`。
  - 忽略 `from_user_id` 为空或等于本 `account_id` 的消息。
  - `chat_type` 判定：有 `room_id`/`chat_room_id`/`group_id`，或 `to_user_id != account_id && msg_type == 1` → `group`（v1 一律拒绝）；否则 `dm`，`chat_id = from_user_id`。
- **item_list**（每条消息的 `item_list[]`，以及引用 `ref_msg.message_item`）：

| `type` | 名称 | 关键字段 |
| --- | --- | --- |
| 1 | 文本 `text_item` | `text_item.text` |
| 2 | 图片 `image_item` | `media:{encrypt_query_param?, full_url?, aes_key?, encrypt_type?}`, `mid_size?`, `aeskey?`（十六进制字符串，若存在则优先转成 key） |
| 3 | 语音 `voice_item` | `media{...}`, `text?`（微信语音转文字，若为空则尝试下载 `.silk`）, `encode_type/bits_per_sample/sample_rate/playtime` |
| 4 | 文件 `file_item` | `media{...}`, `file_name`, `len`（字符串） |
| 5 | 视频 `video_item` | `media{...}`, `video_size`, `play_length`, `video_md5` |
| 引用 | 任意 item 上的 `ref_msg` | `{title?, svr_id?, message_item?: {type, msg_id, text_item?, ...}}`，可嵌套（上游最多 5 层） |

- **文本提取**：取第一个非空 `text_item.text`；没有文本时若有 `voice_item.text` 则用 `[微信语音转文字]: <text>`。引用处理（可后置到 v2/v3）：按上游格式加 `[微信引用，仅作上下文]` 头部并把引用行前缀 `>`；命令消息不以引用包装开头（直接返回原文）。
- **context_token**：每条入站消息的 `context_token`（若有）按 `(account_id, from_user_id)` 缓存并落盘（`<account_id>.context-tokens.json`，`{ "<user_id>": "<token>" }`）；发送回复时带上。
- **去重**：
  - 以 `message_id`（若空，用唯一 text item 的 `msg_id` / 消息 `msg_id`）为 key；TTL 300 s；缓存上限约 2048 条，超过则清理。
  - 无 id 时用 `content:<sender>:md5(text)` 回退，TTL 7 s。
  - 上游还有「引用原文缓存」`_QuoteCache`（TTL 30 min、上限 100、按 `(account, chat)` 隔离、切换 Bot 时清空），用于解析只有 `svr_id` 的引用；v1 可先不做引用，v2 再补。
  - 重启后建议持久化最近 N（如 200）个已处理 `message_id`，避免 cursor 与落盘之间的重放。
- **去抖 / 合批**（`bridge.py:901-954`）：
  - 纯文本：1.2 s 内的连续消息合并；收到图片 / 文件后等 5 s 以便附言；连续输入最长 15 s 强制成批。
  - 队列按到达顺序，同一时间只处理一批；后续消息排队等待（不打断当前轮）。
  - 同一批里的文本按序用空行拼接，媒体路径合并列出。
- **typing**：
  - `getconfig {ilink_user_id, context_token?}` → `typing_ticket`，按 `user_id` 缓存 600 s。
  - `sendtyping {ilink_user_id, typing_ticket, status}`：`status=1` 开始，`=2` 停止。
  - 处理一轮期间每 8 s 重发一次 `status=1`（typing keepalive），结束 / 失败时发 `status=2`。

### 4.7 发送文本

**msg 结构**（`sendmessage` body 的 `msg`）：

```json
{
  "from_user_id": "",
  "to_user_id": "<chat_id/owner>",
  "client_id": "orca-wx-<uuid hex>",
  "message_type": 2,
  "message_state": 2,
  "item_list": [{ "type": 1, "text_item": { "text": "<chunk>" } }],
  "context_token": "<可选，来自缓存>"
}
```

- 常量：`MSG_TYPE_BOT = 2`，`MSG_STATE_FINISH = 2`，`ITEM_TEXT = 1`。
- **分片**（`ilink.py:425-534`）：先规范化 Markdown，再按 `MAX_MESSAGE_LENGTH = 2000` 切分：
  - `normalize_markdown_for_weixin`：把 `[label](file:///abs/path)` 转成 `` `label` `` 或 `label（`文件名`）`；代码块外的连续空行压成 1 个；超过 120 字符的非表格、非代码行按词折行（`break_long_words=False`）。
  - 按块（空行分段 / 代码块）合并到 ≤2000；单块超长时按行再按字符切片。
  - 空文本返回空列表。
- **分片发送**：串行；片间延迟 1.2 s；每片 `client_id` 独立（`orca-wx-<uuid4 hex>`）；同一 `chat_id` 出站加锁。
- **重试**（每片，`ilink.py:1234-1300`）：最多 4 次重试（重试间隔 `1s * attempt`）；限流走 §4.4；context_token 失效丢 token 重试一次；其它 `ret/errcode` 抛错。
  - 成功响应带 `message_id` 时可记入引用缓存（用于回复引用解析），非必须。
- 返回发送的 `client_id` 列表，用于后续 `Progress` 断点续发（v2 可简化为「失败整段重试」；注意避免重复发送：优先记录每片是否已收到成功响应）。

### 4.8 媒体：AES 与 CDN

**加密算法**（`ilink.py:201-227`）：AES-128-**ECB**，PKCS#7 填充（块大小 16），密钥 16 字节。解密时容忍坏填充（若末尾不足 1..16 个相同填充字节则原样返回）。

**密钥格式**：
- `parse_aes_key(base64)`：base64 解码后若 16 字节 → 原样；若 32 字节且全为十六进制 ASCII → `hex → bytes`。
- **发**给 API 的 `media.aes_key` 字段 = `base64(hex(aes_key))`（即 32 位十六进制字符串的 base64）。
- **收**到的 `media.aes_key` 用上面的 `parse_aes_key`；`image_item.aeskey`（若有）是十六进制字符串，直接 `hex → bytes` 优先使用（上游先把它 base64 再解析，等价于 raw hex）。

**发送文件**（`ilink.py:1325-1406`）：

1. 读取本地文件（上限 100 MiB；安全校验见 §6.5 / 上游 `attachments.py`：绝对路径、无 `..`、非符号链接 / 重解析点、属主为当前用户、拒绝敏感目录与文件、变化检测等）。
2. 按 MIME 选类型：`image/*` → `media_type=1`、item `type=2`（`image_item`）；`video/*` → `media_type=2`、item `type=5`（`video_item`）；其它 → `media_type=3`、item `type=4`（`file_item`）。
3. 生成 `filekey = randomBytes(16).toString('hex')`；`aes_key = randomBytes(16)`；`rawsize = 明文长度`；`rawfilemd5 = md5(明文) hex`；`ciphertext = AES-128-ECB-PKCS7(明文)`。
4. `POST getuploadurl`：
   ```json
   { "filekey": "<hex32>", "media_type": 1|2|3, "to_user_id": "<chat_id>",
     "rawsize": 123, "rawfilemd5": "<hex>", "filesize": 144,
     "no_need_thumb": true, "aeskey": "<hex32>" }
   ```
   拿到 `upload_full_url`（优先）或 `upload_param`：
   - `upload_url = upload_full_url || `${CDN_BASE}/upload?encrypted_query_param=${encodeURIComponent(upload_param)}&filekey=${encodeURIComponent(filekey)}``
   - 必须通过 CDN URL 校验（https、443、无 userinfo、host 在白名单）。
5. `POST upload_url`，body 为密文，`Content-Type: application/octet-stream`；要求 HTTP 200 且响应头有 `x-encrypted-param` → 作为 `encrypt_query_param`。
6. 构造 item：
   ```jsonc
   {
     "type": 2|4|5,
     "image_item": { "media": { "encrypt_query_param": "...", "aes_key": "<base64(hex)>", "encrypt_type": 1 }, "mid_size": 144 },
     "file_item":  { "media": { ... }, "file_name": "a.pdf", "len": "123" },
     "video_item": { "media": { ... }, "video_size": 144, "play_length": 0, "video_md5": "<rawfilemd5>" }
   }
   ```
   （`file_item.len` 是明文字节数的**字符串**；`image_item.mid_size` 是密文字节数；`video_item.video_size` 是密文字节数。）
7. 如有 caption，先以文本发送（上游在发文件前先 `send_text(caption)`）；`client_id = "orca-wx-media-<uuid hex>"`；`sendmessage` 带 `item_list=[item]`；context_token 失效同样丢 token 重试一次。
8. `send_file` 返回 `client_id`。

**接收媒体**（`ilink.py:337-371, 988-1024`）：

1. 对 item（及 `ref_msg.message_item`）中 `type ∈ {2,3,4,5}` 且有 `media.encrypt_query_param` 或 `media.full_url`：
   - `encrypt_query_param` → `GET ${CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(param)}`；
   - 否则 `full_url` 必须通过白名单校验：
     `novac2c.cdn.weixin.qq.com`, `ilinkai.weixin.qq.com`, `wx.qlogo.cn`, `thirdwx.qlogo.cn`, `res.wx.qq.com`, `mmbiz.qpic.cn`, `mmbiz.qlogo.cn`（https、443、无 userinfo）。
   - 流式下载，上限 101 MiB；超时：图片 30 s、视频 120 s、文件 / 语音 60 s。
   - 有 `aes_key`（或 `image_item.aeskey`）则 AES-128-ECB 解密。
2. 保存到缓存目录 `cache/<YYYY-MM-DD>/<uuid hex>-<清洗后的文件名>`（文件名清洗：非 `[\w.-]` 替换 `_`，stem ≤48、suffix ≤16；默认名：图片 `image.jpg` / 视频 `video.mp4` / 语音 `voice.silk`；MIME 按扩展名猜测）。
3. 把本地绝对路径与 MIME 交给模型（见 §6.3）。

### 4.9 引用、语音、视频（可后置）

- 引用：`ref_msg` 嵌套解析、`_QuoteCache` 缓存原文、切换 Bot 时隔离引用（`ilink.py:619-737, 1026-1030`）。
- 语音：`voice_item.text` 是微信转文字，直接拼进文本；`voice_item` 媒体可下载为 `.silk`。
- 视频：收发都支持 `video_item`，`getuploadurl` 用 `media_type=2`；接收解密同文件。
- 表情 / 位置 / 卡片等其它 `item.type`：上游未处理，忽略。
- 上游针对 Antigravity 中断流的修正（`stream_retry.py`）依赖本机 ACP 日志；v2 不做（见 §11）。

### 4.10 v1 必须 vs 可后置

| 能力 | v1（文本收发） | v2（模型 + 文件） | 后置 |
| --- | --- | --- | --- |
| 请求头 / `base_info` / 错误码 / `allow_redirects=False` | ✅ | | |
| `get_bot_qrcode` / `get_qrcode_status` 状态机（含 redirect、expired 刷新、过期标记） | ✅ | | |
| `getupdates` 长轮询 + 游标落盘 + 失败退避 + `-14` 处理 | ✅ | | |
| 入站文本解析、DM 白名单、去重、去抖、顺序 | ✅ | | |
| `sendmessage` 文本、分片、重试、context_token（含失效重试） | ✅ | | |
| `getconfig` + `sendtyping` + keepalive | ✅（建议） | | |
| `[WX_FILE:]` 发文件 + AES-ECB + `getuploadurl` + CDN 上传 + item 构造 | | ✅ | |
| 收图片 / 文件 / 语音 / 视频：CDN 下载 + 解密 + 落盘 + 路径注入消息 | | ✅（图片 / 文件先行） | 视频 / 语音可后置 |
| 引用消息解析 / 引用缓存 | | | ✅ |
| 语音转文字（`voice_item.text`） | ✅（一行逻辑） | | |
| 群聊 | | | ❌ 不做 |
| 流式进度分段（turn 运行中先发稳定 assistant 段） | | | ✅ |
| 异步监听桌面轮次并转发微信 | | | ✅（可选，默认关） |
| Antigravity 流中断去重（ACP 日志） | | | ✅（不做） |

---

## 5. Orca 运行时 API 调研结论（实测）

> 实测环境：Orca 1.4.316（`orca --version` = 1.4.316），本机 Bot 有「管家」（agent `claude`）、「语言助手」（agent `antigravity`）以及两个远端 Bot（`server` 字段非空，不在本机，桥不选）。运行时 RPC 通过
> `D:\Softwares\Orca\resources\app.asar.unpacked\out\cli\runtime\client.js` 的 `RuntimeClient.call(method, params, {timeoutMs})` 调用；底层走本机 runtime socket（`ORCA_USER_DATA_PATH` / `%APPDATA%\orca` 元数据），不需要配对码。

### 5.1 Bot 列表

- CLI：`orca bot list --json` → `{ok:true, result:{bots:[...], unreachable:[], clients:[...]}}`。
- 等价 RPC（推荐 worker 直接用，无需 spawn）：`bots.roster`，参数 `{allComputers: true}`（CLI `bot list` 就是这样调的），返回 `{bots, clients, unreachable}`。
- `bots[]` 实际字段（实测）：`id, name, agent, paused, linked, specialty, chats?: {count, home}`；远端 Bot 额外有 `server: {name, on}`，本机 Bot 没有 `server` 字段。
  - **只选本机 Bot**：过滤 `!bot.server`（与上游 `discovery.local_host` 一致：本地 = 无 `server`/`hostId` 缺失或 `local`、`isLocal !== false`、无 `remote/paired/...` 标记）。实测「情报官」「产品经理」带 `server:{name:"tencent-122", ...}`，应排除。
- Bot 的 `id` 是 UUID，`name` 是中文名；`agent` 是默认 agent（如 `claude` / `antigravity`）。桥只读，不调用任何创建接口。

### 5.2 Bot 的 Chats 与 Home Chat

- CLI：`orca bot chats --bot <name> [--all] --json`；等价 RPC：`bots.chats`，参数 `{botId: "<uuid>", all?: true}`（实测只传 `botId` 也可，`callerSessionId` 可省略）。
- 返回：`{bot: "<name>", chats: [{id, title, lastActivityAt, lastAsked, lastSaid, home, homeOf, self, closed}]}`。
  - **Home Chat 定位**：`chats.find(c => c.home === true && c.homeOf === "owner") ?? chats.find(c => c.home === true)`。实测「管家」的 Home Chat：`title: "Home"`, `home: true`, `homeOf: "owner"`, `closed: false`，`id` 为 `<home-chat-uuid>`；「语言助手」同理（`home: true, homeOf: "owner"`）。
  - 老 v1 桥建的「微信 · 管家 (Bot default)」等会话 `home: false`，v2 不再使用。
  - `home` 也可能在关闭列表里；需要 `all: true` 才能看到 `closed: true` 的 Home Chat。若 Home Chat 关闭（`closed === true`）：调用 `bots.chats.open`，参数 `{bot: "<name>", chatId: "<home-chat-id>"}`（CLI `orca bot chats open` 用的就是它；`focus` 缺省 false，不会抢焦点），重新在 Bot 标签栏打开（不新建 chat）。
  - `bots.chat.reset`（`orca bot new-chat`）会创建新的 Home Chat——**禁止调用**（违反「不新建会话」；需要清上下文用 `/clear`）。
- 注意：`bots.chats` 的返回行里**没有** model / agent / worktree 字段（与上游 `_check_places` 期望的若干字段不同，上游的 IdentityCheck 把缺失字段当作可接受）。v2 不做那套多 Bot/多模型身份绑定，只需 `home/closed/id`。

### 5.3 解析 native session id

- RPC：`agent.show`，参数 `{id: "orca_session_id:<chatId>"}`（CLI `orca agent show` 同理）。
- 实测返回：`{orcaSessionId, kind: "chat", places: [{orcaSessionId, kind, agent, state, worktreeId, workspace, hostId, paneKey, title, lastAssistantMessage, updatedAt}]}`。
- `paneKey` 形如 `structured-agent-session-<nativeSid>:<uuid>`；正则 `^structured-agent-session-(.+):[0-9a-f-]{36}$` 取出 `<nativeSid>`（上游 `bots.py:865-868 pane_id`）。实测 Home Chat 的 `nativeSid` 目前等于 chatId，但 `/clear` 等操作后 `nativeSid` 可能变化，**每次使用前从 `agent.show` 取或校验**。
- `agentSession.*` 的 `sessionId` 参数都传这个 `<nativeSid>`；`agentSession.history` 返回的 `page.sessionId` 必须等于它。
- 如果 `places` 为空（chat 未打开）：上游仍把 `sid` 当 nativeSid；v2 也可用 `sid` 试调 `history`，失败则提示在 Orca 打开该 Bot / Home Chat。

### 5.4 `agentSession.options`（实测形状）

请求：`{sessionId: "<nativeSid>"}`（schema 只允许这一个字段）。

实测返回（`result`，Orca 1.4.316）键：
`models, current, listedModelIds, canSwitchAccount, forkSupport, accountUsage, rewind, conversationCommands, compactInstructions, acceptsImages, steering, reportedThreadGoal, contextUsage, sessionNeverStarted`。

- `current`（管家 / claude，Home Chat 实测）：
  ```json
  {
    "model": "ds/deepseek-v4-flash[1M]", "effort": "max", "fastMode": false,
    "defaulted": [], "reportedPermissionMode": "full-access",
    "fastModeState": "off", "confirmed": ["effort", "fastMode"],
    "interactionMode": "default",
    "acceptedInputSources": {"model": "saved", "effort": "saved", "fastMode": "policy"},
    "permissionMode": "full-access"
  }
  ```
- `current`（语言助手 / antigravity，Home Chat 实测）：
  ```json
  {
    "model": "gemini-4-neon", "effort": "high", "defaulted": ["model", "effort"],
    "acceptedInputSources": {}, "permissionMode": "full-access"
  }
  ```
- `models[]` 元素（claude 实测）：`id, resolvedModel, label, description, isDefault, efforts: [{value, label}], supportsAutoMode, chatEfforts?: [{value, label}], defaultEffort?, declaredDefaultEffort?`。
  - antigravity 实测（v1.3.0 只读复测）：`id, label, isDefault, efforts, defaultEffort?, declaredDefaultEffort?`（无 `resolvedModel`）；部分模型的 `efforts` 为空数组（代码必须容忍 0 个 effort 选项）。
  - `id` 即 `setOption` 的 `model` 取值（可能带 `[1M]` 等限定符）；`efforts[].value` 是 `effort` 取值。
- `conversationCommands`：实测两个 Bot 都是 `["clear", "compact"]`（代码仍按字段是否存在 / 包含判断；缺失即按不支持处理）。
- `compactInstructions`：claude 为 `true`；v1.3.0 只读复测 antigravity **存在且为 `false`**（此前记为缺失；无论缺失还是 `false` 都拒绝带说明的 `/compact`）。
- 另：claude 复测有 `acceptsImages: true`, `steering: "inject"`；antigravity 快照无这两个键（均视为可选，不依赖）。
- 注意：`result` 里**没有** `agent` / `sessionId` / `botId` / `orcaSessionId` / `worktreeId` 回显（上游旧版本才有）；v2 只校验 `sessionId` 回显如果存在，不强制。

### 5.5 `agentSession.history`（实测形状，轮询读取的基础）

请求：`{sessionId, direction: "tail" | "before" | "after", cursor?: {epoch, sequence}, limit?: 1..200}`。
返回：`{ok: true, result: {ok: true, page: {...}, providerSession: {id, key}}}`（注意 `page` 在 `result.page` 下）。

实测 `page` 键：
`actionablePromptIds[], backgroundTasks{...}, direction, epoch (uuid), fence (int, 实测 56), hasNewer, hasOlder, hostNow, items[], latestTurn {itemId, turn}|null, liveCursor {epoch, sequence}, nextQueuedMessageId, queuePause, queuedMessages[], removedItemIds[], sessionId, submissions[], window {oldest:{epoch,sequence}, newest:{epoch,sequence}, nextCursor:{epoch,sequence}}, working (bool)`。

- **item**：`{itemId, sequence, revision, observedAt, body, turnScope}`；`turnScope = {kind: "turn", turnItemId} | {kind: "thread"}`。
  - `body.kind === "turn"`：`{kind, turnId (uuid), state: "running"|"completed"|"interrupted"|"unverifiable", outcome?: "success"|"failure"|"cancellation", userItemId (opener itemId), startedAt, requestedAt, completedAt?, durationMs?, contextUsage?}`。
    - 实测 turn itemId 形如 `legacy:claude:<providerSessionId>:turn-lifecycle%3A<turnId>`；`body.turnId` 是 UUID（`agentSession.cancel` 用 `turnId`）。
  - `body.kind === "message"`：`{kind, role: "user"|"assistant"|"reasoning", blocks: [{type: "text", text}], typedBy?}`；claude 与 antigravity 实测 assistant 文本块均为 `type: "text"`；antigravity 消息还可能出现 `type: "image-ref"` 块（忽略非文本块）。
  - `shortened: true` 的 item 需用 `agentSession.item {sessionId, itemId}` 取全文（返回 `{item}` 或 `{item: null}`）。
  - 还有 `tool-call`（antigravity 实测为带连字符的 kind）、`diff`、`status`、`agent-start`、`automation-saved`、`bot-item-note` 等 body.kind，桥只读取 `turn` 与 `message`，其余忽略。
  - antigravity 实测 `role: "reasoning"` 也是 `body.kind === "message"` 的 item（不是单独 kind）；桥只取 `role` 为 `user` / `assistant` 的消息，因此 reasoning 会被跳过。
- **submissions[]**（实测键）：`acceptedSequence, clientMessageId, dispatchState ("accepted"|"pending"|"rejected"), fence, handedOverAt, handoverRecorded, options, origin ("client"|"host"), payloadFingerprint, providerItemId, reason?, resolvedAt, source?, submittedAt, submittedSequence, targetSelection`；上游 `retry.py` 还见过 `clientOperationId, queuedMessageId, keptAsQueuedMessageId, rejection, turnId, keptAsQueuedMessageId`。
  - **关联关系（实测验证）**：`submission.clientMessageId` 等于 `agentSession.send` 的 `clientOperationId`；`submission.providerItemId` 等于 turn 记录的 `body.userItemId`；据此可找到本轮 turn：
    `submission(clientMessageId=opId).providerItemId → turn(body.userItemId === providerItemId).itemId`。
    实测 8 条 submission 全部匹配到对应 turn（`providerItemId` 形如 `claude:<providerSessionId>:<turnId>`，turn.userItemId 与之相同）。
  - 注意 opener 的 user message item 不一定在 tail 窗口里（实测 `hasProviderItemInPage: false`），所以**不要依赖读取 opener 文本来匹配**；用 ID 关联更稳。
  - 页面最多 200 条（limit 上限）。若一个超长 turn 的 assistant 段被挤出 tail 窗口，按 `window.nextCursor` + `direction: "before"` 往前翻页（`hasOlder` 为 true 时），直到找到 opener item 或 turn item；实现上 v1 可先要求本轮 assistant 段落在窗口内（一般足够），并处理 `hasOlder` 翻页上限（如 8 页）。
- **`latestTurn`**：`{itemId, turn}` 最新 turn 的投影（实测字段与 turn body 同构）。
- **`working`**：当前是否有 turn 正在运行（桌面或微信发起的都算）。
- **`actionablePromptIds`**：等待用户回答的交互项（权限确认 / 提问）；非空时 agent 在等人。
- **`queuedMessages`**：排队在运行中 turn 之后的消息（上游 `_is_queued` 比较 `row.messageId === operation_id`；键名以运行期为准，代码里按 `messageId` 读）。
- **`fence`**：每次写操作 envelope 的 `expectedRuntimeFence`（正整数）；任何写操作前重新读最新 `page.fence`。
- **`window.nextCursor`**：翻页游标 `{epoch, sequence}`。

### 5.6 向 Home Chat 发送用户消息：`agentSession.send`

**请求参数**（Orca 1.4.316 的 zod schema `A4`：`{envelope, retryUnknown?, delivery?, options?, selection?, optionsAgent?, targetSelection?, ...usageLimit*, body}`，`.strict()`）：

```jsonc
{
  "envelope": {
    "sessionId": "<nativeSid>",
    "clientOperationId": "<13位毫秒时间戳>-<32位小写hex>",   // 唯一、已 trim、≤512
    "expectedRuntimeFence": 56,                              // 正整数，取自最新 history page.fence
    "payloadFingerprint": "<sha256 hex>"                     // 见下
  },
  "delivery": "queue-if-active",
  "body": {
    "kind": "message",
    "role": "user",
    "blocks": [{ "type": "text", "text": "<发给 Home Chat 的文本>" }]
  }
}
```

**envelope / fingerprint 算法**（与主机 `computeAgentSessionPayloadFingerprint` 一致，实测源码 `node-workers-zod-desktop-DQ-hy5WO.js`）：

1. `fields`：写操作除 `envelope` 外的字段集。对 `agentSession.send`：`fields = { body: {kind, role, blocks}, delivery: "queue-if-active" }`（实测客户端构造 `bp(e) = {body: xp(e.body), ...yp(e)}`，`yp` 里含 `delivery`）。`xp(body)` 会剔除 `from/typedBy/quoted/origin/asker/...` 等可选字段；我们只发 `kind/role/blocks`，不受影响。
2. `canonicalJson(value)`：
   - `null` / 原始值 / `undefined` → `JSON.stringify(value ?? null)`；
   - 数组 → `[` + 每项 `canonicalJson` 用 `,` 连接 + `]`；
   - 对象 → 过滤值为 `undefined` 的键，按键名 JS 字符串序（`a < b ? -1 : a > b ? 1 : 0`）排序，`{` + `JSON.stringify(key) + ":" + canonicalJson(v)` 用 `,` 连接 + `}`。
   - 字符串用 `JSON.stringify`（不转义非 ASCII，等价于 Python `ensure_ascii=False`）。
3. `payloadFingerprint = lowercase hex( sha256( utf8( canonicalJson({method: "agentSession.send", sessionId, fields}) ) ) )`。
4. 上游 `orca.py:_native_mutation` 用 `json.dumps(..., sort_keys=True, separators=(",",":"), ensure_ascii=False)`，键序对 ASCII 键等价；在 TS 里按上面的 `canonicalJson` 实现即可。

**返回值**：
- 成功：`{ok: true, value: {clientMessageId: "<operationId>", ...}}`（上游 `confirmed` 判断 `ok === true && value.clientMessageId === operationId`）。
- 拒绝：`{ok: false, refusal: {code, message?, ...}}`；常见：
  - `agent_session_operation_conflict`（`details.reason = fingerprintMismatch`）→ 指纹算错；
  - fence 过期 / `agent_session_checkpoint_stale` → 重新读 `history` 的 `fence` 再发（**换新 operationId**，先确认旧操作没落地：查 `history.submissions` 里是否已有旧 `clientOperationId`）；
  - `agent_session_operation_unknown` / 传输错误 → 用同一 `clientOperationId` 重放（主机按 `clientOperationId` 去重，不会重复投递），或查 `history` 的 `submissions` 确认后再决定；
  - `agent_session_ownership_unknown` / `agent_session_conflict`（`ownerUnproven` / `chatStarting`）→ 稍后重试。
- 超时：上游 `agentSession.send` 单次超时 45 s；主机侧支持 `retryUnknown` 与 operation ledger，重放安全。
- 实测参数形状验证：仅对**本聊天**与 Home Chat 做了 `options/history/item` 只读探测；`send` 写操作**未实测**（见 §5.11 冒烟清单）。

**sessionId 用 nativeSid**：`agent.show` 的 `paneKey` 解析值（实测 Home Chat 等于 chatId）。

### 5.7 原地切模型：`agentSession.setOption` vs `orca bot set`

**`agentSession.setOption`（实测 handler 与 schema）**

请求参数（zod `R4` = `{envelope, key, value}`，`key: string`，`value: string ≤512`）：

```jsonc
{
  "envelope": { "sessionId": "<nativeSid>", "clientOperationId": "...", "expectedRuntimeFence": 56,
                "payloadFingerprint": "<sha256(canonicalJson({method:'agentSession.setOption', sessionId, fields:{key, value}}))>" },
  "key": "model",          // 或 "effort" / "fastMode" / "serviceTier" / "interactionMode" / "personality" / "permissionMode"
  "value": "glm-req/glm-5.4[1M]"
}
```

- 主机侧实现（`packed-backend-lazy-agent-session-*.js` → `packed-backend-lazy-agents-*.js` 的 `dw` / `pT`）：
  - 校验 session 存在、key 被该 agent 的 `restingOptions.acceptsKey(key)` 接受（`permissionMode` 走单独校验），否则拒绝 `agent_session_operation_invalid` / `details.reason: "optionRejected"`，消息形如 `"<provider> has no session option named <key>"`；
  - 落库：`persistedOptions[key] = value`，`pick-option` 更新 record 的 `options`；返回 `{ok: true, value: {key, value, options: <新 options>}}`；
  - **不是** `conversationWrite` 操作（对比 `send` / `conversationCommand` / `cancel` 都有 `conversationWrite: true`）→ 运行中的 turn 期间也可以调用（对下一轮生效；空闲时主机还会异步 `confirming idle session metadata`）。
  - 对 `model` / `effort`：value 应是 `options.models[].id` 与对应 `efforts[].value`；`fastMode` 是字符串 `'true'/'false'`。
  - 返回的 `value.options` 是新持久化选项；之后重新 `agentSession.options` 可看到 `current` 变化。
- 上游 `mobile.py` / renderer 的调用形状与上述一致（`Ha` 函数）。

**`orca bot set`（实测 CLI 与主机实现）**

- CLI：`orca bot set --bot <name> [--agent <agent>] [--model <id|default>] [--effort <level|default>] [--json]`
  → RPC `bots.update {botId, botToken?, updates: {setupEdit: {agent?, model: string|null, effort: string|null}}}`（`out/cli/bots/bot-set.js:42-66`）。
- 语义（CLI 帮助 + 主机 `SR` / `Hk` / `Bk` 源码）：
  - 修改该 Bot 的**默认** agent / model / effort（用于未来新 chat 和自动化）；`--model default` / `--effort default` 传 `null` 清空。
  - 主机随后把新的 setup 传播到该 Bot 的既有 chat（`SR` 调用 `applyLaunchOptionsBatch`）：空闲的 chat 直接 `replaceAtRestOptions`；运行中的 chat 走延迟同步 `Vk`；对每个 chat 用 `Bk` 比较新旧默认值计算 `nextOptions`（model 变化会覆盖各 chat 的 model；`previousOptions` 用于判断哪些键是「沿用默认」）。CLI 文案："On hosts that sync bot settings to open chats, chats using the bot's defaults also switch on their next turn."
  - `--agent` 切换会清空旧 agent 的 model/options（语义重，v2 不用）。
- 影响面（源码推断，未写操作验证，已列入 §5.11 冒烟）：`orca bot set` 除改 Bot 默认值外，从源码看会**同时**改动该 Bot 的 Home Chat 与该 Bot 的其它既有 chat（例如「管家」名下的桌面会话；实际覆盖范围取决于各 chat 的选项来源 / defaults，需实测确认）。对「从微信里只想换 Home Chat 模型」来说影响面偏大。

**推荐结论**

| 场景 | 用法 | 理由 |
| --- | --- | --- |
| 微信 `/model` / `/effort` 改模型（v1.3.0 起面板不再提供改模型控件） | `agentSession.setOption` 改 Home Chat 的 `model`（必要时再改 `effort`），带 `agent.show`→`history` 取 `fence` | 只影响当前 Home Chat，不新建 chat、不改 Bot、不动该 Bot 的其它桌面会话；与 Orca 聊天界面一致；生效于下一轮 |
| 可选「同时设为该 Bot 默认」 | `bots.update {updates:{setupEdit:{model, effort}}}`（等价 `orca bot set --model --effort`） | 仅当主人明确想改 Bot 默认时；会传播到该 Bot 所有 chat；面板不提供 |
| 切换 agent（如 claude ↔ antigravity）或换模型 | 由主人在 Orca 聊天界面 / Bot 设置里操作；微信下一轮自动重新 `agent.show` 解析 nativeSid，并对 `agentSession.*` 的 session-not-found 重新解析后重试一次 | `setOption` 没有 agent 键；v1.3.0 起不要求重启插件或重新 `/bot`，换 agent / 模型后微信照常工作 |

**切模型实现细节**

1. 先 `agent.show` 得 nativeSid → `agentSession.options` 拿 `models` / `current` / `listedModelIds`。
2. `/model` 列表按 `models[]` 展示（`label` + `id`；当前项标出；`efforts` 作为 effort 选项）。
3. 设置顺序：先读最新 `history` 拿 `fence`；`setOption {key:"model", value:<id>}`；若目标 effort 给定且在该 model 的 `efforts[].value` 中，再 `setOption {key:"effort", value:<effort>}`（新 fence 或同一 fence？fence 是会话运行版本，写操作按顺序各自带最新 `history.fence`；为安全每步前重读 `page.fence`，若两次之间 fence 未变可复用）。若未指定 effort：读新 `options.current`，如果 effort 不属于新 model，则选 `model.defaultEffort`（若有）或保持不动并提示。
4. 成功后回读 `options` 并回复实际生效的 `label` + `id` + effort。
5. 拒绝处理：`optionRejected` → 原样转成微信/面板错误（模型不可用）；fence 过期 → 重读 fence 重试（同一 operation 幂等或换新 id，先查 `submissions`）。

### 5.8 `/clear`、`/compact`、`/new`、`/stop`

**`agentSession.conversationCommand`**（实测 schema `Z4`）：

```jsonc
{
  "envelope": { "sessionId": "<nativeSid>", "clientOperationId": "...", "expectedRuntimeFence": 56,
                "payloadFingerprint": "<sha256(canonicalJson({method:'agentSession.conversationCommand', sessionId, fields}))>" },
  "command": "clear" | "compact",
  "instructions": "..."   // 仅 compact 允许（schema refine：instructions 只能配 compact）
}
```

- `fields` = `{command}`（+ `instructions` 若有；`delivery` 可选，不放）。
- schema `.strict()`；`sessionId` 是 nativeSid。
- 响应：`{ok: true, value: {command, state: "completed"|"unknown", error?, replacementSessionId?}}`（见 shared `agent-session-conversation-command.js` 的 `isAgentSessionConversationCommandResult`；`record` 还有 `phase, operationId, callerKey, runtimeFence`）。
  - 成功判据（上游 `bridge.py:670-683`）：`ok === true && !value.error && value.state === "completed" && value.command === command`。
  - 先检查 `options.conversationCommands` 包含该命令；带 `instructions` 时还要求 `options.compactInstructions === true`（antigravity 不支持，拒绝）。
  - 超时：shared 常量 `AGENT_SESSION_CONVERSATION_COMMAND_TIMEOUT_MS = 195_000`（上游面板/守护进程都按 195 s 等）。
- `/compact` 的完成确认（上游 `_wait_for_native_compaction`）：
  - `operationId = envelope.clientOperationId`；`itemId = "orca:command-turn%3A" + operationId`；
  - 轮询 `agentSession.item {sessionId, itemId}` → `result.item.body`；等到 `body.turnId === "compact:" + operationId && body.state !== "running"`；
  - 再读 `history`（limit 40）：找 `turnScope.turnItemId === itemId` 的 item：`body.presentation === "compaction"` 且 `turn.outcome === "success"` → 已压缩；`"compaction-skipped"` → 无需压缩；`body.tone === "error"` → 压缩失败；`outcome === "cancellation"` → 取消。
- `/clear`：
  - 成功后可返回 `replacementSessionId`；nativeSid 可能变化（上游会重新 `agent.show` 解析并刷新 baseline）。v2 需要在 clear 后重新 `agent.show` 获取新 nativeSid，并清空本轮跟踪状态。
- **对共享 Home Chat 的影响（重要）**：`/clear` 会清空桌面与微信共享的 Home Chat 上下文；`/compact` 压缩的也是同一份上下文。必须：
  - 微信执行前/执行后明确告知「已清空/压缩与桌面共享的 Home Chat」；
  - 面板加提示文案与确认（`/clear`）；
  - 若当前 `working` 或有 `actionablePromptIds` / `queuedMessages`（有轮次在跑），拒绝并提示「正在执行中」。

**`/new` 结论**：**去掉**。
- 方案 A 下每个 Bot 只有一个 Home Chat；新建 chat 既违反「不新建会话」，又会让微信与桌面上下文分叉。
- 微信发 `/new` 时直接回复说明：「已与桌面共享 Home Chat，不再新建会话；要清空上下文用 `/clear`，要换 Bot 用 `/bot`」。面板不再有「换新会话」按钮。
- 不调用 `bots.chat.reset` / `agent.launch`。

**`/stop`（`agentSession.cancel` / `agentSession.queuedMessageDelete`）**

- `agentSession.cancel`：params `{envelope, turnId?}`（schema `N4`：`{envelope, turnId?, scope?: "background-tasks", taskId?, prompt?}`）；响应 `value: {cancelled: boolean, turnId?}`（上游要求 `ok === true && value.turnId === params.turnId`，`cancelled === true`）。fence 取最新 `history.fence`。
- `agentSession.queuedMessageDelete`：params `{envelope, messageId}`（`messageId` 为被取消的 `clientOperationId`）；响应 `value: {messageId, deleted?: true | disposition?: "withdrawn"}`。
- 上游 `/stop` 流程：先取消正在跑的 turn（若在跑），若提交还在队列中则删除队列消息。v2 额外规则：**只允许取消由微信本轮提交（本 worker 跟踪的 `clientOperationId` → `providerItemId` → turn）发起的 turn**；如果当前 `working` 的 turn 是桌面发起的，`/stop` 回复「当前任务由桌面发起，不在微信中断，请在电脑上停止」。同样，删队列时只删 `messageId === 我们的 clientOperationId`。
- 本地待发队列（去抖中 / 等上一轮结束的微信消息）由 worker 直接清空，不需要 Orca 调用。

### 5.9 并发：桌面与微信同时用同一个 Home Chat

Orca 对同一 chat 的发送是**串行排队**的：`agentSession.send` 带 `delivery: "queue-if-active"` 时，如果当前有 turn 在跑，新消息进入 `queuedMessages`，等当前 turn 结束后按 FIFO 执行（与桌面输入框一致）；不带或 steer 时 `hw()` 会选 `queue`（`delivery` 显式 queue-if-active）或 `steer`（其它）；我们固定用 `queue-if-active`，**不打断**。

| 场景 | Orca 行为 | 桥的处理与微信提示 |
| --- | --- | --- |
| Home Chat 空闲，微信发消息 | turn 立即开始 | 正常 `send`；每 1 s 轮询 `history`，完成后按顺序发 assistant 文本 / 文件；期间 typing keepalive |
| 桌面 turn 正在运行（`working: true`），微信发消息 | 微信消息排队（`queuedMessages`），桌面 turn 结束后执行 | 发送前检测到 `working` → 先给微信发「当前 Home Chat 正在执行桌面任务，你的消息已排队，前面任务结束后处理」；之后照常轮询等自己的 turn 完成（超时上限 30 min，同上游） |
| Agent 在等桌面确认（`actionablePromptIds` 非空） | 排队，但可能一直不执行 | **拒绝发送**，提示「当前会话在等待你在电脑上确认（权限 / 提问），本条消息未发送；请先在电脑上处理或发 /stop 前先确认」。避免消息在主人离开后被延迟执行 |
| 微信 turn 运行中，主人又在桌面发消息 | 桌面消息排在微信消息之后（FIFO） | 只追踪自己 operation 关联的 turn；桌面消息的 turn 不会转发到微信 |
| 微信 turn 运行中，微信再发一条 | 本地队列排队（不立即 `send`） | 留在 worker 内存队列，等当前微信 turn 结束后再发；期间提示「已排队」；`/stop` 清空 |
| 两个写操作撞 fence（/clear、切模型、另一客户端发送） | 主机拒绝 stale fence | 重读 `history` 的 `fence` 后重试一次；仍失败则把主机错误转为可读提示 |
| 桥进程重启 / Orca 重启 | 队列丢失；turn 可能仍在跑 | 启动时恢复会话状态；未确认的 pending 操作通过 `submissions` 查询（见 §6.4）；无法确认则提示「上一轮投递结果未确认，请在 Orca 查看」 |

「正在忙」的判定来源：`page.working`、`page.actionablePromptIds.length`、`page.queuedMessages.length`，以及 worker 自身的 `activeTurn` / `pendingQueue`。

### 5.10 插件 worker 里怎么调这些 API（实测 + 源码结论）

**运行时环境（实测 + `app.asar` 源码）**

- worker 进程命令行：`D:\Softwares\Orca\Orca.exe --max-semi-space-size=4 <resources>\app.asar.unpacked\out\main\plugin-host-entry.js`，环境 `ELECTRON_RUN_AS_NODE=1`，`process.version = v24.23.0`，`process.execPath = ...\Orca.exe`，`process.resourcesPath = ...\resources`。
- 入口：`plugin-host-entry.js` 动态 `import()` 插件 `main`（TS 直接转译），要求 **default export `activate(orca)`**；可选 `deactivate()`。
- **环境变量白名单**（`main-lazy-plugin-startup-*.js` 的 `Xn`）：只传 `PATH, HOME, USERPROFILE, USER, LOGNAME, USERNAME, LANG, LC_ALL, LC_CTYPE, TZ, TMPDIR, TEMP, TMP, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, SSH_AUTH_SOCK, SYSTEMROOT, SYSTEMDRIVE, WINDIR, COMSPEC, PATHEXT, PROCESSOR_ARCHITECTURE, NUMBER_OF_PROCESSORS, APPDATA, LOCALAPPDATA, PROGRAMDATA, ORCA_USER_DATA_PATH, NODE_EXTRA_CA_CERTS, NODE_USE_SYSTEM_CA, SSL_CERT_FILE, SSL_CERT_DIR, GIT_SSL_CAINFO, GIT_SSL_CAPATH, CURL_CA_BUNDLE, REQUESTS_CA_BUNDLE`，并追加 `ORCA_USER_DATA_PATH`、`GIT_TERMINAL_PROMPT=0`、`ELECTRON_RUN_AS_NODE=1`。**不会**传 `ORCA_AGENT_SESSION_ID` / `ORCA_TERMINAL_HANDLE` 等；因此在 worker 里 `new RuntimeClient()` 是普通本地客户端身份，不会带 orchestration 请求证据。
- **生命周期**：
  - 只要 manifest 有 `main` 且（`contributes.hooks` 或 `contributes.statusBarItems` 非空），worker 标记 `keepWarm`（实测源码 `rn(manifest)`）；`keepWarm` 的 worker **不会**被空闲回收（`idleWorkers` 过滤 `!spec.keepWarm`），并在插件启用 / Orca 启动 reconcile 时提前拉起。本插件有 `statusBarItems`，因此常驻可行；**不要删掉 statusBarItems**（否则会退化成按需启动 + 5 min 空闲回收）。
  - Orca 退出 / worker 被关闭：父进程发 `shutdown` → 调 `deactivate()`，最多等约 2 s（typings："awaited, for up to 2 seconds"）后 `SIGKILL`；IPC `disconnect` 也触发同样流程。因此 `deactivate()` 必须：置停止标志、`AbortController.abort()` 长轮询、同步落盘游标 / 状态（不做网络请求）、`clearInterval`。
  - 崩溃 / 未捕获异常：worker 退出，主进程按策略重启（`restarts` 计数）；长时间运行的循环要包 try/catch，避免未捕获异常把 worker 打死。
  - 插件禁用 / 更新 / 卸载：控制器 `deactivate` 旧 worker（同一 graceful 流程），更新后用新 `rootDir` / `contentHash` 重启；面板请求在途会收到 `unavailable`。
  - Orca 重启：worker 进程重建，`activate` 重新跑；状态必须已落盘（见 §7）。
- **长连接 / 长轮询**：worker 是普通 Node 24 进程，`globalThis.fetch`（undici）或 `node:https` 直接可用，不受面板 `plugin.request` 超时影响；`setInterval` 已由现有 v1 worker 验证可用。注意 `deactivate()` 的 2 s 窗口：长轮询必须可被 `AbortSignal` 立即取消，不要阻塞退出。
- **能否 spawn / require**：worker 是完整 Node（用户权限），可 `node:child_process`、`fs`、`net`、`require`。已实测：
  1. **直接 in-process require `RuntimeClient`（推荐）**：
     ```ts
     import { createRequire } from 'node:module'
     import { join } from 'node:path'
     const require = createRequire(import.meta.url)
     const clientJs = join(
       process.resourcesPath ?? join(process.execPath, '..', 'resources'),
       'app.asar.unpacked/out/cli/runtime/client.js'
     )
     const { RuntimeClient } = require(clientJs)
     const client = new RuntimeClient()
     const res = await client.call('agentSession.options', { sessionId }, { timeoutMs: 10_000 })
     ```
     实测（`Orca.exe -e` 模拟 worker 环境：`ELECTRON_RUN_AS_NODE=1`、只有 `ORCA_USER_DATA_PATH`）：require 成功，首次调用含模块加载 ~73 ms，后续 `options` / `history` / `item` / `agent.show` / `bots.roster` / `bots.chats` 单次 3–9 ms。成功返回 `{id, ok: true, result, _meta}`；RPC 失败抛 `RuntimeClientError`（带 `code`）。
     - 路径回退：`process.resourcesPath` 不可用时用 `dirname(process.execPath)/resources`；macOS 为 `Contents/MacOS/Orca` → `../Resources/app.asar.unpacked/...`；再不行回退 CLI（见下）。开发版 Orca 若无 `app.asar.unpacked/out/cli/runtime/client.js` 则走回退。
     - `new RuntimeClient()` 会读 `ORCA_PAIRING_CODE` / `ORCA_ENVIRONMENT` 环境变量；worker 环境白名单不含它们，无需清理（若未来出现，构造前检查）。
  2. **回退 A：spawn `Orca.exe -e <script> client.js`**（上游 `orca.py:43-81` 做法）：读取 stdin 的 `{method, params, timeoutMs}`，stdout 回 JSON；`env` 清掉其余 `ORCA_*` 只留 `ORCA_CLI_COMMAND`，设 `ELECTRON_RUN_AS_NODE=1`、`NODE_OPTIONS` 删除。实测每次 spawn+调用约 200 ms+（PowerShell 测 209 ms，含进程启动）；只适合回退。
  3. **回退 B：spawn `orca` CLI**（`orca bot list --json`、`orca bot chats --bot <name> --json`、`orca agent show ...`）；慢但稳定。`ORCA_CLI_COMMAND` 不一定在 worker 环境里；按 `process.execPath` 旁 `resources/bin/orca.exe` 或 `PATH` 里的 `orca` 查找。
- **面板请求限制**：`plugin.request` 的 `timeoutMs` 上限 120 000 ms（超时报 `timeout`）；`orca.panels.post` ≤256 KiB、每 10 s ≤200 条；worker 的 `orca.host.call` 默认超时 30 s（`statusBar.update` 很快，不受影响）。所以：扫码登录、`/compact`（最长 195 s）、等待 Bot 回复这类长操作一律做成 worker 后台任务，面板只拉取 / 接收快照；`wechat.send`（给微信发文本）本身是 iLink API 调用（15 s 级），可直接在请求里做，但等待 Bot 回复不得阻塞面板请求。

### 5.11 写操作冒烟清单（实施第一步，需主人知情在场）

以下写操作本次**未执行**，必须在 v1 开工前用小脚本在主人这台机器上验证一次（可在非 Home Chat 的临时 Bot / 测试 chat 先做）：

1. `agentSession.send` 到 Home Chat（来自独立 `RuntimeClient`，非该 Bot 进程）：确认 `ok:true, value.clientMessageId === operationId`；随后 `history` 里找到 `submissions[clientMessageId=opId]` → `providerItemId` → turn；确认桌面同时可见。
2. `agentSession.setOption`：先设成当前相同 model（无变化）验证 fingerprint / handler；再设成另一个 model（空闲时、`working` 时各一次）；确认 `options.current` 变化与拒绝形状。
3. `agentSession.conversationCommand`：`compact`（带/不带 instructions）、`clear`（**先在测试 chat 或测试 Bot 上做**，因为会清空共享上下文）；确认 `value`、`replacementSessionId`、`agent.show` 变化、`orca:command-turn%3A<opId>` 的 item 形状。
4. `agentSession.cancel` + `queuedMessageDelete`（对微信发起的 turn）；确认 `value.cancelled` / `value.deleted`。
5. `bots.chats.open` 打开一个测试 closed chat；确认 `home` 行与 reopen 后 `closed:false`。
6. `bots.update {setupEdit:{model, effort}}`（等价 `orca bot set`）：在测试 Bot 上确认对既有 chat 的传播范围（验证 §5.7 的结论）。
7. 真实 iLink：停旧任务后，新客户端扫码登录 → 主人发 `/status` / 文本 → 桥回复；再测文件收发、登录过期。

### 5.12 多 Agent 兼容（v1.3.0 只读探测与兜底）

v1.3.0 对一个本地 antigravity Bot 的 Home Chat 做了**只读**探测（仅 `bots.chats` / `agent.show` / `agentSession.options` / `agentSession.history`，未写入真实聊天；测试 fixture 全部使用脱敏假数据）。与 claude 的差异与对应处理：

| 维度 | claude | antigravity（只读探测） | 桥的处理 |
| --- | --- | --- | --- |
| `agent.show` → `paneKey` | `structured-agent-session-<nativeSid>:<uuid>`，`places[0].kind = chat` | 同格式（同 paneKey 前缀 / 2 个冒号段 / UUID），`fromPaneKey: true` | 复用同一 `resolveNativeSessionId`；每轮发送 / 镜像 / 命令读取前重新解析，session-not-found 时再解析并重试一次 |
| `options.models` / `efforts` | 两个模型均带 effort 列表 | 多个模型；部分模型 `efforts` 为 `[]` | 容忍缺失字段 / 空列表 / 0 个 effort；`/model` 空列表回可读提示，`/effort` 校验可选值 |
| `conversationCommands` | `['clear', 'compact']` | `['clear', 'compact']` | 仍按字段包含判断；缺失 / 不支持时回「当前 Agent 不支持 /clear|/compact」 |
| `compactInstructions` | `true` | 存在且为 `false`（此前误记为缺失） | 仅 `=== true` 才接受 `/compact` 说明；否则回可读提示 |
| 其它 options 键 | 有 `acceptsImages`、`steering` | 快照无这两个键 | 均为可选，不依赖 |
| history item kinds | `message`、`turn` 等 | `message`、`turn`、`tool-call`（连字符）、`diff`、`status` | 只读取 `body.kind === 'turn'` 与 `body.kind === 'message'`，其余跳过 |
| reasoning | `role: "reasoning"` 的 message | 同样是 `body.kind === 'message', role: 'reasoning'` | `/history` 与回复提取只取 role 为 `user` / `assistant` 的消息，跳过 reasoning |
| message blocks | `text` | `text`、`image-ref` | 只拼接 `type === 'text'` 块；非文本块忽略 |
| turn 关联 | `submissions[].clientMessageId = opId` → `providerItemId` → `turn.userItemId` | `turn.userItemId` 指向已有 user message item；`turnScope` 为 user/turn 的 `{kind:'thread'}` 与 assistant/reasoning/tool-call 的 `{kind:'turn', turnItemId}` | 优先沿用 submissions 关联；缺失 submissions / 缺少 `providerItemId` 时按「本轮发送文本 + 基线之后的最新 turn.userItemId」兜底关联（`/stop` 亦同） |
| assistant 提取 | `turnScope.turnItemId` + `sequence` | 同形；assistant 可 2–4 条 / turn | helper 优先 `turnScope` 匹配；若某些 agent 不带 `turnScope`，按 turn item 的 sequence 与下一个 turn 之间的 assistant 文本兜底 |
| `shortened` / `item` | 支持 | 窗口内 `shortenedCount` 为 0，字段形态相同 | `/history`、镜像与回复提取仍在 `shortened: true` 时调用 `agentSession.item` 取全文 |

---

## 6. 方案 A 的桥行为设计

### 6.1 选择 Bot 与 Home Chat

- 状态里保存 `selectedBotId` / `selectedBotName` / `homeChatId` 缓存。
- 解析流程（每次发送前可缓存，但出错时重新解析）：
  1. `bots.roster {allComputers:true}` → 取 `!server` 的本机 Bot 列表；找到 `selectedBotId`（或名称）；不存在 → 提示「所选 Bot 不在本机，请发 /bot 重新选择」（不自动切换）。
  2. `bots.chats {botId, all:true}` → 找 `home === true`（优先 `homeOf === "owner"`）的行；没有 → 提示该 Bot 没有 Home Chat（不新建）。
  3. `closed === true` → `bots.chats.open {bot: bot.name, chatId: homeChatId}` 重新打开；失败则提示在 Orca 打开该 Bot。
  4. `agent.show {id: "orca_session_id:" + homeChatId}` → `places[0].paneKey` 解析 nativeSid（`places` 为空时先用 homeChatId 试 `agentSession.history`）。
- 首次使用未选 Bot：面板与微信都提示选择；`/bot` 列出本机 Bot（序号 + 名称 + agent + 是否 paused + Home Chat 是否可用）。选择序号 / 名称（支持引号多词，如 `/bot 语言助手`）后保存；若附带文字（`/bot 2 你好`），切换成功后把「你好」作为下一条消息处理（仅当切换空闲时）。

### 6.2 微信命令面（worker 内处理，不进 Home Chat）

| 命令 | 行为 |
| --- | --- |
| `/bot`、`/b` | 列出本机 Bot（序号、名称、agent、当前标记、Home Chat 状态）；10 分钟内序号有效（v1 简化为每次列表刷新即可） |
| `/bot <序号\|名称> [首句]` | 切换选中的 Bot（只改状态里的 Bot 与 Home Chat 映射，不新建）；正在处理微信轮次或有排队时拒绝（「正在忙，请等回复或 /stop」）；切换后回复「已切换到 <Bot>（agent）· Home Chat」；有首句则入队 |
| `/model`、`/models`、`/m` | 通过当前 Home Chat 的 `agentSession.options` 列出 `models[]`（序号、label、id、当前标记、effort 选项） |
| `/model <序号\|id> [effort]`、`/m ...` | 解析目标 model（可按 id 前缀 / label / 序号）；调用 `setOption`（见 §5.7）；回复生效的 label/id/effort；正在处理微信轮次/有排队时也允许？——**保守：与上游一致，有进行中/排队时拒绝并提示**（避免模型在轮中途变化造成混淆；Orca 本身允许 setOption，但产品上更清晰） |
| `/effort <level>` | `setOption {key:"effort", value}`（校验属于当前 model 的 efforts） |
| `/status` | 登录状态（已登录 / 过期 / 未登录）、账号掩码、主人掩码、当前 Bot、Home Chat 标题 / 短 id、当前模型 / effort、Home Chat `working` / 等待确认 / 队列、微信待发队列数 |
| `/clear` | `conversationCommand clear`（见 §5.8）；提示「已清空与桌面共享的 Home Chat 上下文」；有 `working` / `actionablePromptIds` 时拒绝 |
| `/compact [说明]` | `conversationCommand compact`（带说明前检查 `compactInstructions === true`）；后台执行，完成后回复结果（已压缩 / 无需压缩 / 失败）；有 `working` 时拒绝 |
| `/stop` | 清空本地待发队列；若当前微信轮次在跑（或排队在 Orca）则 `cancel` / `queuedMessageDelete`（只针对本 worker 的 operation）；否则若 Home Chat 在跑桌面轮次则说明不中断桌面任务 |
| `/history [N]`、`/hist` | 只读查看当前 Bot 主聊天最近 N 条文字消息（默认 10、范围 1–30，超范围回用法提示）；tail 分页读取 `agentSession.history`，只保留 message 角色 user/assistant 的文本块，`shortened` 用 `agentSession.item` 取全文；去掉 `[微信·主人]` 前缀/提示行/媒体列表，`【你】` / `【Bot】` 标识，单条 >800 字符截断为 `…（已截断）`；Home Chat `working` 时仍可读，全部为空回「还没有可显示的文字聊天记录。」 |
| `/sync [on\|off]` | 查看/开关桌面轮次镜像同步（默认开）；`on` 重置基线，不回放旧轮次 |
| `/new`、`/reset` | 回复说明：不再新建会话，请用 `/clear` 或 `/bot` |
| `/help`、`/start` | 帮助文本（v2 版） |
| 其它 `/...` | 按普通文本发给 Home Chat（或直接当文本；避免误拦截未知斜杠命令） |

命令与普通消息都走同一串行入站处理；`/stop` 可抢占队列（清空待发并立即处理）。

### 6.3 普通消息进入 Home Chat 的格式

Home Chat 与桌面共享，v1 那种大段「投递规则」头部会污染桌面上下文，不建议原样照搬。建议：

```
[微信·主人] <合并后的用户文本>
（来自微信；请直接回复正文；如需发送本地文件或图片，请在回复中写 [WX_FILE:绝对路径]）
```

- 媒体随消息时，追加：
  ```
  【随消息发来的微信媒体】
  - 图片 (image/jpeg): `C:\Users\...\AppData\Local\orca-wechat-bridge\cache\2026-12-21\<uuid>-image.jpg`
  ```
- 合并批次：多条文本用空行连接；一张图片/文件 + 附言放在同一批。
- 桥在回复侧：
  - 只读取**本 operation 关联 turn**（§5.5 / §6.4）的 `assistant` 文本块（`turnScope.turnItemId === turn.itemId`），按 `sequence` 排序拼接 / 分段发送；
  - 若整段为 `NO_REPLY` 则不发送；去掉末尾 `NO_REPLY`；
  - 提取 `[WX_FILE:<abs path>]` 标签（正则 `\[WX_FILE:([^\]]+)\]`）并从文本里移除；先发文件再发剩余文本（与上游一致）；文件发送失败在文本里附「⚠️ 附件发送失败：<name>」；
  - 文本走 §4.7 的规范化 + 2000 字分片。
- **回答超时**：等待 turn 上限 30 min（上游 `TURN_TIMEOUT_SECONDS = 1800`）；每 1 s 轮询一次 `history`（tail，limit 60；必要时翻页）；轮询读失败连续 3 次才放弃；超时后提示「等待回复超时，请发 /status 查看」；`/stop` 可打断等待。
- **流式进度（可后置）**：turn 运行中，如果已有「稳定」的 assistant 段（后面跟着新的 tool-call / assistant / reply-boundary 等结构行），可提前发送到微信（上游 `_stable_running_assistant_items` / `_is_assistant_boundary`）。v1/v2 建议**只在 turn 完成时**发送最终 assistant 段，减少 Home Chat 中间态造成的噪音；typing 提醒正在处理。

### 6.4 轮次跟踪与崩溃恢复

- 发送前生成 `clientOperationId`（`${Date.now()}-${randomBytes(16).hex}`，格式同 Orca `vp`）、`marker` 可选。
- 持久化 `pendingTurn = {operationId, botId, botName, homeChatId, nativeSid, queuedAt, submittedAt}`（落盘）→ 发 `agentSession.send`。
- 记录响应 `clientMessageId`；开始轮询：
  1. `history {sessionId: nativeSid, direction:"tail", limit: 60}`（必要时 `before` 翻页，最多 8 页）。
  2. 在 `submissions` 里找 `clientMessageId === operationId`（或 `clientOperationId` / `queuedMessageId`）：
     - `dispatchState === "rejected"` → 本轮失败（可读原因 `rejection` / `reason`），清 pending，提示用户；
     - 有 `providerItemId` → 找 turn（`body.userItemId === providerItemId` 或 `latestTurn` 同 `turn itemId`）。
     - 找不到且 `queuedMessages` 里有 `messageId === operationId` → 仍在排队（前面有桌面/其它 turn）；继续等（如果 `actionablePromptIds` 非空可提示一次）。
  3. 找到 turn：
     - `state === "running"` → 继续轮询（可发送 typing keepalive）；
     - `state === "completed" && outcome === "success"` → 取 `turnScope.turnItemId === turn.itemId` 的 assistant message items（按 `sequence`；`shortened` 用 `agentSession.item` 取全文）→ 发送 → 清理 pending；
     - `interrupted` / `outcome` 为 `failure`/`cancellation` → 提示「本轮被中断/失败/取消，请在 Orca 查看」；有部分 assistant 文本可照发或省略（建议发，再附提示）。
  4. `working === false` 且既找不到 submission 也没有 turn（可能页面被截断/主机状态未知）→ 翻页再试；仍无 → 报「投递结果未确认，请在 Orca 查看」，清理 pending（避免无限等待）。
- **重启恢复**：`activate` 时若存在 `pendingTurn`：在 30 min 窗口内做一次只读核对（找 submission / turn；若 turn 已成功完成且回复未发过，则按 `deliveredItemIds` 去重后补发）；超过窗口或无法确认 → 给主人发一条提示并清 pending。是否保留 `pendingTurn` 由 v1 实现阶段决定（简版可只提示不补发）。
- **发送侧幂等**：`agentSession.send` 超时/连接错误时，不换 id 重发（用同一 `clientOperationId` 调一次或查 `submissions`），利用主机的 operation ledger 避免重复投递。

### 6.5 安全校验（发送文件时）

参照上游 `attachments.py`：
- 只接受绝对路径、长度 ≤4096、无控制字符、无 `..` / `.` / 空段；Windows 盘符 `[A-Za-z]:`，段内不含 `:` 或尾部空格 / 点。
- 拒绝路径中出现 `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `keychains`；文件名 `.env`、`login-qr.png`；`.orca/bot.json`。
- 拒绝符号链接 / Windows 重解析点（逐级祖先检查）；解析后不得位于桥自己的数据目录（state/凭据/日志/缓存）、`config.json`、任何 `weixin/qq` 桥的 `state/` 或 `config.json`。
- 常规文件、nlink=1、属主当前用户（Windows ACL owner 或 token user）、`0 < size ≤ 100 MiB`；打开后 fstat 检查 inode / mtime / size 未变。
- CDN 域名白名单同 §4.8；不允许 http。

---

## 7. 状态存储与迁移

### 7.1 数据目录与文件

建议默认 `%LOCALAPPDATA%\orca-wechat-bridge\`（非 Windows 回退 `~/.orca-wechat-bridge`；设置项 `dataDir` 可覆盖）：

```
%LOCALAPPDATA%\orca-wechat-bridge\
  state.json                     # 非秘密状态（见下）
  accounts\
    <accountId>.json             # { token, base_url, user_id, saved_at }（秘密：token）
    <accountId>.sync.json        # { get_updates_buf }
    <accountId>.context-tokens.json  # { "<user_id>": "<context_token>" }
    <accountId>.poll.lock        # 本地单实例锁（可选）
  cache\<YYYY-MM-DD>\<uuid>-<name>   # 入站媒体
  login-qr.png                   # 面板登录二维码 PNG（可选，供系统查看器打开；登录完成即删）
```

- 目录与文件权限：借鉴上游 `privacy.py`：非 Windows `0700/0600`；Windows 用 `D:P(A;OICI;FA;;;<当前用户SID>)` 保护 DACL（`icacls` 或 PowerShell / .NET 等效实现；失败即拒绝启动并提示）。写入用临时文件 + `rename` 原子替换。
- 凭据只放 `accounts/<accountId>.json`；面板/日志/`orca.storage` 不接触 token。备选：把 token 存 `orca.secrets`（需在 manifest 增加 `secrets:own` 能力并重新授权）；v1 建议沿用私有文件 + DACL，减少能力变更。

`state.json` schema（v1）：

```jsonc
{
  "version": 1,
  "ownerUserId": "<ilink_user_id>",          // 扫码登录得到；仅 worker 使用，展示时掩码
  "accountId": "<ilink_bot_id>",             // 展示可掩码
  "baseUrl": "https://ilinkai.weixin.qq.com",
  "cdnBaseUrl": "https://novac2c.cdn.weixin.qq.com/c2c",
  "loginState": "logged_in" | "expired" | "logged_out",
  "lastLoginAt": "2026-12-21T04:00:00Z",
  "getUpdatesBuf": "",                        // 也可放 accounts/<id>.sync.json（推荐二选一：sync.json）
  "selectedBot": { "id": "<uuid>", "name": "管家" },
  "homeChat": { "chatId": "<uuid>", "title": "Home", "nativeSid": "<uuid>", "resolvedAt": 0 },
  "language": "auto"                          // 或复用 orca.settings 的 language
}
```

- `selectedBot` / `homeChat` 随选择更新；`homeChat.nativeSid` 只作缓存，使用前可校验。
- 广播状态（面板快照）另算：登录状态、Bot 列表摘要、当前 Bot / Home Chat 摘要、模型 / effort、活动状态、错误码。面板永不拿完整 owner id / token / 完整 account id。

### 7.2 从旧桥迁移

旧桥数据 `%LOCALAPPDATA%\orca-im-bridge\bot\weixin\`（只读，不修改）：

- `config.json`：`account_id`、`owner_user_id`、`allow_from`、`base_url`、`bot_name/bot_id/bot_slug/bot_home/worktree_id/default_agent/orca_bin/channel/data_dir/dm_policy/group_policy/owner_name/default_model/models` 等（实测键名；**禁止**把值写进文档 / 日志）。
- `state/weixin/accounts/<account_id>.json`：`{token, base_url, user_id, saved_at}`（iLink 登录态）。
- `state/weixin/accounts/<account_id>.sync.json`：`{get_updates_buf}`。
- `state/weixin/accounts/<account_id>.context-tokens.json`：`{ "<user_id>": "<context_token>" }`。
- `state/weixin/accounts/<account_id>.poll.lock`：旧进程锁。

**两种方式**

| 方式 | 做法 | 优点 | 风险 / 注意 |
| --- | --- | --- | --- |
| A. 复用旧登录态（免重扫） | 主人先停旧桥任务；新桥面板 / 脚本提供「从旧版导入登录态」：读取旧 `config.json` 取 `account_id/owner_user_id/allow_from/base_url`，复制（而非移动）`<account_id>.json`、`.sync.json`、`.context-tokens.json` 到新数据目录（校验字段形状、base_url host、文件权限；不复制 `poll.lock`） | 不扫码，主人无感；游标延续不重放旧消息 | 旧 token 能否被独立新客户端继续使用**未实测**（同一 token 换客户端应可行，因为协议无设备指纹；风险中）；旧数据仍保留（只读复制）；必须确保旧进程已停，否则两个长轮询抢同一 token；若旧 token 已过期仍需重扫 |
| B. 重新扫码（默认 / 兜底） | 面板内展示二维码 → 手机确认 → 保存新 token | 干净、不碰旧凭据、不依赖旧目录结构；与「弃用旧桥」一致 | 需要主人扫一次码；会得到新 token（旧 token 可能仍有效，但不再使用） |

**建议**：v1 先实现 B（扫码）并保证稳定；导入旧登录态作为 v4 的可选迁移助手（实现成本低，但默认不自动读取旧秘密）。若主人希望割接时零扫码，先按 A 导入并在新桥上验证 `/status` 与收发；失败则立即回退 B 重扫。

### 7.3 割接步骤（旧桥 → 新桥）

前提：新桥代码已通过全部单测与假服务测试，并已安装到 Orca（开发版或正式版插件）。**同一 token 只能有一个长轮询者**，否则 updates 会被两边抢走、消息丢失或会话异常。

1. （可选）在新桥面板未启用桥前，先只读确认旧桥在线（旧 `state/bridge.endpoint.json` 连接探测，或用现有 v1 面板看在线）。
2. 停旧桥任务：`schtasks /End /TN "com.orca.bot.im-bridge.weixin"`；用 `schtasks /Query /TN ... ` 确认状态不是 Running。**不要删除任务与数据**（保留回滚能力）。
3. 新桥启用：打开新版插件面板 → 若选 A 导入登录态或直接扫码登录（B）；在面板选择 Bot（默认选「管家」或主人指定）→ 确认 Home Chat 为 `Home`。
4. 端到端验收（真机）：
   - 微信发 `/help`、`/status`（桥直接回复，不进 Home Chat）；
   - 发普通文本「你好」→ 桌面 Home Chat 出现消息，微信收到同一轮回复；
   - 桌面在 Home Chat 发一条并让它跑长任务，同时微信发消息 → 收到「已排队」提示，前一轮结束后收到回复；
   - `/model` 列出模型 → `/model <n>` 切换 → 桌面 Home Chat 模型同步改变（Home Chat `options.current`）；
   - 发文件 `[WX_FILE:]`（让 Bot 附文件回复）与微信发图片 / 文件给 Bot（模型收到本地路径）；
   - `/compact`、`/clear`（确认共享上下文提示）；
   - Orca 重启 / 插件重启后自动恢复轮询、游标不丢消息；
   - 断开网络恢复后重连、长时间不聊后发送触发 stale session 提示。
5. 观察期（建议 ≥ 若干天）：旧任务保持停止 / 可先禁用（`schtasks /Change /TN ... /DISABLE`），旧数据目录保留；若新桥有阻塞问题：停新桥（面板登出 / 禁用插件），`schtasks /Run /TN ...` 恢复旧桥即可（若期间未重扫新 token，旧 token 仍有效；若已重扫导致旧 token 失效，则按旧手册重新 `orca-im weixin login`）。
6. 清理（观察期结束、主人确认后）：
   - 删除计划任务：`schtasks /Delete /TN "com.orca.bot.im-bridge.weixin" /F`（或旧 CLI 的 `uninstall/stop` 命令）；确认没有残留 `pythonw.exe ... orca_im_bridge` 进程；
   - 卸载 `orca-im-bridge`：删除 `%LOCALAPPDATA%\orca-im-bridge-source`（含 `.venv`）与 `%LOCALAPPDATA%\orca-im-bridge\`（含旧登录态；先备份或确认不再回滚）；若装过旧版技能 / 指令（skill），一并移除；
   - 更新插件 README / 面板文案，去掉对旧守护进程 / 计划任务 / 日志的引用；
   - 本仓库发布新版本（版本号、描述、仓库 README）。

---

## 8. 面板 v2 设计

沿用现有 `orca` components 面板框架（`src/panel.tsx`、`src/protocol.ts`、`src/i18n.ts`、`settings` 的 `language`、头部语言切换、状态栏项），基于 `main` 的 v0.5.0（已无日志区）。不新增能力声明（仍 `settings:own`；如果决定用 `orca.secrets` 再评估）。设置项：保留 `language`；`dataDir` 改为可选「新桥数据目录（默认 `%LOCALAPPDATA%\orca-wechat-bridge`）」；`pollSeconds` 不再需要（面板靠 `wechat.state` 推送 + 手动刷新），可在 v2 移除或保留为兼容空操作。

### 8.1 页面结构（自上而下）

1. **顶栏**：标题 `微信连接器 / WeChat Bridge`；状态 `Badge`（`已登录` / `未登录` / `登录已过期` / `连接中断（重连中）`）；`中文 / EN` 切换；刷新 `IconButton`。
2. **Notice 区**：操作结果 / 错误（用现有 `ActionResult` 的 kind + i18n 思路扩展新 kind；主机原始错误文本原样显示不翻译）。
3. **登录卡片**（未登录 / 过期 / 扫码中时显示）：
   - `Callout` 状态说明（等待扫码 → `已扫码，请在手机微信确认` → `二维码已过期，已自动刷新 (n/3)` → `已过期，请点击重新生成`）。
   - 二维码：`qr.ts` 把 `qrcode_img_content` 编成二进制矩阵，用 Unicode 半块字符（`█ ▀ ▄` + 空格）在 `CodeView` / `Text` 里渲染（按 `env.theme.colorScheme` 决定深浅极性；等宽字体）；旁边 / 下方放按钮「在系统查看器中打开二维码」（worker 把 PNG 写到数据目录后 `child_process` 调 `start` / `open` / `xdg-open`）；再下面一行小字显示登录链接（`Code`，标注「请勿转发」）。
   - 按钮：`重新生成二维码`、`取消登录`。
   - 已登录时：显示 `账号`（掩码）、`主人`（末 4 位掩码）、登录时间；`重新登录 / 退出登录`（二次确认；退出会停止轮询并保留或清除凭据，面板说明清楚）。
4. **Bot 与 Home Chat 卡片**（已登录时）：
   - Bot 选择：`Select`（本机 Bot：名称 · agent；当前选中；远端 Bot 不列出；`paused` 标注）；旁边说明「只选择已有 Bot，不会新建 Bot 或会话」。
   - 当前 Home Chat：`KeyValue` 显示 Bot 名称、agent、Home Chat 标题（`Home`）+ 短 id（前 8 位）、是否已打开 / 正在重开；可选「在 Orca 中打开」（worker 调 `bots.chats.open`；或者不做）。
   - 模型：`Select`（`options.models[]` 的 `label` / `id`）+ effort `Select`（当前 model 的 `efforts[]`）；「应用」按钮 → `wechat.setModel` → `setOption`；开关「同时设为该 Bot 默认（影响该 Bot 所有会话）」默认关（对应 `bots.update setupEdit`，v2 可后置）。
   - 活动状态：`空闲` / `执行中` / `等待你在电脑上确认` / `排队中（N）`；`KeyValue` 展示 `working`、队列数、`actionablePromptIds` 数。
   - 提示文案：「微信与桌面共享这个 Home Chat」。
5. **给微信发消息**（保留现有）：`Input` / `Textarea` + 发送按钮（iLink `sendmessage`，Markdown 分片）；失败原因（限流 / 登录过期 / 网络）用 i18n。
6. **上下文操作**：
   - `/compact`：说明输入（可选；当前 agent 不支持 `compactInstructions` 时禁用输入并提示）+ 按钮；后台任务，结果经 `wechat.state` 推送 / 通知显示。
   - `/clear`：按钮 + 警告文案「会清空与桌面共享的 Home Chat 上下文」；二次确认（如点击后按钮变为「确认清空」）。
   - 不再有「换新会话 / `/new`」按钮。
7. **断线 / 异常提示**：轮询失败退避中显示 `连接中断，正在重连…`（附带下次重试时间 / 错误码）；`-14` 登录过期显示重新扫码入口；Orca runtime 不可达显示「无法连接 Orca（请确认 Orca 正在运行）」；Bot 被删 / Home Chat 缺失给出明确指引。
8. 不再有日志区（沿用 v0.5.0）。

> **v1.3.0 面板现状（覆盖上文 v2 草案的已登录首屏）**：只保留「连接状态 + 绑定 Bot + 必要登录/退出」。
> - 顶栏 Badge 按连接状态显示：已登录且在线 `已连接`；已登录但连接中断/退避 `连接中断`；未登录 / 扫码登录中沿用 `未登录`；过期 `登录过期`（英文 `Connected` / `Reconnecting` / `Not signed in` / `Sign-in expired`）。Badge 颜色保留 success / warning / danger。
> - 已登录首屏只有：顶栏（标题 + Badge + 中文/EN + 刷新）→ 绑定 Bot 卡片（仅 Bot 下拉，选项 `名称 · agent`；不显示说明/标题/短 id/状态/模型/活动，仅在 Bot 缺失、无 Home Chat、Home Chat 缺失或关闭时显示简短异常提示）→ 默认折叠的「更多操作」（同步桌面聊天到微信 Switch + `/compact` 可选说明/按钮 + `/clear` 二次确认）→ 低调的「退出登录」（保留两步确认）。账号/主人/登录时间、模型/推理强度/应用、活动状态、共享说明、给微信发消息文本框全部移除。
> - 移除面板请求 `wechat.setModel` 与 `wechat.send`；底层 iLink 发送能力保留在回复路径、镜像同步与 `[WX_FILE:]` 附件中。快照中的 `model` 仅继续供状态栏 tooltip 使用；`/model` `/effort` 仍可在微信里使用。未登录 / 过期 / 扫码流程保持原有登录引导与旧版导入 UI。
>
> **v1.3.1 面板现状**：已登录首屏结构不变（顶栏 + 绑定 Bot 卡片 + 默认折叠的「更多操作」+ 低调两步确认「退出登录」）；「更多操作」折叠里删除「压缩说明（可选）」输入框、`压缩上下文（/compact）` 按钮、`清空上下文（/clear）` 按钮及二次确认，只剩「同步桌面聊天到微信」Switch 与提示，标题仍为「更多操作 / More actions」。面板不再请求 `wechat.compact` / `wechat.clear`；微信命令侧 `/compact`、`/clear`、`/model`、`/effort` 等全部保留。微信 `/help` 改为逐条说明每条命令做什么。

### 8.2 面板 ↔ worker 协议（`src/protocol.ts` v2 草案）

**Snapshot（`wechat.state` 推送 + `wechat.refresh` / `wechat.state` 请求返回）**：

```ts
export interface BridgeSnapshotV2 {
  fetchedAt: number
  login: {
    state: 'logged_out' | 'qr_wait' | 'qr_scanned' | 'qr_expired' | 'logging_in' | 'logged_in' | 'expired' | 'error'
    qr?: { content: string; expiresAt?: number; refreshCount: number; maxRefresh: number } // 仅登录流程中，worker 不落盘
    accountMasked?: string
    ownerMasked?: string
    loggedInAt?: string
    error?: string
  }
  connection: {
    state: 'offline' | 'connecting' | 'online' | 'backoff' | 'expired'
    failures: number
    nextRetryAt?: number
    lastError?: string
  }
  runtime: { ok: boolean; error?: string }          // RuntimeClient / Orca 可用性
  bots: { id: string; name: string; agent: string; paused?: boolean; hasHomeChat: boolean }[]
  selectedBot?: { id: string; name: string; agent: string }
  homeChat?: { chatIdShort: string; title: string; state: 'ok' | 'closed' | 'missing' | 'unknown' }
  model?: { id: string; label: string; effort?: string; models: { id: string; label: string; efforts: string[]; defaultEffort?: string }[] }
  activity?: { working: boolean; queued: number; awaitingUser: boolean }
  busyAction?: 'login' | 'send' | 'setModel' | 'compact' | 'clear' | null
  dataDirLabel?: string
}
```

**面板请求（`PluginRequests`）**：

| 名称 | 输入 | 输出 | 说明 |
| --- | --- | --- | --- |
| `wechat.state` | — | `{snapshot}` | 最近快照（不重新探测） |
| `wechat.refresh` | `{uiLang?}` | `{snapshot}` | 重新读取登录 / Bot / 模型 / 活动状态（不阻塞等待 turn） |
| `wechat.login.start` | — | `{snapshot}` | 立即返回；后台启动 QR 获取 + 1 s 状态轮询，变化经 `wechat.state` 推送 |
| `wechat.login.cancel` | — | `{snapshot}` | 取消当前登录轮询 |
| `wechat.logout` | — | `{snapshot}` | 停止轮询、清理内存态（可保留或清除凭据，文案说明） |
| `wechat.selectBot` | `{botId}` | `ActionResultV2` | 只选已有本机 Bot；解析 Home Chat；有进行中微信轮次时拒绝 |
| `wechat.setModel` | `{model, effort?}` | `ActionResultV2` | `agentSession.setOption`（见 §5.7） |
| `wechat.send` | `{text}` | `ActionResultV2` | 给主人微信发文本（iLink）；不等 Bot 回复 |
| `wechat.compact` | `{instructions?}` | `ActionResultV2` | 后台执行；若 120 s 内未完成返回 `running` kind，最终结果由推送 / 再刷新呈现 |
| `wechat.clear` | — | `ActionResultV2` | 同上（共享 Home Chat 警告） |

`ActionResultKind` 扩展：`login-*`, `logout-ok`, `select-bot-ok / no-home / busy / missing`, `set-model-ok / unsupported / busy / refused`, `send-ok / chunk-failed`, `compact-ok / skipped / unsupported / busy / failed / running`, `clear-ok / busy / failed / running`，错误详情原样带回。

> v1.3.1 清理：`wechat.compact`、`wechat.clear` 已从 `PluginRequests` 与 worker 删除（上下文操作只在微信里用 `/compact` / `/clear` 命令）；`ActionResultKind` 不再包含仅面板后台上下文操作用的 `clear-*` / `compact-*` / `running`；`SnapshotNotice` / `BridgeSnapshot.lastResult` 后台结果推送与 `BridgeModelView.compactInstructions` 快照字段一并移除（`/compact` 的指令能力仍由 coordinator 读取 `agentSession.options.compactInstructions` 判断）。

**i18n**：`src/i18n.ts` 增加上述所有 kind / 状态 / 提示的中英文；沿用「稳定 kind/code + 面板渲染」模式，worker 仍附英文 `message` 供日志与测试。语言解析、状态栏视图沿用现有实现。

**状态栏项**：`wechat-status`；文本按语言显示「微信桥 · 在线 / 未登录 / 登录过期 / 重连中」或英文；tone：在线 success、警告 warning、离线 / 过期 danger；tooltip 带 Bot 名与模型。

**二维码渲染技术选择**：
- 面板无「动态图片」组件：`Image` 只接受插件目录内静态文件，`Markdown` 图片同样要求插件文件，不能显示 data URL。因此：
  - 首选：内置一个 ~300 行的纯 TS QR 编码器（可移植 MIT 的 `qrcode-generator` 核心或自写，零依赖、无构建），面板端把 `qr.content` 编成矩阵，用半块字符（每字符 1 列 × 2 行）在 `CodeView` 渲染；根据 `env.theme.colorScheme` 决定是否反色。
  - 兜底：同一编码器 + 极小 PNG 编码（zlib deflate + CRC32，Node 内置 `node:zlib`）由 worker 写 `login-qr.png` 到数据目录，面板按钮调用系统查看器打开（`child_process.spawn`：`cmd /c start "" <png>` / `open` / `xdg-open`）。同时显示 `qr.content` 文本（标注请勿转发）。
  - 注意：`qr.content` 是登录凭据（短时效），只存在于内存与面板快照，登录完成 / 取消 / 过期即清除；不写日志、不持久化到 `state.json`。

---

## 9. 实施计划（可交付小步）

> 前置：把 `main`（v0.5.0 `9b35504`）合并进开发分支；先完成 §5.11 的写操作冒烟（主人知情，其中 `clear` 只在测试 chat 上做）。

### v1 — 协议 + 扫码登录 + Bot 选择 + 文本收发

- `src/bridge/ilink.ts`：请求头 / `base_info` / GET/POST 封装（`redirect: 'manual'`）；`get_bot_qrcode` / `get_qrcode_status` 状态机（redirect / expired 刷新 / confirmed 落盘）；`getupdates` 长轮询 + 游标 + 退避 + `-14`；入站解析（text / voice text）、DM 白名单、去重、去抖；`getconfig` + `sendtyping` + keepalive；`send_text` 分片 + 重试 + context_token 失效重试。
- `src/bridge/orca-runtime.ts`：RuntimeClient 直接 require（回退 spawn）；`bots.roster` / `bots.chats` / `bots.chats.open` / `agent.show` / `agentSession.options` / `history` / `item` / `send`；`canonicalJson` + envelope；错误码映射。
- `src/bridge/state.ts`：私有目录 + 原子写 + `state.json`、`accounts/<id>.json`、`.sync.json`、`.context-tokens.json`。
- `src/bridge/coordinator.ts`：Bot 选择 / Home Chat 解析；命令 `/bot` `/status` `/help` `/new`（拒绝说明）/ `/stop`（取消本地队列 + 仅本桥 turn）；普通消息入队→发送→轮询 history→按 operation 关联 turn→取 assistant 文本→回复；并发检测（`working` 排队提示 / `actionablePromptIds` 拒绝）。
- `worker.ts`：接入桥生命周期（启动/停止、快照推送），保留状态栏。
- 面板：先落最小登录区（二维码 + 状态）与 Bot 选择（v3 再统一精修）；或临时用面板最小 UI 支撑真机测试。
- 验收：假 iLink 服务下单测全绿；真机扫码、收文本、发文本、桌面 Home Chat 双向可见；旧桥停用窗口内完成首次真机验证。

> **v1 实施备注（代码已落地于 `src/bridge/`，仅模块 + 单测；`worker.ts` 接线与面板最小登录 UI 留待后续提交）**
> - 提前实现：`/model`（含 `/models`、`/m`）、`/effort`、`/clear`、`/compact [说明]` 已在 v1 的 coordinator 中实现并覆盖单测（原计划在 v2）。`send` / `setOption` / `conversationCommand` / `cancel` / `queuedMessageDelete` 的 envelope 与 fingerprint 字段已对照本机 Orca 1.4.316 源码核对（`send` 的 fields 为 `{body, delivery}`，`conversationCommand` 为 `{command}` + 可选 `instructions`/`delivery`）。
> - 回复侧 `[WX_FILE:<path>]`：v1 不发送文件；标签从文本移除，文件名以「⚠️ 当前版本暂不支持发送附件：<names>（附件发送将在后续版本提供）。」附在回复末尾（原 §6.3 的「先发文件」推迟到 v2 与媒体一起实现）。
> - 入站媒体：v1 不下载、不进入 Home Chat；仅回复「暂不支持接收图片 / 文件 / 视频 / 语音媒体（当前版本仅支持文本与语音转文字）。」。语音仍读取 `voice_item.text` 作为 `[微信语音转文字]:` 文本。
> - 崩溃恢复采用 §6.4 允许的简版：启动时只读核对 `pendingTurn` 对应 submission / turn 状态，随后清除 pending 并向主人发一条「投递结果未确认，未自动重发」提示；不补发、不重放。
> - `state.json` 在 §7.1 基础上额外持久化 `pendingTurn` 与 `deliveredItemIds`（见 §6.4）；v1 未使用 `login-qr.png` 与 `.poll.lock`（二维码内容只保存在内存与登录期快照里）。
> - 测试：假 iLink HTTP 服务 + 假 Orca runtime（依赖注入）下 `src/bridge/*.test.ts` 全绿，未触网、未做真机写操作。

### v2 — 模型切换 + 文件 / 媒体收发

- 模型：`/model`、`/effort`、面板 `setModel`；`agentSession.setOption` + 回读校验；可选「设为 Bot 默认」（`bots.update setupEdit`）。
- 上下文命令：`/compact`（含 `compactInstructions` 校验与 `orca:command-turn%3A<opId>` 等待）、`/clear`（含 re-resolve nativeSid 与共享 Home Chat 提示）。
- 媒体：`ilink-media.ts`（AES-128-ECB/PKCS7、CDN 白名单、getuploadurl + 上传 + x-encrypted-param、item 构造；下载解密 + 缓存落盘）；`[WX_FILE:]` 安全校验与发送；入站图片 / 文件 / 视频 / 语音下载并注入消息；caption / 说明文本。
- typing keepalive 与长轮次（30 min 超时 / 翻页）。
- 验收：真机切模型（Home Chat `options.current` 变化，桌面同步）、文件 / 图片双向、compact/clear、并发排队场景。

> **v2 实施备注（媒体 / 文件收发已落地于 `src/bridge/`，仍为模块 + 单测，未接线 worker/面板）**
> - 新增 `src/bridge/media.ts`（AES-128-ECB + PKCS7 与容错去填充、key 解析/编码、CDN 白名单与 URL 校验、`downloadBytes`/`uploadCiphertext`、入站描述符解析、出站 image/file/video item 构造、MIME 猜测与缓存文件名清洗）与 `src/bridge/attachments.ts`（附件路径/文件安全读取）；`ilink.ts` 增加 `downloadInboundMedia` / `sendFile` 与引用/入站文本提取；`state.ts` 增加 `cacheDir` / `saveCachedMedia`；`coordinator.ts` 接通回复侧附件与入站媒体。
> - 回复侧 `[WX_FILE:<abs path>]`：按标签顺序先逐个小包发送媒体（`client_id = orca-wx-media-<32 hex>`，同一回复内重复路径去重），再发送剩余文本；失败/路径被拒在文本里附「⚠️ 附件发送失败：<name>（<简短原因>）」（原因仅「文件不存在 / 文件过大 / 文件为空 / 路径无效 / 路径不允许 / 文件不可用 / 上传超时 / 登录已过期」等，不泄露敏感路径细节）；`NO_REPLY` + 附件时只发附件不发文本。路径安全按 §6.5 + 上游 `attachments.py`：绝对路径、≤4096、无控制字符、无 `.`/`..`/空段、Windows 盘符/段校验与敏感目录/文件名黑名单、逐级 `lstat` 拒绝符号链接/重解析点（junction）、普通文件、nlink=1、属主校验（Windows 通过 PowerShell `Get-Acl` 比较文件所有者 SID 与当前进程 token User/Owner SID，失败即拒绝；POSIX 比较 uid）、≤100 MiB、打开后 `fstat` 复核 inode/size/mtime 且读取后再次复核；解析后的真实路径不得位于本桥数据目录、默认 `%LOCALAPPDATA%\orca-wechat-bridge`、旧桥 `%LOCALAPPDATA%\orca-im-bridge`，或含 `config.json` + `state/` 的 `weixin`/`qq` 桥目录。
> - 入站媒体：`image`/`file`/`video`/`voice` 只要 item（含一层 `ref_msg.message_item`）带 `encrypt_query_param` 或 `full_url` 即下载（超时 30/120/60/60 s、上限 101 MiB，支持 `media.aes_key` 与 `image_item.aeskey` 优先规则），解密后落 `cache/<YYYY-MM-DD>/<uuid>-<清洗文件名>`（清洗规则同上游 `_save_media_bytes`），并在发往 Home Chat 的文本末尾按 §6.3 追加「【随消息发来的微信媒体】」列表（`- 图片 (image/jpeg): \`<abs path>\`` 等）；纯媒体无文本也可投递，caption 与媒体同批合并。
> - 入站安全上限（默认值，可在 coordinator options 覆盖）：每批最多 10 个媒体、单文件 101 MiB、总大小 200 MiB（上游仅单文件上限；数量/总大小按任务要求新增）；超限不下载并回复「⚠️ 部分微信媒体超出限制，未下载：…」；下载失败回复「⚠️ 部分微信媒体下载失败，未发送到 Home Chat。」；有可下载描述符之外的媒体（如只有 `media: {}`）且无文本时回复「暂不支持接收该微信媒体（未找到可下载的媒体内容）。」。
> - 引用：实现上游 `_quote_lines` 的内联解析（`ref_msg.message_item.text_item.text` / `title` / 媒体引用 `媒体：<title>` / 嵌套最多 5 层前缀 `> ` / 命令引用返回「引用原文不可用」/ 引用内 `[WX_FILE:` 失效化），命令本身保持原文；**未实现** 上游 `_QuoteCache`（仅 `svr_id` 无内联原文的引用会显示「引用原文不可用」，`extractQuoteLines` 预留 lookup 参数）与切换 Bot 后的 scoped-quote 隔离。
> - `/stop` 与生命周期：`finishTurn` 在每个附件/文本前检查停止标记，`/stop` 立即 abort 在途上传并跳过剩余附件与文本；`stop()`/`logout()` 通过 lifecycle AbortController 中止在途入站下载并快速返回。
> - 与上游细节差异：`sendFile` 支持可选 caption 参数但回复流程不在其中使用（coordinator 仍按「先附件后文本」发送）；Windows 属主检查用 PowerShell 替代上游 ctypes，约 0.3 s/文件，失败 fail-closed；其余常量（`items` 形状、`len` 字符串、`mid_size`/`video_size` 密文长度、`aes_key = base64(hex)`、`encrypt_type=1`、`upload_full_url` 优先、`x-encrypted-param`、context_token 失效丢 token 重试一次）与上游一致。
> - 测试：`media.test.ts`（AES 向量/往返/坏填充、key 解析、CDN 白名单、下载/上传往返与超时/中止/大小上限、item 构造、缓存文件名、入站描述符）、`attachments.test.ts`（跨平台路径校验、敏感名单、数据目录/旧桥拒绝、硬链接、junction/符号链接、大小/空/目录等）、`ilink.test.ts`（引用解析、`sendFile` 上传加密与各 item 形状、错误码与 context_token 重试、入站下载解密/上限/中止）、`coordinator.test.ts`（回复附件顺序/多文件/失败提示/过大拒绝、入站图片/文件/视频/语音注入与缓存、纯媒体、数量/单文件/总大小上限、下载失败与无来源提示、引用转发、`/stop` 中止上传、`stop()` 中止入站下载）；全部走钩子注入的假 iLink/假 CDN/假 Orca runtime，不触网。

### v3 — 面板 v2

- 完整实现 §8：登录卡片（二维码 / 状态 / 过期刷新 / 系统查看器打开 PNG）、Bot 选择器、模型 / effort 选择、活动状态、发消息、compact / clear、断线重连提示；移除旧 v1 的守护进程诊断 / 日志相关代码与文案；`protocol.ts` / `i18n.ts` / 测试 / `panel.check.ts` 场景（未登录、扫码中、在线空闲、桌面忙、登录过期、runtime 不可达）；`orca plugin check .` 渲染检查与截图。

> **v3 实施备注（worker 接线 + 面板 v2 + protocol v2 + i18n + 测试/渲染检查已落地；仍不触网、不跑真实 iLink 登录、不做真实写操作 / 真实微信消息）**
> - worker（`src/worker.ts`）：`activate(orca)` 读取 `language` / `dataDir` 设置，构造默认依赖（`BridgeStateStore` + `OrcaRuntime`（RuntimeClient / spawn 回退）+ `WeixinILinkClient`（真实时钟/定时器/fetch）+ `BridgeCoordinator`），随后 `bridge.start()`：已登录自动开始 `getupdates` 长轮询，未登录 / 已过期保持空闲。实现 §8.2 全部请求（`wechat.state` / `wechat.refresh` / `wechat.login.start` / `wechat.login.cancel` / `wechat.logout` / `wechat.selectBot` / `wechat.setModel` / `wechat.send` / `wechat.compact` / `wechat.clear`）及扩展 `wechat.login.openQr`，返回快照或 `ActionResultV2`；所有 panel handler 异常均捕获为可读的 `ActionResultV2`，不向面板抛裸错。长操作（二维码轮询、compact 最长约 195 s、等待回复）全部后台执行；`compact` / `clear` 最多前台等待 `contextWaitMs`（默认 110 s，低于面板 120 s 请求上限），未完成即返回 `compact-running` / `clear-running` 并在后台继续，完成后以 `lastResult` 形式随快照推送；`wechat.send` 等待 coordinator 的直接发送结果（不等待助手回复）。
> - 快照推送与脱敏：`onSnapshot` 仅在有变化时 `orca.panels.post('wechat.state', { snapshot })`，按 `postThrottleMs`（默认 2 s）合并节流，`fetchedAt` 不参与去重；快照 / 状态栏 / 推送均不含 token、完整 owner / account id、登录凭据；`login.qr` 仅在登录流程期间存在，登录完成 / 取消 / 过期后清除且不落盘。`login-qr.png` 仅在用户点「在系统查看器中打开二维码」时写入数据目录（0600），QR 消失、取消、登出、切换 `dataDir` 与停机时尽力删除。
> - 状态栏：`wechat-status` 文案按 `language` 设置本地化（微信桥 · 在线 / 未登录 / 登录过期 / 重连中），tone 为 success / neutral / warning / danger，tooltip 仅含 Bot 名与模型（不含秘密）；状态栏更新按内容去重。`language` 设置变更即时刷新状态栏；`dataDir` 变更串行执行（停旧 bridge ≤1.5 s、清理旧 `login-qr.png`、重置推送去重并重建/启动 bridge）。面板标题栏的语言切换写 `settings.language`，面板自行读取设置并监听变更；`wechat.refresh` 的可选 `uiLang` 仅影响本次状态栏 / 英文消息，不写设置。
> - `deactivate()`：置停止标志、清节流 / 等待定时器、取消 `compact`/`clear` 前台等待、退订设置变更、尽力清理 QR PNG，并 `await bridge.stop()`（最多等 1.5 s，中止长轮询与在途请求、落盘游标 / 状态），总耗时在 2 s 内返回。
> - 旧 v1 清理：删除 `src/bridge.ts`；`src/protocol.ts` 重写为 v2 协议（`BridgeSnapshotV2` / `ActionResultV2` / 新 `PluginRequests` 与 `wechat.state` 推送，含 `PluginPanelEvents`）；面板不再读取旧桥 session / endpoint，移除「换新会话 / 日志 / 健康诊断」及相关 daemon 逻辑。
> - 面板 v2（`src/panel.tsx` + `src/panel-qr.tsx`）：头部标题（微信连接器 / WeChat Bridge）、状态 Badge（已登录 / 未登录 / 登录已过期 / 连接中断（重连中））、中文 | EN 切换（写 `settings.language`，失败回退并提示）、刷新；Notice 区（标题本地化，host / coordinator 原始错误原样展示）；登录卡片（未登录初始只显示「登录微信」主按钮，不自动请求二维码；`logging_in` 等待；`qr_wait` / `qr_scanned` 显示半块二维码、刷新计数、在系统查看器中打开二维码 / 重新生成二维码 / 取消登录、小字「登录链接（请勿转发）」；`qr_expired` 不显示二维码；`logged_in` 仅显示脱敏账号 / 主人末 4 位 / 登录时间与两步确认退出；`error` 显示原始错误与重新生成 / 取消）；连接 / runtime Callout（退避重连含失败次数、下次重试时间与原始错误；登录过期引导重新登录；`Orca runtime is not reachable` 显示「无法连接 Orca（请确认 Orca 正在运行）」及原文）；Bot & Home Chat 卡片（只选已有本地 Bot，含 paused 标记与不新建 Bot/会话提示；Home Chat 标题 / 短 id / 状态；模型 + 推理强度 Select 与「应用」；活动状态：空闲 / 执行中 / 排队中（N）/ 等待你在电脑上确认；共享 Home Chat 说明）；给微信发消息（空内容本地拦截，成功后清空输入，失败保留草稿并原样显示错误）；折叠的「上下文操作」（`/compact` 可选说明在 `model.compactInstructions !== true` 时禁用并提示；`/clear` 带警告与两步确认）。两套语言完整 zh/en 文案，worker 的 `ActionResultV2.message` 为英文，面板按当前 UI 语言重新本地化并保留 raw `error`。
> - 二维码编码与 PNG 回退（无新增依赖）：`src/qr.ts` 自写纯 TS ISO/IEC 18004 编码器（byte mode UTF-8、版本 1–40、EC L/M/Q/H、GF(256) Reed-Solomon、多块交织、BCH(15,5) / BCH(18,6)、8 种 mask + N1–N4 罚分、4 模块静区）及半块字符渲染（`█ ▀ ▄ 空格`，每字符 1 列 × 2 行；`dark` 选项按 `env.theme.colorScheme` 反相，保持「暗码亮底」的视觉极性）；`src/qr-png.ts` 用 `node:zlib` deflate + 自写 CRC32 输出 8-bit 灰度 PNG（filter 0，IHDR / IDAT / IEND，`encodeQrPng` 默认 scale 8 + 静区 4）；worker 以参数数组 `spawn`（`shell: false`，不拼接命令行）调用系统查看器：Windows `cmd.exe /d /c start "" <png>`、macOS `open <png>`、Linux `xdg-open <png>`。
> - 二维码可扫性验证方法与结果：
>   1. **矩阵正确性**：以 Orca 自带打包的 `node-qrcode` 参考实现为基准（强制单 byte-mode segment），逐模块比对 `src/qr.ts` 输出，128/128 完全一致（覆盖 EC L/M/Q/H、固定 mask 与自动 version/mask、版本直至 v40）；`src/qr.test.ts` 固化已知样本（HELLO WORLD、URL、Unicode、长文本 v11）的矩阵行与 sha256、BCH 向量、半块静区 / 极性往返与 PNG 结构 / CRC / zlib 解压测试。
>   2. **生成 PNG 解码**：用本机 OpenCV 4.11.0 对自写 PNG 编码器生成的结果解码，48/48 全部成功（4 段文本 × EC L/M/Q/H × scale 4/8/10：`QRCodeDetector.detectAndDecode` 标准检测 44/48，Aruco 检测器 48/48；标准 detector 未过的 4 例改用 Aruco 检测器后全部通过）。半块 Unicode 渲染按深 / 浅两种极性还原成模块图后同样可由 OpenCV 解码。
>   3. **面板内嵌 QR 的已知局限**：实测 Orca `Code` 块级渲染每两行字符之间有约 3 px 行距、字符间约 1 px 间隙，直接截图后 OpenCV 不能稳定解码（§10 第 9 条已列此风险，真机微信扫码仍需实测）。因此面板保留「在系统查看器中打开二维码」（标准 PNG，已验证可解码）与登录链接（可复制）两条可靠兜底路径；面板内二维码改用单个 `Code block`（比 `CodeView` 断行更少）并仅在深色主题下做反相显示。
> - 配置与检查：`orca-plugin.json` 设置仅保留 `language` 与 `dataDir`（移除 `pollSeconds`；更新 `dataDir` 标题 / 描述，注明 `login-qr.png` 与默认 `%LOCALAPPDATA%\orca-wechat-bridge`）；版本 / 描述 / engines 与 README 按任务仍留给 v4。`docs/screenshot.png` 用 `orca plugin check` / `orca plugin shot . --scenario online-idle --theme dark` 以 demo 数据重截（中文界面，605×1032，未安装或覆盖本机 `zrishen.wechat-panel`）。
> - 测试：重写 `src/worker.test.ts`（假 bridge 注入 + `mountWorker` 覆盖 activate 自动启动 / 未登录空闲、全部面板请求转发与 JSON 安全、coordinator 失败归一化、`compact`/`clear` 后台运行与 `lastResult` 推送、`openQr` 写盘 / 查看器注入 / 清理、推送节流去重、状态栏本地化与 tone、`deactivate` 2 s 内返回并持久化；另含 2 个真实 coordinator + 回环假 iLink 冒烟：已登录自动长轮询且快照 / 状态栏 / 状态文件不含 token / 完整 owner / account / home chat id、登出态空闲不轮询）；重写 `src/panel.test.tsx`、`src/i18n.test.ts`，新增 `src/qr.test.ts` 与 `src/qr-png.ts` 测试（在 `qr.test.ts` 中）；共 11 个测试文件 **156/156 通过**；`npx tsc -p .`、`orca plugin validate .`、`orca plugin check .` 均通过（6 个场景 0 issue / 0 warning）。
> - 与设计的偏差 / 补充：
>   1. 面板请求新增 `wechat.login.openQr`（返回 `ActionResultV2`）；`wechat.logout` 返回 `{ snapshot, result?: ActionResultV2 }`（含 `logout-ok` / 失败结果）；`BridgeSnapshot` 增加可选 `lastResult?: SnapshotNotice` 用于后台 `compact` / `clear` 完成通知（面板首个快照只记录 `at` 不回放，之后仅 `at` 变化时展示）；`BridgeModelView` 增加可选 `compactInstructions?: boolean`（按 `agentSession.options` 能力决定是否允许可选说明）。
>   2. `ActionResultKind` 扩展 `send-empty`、`open-qr-ok`、`open-qr-failed`、`open-qr-no-qr`、`logout-ok`；worker 把 coordinator 未知 `kind` 归一为 `failed`，失败时把 coordinator 原文放进 `error`、`message` 仍为英文；面板的 `send-empty` 在客户端本地拦截，不请求 worker。
>   3. 状态栏 / Badge 的「重连中」仅用于退避重试中，或 `offline` 且已有失败 / `lastError`；刚启动的 `connecting` 不算重连（仍显示「未登录」）。`logged_in` 但处于重连退避时 Badge 为 warning「连接中断（重连中）」。
>   4. 半块二维码用单个 `Code block` 渲染（而非 `CodeView` 或逐行 Box 裁剪），视觉更接近正方形；其屏幕渲染的可扫性局限见上，PNG 查看器与登录链接为可靠扫码路径。
>   5. 已登录态登录卡片改为紧凑单行字段（账号 / 主人 / 登录时间），Bot & Home Chat 卡片把 Bot 名与 agent 合并在一个 KeyValue 项（移除 `agentLabel` 文案键），压缩首屏高度，避免「发送」按钮落在首屏之外。
>   6. `dataDir` 变更会在 worker 内自动停旧 bridge、清理旧 QR PNG、以新目录重建并启动 bridge；`language` 变更只刷新状态栏（面板自己读设置）。`deactivate()` 对 `bridge.stop()` 设 1.5 s 上限，超时也按时返回。
>   7. 面板服务端 `wechat.refresh` 支持可选 `uiLang`（`zh-CN` / `en`）仅覆盖本次状态栏语言，不写回设置；面板语言切换才写 `settings.language`。
>   8. 测试中未对本机 `openWithSystemViewer` 做真实打开（避免弹出外部窗口）；改为注入 `openQrViewer` 验证 PNG 写盘、调用与清理，系统查看器命令按平台参数数组构造并人工核对。

### v4 — 迁移 / 清理 / 文档 / 发布

- 可选「从旧版导入登录态」助手（§7.2 A）；面板退出登录 / 清除凭据；首次使用引导。
- 割接文档（§7.3）与回滚步骤；确认旧任务可停 / 可删、旧桥卸载步骤；README（中英）+ `docs/README.zh-CN.md` 更新；manifest 描述改为 Orca 原生连接器；版本 1.0.0；`orca plugin validate/test/check`；发布与（如适用）catalog 条目。

> **v4 实施备注（发布准备已落地，版本 1.0.0；未 push / 未打 tag、未安装或更新本机插件、未动旧桥数据/计划任务、未跑真实 iLink 登录或真实消息）**
> - 旧版登录态导入助手（§7.2 方式 A）：
>   - 新增 `src/bridge/legacy-import.ts`：`defaultLegacyDataDir`（`ORCA_IM_BRIDGE_LEGACY_DIR` 覆盖；Windows `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`，其它平台 `~/.orca-im/weixin`）、`loadLegacyLogin`、`probeLegacyLogin`。全程只读：只 `lstat` / `readFile`；拒绝符号链接/非普通文件，仅接受 UTF-8 JSON（去除 BOM）；任何错误信息都不含 token / owner / account / 文件内容片段。
>   - 读取并校验：`config.json`（`account_id` 合法文件名、`owner_user_id`、`allow_from` 必须是包含主人的字符串数组、`base_url` 可选），`state/weixin/accounts/<account_id>.json`（`token` 非空且无首尾空白、`user_id` 必须与 `owner_user_id` 一致、`base_url` 可选、`saved_at` 可选），`.sync.json`（`get_updates_buf` 字符串，缺失视为空），`.context-tokens.json`（字符串键值，缺失视为空）；不读取/不复制 `.poll.lock`、日志、`login-qr.png`。仅探测 `state/bridge.endpoint.json` 是否存在以给出「旧桥可能仍在运行」的附加警告（不执行 `schtasks`、不停止任务）。
>   - base_url 校验：默认用与协议一致的 `validateIlinkHost`（https、默认 443、无 path/query/userinfo、`*.weixin.qq.com`）；config 缺失时按默认 host `https://ilinkai.weixin.qq.com`；账号 base_url 必须等于旧 config 的 https base 或协议默认 host，否则拒绝（非 https / 非 iLink 主机 / 与 config 不一致均给出可读错误）。测试可通过 coordinator 选项 `legacyValidateBaseUrl` 注入 loopback 校验器，单元测试走默认严格校验。
>   - `BridgeCoordinator.importLegacy()`：已登录时拒绝（`legacy-import-failed`），并发导入返回 `busy`；取消进行中的扫码登录/旧轮询；用 `BridgeStateStore` 把账号凭据、游标、上下文令牌写入新数据目录（不复制 lock/日志/QR）；更新 `state.json` 的 `accountId`/`ownerUserId`/`baseUrl`/`loginState='logged_in'`/`lastLoginAt`（沿用旧 `saved_at`，缺失用当前时间）并清空 `pendingTurn`；调用 `ilink.configure`、恢复 context tokens、刷新 runtime 信息并 `startPolling()`（从旧游标继续，不重放旧消息）。旧目录字节级不变（测试校验导入前后目录树一致）。
>   - 安全护栏：导入成功结果的本地化文案（中英）与 worker 英文 `message` 都包含强制提醒「同一微信登录态不能同时被旧桥和新桥轮询；请确认旧版计划任务 `com.orca.bot.im-bridge.weixin` 已停止/禁用，否则消息会丢失」；登录卡片在导入按钮下方也先提示先停旧任务，检测到 `state/bridge.endpoint.json` 时改为更强警告。README 割接步骤先停旧任务再导入。
>   - token 过期：离线无法验证旧 token；导入成功后第一次 `getupdates` 若返回 `-14`，`markSessionExpired()` 会立刻把状态置为「登录已过期」并提示重新扫码（coordinator 测试覆盖）。旧登录态仍保留在旧目录，过期状态下重新探测 `legacyImportAvailable` 仍为 true（按钮可再次出现，但旧 token 仍需重扫）。
> - 面板与协议：
>   - `BridgeLoginSnapshot` 增加可选 `legacyImportAvailable?: boolean` 与 `legacyBridgeRunning?: boolean`（仅布尔；仅在未登录/过期且旧数据有效时非空，不包含任何路径或秘密）；`BridgeSnapshotV2` 其余字段不变。
>   - 新增面板请求 `wechat.importLegacy`（输出 `ActionResultV2`）；新增结果 kind：`legacy-import-ok`、`legacy-import-missing`、`legacy-import-invalid`、`legacy-import-failed`（worker `KNOWN_ACTION_KINDS`、`actionResultText`、`actionResultTone` 中英均已覆盖）。
>   - 登录卡片首次使用引导：在 `logged_out` / `expired` 时显示三行步骤（点「登录微信」扫码确认 → 登录后在下方选已有 Orca Bot → 微信消息进入该 Bot 的 Home Chat）；仅在 `logged_out` / `expired` 且 `legacyImportAvailable === true` 时显示「从旧版 orca-im-bridge 导入登录态（免扫码）」按钮、说明/强警告；扫码流程、错误态与已登录态不显示。点击走 `runActionResult`，成功后切换到已登录卡片并用 Notice 展示带轮询提醒的结果；失败保留入口并原样显示原始错误。
> - manifest / package / 文档：
>   - `orca-plugin.json`：version `1.0.0`；description 改为 Orca 原生连接器定位（保留 WeChat / Weixin / 微信 关键词，含扫码登录、Home Chat、原地切换模型、`/compact`、`/clear`、文件收发）；`engines.orca` 改为 `>=1.4.316`（本机实测版本）；id `wechat-panel`、状态栏 id `wechat-status`、面板标题、仓库地址与设置项 `language` / `dataDir` 保持不变。
>   - `package.json` / `package-lock.json`：version `1.0.0`；`package.json` description 同步为原生连接器定位。
>   - `README.md` 与 `docs/README.zh-CN.md` 全面重写：原生架构与「无 Python / 计划任务 / 外部 daemon」、功能列表与截图、环境要求、安装/打开、首次使用、设置、微信命令表（含 `/new` / `/reset` 已移除说明）、文件与媒体、权限与隐私/数据目录、从 `orca-im-bridge` 迁移（原因、割接步骤、旧登录态导入、观察期、清理、回滚）、开发测试与源码目录、已知限制、致谢与许可（iLink 行为参考 `orca-im-bridge` MIT；QR 编码器按 ISO/IEC 18004 原创实现、标准表与 MIT `qrcode-generator` / `node-qrcode` 一致、未内嵌第三方代码；第三方非官方与腾讯/微信无关）。全部为演示占位 id，不含真实令牌/账号/主人 id/机器敏感路径。
>   - `docs/screenshot.png`：登录引导只影响 `logged_out` / `expired` 卡片，已登录界面未变，沿用 v3 的 `online-idle` 中文 demo 截图（未重新安装本机插件）。
> - 测试与检查：新增 `src/bridge/legacy-import.test.ts`（默认路径 / env 覆盖、有效旧数据读取且旧目录不变、缺失可选文件、缺失目录/凭据、缺失字段/路径穿越/owner 不一致/非 https 或非 iLink base/前后不一致/坏 JSON/坏游标/坏令牌/非普通文件、错误不泄露秘密、probe 可用性与 endpoint 探测）；`coordinator.test.ts` 新增 3 个导入集成测试（只读复制 + 游标/context tokens/state、启动轮询、不复制 lock/日志/QR、旧目录字节不变、公开数据无秘密、重复导入拒绝；缺失/非法数据可读失败且不写入；旧 token 过期在首次轮询标记登录过期）；`worker.test.ts` 覆盖 `wechat.importLegacy` 转发、英文提醒、失败归一化与异常不 reject，真实 coordinator 冒烟传入不存在的 `legacyDir`；`panel.test.tsx` 覆盖引导、按钮显隐（未登录/过期显示，扫码/已登录不显示）、强警告、导入请求与结果、失败原文、中英文；`i18n.test.ts` 覆盖新文案键与结果 kind；`panel.check.ts` 新增 `logged-out-legacy` 场景，共 7 个场景。总计 **12 个测试文件、168/168 通过**；`npx tsc -p .`、`orca plugin validate .`、`orca plugin check .`（0 issue / 0 warning）均通过。
> - 与设计的偏差 / 补充：
>   1. 快照可用性字段为 `legacyImportAvailable` + 可选 `legacyBridgeRunning`（后者仅用于更强警告）；`legacyImportAvailable` 只在非已登录状态计算，`logged_in` 时恒为 false/省略。
>   2. 旧版 `config.json` 的 `allow_from` 必须存在、为字符串数组且包含 `owner_user_id`；账号凭据 `user_id` 必须与 `owner_user_id` 一致；账号 `base_url` 必须等于旧 config 的 https base 或协议默认 host。缺少 `.sync.json` / `.context-tokens.json` / `saved_at` 时分别按空游标、空令牌表、当前时间处理，不视为失败。
>   3. 导入成功但旧 token 已过期的情况无法在导入调用内同步发现（不触网），由首次长轮询返回 `-14` 后进入「登录已过期」；文档与测试均明确这一点。
>   4. 旧桥仍在运行的探测只做 `state/bridge.endpoint.json` 存在性检查（不调用 `schtasks`、不自动停止任务），并在导入按钮旁与导入结果强提醒；真机割接必须先手动停止/禁用旧任务。
>   5. 导入在已有 `state.json` 时会保留其中的 `selectedBot` / `homeChat` 缓存，只更新登录相关字段并清空 `pendingTurn`；不复制任何旧 `state/` 外的桥文件。
>   6. 版本 / 描述 / engines / README 已按 v4 更新；未执行真实发布（push、tarball、catalog 条目）与真机迁移验收。
>
> **v4 之后的真机待办（受本次约束未执行）**：真实旧登录态导入/过期验证、真机扫码与 `/help` 等命令、文本/文件双向、模型切换与 `/compact` `/clear` 写操作验收、割接与回滚演练、在目标系统（Windows 实机；如需要再验证 macOS/Linux 查看器）上的完整验收，以及 push / tag / 发布。
>
> **v1.0.1 小修备注**
> - 状态栏项 `wechat-status`：文案去掉「桥」——中文 `微信在线` / `微信未登录` / `微信登录中` / `微信登录过期` / `微信重连中`，英文 `WeChat online` / `WeChat not signed in` / `WeChat signing in` / `WeChat sign-in expired` / `WeChat reconnecting`；`statusBarView` 的 `tone` 一律为 `neutral`（不再按状态使用 success / warning / danger，与其它状态栏项一致）；tooltip 前缀改为 `微信 · …` / `WeChat · …`，保留 Bot / 模型详情；面板内 Badge 颜色与状态栏图标不变。`src/i18n.ts`、`src/i18n.test.ts`、`src/worker.test.ts` 已更新。
> - `maskOwnerId`：含 `@` 的 owner id 保留域名并只显示本地部分末 4 位（`o9cq80xSECRETowner1234@im.wechat` → `…1234@im.wechat`；本地部分 ≤4 位 → `****@im.wechat`）；无 `@` 时维持 `…1234` / `****`。`maskAccountId` 不变。`state.test.ts`、面板 / i18n / worker fixture 更新为 `…1234@im.wechat`，`docs/screenshot.png` 以新演示数据重拍。
> - 版本：`orca-plugin.json`、`package.json`、`package-lock.json` 升至 `1.0.1`；manifest 描述 / engines / id / 设置项与其余功能不变。README 中状态栏、掩码示例与版本号同步更新。
>
> **v1.1.0 备注**
> - 新增微信命令 `/history [N]`（别名 `/hist`），只读拉取当前 Bot 主聊天最近 N 条文字对话：默认 10、范围 1–30（非法/越界回用法提示）；`direction: 'tail'` 起读并按 `hasOlder` + cursor 翻页，`shortened` 项经 `agentSession.item` 取全文；只保留 `body.kind === 'message'` 的 user/assistant 文本块，跳过 reasoning/tool-call/tool-result/turn；user 消息去掉 `[微信·主人]` 前缀、桥提示行与媒体列表，空消息跳过；输出 `— <标题或主聊天> · 最近 <k> 条 —`，每条 `【你】` / `【<Bot>】`，单条 >800 字符截断为 `…（已截断）`；空记录回「还没有可显示的文字聊天记录。」；Home Chat 为 `working` 时仍可读，且不打开/不持久化 Home Chat。解析 Bot/Home Chat 失败时回与普通消息一致的 `/bot` 提示。`/help`、README 与命令表同步更新。版本升至 `1.1.0`，测试 174 项（含 `/history` 单测与集成测试）。
>
> **v1.2.0 备注**
> - 新增「主聊天 → 微信」镜像同步，默认开启：`state.json` 增加 `mirror: { enabled, cursor: { turnItemId?, sequence? }, mirroredTurnIds?, scope? }` 与本桥轮次去重 `wechatTurnItemIds`（上限 200）。启动/重启、首次开启、`/bot` / 面板切换 Bot、`/clear`、重新 `/sync on` 都先记录当前最新日志位置为基线，不回放旧消息。
> - coordinator 内置后台 watcher（独立 `mirrorSleep` 定时器）：已登录 + 选中 Bot + Home Chat 可解析 + `mirror.enabled` 时轮询 `agentSession.history` tail（limit 50；空闲 2.5 s、`working` 1 s；读失败指数退避并限频日志）；`working` 时不动作，完成后按顺序逐轮镜像已完成且成功的桌面轮次；跳过本桥发起的轮次（`pendingTurn`/submission、`wechatTurnItemIds`、`deliveredItemIds`、`[微信·主人]` 兜底）。每轮发 `【你】<桌面用户文本>`（非空时）+ assistant 最终文本（复用 `turnScope`/sequence/`shortened` 取全文；`NO_REPLY` 不发；`[WX_FILE:]` 附件先发再发文字；2000 字分片），与现有回复共用 coordinator `deliveryChain` 锁。失败/取消轮次不镜像也不发报错。发送成功才记录 `mirroredTurnIds`、推进游标并写盘；发送失败不推进游标，指数退避重试。
> - 开关：微信 `/sync`（查看）/ `/sync on|off`；面板请求 `wechat.setMirror { enabled }`，快照新增 `mirror: { enabled }`；Bot 卡片新增「同步桌面聊天到微信」Switch（中英 i18n、`panel.check` 增加 `mirror-off` 场景）。关闭时暂停 watcher，重新开启重置基线。版本升至 `1.2.0`，测试 184 项。
>
> **v1.3.0 备注**
> - 面板精简为「连接状态 + 绑定 Bot + 必要登录/退出」：顶栏 Badge 改为 `已连接` / `连接中断` / `未登录` / `登录过期`（英文 `Connected` / `Reconnecting` / `Not signed in` / `Sign-in expired`）；已登录只显示 Bot 下拉（`名称 · agent`）与异常提示（Bot 缺失、无 Home Chat、Home Chat 缺失/关闭），「更多操作」默认折叠（镜像同步开关 + `/compact` + `/clear`），下方保留低调的两步确认「退出登录」。删除账号/主人/登录时间、Home Chat 标题/短 id/状态、模型/推理强度/应用、活动状态、共享说明与整个「给微信发消息」区块；删除面板请求 `wechat.setModel` 与 `wechat.send`（以及 `send-*` ActionResultKind 与不再使用的 i18n 文案 / 活动与 Home Chat 状态视图）；快照保留 `model` 供状态栏 tooltip。底层 iLink 发送（回复、镜像、`[WX_FILE:]`）不变。
> - 跨 Agent / 模型对齐：每次微信轮次发送、镜像读取与命令读取前仍通过 `agent.show` 重新解析 nativeSid（不信任缓存 `homeChat.nativeSid`）；`agentSession.*` 返回 session-not-found / invalid / closed 等错误时重新 `agent.show` 并重试一次（轮次 preflight/send/wait/replies、`/history`、`/model`、`/effort`、`/clear`、`/compact`、`/status`、`/stop`、镜像读取均覆盖），新 nativeSid 同步写回状态与当前 turn/pendingTurn。镜像 scope 记录 `nativeSid`：检测到 Home Chat 移到新 native 会话（如换 Agent）时在新会话上重新取基线，旧游标既不阻塞也不回放。选项读取容忍缺失字段、空模型列表、0 个 effort；`/model` 空列表、`/effort` 无法确定当前模型、`/clear` `/compact` 不支持均回可读提示（`当前 Agent 不支持 …`）；`optionRejected` 等拒绝原因原样可读保留。
> - 多 Agent 兼容：只读探测 antigravity Home Chat（脱敏结论见 §5.12），解析代码兼容 `tool-call` / `diff` / `status`、reasoning 作为 message role、`image-ref` 文本外块、0 effort 模型、`compactInstructions: false` 与缺失 `acceptsImages`/`steering`；对缺失 `submissions` 用发送文本 + 基线后 turn.userItemId 兜底关联，对缺失 `turnScope` 的 assistant 用 sequence 区间兜底提取。测试新增脱敏 antigravity fixture（轮次关联、助手提取、镜像、`/history`）、换 agent 后 nativeSid 重解析、session-not-found 重试、选项边界用例；原测试 fixture 中的 Bot 名统一脱敏为「语言助手」。
> - 文档 / 检查 / 截图：README 中英更新面板说明、多 Agent 兼容说明与版本；`panel.check` 场景更新为 `logged-out`、`logged-out-legacy`、`qr-wait`、`online-idle`、`mirror-off`、`home-chat-closed`、`expired`、`runtime-unreachable`；`docs/screenshot.png` 以中文 demo 数据（`已连接` + `管家 · claude`）重拍，不含账号/主人/登录时间/Home/短 id/模型/活动/发送框。版本升至 `1.3.0`，测试 190 项。
>
> **v1.3.1 备注**
> - 面板去掉上下文操作控件：删除「更多操作」内的「压缩说明（可选）」输入框、`压缩上下文（/compact）` 按钮、`清空上下文（/clear）` 按钮及二次确认；折叠保留且标题仍为「更多操作 / More actions」，里面只剩「同步桌面聊天到微信」Switch 与提示。面板内相关 atom / 状态与 `Textarea` 引入同步删除。
> - 协议 / worker / i18n / 测试同步清理：删除 `PluginRequests` 的 `wechat.compact` / `wechat.clear` 及 worker handlers、`WorkerBridge.compactContext/clearContext`、`WorkerDependencies.contextWaitMs` 与后台等待/推送实现（`runContextAction`、`publishBackgroundNotice`、`timers` / `cancelWaits`、`SnapshotNotice`、`BridgeSnapshot.lastResult`）；`ActionResultKind`、`KNOWN_ACTION_KINDS`、`actionResultText` 删除 `clear-ok/running`、`compact-ok/skipped/failed/running`、`running`；删除仅面板上下文控件使用的 i18n 文案键；`BridgeModelView.compactInstructions` 从快照视图/协议移除（`/compact` 是否支持说明仍由 coordinator 读取 `agentSession.options.compactInstructions` 判断）。coordinator 的 `clearContext()` / `compactContext()` 与微信侧全部命令（`/compact`、`/clear`、`/model`、`/effort`、`/stop`、`/history`、`/sync`、`/status`、`/bot`、`/help`）保持原有行为不变。
> - 微信 `/help` 重写为逐条中文说明：每条命令一行，写清 `/bot`（列表 + 切换绑定）、`/model` / `/effort`（模型列表、切换、推理强度级别）、`/status`、`/stop`（仅停止微信发起的任务）、`/compact [说明]`、`/clear`（与桌面共享请谨慎）、`/history [N]`、`/sync` 与 `/sync on|off`、`/help`、`/new` `/reset`（已取消）。`coordinator.test.ts` 更新为断言回复等于 `HELP_TEXT` 且包含每条命令与关键字；`README.md` / `docs/README.zh-CN.md` 微信命令表同步重写为清晰的「命令 → 作用」。
> - 检查 / 截图 / 版本：`panel.check` 仍为 8 个场景（fixture 移除 `compactInstructions`）；`panel.test.tsx` 更新为断言折叠内只有镜像 Switch 且面板不会请求 `wechat.setModel` / `wechat.send` / `wechat.compact` / `wechat.clear`；`worker.test.ts` 断言 `wechat.compact` / `wechat.clear` 无处理器并移除后台推送测试；`docs/screenshot.png` 默认折叠首屏未变（画面：微信连接器 · 已连接 / 绑定的 Bot 管家 · claude / 更多操作 / 退出登录），无需重拍。版本升至 `1.3.1`，测试 188 项。
>
> **v1.4.0 备注**
> - 绑定目标从「Bot（固定 Home Chat）」扩展为「`(botId, chatId)`（Bot 下任意未关闭聊天：主聊天、`小黑`、`小go` 等）」。`bots.chats` 过滤 `closed: true` 并按 Home 优先排序（`openBotChats`）。`state.json` 保持 `STATE_VERSION = 1` 向后兼容：`HomeChatState` 新增可选 `home?: boolean`（缺省按 `true` 处理），旧版仅含 `selectedBot` 或无 `home` 字段的 `homeChat` 自动视为该 Bot 的 Home Chat。
> - 全链路跟随选中聊天：`resolveBotChat` 支持 `mode: 'bound' | 'home' | 'chat'`，消息收发、并发/忙检测、`/status`、`/history [N]`、`/sync`、`/compact`、`/clear`、`/stop`、`/model`、`/effort` 全部作用于当前 `(botId, chatId)`。跨 Agent/模型对齐逻辑不变（每轮重新 `agent.show` 解析 nativeSid、`session-not-found` 重试一次）。
> - 已关闭/失效的非主聊天绝不静默回退到 Home Chat 或自动重开：`resolveBotChat` 保留原标题并将 `homeChat.state` 设为 `closed` / `missing`、`home: false`，抛出 `chat_closed` / `chat_missing`，微信提示可用 `/chat home` 或 `/bot` 切回，面板显示原标题与异常 Callout 且下拉框仍可重选。
> - 镜像作用域按 `(botId, chatId, nativeSid)` 隔离：切换聊天（包括同一 Bot 下从 Home 切到 `小黑`）清空去重并重置基线到该聊天最新位置，绝不回放旧消息；发送前复核当前仍绑定在同一 `(botId, chatId)` 以防切换竞态。
> - 微信命令：新增 `/chat`（别名 `/chats`）列出当前 Bot 所有未关闭聊天（标注序号、`[主聊天]`、`[当前]`）及 `/chat <序号|名称|home> [首句]`（重名提示用序号，已关闭/缺失拒绝且不回退）；`/bot` 标注当前聊天与开放聊天数，`/bot <序号|名称> [首句]` 仍切到该 Bot 的主聊天；`/status` 显示 `管家 / 小黑` 或 `管家 / 主聊天`；`/help`、`/new`、`/reset` 与 `/clear`/`/history`/`/sync` 文案同步从「主聊天」调整为「当前聊天」。
> - 面板与协议：`BridgeBotView` 增加 `chats?: BridgeBotChatView[]`（仅未关闭聊天），`BridgeHomeChatView` 增加可选 `chatId` / `home`；`wechat.selectBot` 输入扩展为 `{ botId: string; chatId?: string }`（省略 `chatId` 时默认切到 Home Chat）；`ActionResultKind` 增加 `chat_closed` / `chat_missing`。面板采用 Orca 原生设置页风格：分段式 `中文 | EN` 切换、发丝边框圆角 `Box` 分组卡片 + 1px `Separator` 对齐设置行（`Bot` 一行、`聊天` 一行，选 Bot 后聊天下拉只展示该 Bot 的未关闭聊天）、非主聊天关闭/不可用时内联提示保留原标题并带一键「切回主聊天」按钮、展开的「更多操作」沿用同一卡片表面、footer 的「退出登录」改为低调 ghost 样式；未登录 / 扫码 / 旧版导入卡片同步对齐同一套视觉规范。`panel.check` 新增 `bound-chat-closed` 场景（共 9 个场景）。版本保持 `1.4.0`，测试 193 项。
>
> **v1.4.1 备注**
> - **去掉常规成功提示条**：删除切 Bot/聊天、开关镜像、打开二维码、退出登录成功时的绿色 `操作完成` Callout（选中态本身已在树中高亮）；仅在真实错误/警告，以及含单轮询安全提醒的 `legacy-import-ok`（降为 `warning` tone）时展示 Callout。
> - **复刻 Orca Bots 侧栏树形列表**：去掉两行 `Select` 下拉框，改为 `Box` 分组内直接渲染每个 Bot（单色圆角首字头像块 + 名称 + agent + `RelativeTime`）及其缩进的开放聊天子行（`List` + `ListItem`，默认全部展开、一键直达；`⌂` 主聊天、`◦` 分支聊天、相对时间、选中行使用 Orca 原生 `current` 圆角 `bg-accent` 高亮 + `›` 指示）。`BridgeBotChatView` 仅透传 `lastActivityAt`（不透传消息摘要 `lastSaid` / `lastAsked`，兼顾隐私与紧凑度）。已绑定非主聊天关闭/不可用时，在该 Bot 下显示警告色失效行与内联提示 + 一键「切回主聊天」。
> - **暗色模式语言切换对比度修复**：将顶栏分段式 `中文 | EN` 外层 `Box` 的 `background="muted"` 改为 `background="none"`，避免 `Button variant="solid" tone="neutral"`（`bg-secondary`）在暗色主题下与 `bg-muted` 几乎融为一体。
> - **SDK / RPC 限制记录**：`bots.roster` 无 `avatar`/`icon`/`emoji`/`color`/`lastActivityAt`/`preview` 字段，插件 `Image` 仅允许插件目录内静态资源；声明式 `IconName` 枚举无 `home` / `message-square` / `message-circle`，故采用单色圆角首字块与排版符号 `⌂` / `◦` / `›`。版本升至 `1.4.1`。
> - **取消「更多操作」折叠**：去掉 `Collapsible` 与 `moreActionsTitle`，将「同步桌面聊天到微信」开关卡片（沿用圆角细边框 `Box`）直接常驻在树形「绑定的聊天」下方、分隔线与「退出登录」上方。
>
> **v1.4.2 备注**
> - **Bot 父行支持折叠/展开**：每个 Bot 父行改为可点击 `ListItem`（带 `▾` / `▸` chevron 指示）。当前绑定 Bot 默认展开、其余 Bot 默认收起（未选任何 Bot 时展开首个）；用户折叠/展开状态保存在面板内 `botExpandedAtom` 中，刷新/推送不重置；切换到另一个 Bot 的聊天时自动展开该 Bot。若已绑定的非主聊天关闭/不可用且所在 Bot 被手动收起，父行仍显示 `已关闭`/`不可用` Badge。
> - **镜像开关状态提示**：Orca 原生 `Switch` 在暗色模式下 `checked` 轨道为 `bg-foreground`（亮灰）+ `bg-background`（黑圆点），插件不可改色；因此在 `MirrorCard` 内新增紧凑 `● 已开启` / `○ 已关闭`（英文 `● On` / `○ Off`）状态文案，避免误判。
> - **`mascot:*` 头像调研结论**：`PluginDeclarativeImage` / `readPluginPanelImage` 仅接受插件目录内静态相对路径（`.png`/`.jpg`/`.jpeg`/`.webp`），拒绝 `data:` URL、绝对路径、自定义协议与 `.svg`；`bots.roster` 无 `avatar` 字段；`D:\code\orca\LICENSE` 为 MIT（`Copyright (c) 2026 Lovecast Inc.`），`src/shared/bot-mascots/` 无单独许可证，20 个 mascot 资源为 `K2.svg` / `R3.svg` 及 256px WebP。本次未复制任何 Orca 图片进本仓库，待主人拍板（上游暴露 / 保留 MIT 声明内置 256px WebP / 维持首字头像）。版本升至 `1.4.2`。

### 测试策略

- **纯函数单测**：`canonicalJson` 与 sha256 指纹（对照 Orca 源码行为与手算样例）；分片 / Markdown 规范化；AES-128-ECB/PKCS7（NIST 向量 / 往返）；AES key 解析（16 字节 / 32 hex ASCII / image aeskey）；URL 白名单校验；`paneKey` 解析；QR 编码矩阵；去重 / 去抖状态机；命令解析；`[WX_FILE:]` 提取；附件路径安全校验。
- **假 iLink 服务**（`node:http` 临时端口）：按上游抓包形状（见 §4）模拟 QR 状态机（wait→scaned→confirmed / redirect / expired）、getupdates 长轮询与游标、错误码（-14 / -2 / stale）、sendmessage 分片与 context_token 失效重试、getconfig/sendtyping、getuploadurl/CND upload/download（AES 往返）。测试 `src/bridge/*.test.ts` 走 `orca plugin test .`（unsandboxed，本机跑，不触网）。
- **假 Orca runtime**：通过依赖注入把 `orca-runtime` 客户端换成内存 fake（记录调用参数、返回 fixture：`bots.roster`、`bots.chats`、`agent.show`、`options`、`history` 页、`send` 响应/拒绝、`setOption`、`conversationCommand`）；验证 envelope 形状 / fingerprint / operationId、turn 关联（submission→providerItemId→turn→assistant items）、并发 / queued / actionablePromptIds 分支、失败与超时、重启恢复。
- **worker 测试**：沿用现有 `worker.test.ts` 的 mock `orca`（`settings`、`panels.handle/post`、`host.call`）模式，验证生命周期（activate 启动、deactivate 中止）、快照脱敏（无 token、owner 仅末 4 位、chat id 短 id）、状态栏本地化。
- **面板测试**：`panel.test.tsx`（`mount` + `mockHost`）验证各状态渲染、语言切换、操作请求与结果、推送更新；`panel.check.ts` 多场景渲染。
- **真机端到端（主人这台机器）**：仅在假服务 + 单测全绿后进行；按 §7.3 第 4 步验收；测试期间不动旧数据目录内容（除非走割接步骤并保留备份）。

---

## 10. 风险、未知项与待验证项

1. **写操作尚未实测**（最优先）：`agentSession.send` / `setOption` / `conversationCommand` / `cancel` 的调用是否允许普通本地 `RuntimeClient` 对 Bot 的 Home Chat 执行（权限 `workspace`、会话归属 `homeOf: owner`），以及返回 / 拒绝的确切形状；必须先做 §5.11 冒烟。
2. **iLink 协议为非官方逆向**：上游常量（`channel_version 2.2.0`、`iLink-App-ClientVersion`、endpoints、header 名）可能随微信服务端更新；字段拼写（`scaned`、`get_updates_buf`、`encrypt_query_param`、`aeskey`、`x-encrypted-param`）必须逐字保持。建议把常量集中并可配置，保留最小诊断日志（不含凭据）。
3. **共享 Home Chat 的语义副作用**：
   - `/clear`、`/compact` 会作用于桌面同一会话；模型回复可能包含桌面上下文的引用；微信消息会出现在桌面 Home Chat 里（带 `[微信·主人]` 前缀）。
   - 模型可能不知道自己在回复微信：用一行轻量说明提醒（支持 `[WX_FILE:]`、简洁回复）；但会影响桌面上下文的纯文本观感，需要真机调校文案。
   - `/stop` 必须只取消本 worker 提交的 turn；桌面发起的 turn 不碰。
4. **并发 / 排队边界**：桌面长任务导致微信消息长时间排队（30 min 上限）；`actionablePromptIds`（权限 / 提问）阻塞时选择拒绝还是排队需真机确认；`queuedMessages` 行键名（`messageId`）需在运行期核对。
5. **运行时内部 API 稳定性**：直接 `require('.../app.asar.unpacked/out/cli/runtime/client.js')` 与 `bots.*` / `agentSession.*` RPC 属于 Orca 内部接口，升级可能改路径 / schema（已测 1.4.316）；必须实现路径探测 + spawn / CLI 回退，并在 `manifest.engines.orca` 里标明最低版本（建议 `>=1.4.316` 或实际测试下限）。
6. **worker 生命周期**：依赖 `statusBarItems` 的 `keepWarm` 保持常驻；删掉状态栏项会导致 5 min 空闲回收，桥停摆。Orca 退出 / 插件禁用 / 更新时 worker 被停（2 s 优雅窗口内必须中止长轮询并落盘）。Orca 升级重载后要能从磁盘恢复游标与上下文 token。
7. **登录态迁移**：旧 token 能否被新客户端直接复用未实测；两个长轮询共用同一 token 会抢 updates / 丢消息（割接必须停旧任务）。`-14` 过期的判定沿用上游启发式（`-2` + `unknown error` / `prepare failed`）。
8. **媒体与安全**：AES-128-ECB 细节、CDN 域名白名单、上传响应头、`file_item.len` 字符串类型等需在假服务与真机双重验证；发送文件路径必须严防 `[WX_FILE:]` 被 prompt 注入读取敏感文件（沿用上游路径校验 + 桥数据目录黑名单）。
9. **面板二维码可扫性**：面板没有动态图片组件，块字符 QR 在浅色 / 深色主题、不同缩放的显示器上可能不好扫；需要真机测试并保留「打开 PNG」与「登录链接」兜底。
10. **其他**：iLink 主动发送可能要求主人先给 Bot 发过消息（stale session）；群聊不支持；Antigravity 的 ACP 流中断重试修正（上游 `stream_retry.py`）不做，可能导致极少见的重复草稿文本；旧桥的 `wx-ctl` 技能 / 文档在割接后需清理。

---

## 11. 附录

### 11.1 参考文件与行号（上游只读副本）

| 主题 | 文件:行 |
| --- | --- |
| 常量 / endpoint / 类型码 | `weixin/ilink.py:40-75` |
| 请求头与 `base_info` | `weixin/ilink.py:239-313` |
| 错误码 / stale / 过期判定 | `weixin/ilink.py:315-326` |
| CDN URL 校验 / 下载 / 解密 / 上传 | `weixin/ilink.py:328-394` |
| Markdown 规范化 / 分片 | `weixin/ilink.py:400-534` |
| 媒体 item 构造 | `weixin/ilink.py:539-575` |
| 引用 / 文本提取 | `weixin/ilink.py:619-767` |
| 长轮询主循环 | `weixin/ilink.py:898-976` |
| 入站处理 / 去重 / 媒体下载 | `weixin/ilink.py:988-1157` |
| typing ticket / keepalive | `weixin/ilink.py:1159-1204` |
| 发送文本 / 重试 / 分片 | `weixin/ilink.py:1206-1323` |
| 发送文件 / 媒体上传 | `weixin/ilink.py:1325-1406` |
| QR 登录状态机 | `weixin/ilink.py:1454-1542` |
| 入站去抖 / 合批 / 队列 | `weixin/bridge.py:901-954` |
| 回复封套 / 发送 | `weixin/bridge.py:964-1007, 1133-1250` |
| 轮次等待 / 分段投递 | `weixin/bridge.py:1325-1725, 1727-1900` |
| 上下文命令 `/clear` `/compact` | `weixin/bridge.py:569-772` |
| 微信斜杠命令 | `weixin/bridge.py:480-567` |
| `/bot` 菜单与切换 | `bots.py:1935-2100`、`mobile.py`（`/help` 文案） |
| native session / owner 校验 | `bots.py:798-862, 865-868` |
| send 提交确认 / 解决 | `bots.py:624-776` |
| `_native_mutation` 指纹 | `orca.py:194-216` |
| 原生调用（spawn `Orca.exe -e`） | `orca.py:43-81` |
| 模型 id / effort 校验 | `config.py:44-66` |
| 计划任务安装 | `winservice.py:17-135`、`launchd.py`（task label） |
| 本地 IPC | `ipc.py:20-111` |
| Bot 发现 | `discovery.py:38-135` |
| 附件读取安全 | `attachments.py:34-142`、`privacy.py:34-107` |
| 引用 / 重试校验（可选） | `weixin/retry.py`、`weixin/stream_retry.py` |

### 11.2 Orca 侧参考（本机 1.4.316）

| 主题 | 位置 |
| --- | --- |
| 插件入口 / worker API | `resources/app.asar.unpacked/out/main/plugin-host-entry.js`；`.orca/types/orca-worker/index.d.ts` |
| worker 环境白名单 / 启动 / keepWarm / 停机 | `packed-backend` 外的 `out/main/chunks/main-lazy-plugin-startup-*.js`（`Zn/Xn`、`dr`、`fr/rn`）；`out/main/chunks/main-lazy-plugins-*.js`（`idleWorkers`） |
| 面板请求超时上限 | `out/main/chunks/packed-backend-lazy-plugins-*.js`（错误文案 "at most 120000"） |
| `agent.show` RPC | `out/main/chunks/packed-backend-lazy-misc-*.js`（`name:"agent.show"`）；CLI `out/cli/agents/agent-conversations.js` |
| `bots.roster` / `bots.chats` / `bots.chats.open` / `bots.update` | `out/main/chunks/packed-backend-QcTp3dAF.js`（schema `VDn/RDn/BDn/CDn`）；CLI `out/cli/bots/bot.js`、`bot-set.js` |
| `agentSession.send` schema 与指纹字段 | `out/main/chunks/node-workers-zod-desktop-*.js`（`A4`、`bp/yp/xp/Cp`、`hp/gp`、`vp`） |
| `agentSession.setOption` handler / 校验 / 实现 | `out/main/chunks/packed-backend-lazy-agent-session-*.js`（handler、`nn`、`en`）；`packed-backend-lazy-agents-*.js`（`dw`、`pT`、`Hk`、`Bk`） |
| `agentSession.options` handler | `packed-backend-lazy-agent-session-*.js`（`name:"agentSession.options"`） |
| `agentSession.history` / `item` / `conversationCommand` / `cancel` / `queuedMessageDelete` schema | `node-workers-zod-desktop-*.js`（`r3`、`l3`、`Z4`、`N4`、`P4`）与 `out/shared/agent-session/conversation-context/agent-session-conversation-command.js` |
| `bots.update setupEdit` 传播到既有 chat | `packed-backend-lazy-bots-*.js`（`SR`）；`packed-backend-lazy-agents-*.js`（`Hk/Bk/Vk`） |
| RuntimeClient | `resources/app.asar.unpacked/out/cli/runtime/client.js`（`call`） |
| 本机实测只读 RPC 返回摘要 | 见 §5.1–§5.5 |

### 11.3 脱敏状态 schema 示例

```jsonc
// accounts/<accountId>.json（仅 worker 读写，权限 0600 / 私有 DACL）
{ "token": "<redacted>", "base_url": "https://ilinkai.weixin.qq.com", "user_id": "<redacted>", "saved_at": "2026-12-21T04:00:00Z" }

// accounts/<accountId>.sync.json
{ "get_updates_buf": "<opaque cursor>" }

// accounts/<accountId>.context-tokens.json
{ "<user-id>": "<context_token>" }

// 面板快照（无 token、无完整 id）
{ "login": { "state": "logged_in", "accountMasked": "…xxxx", "ownerMasked": "…xxxx" },
  "bots": [{ "id": "<bot-uuid>", "name": "管家", "agent": "claude", "hasHomeChat": true }],
  "selectedBot": { "id": "<bot-uuid>", "name": "管家", "agent": "claude" },
  "homeChat": { "chatIdShort": "1a2b3c4d", "title": "Home", "state": "ok" },
  "model": { "id": "ds/deepseek-v4-flash[1M]", "label": "…", "effort": "max", "models": [] },
  "activity": { "working": false, "queued": 0, "awaitingUser": false } }
```

> 注：上例中的 `1a2b3c4d` 是虚构的「短 id」展示格式；正式实现只显示前 8 位，且不写日志。

### 11.4 结论速查（给实施者的 10 条）

1. 路由到 Bot 的 **Home Chat**：`bots.roster {allComputers:true}` 过滤 `!server` → `bots.chats {botId, all:true}` 取 `home:true` → `agent.show` 取 `paneKey` 里的 nativeSid。
2. 发消息：`agentSession.send`，`delivery: "queue-if-active"`，`body: {kind:'message', role:'user', blocks:[{type:'text', text}]}`，envelope 带最新 `history.fence` 与 `sha256(canonicalJson({method, sessionId, fields:{body, delivery}}))`。
3. 读回复：每 ~1 s 轮询 `agentSession.history {direction:'tail', limit:60}`；用 `submissions[clientMessageId===operationId].providerItemId` → turn（`body.userItemId`）→ `turnScope.turnItemId===turn.itemId` 的 assistant 文本；`state==='completed' && outcome==='success'` 即结束；`shortened` 用 `agentSession.item` 补全文。
4. 切模型：首选 `agentSession.setOption {key:'model', value:<options.models[].id>}`（+ `effort`）；不要默认用 `orca bot set`（它会改 Bot 默认并传播到该 Bot 的所有 chat）。
5. `/new` 去掉；`/clear` 与 `/compact` 用 `agentSession.conversationCommand`，并提示它们作用于桌面共享的 Home Chat；`/compact` 带说明需 `compactInstructions === true`。
6. `/stop` 只取消本桥 operation 关联的 turn；桌面发起的 turn 不动。
7. worker 直接 `createRequire` 加载 `app.asar.unpacked/out/cli/runtime/client.js` 调 `RuntimeClient.call`（实测可用，进程内几毫秒）；保留 spawn `Orca.exe -e` 与 `orca` CLI 回退。
8. worker 因 `statusBarItems` 而 `keepWarm` 常驻；`deactivate()` 只有约 2 s，必须中止长轮询并同步落盘；`plugin.request` 上限 120 s（二维码等待 / compact 走后台 + 推送）。
9. 状态放 `%LOCALAPPDATA%\orca-wechat-bridge\`（私有权限），凭据在 `accounts/<id>.json`；`state.json` 存选中 Bot / Home Chat / 登录态 / 游标；token 不进面板与日志。
10. 割接前必须先停旧计划任务（同一 token 不能两个长轮询）；先用扫码（B），可选导入旧登录态（A）；写操作冒烟（send / setOption / conversationCommand / cancel）是 v1 第一步。
