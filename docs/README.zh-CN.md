# orca-wechat-bridge

[English](../README.md) | **简体中文**

**Orca 原生微信（WeChat / Weixin）连接器**，支持 Orca 1.4.316 及以上版本。插件自带的 trusted worker 内置 iLink 客户端、扫码登录、长轮询、媒体传输与面板——**不需要 Python、不需要计划任务、不需要外部 `orca-im-bridge` 守护进程**；Orca 开着，桥就在跑。

连接器以 **Orca Bot 及其未关闭的聊天** 为单位：你个人微信发来的消息会进入你所选**已有 Bot 下的任意未关闭聊天**（主聊天、小黑、小go 等），桌面与微信共享同一个聊天和上下文。模型或 Agent 请直接在 Orca 聊天界面 / Bot 设置里切换——微信会自动跟随（每轮发送、镜像与命令读取前都会重新解析当前 native 会话；换 Agent / 换模型或旧会话失效后照常工作，无需重启插件）。连接器**绝不新建 Bot 或新会话**。旧的「换新会话」操作已移除（在微信里发 `/new` / `/reset` 只会收到不新建会话的说明，并提示改用 `/clear`、`/chat` 或 `/bot`）。

![微信连接器面板（简体中文，演示数据，非真实账号或聊天）](screenshot.png)

> 截图为演示数据（用 `orca plugin shot` 生成），不是真实账号、聊天、令牌或日志。

## 功能

