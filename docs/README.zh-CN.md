# 微信连接器（非官方第三方）

[English](../README.md) | **简体中文**

**非官方第三方插件**——与 Orca 及腾讯均无关联，也未经其认可或背书。

在手机微信里直接和你已有的 Orca Bot 聊天。扫一次二维码，选一个已经在 Orca 里打开的 Bot 聊天，消息就能双向流转：你在微信里发的内容会进入该聊天，Bot 的回复——以及桌面端这边的新消息——都会回到微信。

这是一个 **Orca 原生插件**：全部功能都在 Orca 里运行，**不需要 Python、不需要计划任务、也不需要额外的桥接程序**。Orca 开着，连接器就在运行。连接器只通过公开的 `orca` CLI（`orca bot` / `orca agent`）和公开的插件 Host API 与 Orca 交互，不使用 Orca 内部接口。

![微信连接器面板（简体中文，演示数据，非真实账号或聊天）](screenshot.png)

> 截图为演示数据（用 `orca plugin shot --scenario` 离线渲染）；不是真实账号、聊天、令牌或日志。离线截图中 Bot 头像显示为占位方块。

## 功能

- **扫码即用** — 在面板里用手机微信扫码登录。二维码会自动刷新，也可以在系统查看器里打开标准二维码图片，或复制登录链接。登录信息只保存在你自己的电脑上。
- **在微信里直连任意已打开的 Orca Bot 聊天** — 在可折叠的 Bot 列表里（带真实的 Orca Bot 头像）选择已有 Bot，以及它下面任意一个未关闭的聊天（主聊天或分支聊天）。在面板里点一下就能切换，也可以在微信里用 `/chat`、`/bot` 切换。连接器绝不会新建 Bot 或新聊天。
- **桌面和手机共用同一段对话** — 微信和桌面共享同一个聊天与上下文。在 Orca 聊天界面或 Bot 设置里照常切换模型、Agent；在微信里，`/model` 和 `/effort` 会通过 `orca bot set` 修改该 Bot 的**默认**模型/推理强度，只对后续新聊天和使用默认设置的聊天生效（不会改动单独设置过该聊天的选项）。
- **桌面 → 微信同步** — 默认开启。桌面聊天里新完成的回复会同步到微信，方便你在手机上看任务进展。旧历史不会回放（需要时用 `/history` 查看），微信自己发起的对话也不会重复发送。
- **双向收发文件、图片和语音** — 在微信里发图片、文件、视频或语音，保存到本机后会把路径交给 Bot；Bot 在回复里写 `[WX_FILE:<绝对路径>]` 就可以把本机文件或图片发给你；出于安全考虑，只接受出站目录 `outbox` 或你显式加入白名单的目录里的文件。
- **中英双语界面** — 支持简体中文和 English。默认跟随 Orca 界面语言，也可以在面板右上角点 `中文` / `EN` 直接切换。
- **安静、顺手的侧栏面板** — 风格贴近 Orca 原生 Bots 侧栏：打开时先用缓存快照秒开，再在后台刷新；显示连接状态（`已连接` / `未登录` / `登录过期` / `连接中断`）、绑定的聊天树、同步开关和两步确认的退出登录按钮。平时不弹「操作完成」，只在真正出错或需要提醒时显示提示。
- **状态栏一眼可见** — 已连接时状态栏显示 `微信`；异常时显示 `微信 · 未登录`、`微信 · 登录中`、`微信 · 已过期` 或 `微信 · 重连中`（英文界面为 `WeChat`、`WeChat · Not signed in`、`WeChat · Signing in`、`WeChat · Expired`、`WeChat · Reconnecting`）。鼠标悬停可看到当前 Bot、聊天（以及通过 `/model`、`/effort` 设置过的 Bot 默认模型）。
- **默认保护隐私** — 登录凭据在系统密钥环可用时保存在 Orca 的加密密钥存储（`secrets:own`）中，否则回退到本机私有目录里的文件。面板、状态栏和日志只显示脱敏后的 id，不会出现令牌。

## 环境要求

- **Orca 1.4.316 或更新版本**（Windows、macOS 或 Linux）。
- 不需要安装 Python、Node.js，没有构建步骤，也不用常驻后台服务——Orca 会直接加载并运行插件。
- 主要在 Windows 上验证；macOS 和 Linux 可以使用，但测试不如 Windows 充分。

