# 微信桥面板 · orca-wechat-bridge

[English](../README.md) | **简体中文**

把本机的 `orca-im-bridge` 微信通道（WeChat / Weixin，微信）从黑盒变成有界面的 Orca 侧栏面板，支持**简体中文 / English** 双语和说人话的文案：一眼看到微信桥服务是否在线、用大白话读懂健康诊断，点按钮就能给主人微信发消息、换新会话（`/new`）、切换模型、`/compact`、`/clear`，并直接看桥的日志尾巴。

![微信桥面板截图（简体中文界面，演示数据，非真实账号/会话）](screenshot.png)

> 截图为演示数据（`orca plugin shot` 拍摄），不是真实账号、对话或日志。

## 功能

- **中英双语（简体中文 / English）**：默认跟随 Orca 界面语言（`language = auto`），也可以在 Orca 的 Settings → Plugins → WeChat Bridge Panel → 界面语言 / Language 里选 `zh-CN` / `en`。面板右上角还有一个小巧的 `中文` / `EN` 切换：点了立即生效，并写入同一个 `language` 设置，所以面板和设置页始终一致。面板里所有文案都有中英两套：标题、字段名和值、按钮、输入框 label/placeholder、提示条、健康诊断说明、离线原因、日志区文案、空状态和 tooltip。守护进程返回的原始错误文字原样显示、不翻译；切换语言时已有的提示条也会立刻换成新语言。
- **运行状态**：微信桥服务（在线/离线，`status` 握手成功即在线）、机器人名称、微信账号、绑定主人（只显示末 4 位，如 `…9f3c`）、当前模型 label 和 key、当前对话（Orca 会话 id 前 8 位 + 说人话的状态，如「已完成」「进行中」「空闲」）、上下文令牌（已有/没有，并有一行小字说明它是用来回复微信消息的）；离线时显示原因。
- **健康诊断**（读取 `state/sessions.json`，只读）：`pending_operations`（上一轮消息没确认，可能卡住了）、`model_paused`、`model_retry`、`model_bindings`（显示为「模型与对话的对应关系」）。一切正常时显示绿色的「一切正常」；每个问题都有一句大白话标题和说明（是什么、该怎么办）。有卡住的待确认时，在「换新会话」按钮旁也会醒目提示。
- **操作**（按「发送消息 / 会话 / 模型」分组）：
  - **发送消息**：输入 Markdown，以管家身份发到绑定主人的微信（IPC `send`）。
  - **换新会话**：相当于在微信里发 `/new`，对当前模型调用 `switch_model force_new=true`，能清掉卡住的待确认并开一段新对话。
  - **压缩上下文 /compact**：可填「压缩时要保留的重点」（可不填，例如保留最近的模型切换和待办），调用 `/compact`。
  - **清空上下文 /clear**：调用 `/clear`。
  - **切换模型**：填 `default` / `claude` / `codex` / `gemini` 预设名，或 `agent:model[:effort]`（如 `claude:claude-opus-4-5:high`），调用 `switch_model`（`force_new=false`，当前模型会复用已有对话）。
  - 右上角 **刷新** 重新读取状态、健康诊断和两个日志。
- **日志**：「日志（最近 80 行）」，标签为 `bridge.log` 和「错误日志 bridge.error.log」，读取 `logs/bridge.log` 与 `logs/bridge.error.log` 的尾部（默认 80 行，单行超过 400 字符截断），只在本机显示。
- **状态栏项**：manifest 里保持品牌中性的 `WeChat Bridge`；运行时按当前语言更新为「微信桥 · 在线」/「微信桥 · 离线」或 `WeChat Bridge online` / `WeChat Bridge offline`，有 pending / 模型暂停 / 待复查时显示警告色，tooltip 说明原因。
- 后台每 10 秒（可调）读取一次只读状态并推送给面板和状态栏项；不每秒狂刷。
- 英文 README 见 [README.md](../README.md)。

## 安装与打开

需要 Orca `>= 1.4.248`（状态栏项 `statusBarItems` 从 1.4.248 开始支持）。

从 GitHub 安装（owner 为 `zrishen`，publisher 为 `zrishen`）：

```sh
orca plugin install zrishen/orca-wechat-bridge
# 需要授权时它会给出指纹，再用同一命令加 --approve <fingerprint>
orca plugin open zrishen.wechat-panel --panel wechat-panel
```

从本地目录安装（publisher 为 `local`）：

```sh
orca plugin install .
orca plugin open local.wechat-panel --panel wechat-panel
```