- **首次使用引导** — 未登录时登录卡片分三行说明：点「登录微信」用手机微信扫码并在手机上确认 → 在下方选择一个已有的 Orca Bot 及其聊天 → 之后发给这个微信的消息会进入该聊天（默认主聊天）。
- **扫码登录** — 面板内展示微信登录二维码，支持自动刷新计数、在系统查看器中打开二维码（把标准 `login-qr.png` 写到数据目录后调系统查看器）、登录链接（标注「请勿转发」）、取消与重新生成。二维码内容只在登录期间存在于内存与登录快照中，绝不会写入 `state.json`。
- **可选的旧版登录态导入** — 在未登录或登录过期、且检测到可读的旧版 `orca-im-bridge` 登录态时，登录卡片会多出一个按钮 **「从旧版 orca-im-bridge 导入登录态（免扫码）」**。它只读地把旧登录复制到新数据目录（见[从 orca-im-bridge 迁移](#从-orca-im-bridge-迁移)），旧数据保持原样不动。
- **Orca Bots 侧栏风格精简面板（v1.4.2）** — 复刻 Orca 原生 Bots 侧栏：顶栏（标题 + 带状态圆点的连接状态胶囊 `已连接` / `连接中断` + 高对比分段式 `中文 | EN` 切换 + 刷新）→ 发丝边框圆角卡片内的 **绑定的聊天** 可折叠树形列表（Bot 父行支持点击展开/收起 `▾` / `▸`，当前绑定 Bot 默认展开、刷新保持折叠状态、切到其他 Bot 时自动展开；含圆角首字头像块、名称、agent、相对时间；缩进子行一键直达，`⌂` 主聊天、`◦` 分支聊天、相对时间、当前选中圆角高亮 `bg-accent` 与 `›` 指示；绝不新建 Bot 或会话）→ 常驻展示的 **「同步桌面聊天到微信」** 开关卡片（附清晰 `● 已开启` / `○ 已关闭` 状态提示）→ 弱化层级的 ghost **「退出登录」**（两步确认）。不再展示「操作完成」等常规成功提示条，只在真实错误/警告（以及旧版导入单轮询安全提醒）时展示 Callout。已绑定的非主聊天被关闭或不可用时，在该 Bot 下显示警告色失效行与内联提示，并提供一键 **「切回主聊天」**（不静默回退）。不显示账号 / 主人 / 登录时间、模型/推理强度/应用与活动状态。
- **桌面同步开关** — **「同步桌面聊天到微信」**开关（默认开启）直接常驻在树形列表下方，无需展开折叠。上下文操作改在微信里用命令完成：发送 `/compact [说明]` 或 `/clear`（见[微信命令表](#微信命令表)）；面板不提供压缩说明输入框、`/compact` 或 `/clear` 按钮。
- **无直接发消息框** — 面板不再提供「给微信发消息」文本框；Home Chat 的回复、桌面镜像与 `[WX_FILE:]` 附件会自动发回微信。模型 / 推理强度与上下文操作（`/compact`、`/clear`）可在微信里用 `/model` / `/effort` / `/compact` / `/clear` 调整，或直接在 Orca 聊天界面改。
- **断线与异常提示** — 连接中断时 Badge 变为 `连接中断`，并显示失败次数、下次重试时间与原始错误；登录过期提供重新登录入口；Orca 不可达显示「无法连接 Orca（请确认 Orca 正在运行）」；Bot 被删或 Home Chat 缺失/已关闭给出明确指引。
- **中英双语** — 默认跟随 Orca 界面语言（`language = auto`），也可在设置或面板右上角 `中文` / `EN` 切换里固定为 `zh-CN` / `en`。来自宿主、Orca 或 iLink 的原始错误原样展示；面板自身文案全部有中英两套。
- **状态栏项** — `wechat-status` 显示 `微信在线` / `微信未登录` / `微信登录中` / `微信登录过期` / `微信重连中`（英文界面为 `WeChat online` / `WeChat not signed in` / `WeChat signing in` / `WeChat sign-in expired` / `WeChat reconnecting`），所有状态都使用宿主的默认中性色；tooltip（`微信 · 在线` / `WeChat · Online` 加上 Bot 与模型详情）不含令牌、完整主人或账号 id。
- **微信命令** — 在微信里可直接使用 `/bot`、`/chat`（`/chats`）、`/model`、`/effort`、`/status`、`/stop`、`/compact`、`/clear`、`/history`、`/sync`、`/help`；在微信发送 `/help` 可查看逐条说明（另见[微信命令表](#微信命令表)）。
- **文件与媒体** — 回复里可用 `[WX_FILE:<绝对路径>]` 附带本地文件或图片；微信发来的图片、文件、视频、语音会下载解密到数据目录，并把本地路径附在 Home Chat 消息末尾（见[文件、媒体与附件](#文件媒体与附件)）。
- **默认保护隐私** — 凭据只保存在私有数据目录；快照、状态栏 tooltip、日志与面板只看到脱敏 id（`demo…@im.bot`、`…1234@im.wechat`）。

## 环境要求

- **Orca `>= 1.4.316`**（开发与实测版本）。
- 无额外运行时、无构建步骤：Orca 直接加载 `.ts` / `.tsx`，worker 使用 Orca 内置 Node 运行。
- 主要在 Windows 上验证；macOS（`open`）与 Linux（`xdg-open`）的系统查看器命令及 `~/.orca-wechat-bridge` 回退路径已实现但未在对应系统实测。

## 安装与打开

从 GitHub 安装（仓库 owner 为 `zrishen`，publisher 为 `zrishen`）：

```sh
orca plugin install zrishen/orca-wechat-bridge
# 需要授权时会打印指纹；用同一命令加 --approve <指纹> 再执行
orca plugin open zrishen.wechat-panel --panel wechat-panel
```

从本地目录安装（publisher 为 `local`）：

```sh
orca plugin install .
orca plugin open local.wechat-panel --panel wechat-panel
```

插件是 `trusted-worker`，首次安装或启用时会要求授权（见[权限与隐私](#权限与隐私)）。从旧版本升级后，请重新加载/启用插件，让 Orca 用新代码重启 worker。

## 首次使用

1. 在 Orca 侧栏打开 **微信连接器（WeChat Bridge）** 面板（或点击 `wechat-status` 状态栏项）。
2. 在登录卡片点 **「登录微信」**，用手机微信扫描二维码并确认登录。面板里的二维码不好扫时，可点 **「在系统查看器中打开二维码」**（标准 PNG）或复制登录链接。
   - 如果是从 `orca-im-bridge` 迁移，请先停掉旧版计划任务，再用 **「从旧版 orca-im-bridge 导入登录态（免扫码）」** 代替扫码（见[从 orca-im-bridge 迁移](#从-orca-im-bridge-迁移)）。
3. 登录后在 **「绑定的 Bot」** 卡片选择一个**已有的** Orca Bot。卡片会解析该 Bot 的 Home Chat（`Home`）；它不会新建 Bot 或会话。若该 Bot 还没有 Home Chat，请先在 Orca 里打开它的 Home Chat。
4. 用你的微信给刚绑定的微信账号发一条消息。连接器会以 `[微信·主人]` 前缀把它送进所选 Bot 的 Home Chat，并把助手回复发回微信；桌面与微信看到的是同一个 Home Chat。
5. 随时可在 Orca 聊天界面 / Bot 设置里切换模型或 Agent——微信无需重启即可跟随（每轮发送 / 命令 / 镜像读取前重新 `agent.show` 解析 nativeSid；旧会话失效时重新解析并重试一次）。微信里仍可用 `/model` / `/effort`；上下文操作用微信里的 `/compact [说明]` / `/clear`。桌面聊天同步开关常驻在聊天树下方。

面板打开时不会自动请求二维码；只要本地存有有效登录态，worker 激活后就会自动开始轮询。

## 设置

在 Orca 的 **Settings → Plugins → WeChat Bridge Panel** 中可改：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `language` | `auto` | 界面语言：`auto` 跟随 Orca 界面语言，`zh-CN` 简体中文，`en` English。面板右上角 `中文` / `EN` 切换写入的就是这个设置。 |
| `dataDir` | 空（= `%LOCALAPPDATA%\orca-wechat-bridge`） | 新版 Orca 原生桥的数据目录（含 `state.json`、`accounts/`、`cache/`、`login-qr.png`）。留空用默认目录（非 Windows 为 `~/.orca-wechat-bridge`）。修改后 worker 会停掉旧桥并在新目录重建、启动。 |

**语言是怎么定的**：显式设置的 `zh-CN` / `en` 永远优先。`auto` 时，面板通过插件 API 读取 Orca 界面语言（`env.locale`，BCP-47 标签如 `zh-CN`、`en-US`），以 `zh` 开头的一律当简体中文，其余当英文；宿主没给 locale 时退回 `navigator.language`。解析结果会随 `wechat.refresh` 告诉 worker，让状态栏在 `auto` 下也跟随。这两个设置都不需要额外能力声明。

## 微信命令表

在微信里以已绑定主人的私聊方式发送：

| 命令 | 作用 |
| --- | --- |
| `/help`（或 `/start`） | 显示命令列表，每条命令一行说明它做什么。 |
| `/bot`（或 `/b`） | 查看本机已有 Orca Bot 列表（序号、名称、agent、当前聊天、开放聊天数、是否暂停）。 |
| `/bot <序号\|名称> [首句]` | 切换绑定到该 Bot 的主聊天（原地切换，不新建 Bot 或会话）；可带首句立即发送。微信任务运行中会被拒绝。 |
| `/chat`（或 `/chats`） | 列出当前绑定 Bot 下所有未关闭的聊天，标注序号、`[主聊天]`、`[当前]`。 |
| `/chat <序号\|名称\|home> [首句]` | 切换到指定未关闭聊天（支持序号、`home`/`主聊天`、精确 id、不区分大小写标题匹配；重名报错提示用序号；已关闭/缺失不会自动切回主聊天）；可带首句立即发送。 |
| `/model`（或 `/models`、`/m`） | 查看当前聊天可用模型列表（与 Orca 聊天界面一致）。 |
| `/model <序号\|id> [effort]` | 通过 `agentSession.setOption` 原地切换当前聊天模型（可同时调整推理强度），桌面同步生效；缺失字段 / 空 effort 列表会给出可读提示。 |
| `/effort <low\|medium\|high\|xhigh\|max>` | 调整当前聊天的推理强度；当前模型实际支持哪些级别以 `/model` 显示为准。 |
| `/status` | 查看连接、当前 Bot / 聊天（如 `管家 / 小黑` 或 `管家 / 主聊天`）、模型和运行状态（登录与聊天信息脱敏显示，不含秘密）。 |
| `/compact [说明]` | 压缩当前聊天的上下文（可选说明要保留的重点）；只有当前 Agent 支持时才传递说明，桥侧最长约 195 s 等待结果。 |
| `/clear` | 清空当前聊天的上下文（与桌面共享，请谨慎）；当前聊天忙碌时拒绝。 |
| `/stop` | 停止当前这轮回复并清空待发队列；只停微信发起的任务，不会取消桌面发起的轮次或桌面排队消息。 |
| `/history [N]`（或 `/hist`） | 查看当前聊天最近 `N` 条文字对话（默认 `10`，范围 `1`–`30`；超出范围会收到用法提示）。只读，当前聊天处于 `working` 时仍可读取已完成的消息。只显示 user / assistant 文本消息（跳过思考、工具调用/结果和 turn 标记）；去掉 `[微信·主人]` 前缀与桥附加的说明行，你发的显示为 `【你】`，Bot 回复显示为 `【<Bot>】`；单条超过 800 字会截断并标记 `…（已截断）`。按时间顺序合并后沿用现有的 2000 字分片发送。 |
| `/sync` | 查看当前聊天同步到微信的开关状态。 |
| `/sync on` / `/sync off` | 打开或关闭**桌面 → 微信镜像同步**（默认开启）。按 `(botId, chatId)` 隔离；切换聊天或重新开启时会把当前最新位置设为基线，不会回放旧消息。 |
| `/new` / `/reset` | **已取消。** 连接器不新建会话；请用 `/clear` 清空、`/chat` 切换聊天或 `/bot` 切换 Bot。 |

其它文本会以 `[微信·主人] <文本>` 形式送进所选 Bot 的 Home Chat，并附一行提示：Bot 可在回复里写 `[WX_FILE:<绝对路径>]` 来发送本地附件。只接受已绑定主人的私聊；群聊和其它发送者会被忽略。

## 文件、媒体与附件

- **出站（`[WX_FILE:<绝对路径>]`）**：助手回复里含 `[WX_FILE:...]` 标签时，会先按顺序逐个发送标签指向的本地文件/图片/视频（同一回复内重复路径去重），再发送剩余文本。路径必须是绝对路径、普通文件且 ≤ 100 MiB，并通过附件安全校验：无控制字符、无 `..`/空段、不在敏感目录/文件名黑名单（`.ssh`、`.aws`、各类凭据存储、本桥数据目录、默认数据目录、旧版 `orca-im-bridge` 目录等）、路径各级无符号链接/junction/重解析点，并校属主（Windows 比较文件所有者 SID 与当前用户，POSIX 比较 uid）。失败会在回复里附「⚠️ 附件发送失败：<文件名>（<简短原因>）」，不泄露敏感路径细节。`NO_REPLY` 加附件时只发附件不发文本。
- **入站媒体**：主人发来的图片、文件、视频、语音会下载（加密内容做 AES-128-ECB 解密），保存到 `cache/<YYYY-MM-DD>/<uuid>-<清洗文件名>`，并把绝对路径按 `- 图片 (image/jpeg): \`<路径>\`` 形式追加在 Home Chat 消息末尾的「【随消息发来的微信媒体】」列表里。语音仍读取 `voice_item.text`（`[微信语音转文字]: ...`）。入站安全上限：每批最多 10 个媒体、单文件 101 MiB、总大小 200 MiB；超限或失败会回一条简短提示，其余文本照常投递。引用消息（`ref_msg`）以内联上下文转发，带「[微信引用，仅作上下文]」头部。
- 连接器**绝不复制**旧桥的 `poll.lock`、日志或二维码图片；附件路径若解析到本桥数据目录、默认数据目录或旧桥目录会被拒绝。

## 桌面 → 微信镜像同步

镜像同步**默认开启**：已登录、已选 Bot 且开启同步时，后台 watcher 会轮询 Home Chat 日志（空闲约 2.5 秒一次，桌面 `working` 时约 1 秒一次；每次本机 Orca RPC 仅几毫秒），把桌面/其它来源**新完成**的轮次转发到微信。

- **发送内容：** 只镜像最终文本。桌面用户输入非空时发一条 `【你】<文本>`；助手文本按正文发送（沿用现有回复管道：`NO_REPLY` 不发，`[WX_FILE:<绝对路径>]` 附件先发再发文字，长回复按 2000 字分片）。思考、工具调用/结果、turn 标记与报错提示都不会镜像；失败/取消的轮次跳过。
- **顺序与等待：** 按顺序逐轮串行发送，与现有微信回复共用发送锁，避免交错。Home Chat 处于 `working` 时先不动作，等该轮完成后再发。
- **不重复微信轮次：** 由微信消息发起的轮次会记录到 `wechatTurnItemIds` 并被镜像跳过，仍只由现有回复路径发送。
- **不回放旧历史：** 每次插件启动/重启、首次开启、切换 Bot 或聊天（`/bot`、`/chat` 或面板）、`/clear` 以及重新 `/sync on` 都会把当前最新位置记为基线；更早的轮次不会回放，旧内容请用 `/history` 查看。镜像作用域按 `(botId, chatId, nativeSid)` 隔离。
- **失败处理与持久化：** 每个已镜像轮次 id 会记录（上限 200），只有发送成功后才推进游标并写入 `state.json`；发送失败不推进游标，watcher 退避后重试，既不漏发也不静默丢失。
- **关闭：** `/sync off` 或面板上的 **「同步桌面聊天到微信」** 开关会暂停 watcher；`/sync` 查看当前状态；重新开启时以当前最新位置为基线（不回放）。

## 多 Agent 兼容

连接器面向 Orca 共享的 `agentSession.*` 契约，已对 **Claude** 与 **Antigravity** 两种 Bot 的 Home Chat 做兼容验证（后者仅只读探测；仓库不保存真实聊天内容或 id，测试 fixture 全为脱敏假数据）。

- **相同之处：** `agent.show` 仍返回 `structured-agent-session-<nativeSid>:<uuid>` 形式的 paneKey；turn 仍通过 `turn.userItemId` 关联 user 消息；assistant / reasoning / tool-call 仍带指向 turn item 的 `turnScope`；消息仍是 `role: "user" | "assistant" | "reasoning"` 与 `text` 块。
- **Antigravity 实测差异：** history 里会出现带连字符的 `tool-call`，以及 `diff`、`status` 等 item；消息可含非文本 `image-ref` 块；思考是 `body.kind === "message"` 且 `role: "reasoning"`；部分模型 `efforts` 为空数组；`compactInstructions` 存在且为 `false`；快照没有 `acceptsImages` / `steering`。
- **桥的兜底：** 只读取 `body.kind === 'turn'` 与 `body.kind === 'message'` 且 role 为 `user` / `assistant` 的消息，并且只拼接 `text` 块；选项字段均按可选处理（空模型列表、0 个 effort、不支持 `/clear` `/compact`、`optionRejected` 都转成可读回复）。若某 Agent 的日志缺失 `submissions` 或 `turnScope`，轮次关联会退回到「本轮发送文本 + 基线之后最新 turn.userItemId」，助手文本提取会退回到当前 turn 与下一个 turn 的 sequence 区间。每次微信轮次、镜像读取与命令读取前都会重新 `agent.show` 解析 nativeSid；`agentSession.*` 返回 session-not-found / invalid / closed 时重新解析并重试一次。

## 权限与隐私

`orca plugin inspect . --json`（版本 1.4.2）：

- **执行级别**：`trusted-worker` — 在 Orca 宿主机上的独立 Node.js 进程中运行插件自己的代码，拥有当前用户账户在这台机器上的访问权限。
- **能力（capabilities）**：`settings:own` — 读取并修改插件自己的设置。
- **贡献（contributions）**：
  - `panels`: WeChat Bridge（`id: wechat-panel`，`ui: components`）
  - `statusBarItems`: WeChat Bridge（`id: wechat-status`）
- 声明的设置：`language`、`dataDir`。
- 不需要 `storage:own`、`agent:read`、`terminal:send` 等其它能力。trusted worker 直接调用本机 Orca runtime RPC（Bot、聊天、`agentSession.*`）和 iLink 服务；面板只与自己的 worker 通信。

### 数据目录

默认 `%LOCALAPPDATA%\orca-wechat-bridge`（非 Windows 为 `~/.orca-wechat-bridge`；可用 `dataDir` 覆盖）：

```
state.json                         非秘密状态：loginState、展示用脱敏输入、所选 Bot、Home Chat 缓存
accounts/<accountId>.json          { token, base_url, user_id, saved_at } — 秘密凭据
accounts/<accountId>.sync.json     { get_updates_buf } — 长轮询游标
accounts/<accountId>.context-tokens.json  { "<user_id>": "<context_token>" }
cache/<YYYY-MM-DD>/<uuid>-<name>   入站媒体缓存
login-qr.png                       仅在点「在系统查看器中打开二维码」时写入；二维码失效/清除后删除
```

- 数据目录是私有的：Windows 通过 `icacls` 设置仅当前用户可访问的 DACL；其它平台使用 `0700` / `0600`。JSON 文件原子写入（临时文件 + rename），账号凭据文件权限 `0600`。
- **秘密不会进入面板、状态栏、日志或快照**：bot token 只存在 `accounts/<accountId>.json` 和 worker 内存里；主人 id 只显示 `…末4位`，账号 id 只显示 `前缀…@域名`，状态栏 tooltip 与日志里只出现前 8 位短 chat id（面板快照内携带完整 chat id 仅用于聊天选择器向 `wechat.selectBot` 传 `{ botId, chatId }`）。扫码登录的二维码内容只在登录期间存在于内存/登录快照中。旧版导入器也不会把 token、主人或账号 id 写进错误信息或快照。
- `login-qr.png` 是短时效登录凭据的图片形式：只在你明确点击时写入（`0600`），并在二维码清除、取消登录、退出登录、切换数据目录与停机时尽力删除；请勿转发。
- worker 只记录带脱敏 id 的简短状态日志；面板没有日志查看器。

## 从 orca-im-bridge 迁移

### 为什么要换

`orca-im-bridge` 是 Python 守护进程（Windows 上通常安装为计划任务 `com.orca.bot.im-bridge.weixin`），按「模型 = 会话」组织对话；而 Orca 以 Bot 为单位管理模型与 Home Chat。Orca 原生连接器把微信消息直接路由到 **Orca Bot 的 Home Chat**，让桌面与微信的 Bot、模型和上下文保持一致，同时把桥收进 Orca 插件 worker，不再需要独立守护进程、计划任务和 Python 环境。

> **同一登录态只能有一个长轮询者**：同一个微信登录态（同一个 iLink token）**只能有一个长轮询**。旧版计划任务没停就启用新桥会争抢 updates，导致**消息丢失**。

### 割接步骤（旧桥 → 新桥）

1. **准备** — 安装/升级插件（1.3.1），记下如何恢复旧任务。观察期结束前保留旧数据目录与旧计划任务，先不要删除任何东西。
2. **停止旧桥任务**（先不要删除）：
   ```powershell
   schtasks /End /TN "com.orca.bot.im-bridge.weixin"
   schtasks /Query /TN "com.orca.bot.im-bridge.weixin" /FO LIST
   ```
   确认任务不再是 `Running`（也可以先禁用：`schtasks /Change /TN "com.orca.bot.im-bridge.weixin" /DISABLE`），并确认没有残留的 `pythonw.exe ... orca_im_bridge` 进程。
3. **打开新面板** — 启用插件并打开 **微信连接器**。
4. **登录**：
   - **方式 A — 导入旧登录态（免扫码）**：如果面板发现可读的旧版登录，登录卡片会显示 **「从旧版 orca-im-bridge 导入登录态（免扫码）」**。它只读地读取旧目录 `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`（自定义目录或测试可用环境变量 `ORCA_IM_BRIDGE_LEGACY_DIR` 覆盖）：
     - `config.json`（`account_id`、`owner_user_id`、`allow_from`、`base_url`）；
     - `state/weixin/accounts/<account_id>.json`（`token`、`base_url`、`user_id`、`saved_at`）；
     - `<account_id>.sync.json`（`get_updates_buf`）与 `<account_id>.context-tokens.json`。

     导入器会校验字段形状与 base URL（https 的 iLink 主机；必须是协议默认主机或旧 config 的 https base），然后把账号、游标和上下文令牌复制到新数据目录，并把 `state.json` 设为已登录。它**不会**复制 `poll.lock`、日志或二维码图片，也绝不修改旧目录。如果旧桥的 `state/bridge.endpoint.json` 存在，面板会显示更强的警告；导入结果也一定会提醒：请确认旧版计划任务 `com.orca.bot.im-bridge.weixin` 已停止/禁用，同一微信登录态不能同时被旧桥和新桥轮询，否则消息会丢失。离线无法验证旧 token 是否过期：若已过期，第一次轮询会立刻标记为「登录已过期」，重新扫码即可。
   - **方式 B — 重新扫码（默认/兜底）**：点 「登录微信」，扫描二维码（或点「在系统查看器中打开二维码」/复制登录链接）并在手机上确认。这会拿到新 token，不碰旧凭据。导入失败或旧 token 过期时用它。
5. **选择 Bot** — 在 **「绑定的 Bot」** 选择要使用的已有本机 Bot（例如原来的默认 Bot），确认 Home Chat 是 `Home`。连接器不会新建 Bot 或新会话。
6. **真机验收**：
   - 微信发 `/help`、`/status`（由桥直接回复，不进 Home Chat）；
   - 发普通文本（如「你好」）→ 桌面 Home Chat 出现该消息，微信收到同一轮的回复；
   - 桌面在 Home Chat 跑长任务时微信发消息 → 收到「已排队」提示，前一轮结束后收到回复；
   - `/model` 列出模型 → `/model <序号>` 切换 → 桌面 Home Chat 模型同步改变；
   - 让 Bot 用 `[WX_FILE:...]` 附带文件，并给 Bot 发图片/文件，验证双向传输；
   - `/compact`、`/clear`（注意它们作用于共享的桌面上下文）；
   - 重启 Orca / 插件后自动恢复轮询且游标不丢消息；
   - 断网恢复后的重连、长时间不聊后发送触发的 stale session 提示。
7. **观察期**（建议若干天）：旧任务保持停止或已禁用，旧数据保留，用于回滚。
8. **确认无误后清理**：
   ```powershell
   schtasks /Delete /TN "com.orca.bot.im-bridge.weixin" /F
   ```
   确认没有残留 `pythonw.exe ... orca_im_bridge` 进程；然后卸载旧桥：删除 `%LOCALAPPDATA%\orca-im-bridge-source`（含 `.venv`）与 `%LOCALAPPDATA%\orca-im-bridge`（旧登录态；如担心还需回滚请先备份），并移除曾安装的旧 skill / 指令文件。

> 导入按钮只在「未登录 / 已过期」且旧数据可读有效时显示。它只读取上述四类文件，并对 `state/bridge.endpoint.json` 是否存在做只读探测。

### 回滚

如果在观察期内新桥遇到阻塞问题：

1. 在面板点「退出登录」（两步确认）或禁用/卸载新插件，让它停止轮询并释放会话。
2. 恢复并启动旧任务：
   ```powershell
   schtasks /Change /TN "com.orca.bot.im-bridge.weixin" /ENABLE
   schtasks /Run /TN "com.orca.bot.im-bridge.weixin"
   ```
3. 如果你在新桥里重新扫过码（方式 B），旧 token 可能已失效，需要按旧手册重新执行旧桥的登录命令；如果只用了方式 A 导入，旧数据未被修改，旧任务可直接继续使用（但新桥在旧任务停止期间消费掉的消息不会重放）。

## 开发与测试

无构建步骤：Orca 直接加载 `.ts` / `.tsx`；`.orca/` 下的类型由 `orca plugin types .`（或 `dev watch`）生成，不入库。

```sh
orca plugin validate .          # 校验 orca-plugin.json（版本 1.4.2，engines.orca >= 1.4.316）
orca plugin test .              # 在 Node 里跑 src/**/*.test.ts(x)；所有外部服务均为假实现
orca plugin check .             # 渲染 src/panel.check.ts 的全部场景；应为 0 issue / 0 warning
orca plugin inspect . --json    # 查看贡献与权限清单
orca plugin shot . --scenario online-idle --theme dark --width 504 --height 1000 --out docs/screenshot.png
npm install && npx tsc -p .     # 可选类型检查（需要 node_modules 里的 @types/node 与 typescript）
```

- **测试绝不访问真实微信 / iLink、真实 Orca runtime 或真实旧桥数据目录。** `src/bridge/test-utils.ts` 的本地回环假 HTTP 服务冒充 iLink，内存假 RPC 冒充 Orca；旧版导入测试在系统临时目录里构造演示假数据的临时目录。worker 的真实 coordinator 冒烟测试传入一个不存在的 `legacyDir`，连本机旧桥目录都不会探测。
- `src/panel.check.ts` 渲染 9 个场景：`logged-out`、`logged-out-legacy`（旧版导入入口）、`qr-wait`、`online-idle`、`mirror-off`、`home-chat-closed`、`bound-chat-closed`、`expired`（英文）、`runtime-unreachable`。
- 1.4.2 测试规模：**12 个测试文件、193 个测试**（`orca plugin test .`），涵盖多聊天过滤与排序、`/chat` 解析与切换、重名/缺失/已关闭拒绝且不静默回退、v1.3.1 `state.json` 兼容、按 `(botId, chatId)` 隔离的镜像同步、可折叠 Bots 侧栏树与相对时间、同步开关明确状态提示、以及去掉常规成功提示条。

### 源码目录

```
src/
  worker.ts                 trusted worker：设置、桥生命周期、面板请求、快照推送、状态栏
  panel.tsx                 components 面板（顶栏 + 连接状态 Badge、登录、绑定聊天树、同步开关、退出登录）
  panel-qr.tsx              在等宽 Code 块里用半块字符渲染二维码
  panel.check.ts            `orca plugin check` 的渲染场景
  protocol.ts               面板 <-> worker v2 协议（快照、ActionResultV2、请求/事件声明）
  i18n.ts                   全部简体中文 / 英文文案与结果/状态栏辅助函数
  qr.ts                     无依赖 ISO/IEC 18004 QR 编码器 + 半块字符渲染
  qr-png.ts                 极简灰度 PNG 写入器（node:zlib + CRC32），用于系统查看器兜底
  bridge/
    coordinator.ts          登录生命周期、轮询、Bot/Home Chat 路由、命令、轮次、活动、旧版导入
    ilink.ts                iLink 协议客户端（扫码登录、getupdates、发送、文件、媒体、typing、错误）
    ilink-format.ts         文本提取 / Markdown 规范化
    media.ts                AES-128-ECB、CDN 校验、上传/下载、媒体 item 构造
    attachments.ts          附件路径安全校验（黑名单、符号链接、属主、大小）
    orca-runtime.ts         Orca RuntimeClient 封装（RPC + spawn 回退）与 RPC 辅助
    state.ts                私有目录原子 JSON 存储、脱敏、数据目录辅助
    legacy-import.ts        旧版 orca-im-bridge 登录数据的只读校验
docs/
  design-v2.md              完整 v2 设计文档与实施备注
  README.zh-CN.md           中文 README
  screenshot.png            演示截图
```

## 已知限制与注意事项

- **非官方 iLink 协议**：微信 iLink 的端点与常量来自逆向 / 公开资料，可能随微信更新变化；届时登录、轮询或媒体功能可能需要适配。本项目是第三方非官方插件，与腾讯 / 微信无关。
- **共享 Home Chat**：微信消息、`/compact`、`/clear` 都作用于桌面同一个 Home Chat。Bot 的回复可能引用桌面上下文；从微信清空或压缩也会影响桌面对话。模型/推理强度是原地修改该 Home Chat，未提供「设为 Bot 默认模型」。
- **同一微信登录态只能有一个长轮询**：使用新桥前务必停止/禁用 `com.orca.bot.im-bridge.weixin`（导入旧登录态前尤其如此）。连接器只会通过旧 `state/bridge.endpoint.json` 是否存在来显示警告，不会自动停止或修改计划任务。
- **旧版导入的 token 过期**：离线无法验证 token；过期时第一次轮询就会变为「登录已过期」，重新扫码即可。导入器对旧数据只读，但要求旧数据符合上述字段结构（`config.json`、账号凭据、同步游标、上下文令牌）。
- **面板内二维码可扫性**：Orca 代码块自带少量行距与字距，直接截屏面板里的半块二维码未必能被所有扫码器稳定识别；请优先用「在系统查看器中打开二维码」（标准 PNG）或复制登录链接作为可靠兜底。编码器本身已与参考实现比对，生成的 PNG 在测试中可正常解码。
- **`/new` 已移除**：`/new`、`/reset` 只会解释共享 Home Chat；需要清空上下文用 `/clear`，切换 Bot 用 `/bot`。连接器绝不新建 Bot 或会话。
- **上下文操作在微信里（v1.3.1）**：面板不再提供 `/compact` 或 `/clear` 控件；请在微信发送 `/compact [说明]` 或 `/clear`（面板只保留常驻的桌面聊天同步开关）。
- **模型 / Agent 切换**：面板不再提供模型或推理强度控件；请直接在 Orca 聊天界面 / Bot 设置里切换（微信会自动跟随），或在微信里用 `/model` / `/effort`（通过 `agentSession.setOption` 作用于当前 Home Chat）。面板不提供「设为 Bot 默认」（`bots.update setupEdit`）。
- **主要在 Windows + Orca 1.4.316 上验证**；macOS/Linux 的数据路径与系统查看器命令已实现但未实测。
- **没有日志界面**：面板保持紧凑、对小白友好；worker 的简短日志（含脱敏 id）走 `orca.log`。
- 媒体上限（每批 10 个、单文件 101 MiB、每批 200 MiB、出站 100 MiB）与附件路径黑名单在代码/测试中固定，不在面板里调整。

## 致谢与许可

- iLink 协议实现为原创 TypeScript，行为参考 **`orca-im-bridge`**（作者 less55093-collab，<https://github.com/less55093-collab/orca-im-bridge>，MIT License）及公开协议资料；不捆绑也不执行任何 Python 代码。
- `src/qr.ts` 的 QR 编码器是按 **ISO/IEC 18004** 标准原创实现的 TypeScript 版本；其标准 Reed-Solomon 分块表与 mask 罚分规则与 MIT 许可的 **`qrcode-generator`**（Kazuhiko Arase）及 **`node-qrcode`**（Soldair）实现一致，未内嵌第三方代码。PNG 兜底仅使用 Node 的 `node:zlib` 与原创 CRC32。
- Orca 为独立产品；微信 / Weixin 是腾讯的商标。本插件是第三方非官方连接器。
- **第三方声明（MIT License）**：`orca-im-bridge` © less55093-collab（<https://github.com/less55093-collab/orca-im-bridge>）；`qrcode-generator` © Kazuhiko Arase（<https://github.com/kazuhikoarase/qrcode-generator>）；`node-qrcode` © 其作者与贡献者（<https://github.com/soldair/node-qrcode>）。以上项目仅作为协议 / 标准参考与验证基准，本仓库未内嵌其源代码。
- **内置吉祥物头像（MIT License）**：`assets/mascots/*.webp`（20 张 512×512 主图）来自 [stablyai/orca](https://github.com/stablyai/orca)（`src/shared/bot-mascots/`），© 2026 Lovecast Inc.，完整 MIT 许可文本见 [`assets/mascots/LICENSE`](../assets/mascots/LICENSE)。
- [MIT License](../LICENSE) © 2026 zrishen