## 安装

在 Orca 的插件中心安装（设置 → 插件，搜索 **微信** 或 **WeChat**），或者用 Orca 命令行从 GitHub 安装：

```sh
orca plugin install zrishen/orca-wechat-bridge
# 如果 Orca 要求授权，用同一条命令加上 --approve <指纹> 再执行
```

然后打开面板：

```sh
orca plugin open zrishen.wechat-panel --panel wechat-panel
```

也可以直接从 Orca 右侧栏打开 **微信连接器（非官方第三方）**。更新插件后，请重新加载或重新启用插件，让 Orca 用新版本启动。

## 首次使用

1. 在 Orca 右侧栏打开 **微信连接器（非官方第三方）** 面板。未登录时面板会用三步说明引导你。
2. 点 **「登录微信」**，用手机微信扫描二维码并在手机上确认。
   - 面板里的二维码不好扫时，点 **「在系统查看器中打开二维码」** 或复制登录链接（请勿转发）。
3. 在 **「绑定的聊天」** 列表里选择一个**已有的** Orca Bot 和聊天。连接器不会新建 Bot 或聊天；如果该 Bot 还没有主聊天，请先在 Orca 里打开它的主聊天。
4. 用你自己的微信给已绑定的微信账号发一条消息。消息会进入所选聊天，Bot 的回复会回到微信，桌面端看到的是同一段对话。
5. 想把桌面的回复也同步到手机？保持 **「同步桌面聊天到微信」** 开启，或在微信里发送 `/sync on`。