首次加载/安装是 `trusted-worker` 插件，会要求授权（见下方「权限与授权清单」）。

**v0.3.0 起改名**：插件 id 从 `weixin-panel` 改为 `wechat-panel`，状态栏项 id 从 `weixin-status` 改为 `wechat-status`；设置键 `dataDir`、`pollSeconds` 保持不变。如果装过旧版本，请先卸载 `zrishen.weixin-panel`（本地安装则是 `local.weixin-panel`）再重新安装。

### 设置

在 Orca 的 Settings → Plugins → WeChat Bridge Panel 中可改：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `language` | `auto` | 面板语言：`auto` 跟随 Orca 界面语言，`zh-CN` 简体中文，`en` English。设置页显示为下拉选择（Auto (follow Orca) / 简体中文 / English）；面板右上角的 `中文` / `EN` 切换写入的就是这个设置。 |
| `dataDir` | 空（= `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`） | 微信桥数据目录（含 `state/` 与 `logs/`）。 |
| `pollSeconds` | `10` | 后台轮询间隔（秒，0–300）；`0` 关闭自动轮询，面板只在打开/手动刷新时读取。 |

**语言是怎么定的**：显式设置的 `zh-CN` / `en` 永远优先。`auto` 时，面板通过插件 API 读取 Orca 的界面语言（`env.locale`，BCP-47 标签如 `zh-CN`、`en-US`），以 `zh` 开头的一律当简体中文，其余当英文；只有宿主没给 locale 时才退回 `navigator.language`。解析后的界面语言会随 `wechat.refresh` 一并告诉 worker，这样 `auto` 模式下状态栏也能跟着走。

## 权限与授权清单

`orca plugin inspect . --json` 的结果（版本 0.4.0）：

- **执行级别**：`trusted-worker` — Runs its own code in a separate Node.js process on the Orca host, with your user account’s access to that machine.
- **能力（capabilities）**：`settings:own` — Read and change the plugin's own settings
- **贡献（contributions）**：
  - `panels`: WeChat Bridge（`id: wechat-panel`，components 面板）
  - `statusBarItems`: WeChat Bridge（`id: wechat-status`）
- 声明的设置：`language`、`dataDir`、`pollSeconds`。
- 不需要 `storage:own`、`agent:read`、`terminal:send` 等其它能力；面板不会读写 Orca 的终端或代理会话，只通过本机 loopback IPC 与微信桥守护进程通信。

## 工作原理

- 数据目录（默认 `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`）：
  - `state/bridge.endpoint.json` → `{"host":"127.0.0.1","port":<int>,"token":"<hex>"}`，守护进程在跑时才有。
  - `state/sessions.json`，`logs/bridge.log`，`logs/bridge.error.log`。
- ⚠️ **不读取、不显示、不提交 `config.json`**（凭据）；**IPC token 只在 worker 进程内使用**，不写日志、不进面板数据、不存 `orca.storage`、不进截图或仓库。
- IPC（Windows 为 loopback TCP）：连 `host:port`，发一行 JSON `{"action":"...","token":"...", ...}\n`，读回一行 JSON；单条请求上限 256 KiB。面板支持 `status`（只读握手）、`send`、`switch_model`（`force_new`）、`compact`、`clear`。
- 健康诊断只读 `state/sessions.json`：`pending_operations`、`model_paused`、`model_retry`、`model_bindings`。
- **与语言无关的协议**：worker 不再把成品句子写进快照。离线与诊断读取失败返回稳定的 code（`endpoint_missing`、`connection_refused`、`no_owner` 等）；健康问题返回 `kind` 加参数（带条目的 `pending`、`model_paused`、`model_retry`）；操作结果返回 `ActionResultKind` 加字段。`src/i18n.ts`（纯函数，面板与 worker 共用）按面板当前语言渲染，所以切换语言会立刻重绘整个面板，不依赖 worker 重启。worker 仍会在操作结果里填一句英文 `message`，供日志和测试使用。
- 轮询：worker 每 `pollSeconds` 秒做一次只读 `status` + 读 `sessions.json`（`status` 超时 20 s，超时重试一次；守护进程做模型校验时会短暂占锁）。面板打开时通过 `plugin.request` 主动刷新；worker 用 `orca.panels.post('wechat.state', ...)` 推送给所有打开的面板。
- 面板展示给用户的字段都做了收敛：主人 id 只显示末 4 位（`…xxxx`），会话 id 只显示前 8 位，`worktree` 只显示目录名并截断过长的 `folder:<uuid>`；完整值不会离开 worker，更不会写入日志或存储。
- `/compact` 与 `/clear` 在桥侧最多等待约 195 秒，而 `plugin.request` 上限 120 秒：如果面板超时，桥可能仍在后台完成该命令，稍后点右上角刷新确认结果。
- 面板里的 `中文` / `EN` 切换直接调用面板自己的 `settings.set('language', …)`；worker 通过 `orca.settings.onDidChange` 听到变化并更新状态栏。在设置页修改 `language` 也会同样更新已打开的面板。