> **从旧版 `orca-im-bridge` 迁移？** 请先停止或禁用旧版的计划任务——同一个微信登录态只能有一个桥在运行，否则可能丢消息。然后扫码登录；如果登录卡片提供 **「从旧版 orca-im-bridge 导入登录态（免扫码）」**，也可以直接导入。详见[从 orca-im-bridge 迁移](#从-orca-im-bridge-迁移)。

## 微信命令

在微信里用已登录主人的私聊发送这些命令。连接器会自己回复，不会转给 Bot。

| 命令 | 作用 |
| --- | --- |
| `/help`（或 `/start`） | 显示命令列表。 |
| `/bot`（或 `/b`） | 查看本机 Orca Bot 列表、当前聊天和未关闭聊天数。 |
| `/bot <序号\|名称> [首句]` | 切换到该 Bot 的主聊天（可带首句立即发送）。 |
| `/chat`（或 `/chats`） | 列出当前 Bot 下所有未关闭的聊天。 |
| `/chat <序号\|名称\|home> [首句]` | 切换到指定未关闭聊天（可带首句立即发送）。 |
| `/model`（或 `/m`） | 查看当前 Bot 的 Agent 可用模型列表。 |
| `/model <序号\|id> [effort]` | 通过 `orca bot set` 设置 **Bot 默认**模型（可同时设置默认推理强度）。只修改 Bot 默认值，对后续新聊天及使用默认设置的聊天下一轮生效，不会改动单个聊天自己的设置。 |
| `/effort <low\|medium\|high\|xhigh\|max>` | 设置 **Bot 默认**推理强度；可用级别以 `/model` 显示的参考模型为准，作用范围同 `/model`。 |
| `/status` | 查看连接、当前 Bot / 聊天、通过 `/model` 或 `/effort` 设置的 Bot 默认模型，以及运行状态（id 已脱敏）。 |
| `/compact` | 压缩当前聊天的上下文。仅支持不带参数的 `/compact`；需要附带说明请在 Orca 桌面端当前聊天中操作。 |
| `/clear` | 已移除——公开 CLI 不支持清空远程会话，请在 Orca 桌面端当前聊天中清空上下文。 |
| `/stop` | 清空微信本地待发队列。正在运行的回合无法通过微信或公开 CLI 停止，请在 Orca 桌面端对应聊天中停止；本轮完成后结果仍会返回。 |
| `/history [N]` | 通过 `orca agent read` 查看当前聊天最近 `N` 条文字消息（默认 `10`，范围 `1`–`30`）。只读，聊天忙碌时也能用；过长的消息会截断，只检索 CLI 返回的最近 100 条记录。 |
| `/sync` | 查看当前聊天是否开启了桌面到微信的同步。 |
| `/sync on` / `/sync off` | 打开或关闭当前聊天的桌面到微信同步。 |
| `/new` / `/reset` | 已取消——连接器不会新建聊天。请在 Orca 桌面端清空上下文，或用 `/chat`、`/bot`。 |

其它文本会标记为来自微信，送进所选聊天，并附一句提示告诉 Bot 可以用 `[WX_FILE:<绝对路径>]` 发送出站目录或白名单目录中的本地附件。只接受已登录主人的私聊；群聊和其它发送者会被忽略。

## 文件、图片与附件

- **微信 → Orca：** 主人发来的图片、文件、视频和语音会保存到插件的本地缓存目录，并把路径附在消息里交给 Bot；语音消息会附上转写文字。引用消息会作为上下文一起传入。
- **Orca → 微信：** 回复里带 `[WX_FILE:<绝对路径>]` 时，连接器会先依次发送其中的本地文件、图片或视频，再发送剩余文字。路径必须是绝对路径，且是普通文件、不超过 100 MiB，并且位于允许的目录中：
  - `dataDir` 下专用的出站目录 `outbox`（Bot 提示中会显示，例如 `%LOCALAPPDATA%\orca-wechat-bridge\outbox`），或
  - 你在插件设置 `attachmentDirs` 中显式加入的目录（绝对路径，每行一个；Windows 也可用 `;` 分隔，POSIX 可用 `:` 分隔）。
  不在这些目录中的文件会被拒绝，并给出明确提示：把文件放进 `outbox`，或在 `attachmentDirs` 中把该目录加入白名单。连接器会用 `realpath` 规范化路径，拒绝 `..` 片段以及允许目录之下的符号链接/目录联接（允许目录上层的系统级符号链接如 macOS 的 `/var`、`/tmp`，以及本身是符号链接的允许目录会按规范路径解析），并同时在原始路径和规范路径上拒绝敏感文件名（如 `.ssh`、各类凭据存储）和本插件自己的数据目录，校验所有者、普通文件和大小以防 TOCTOU 逃逸；失败时只给出简短原因，不泄露隐私路径。
- **上限：** 每条消息最多 10 个入站媒体、单文件 101 MiB、单批 200 MiB。某个附件超限或失败时，其余文字仍会正常送达。

## 桌面同步到微信

**「同步桌面聊天到微信」** 默认开启。登录并选好聊天后，连接器会通过 `orca agent read` 关注该聊天（空闲时约 2.5 秒检查一次，桌面正在工作时约 1 秒一次），把桌面端新完成的对话转发到微信。

- **发送内容：** 只发最终文字。你在桌面的消息会以 `【你】<文本>` 显示，后面跟着 Bot 的回复。思考过程、工具调用、工具结果和报错提示不会发送，失败或取消的轮次会跳过。
- **顺序与等待：** 一轮一轮按顺序发送；聊天还在工作时不会抢先同步，等这一轮结束后再发。公开 CLI 返回的是条目而不是轮次/日志元数据，因此同步用最近条目指纹（最多最近 100 条）识别新轮次。
- **不重复：** 从微信发起的对话仍走原来的回复通道，同步时会跳过，不会发两遍。
- **不回放旧历史：** 插件启动或重启、切换 Bot 或聊天、重新打开同步时，都从最新消息开始。如果聊天历史被替换（例如在 Orca 桌面端清空或压缩上下文），同步会检测到不匹配并重置基准而不回放。更早的内容可以用 `/history` 查看。
- **不会悄悄丢失：** 只有发送成功后才会推进游标；发送失败会自动重试。
- **关闭方式：** 在微信里发 `/sync off`，或关闭面板上的 **「同步桌面聊天到微信」** 开关；`/sync` 可查看当前状态。

## 设置

打开 **设置 → 插件 → 微信连接器（非官方第三方）**：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `language` | `auto` | 界面语言：`auto` 跟随 Orca 界面语言，`zh-CN` 简体中文，`en` English。面板右上角的 `中文` / `EN` 切换写入的就是这个设置。 |
| `dataDir` | 空（Windows 为 `%LOCALAPPDATA%\orca-wechat-bridge`，其它系统为 `~/.orca-wechat-bridge`） | 保存登录数据、媒体缓存、出站目录 `outbox` 和状态的目录。修改后连接器会在新目录重新启动。 |
| `attachmentDirs` | 空（仅允许 outbox） | 额外允许通过 `[WX_FILE:<路径>]` 发送到微信的绝对目录白名单。每行一个目录（Windows 也可用 `;`、POSIX 可用 `:` 分隔）。相对路径和非法条目会被忽略；`dataDir\outbox` 里的文件始终允许。修改后连接器会重新启动。 |

## 隐私与权限

- 插件只申请 **自己的设置**（`settings:own`）和 **自己的密钥**（`secrets:own`）权限，不访问你的工作区、终端或其他插件的数据。
- 在系统密钥环可用时，微信令牌（账号令牌和各聊天的 context token）会通过 `orca.secrets` 保存在 Orca 的加密密钥存储中；私有数据目录（默认 `%LOCALAPPDATA%\orca-wechat-bridge`，仅当前用户可访问）里的 JSON 只保留账号 id、base URL、时间戳等元数据。加密密钥存储不可用时会记录一条警告并回退到私有目录中的令牌文件；加载时也会尽量把旧的明文令牌迁移进加密存储。
- 登录二维码只在登录期间存在于内存，不会写入 `state.json`；媒体缓存也保存在同一私有数据目录。
- 面板、状态栏和日志里的账号与主人 id 都经过脱敏（例如 `demo…@im.bot`、`…1234@im.wechat`），没有遥测上报。
- 只有你点 **「在系统查看器中打开二维码」** 时才会生成 `login-qr.png`，并在二维码失效或退出登录时删除。它存在期间请像密码一样保管。
- 和连接外部服务的其他 Orca 插件一样，插件以你的用户账户权限在本机运行。它只通过公开接口与 Orca 交互：用 `execFile` 调用公开的 `orca` CLI（`orca bot list|chats|chats open|set`、`orca agent show|read|send|wait|models`），以及公开的插件 Host API；不会导入 Orca 内部的 `RuntimeClient`、读取 `app.asar` 或调用私有 RPC。

## 从 orca-im-bridge 迁移

`orca-im-bridge` 是旧版的 Python 桥，Windows 上通常安装为计划任务 `com.orca.bot.im-bridge.weixin`。本插件用 Orca 原生方式替代它，直接复用 Orca 的 Bot 和聊天。

> **同一个微信登录态只能有一个桥。** 旧任务还开着时，不要让本插件登录同一个微信账号：两个桥会争抢消息，可能造成消息丢失。

1. 先停止旧任务（暂时不要删除）：
   ```powershell
   schtasks /End /TN "com.orca.bot.im-bridge.weixin"
   ```
   确认没有残留的 `pythonw.exe ... orca_im_bridge` 进程。
2. 安装并打开本插件，然后登录：
   - 如果面板发现了可读的旧登录，会显示 **「从旧版 orca-im-bridge 导入登录态（免扫码）」**。它只读地复制登录信息，不会复制日志、锁文件或二维码图片，也不会修改旧目录。
   - 否则点 **「登录微信」** 重新扫码。旧登录的令牌无法提前验证；如果已经过期，第一次检查时会提示过期，重新扫码即可。
3. 选择一个已有的 Orca Bot 和聊天，然后在微信里试试 `/help`、`/status`、普通消息、`/model`、图片或文件，以及桌面端的一轮回复。
4. 观察几天确认没问题后，再删除旧任务和旧目录：
   ```powershell
   schtasks /Delete /TN "com.orca.bot.im-bridge.weixin" /F
   ```
   旧数据位于 `%LOCALAPPDATA%\orca-im-bridge` 和 `%LOCALAPPDATA%\orca-im-bridge-source`。

**回滚：** 在面板里退出登录，或禁用/卸载本插件，然后重新启用并启动旧任务。如果你扫过新的二维码，旧登录令牌可能已经失效，需要按旧桥的方式重新登录。

## 注意事项

- **非官方第三方插件：** 本项目与 Orca 及腾讯均无关联，也未经其认可或背书。连接器依赖未公开的微信 ClawBot / iLink 机器人通道，微信随时可能调整；届时登录、收发消息或媒体功能可能需要更新。
- **公开 API 限制：** 因为只使用公开接口，部分桌面端操作无法在微信里完成：`/clear` 已移除（请在 Orca 桌面端清空）；`/compact` 只支持不带参数的命令；`/stop` 只清空微信本地待发队列（运行中的回合请在 Orca 桌面端停止）；也无法读取单个聊天自己的模型/选项或 Orca 的排队数量。`/model` 与 `/effort` 通过 `orca bot set` 修改 Bot 默认值。
- **面板在右侧栏打开。** Orca 1.4.316 的插件接口不支持「点状态栏弹出面板」，请从 Orca 右侧栏打开面板。
- **共享聊天：** 微信消息、`/compact`，以及在 Orca 桌面端的清空或压缩，都作用于桌面同一个聊天。
- **不新建聊天：** 连接器只使用 Orca 里已有的 Bot 和聊天；`/new` 和 `/reset` 只会显示提醒。
- **模型与 Agent 切换：** 单个聊天的模型/Agent 请在 Orca 聊天界面或 Bot 设置里切换；在微信里用 `/model`、`/effort` 修改的是 **Bot 默认值**（对后续聊天及使用默认设置的聊天生效）。
- **面板里的二维码：** Orca 代码块自带少量间距，有些手机扫码器可能不太容易识别面板内的二维码。建议用 **「在系统查看器中打开二维码」** 或复制登录链接。
- **没有日志界面：** 面板保持简洁；简短的运行状态会写入 Orca 插件日志（`orca plugin logs zrishen.wechat-panel`）。
- **媒体上限与安全校验**（每批 10 个、入站单文件 101 MiB、单批 200 MiB、出站 100 MiB）固定写在代码里，不能在面板中修改。

## 开发

无需构建：Orca 直接加载 `.ts` / `.tsx` 源码。`.orca/` 下的类型定义由 `orca plugin types .` 生成，不提交到仓库。

```sh
npm run validate        # orca plugin validate .
npm run typecheck       # tsc -p .
npm test                # orca plugin test . — 14 个测试文件、187 个测试，所有外部服务均为假实现
orca plugin check .     # 渲染全部面板场景；应为 0 issue / 0 warning
orca plugin inspect . --json
orca plugin shot . --scenario online-idle --theme dark --width 504 --height 1000 --out docs/screenshot.png
```

- 测试不会接触真实微信、真实 Orca 运行时或真实 `orca-im-bridge` 目录，只使用本地假服务、假的公开 `orca` CLI runner 和临时演示数据。
- `src/panel.check.ts` 渲染 9 个场景：`logged-out`、`logged-out-legacy`、`qr-wait`、`online-idle`、`mirror-off`、`home-chat-closed`、`bound-chat-closed`、`expired`、`runtime-unreachable`。
- 完整设计说明见 [docs/design-v2.md](design-v2.md)。

主要文件：

```
orca-plugin.json          插件清单（名称、描述、版本、面板与状态栏项）
src/worker.ts             后台运行：设置、连接生命周期、面板请求、状态栏
src/panel.tsx             右侧栏面板
src/i18n.ts               全部中英文文案
src/snapshot-cache.ts     面板秒开用的快照缓存
src/bridge/               微信连接、Bot/聊天路由、命令、媒体、桌面同步
src/bridge/orca-runtime.ts 公开 `orca` CLI 封装（execFile）——bot/agent 命令与 JSON 规范化
assets/mascots/           内置 Orca 吉祥物头像（MIT）
docs/design-v2.md         设计与实现说明
```

## 致谢与许可

- 微信连接代码为原创 TypeScript，行为参考 **`orca-im-bridge`**（作者 less55093-collab，<https://github.com/less55093-collab/orca-im-bridge>，MIT License）及公开的协议资料；不包含也不运行任何 Python 代码。
- `src/qr.ts` 的二维码编码器按 **ISO/IEC 18004** 标准实现；其 Reed-Solomon 分块表与 mask 罚分规则与 MIT 许可的 **`qrcode-generator`**（Kazuhiko Arase）及 **`node-qrcode`**（Soldair）实现一致。仓库未内嵌第三方代码；PNG 兜底仅使用 Node 的 `node:zlib` 和原创 CRC32 实现。
- **内置 Bot 头像（MIT License）：** `assets/mascots/*.webp` 来自 [stablyai/orca](https://github.com/stablyai/orca)（`src/shared/bot-mascots/`），© 2026 Lovecast Inc.，完整许可见 [`assets/mascots/LICENSE`](../assets/mascots/LICENSE)。
- Orca 为独立产品；微信 / Weixin 是腾讯的商标。本插件是第三方非官方连接器。
- [MIT License](../LICENSE) © 2026 zrishen