## 开发与测试

无构建步骤：Orca 直接加载 `.ts`/`.tsx`；`.orca/` 下的类型由 `orca plugin types .`（或 `dev watch`）生成，不入库。

```sh
orca plugin validate .          # 校验 orca-plugin.json
orca plugin test .              # 运行 src/*.test.ts(x)（全部 mock，不碰真实桥）
orca plugin check .             # 用 src/panel.check.ts 的场景渲染面板（offline / online-pending / online-healthy）
orca plugin inspect . --json    # 查看贡献与授权清单
orca plugin dev watch . --check --shot .orca/shots --json --approve <fingerprint>
npm install && npx tsc -p .     # 可选：类型检查（需要 node_modules 里的 @types/node 与 typescript）
```

测试说明：

- `src/worker.test.ts` 在临时目录搭一个假的 loopback TCP 桥（`node:net` 的 `createServer`）和假的 `state/`、`logs/`，验证 `status` 解析、结构化健康诊断、日志/状态读取，`send` / `switch_model(force_new)` / `compact` / `clear` 的转发与结构化结果 kind、守护进程错误的如实显示，以及状态栏本地化（`language = zh-CN`，以及 `auto` 跟随 `wechat.refresh` 里面板上报的 `uiLang`）；并断言返回给面板的数据里没有 IPC token、完整主人 id、完整会话 id，且全部是纯 JSON（无 `undefined`）。
- `src/panel.test.tsx` 用 `mount` + `mockHost({ requests })` 渲染面板，验证中英文渲染、`auto` 跟随宿主 locale 以及 `zh-CN` / `en` 覆盖、顶栏语言切换立即生效并持久化到设置、离线禁用、发送/换新会话/切换模型/compact/clear、worker 推送与失败提示。
- `src/i18n.test.ts` 验证纯文案函数：语言解析（含 `navigator.language` 回退）、所有离线/诊断 code、问题标题与说明、操作结果 kind 与两种语言下的状态栏视图。
- `src/panel.check.ts` 渲染 3 个场景：`offline`（英文）、`online-pending`（简体中文）、`online-healthy`（英文）。
- `src/bridge.ts` 的 `buildDiagnostics` 等是纯函数，便于审阅。
- **测试与开发过程中从未**对真实微信桥调用 `send` / `switch_model` / `compact` / `clear`；只对真守护进程做过只读的 `status` 握手验证渲染。

## 已知限制 / 未做

- **未做「登录二维码 + 重新登录」**（原任务里的可选项）。重新登录需要先停掉计划任务（`schtasks /End /TN com.orca.bot.im-bridge.weixin`）→ 运行 `orca-im weixin login --open-qr`（写 `state/login-qr.png`，约 8 分钟过期自动刷新）→ 再起服务（`schtasks /Run ...`）；在面板里做这件事容易误踢掉正在使用的登录态，v0.4.0 未实现。`state/login-qr.png` 也不会被读取或显示。需要重新登录时请按上面的命令手动操作。
- **`language = auto` 与状态栏**：worker 自己没有宿主语言 API，`auto` 时它会采用打开着的面板最近上报的界面语言；在面板上报过之前（例如 worker 重启后还没打开过面板），状态栏会保持品牌中性的英文（`WeChat Bridge online` / `offline`）。
- **守护进程的文字不翻译**：桥返回的错误以及 `/compact` / `/clear` 的结果文案会按守护进程当时使用的语言原样显示。
- 模型列表：没有调用 `orca agent installed` / `orca agent models` 做下拉列表，只提供输入框（预设名或 `agent:model[:effort]`）；桥会按 `resolve(name, lookup)` 校验并如实返回 `Unknown model: ...`。
- 只在 Windows（loopback TCP 端点）上验证过；macOS/Linux 的 Unix socket 端点（`state/bridge.sock`）不支持。
- `dataDir` 默认取 `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`；非 Windows 或无 `LOCALAPPDATA` 时回退到 `~/.orca-im/weixin`（未验证）。

## 许可

[MIT](../LICENSE) © 2026 zrishen
