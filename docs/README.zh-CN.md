# 微信桥面板 · orca-wechat-bridge

[English](../README.md) | **简体中文**

把本机的 `orca-im-bridge` 微信通道（WeChat / Weixin，微信）从黑盒变成有界面的 Orca 侧栏面板：一眼看到守护进程是否在线、当前绑定与健康诊断，点按钮就能给主人微信发消息、换新会话（`/new`）、切换模型、`/compact`、`/clear`，并直接看桥的日志尾巴。

![微信桥面板截图（演示数据，非真实账号/会话）](screenshot.png)

> 截图为演示数据（`orca plugin shot` 拍摄），不是真实账号、会话或日志。

## 功能

- **状态卡**：守护进程是否在线（`status` 握手成功 = 在线）、Bot 名、账号、绑定主人（只显示末 4 位）、当前模型 label/key、Orca 会话 id（前 8 位）与会话状态、是否已有 context token；离线时显示原因。
- **健康诊断**（读 `state/sessions.json`，只读）：`pending_operations`（上一轮未确认，可能卡住）、`model_paused`、`model_retry`、`model_bindings`（模型/绑定的 Orca 会话），每个问题给出一句话解释和处理建议。
- **操作**：
  - `Send message`：输入框 → 发到主人微信（IPC `send`，Markdown）。
  - `New session`：等同微信里的 `/new`，对当前模型调用 `switch_model force_new=true`，能清掉卡住的 pending。
  - `Switch model`：输入预设名或 `agent:model[:effort]`，调用 `switch_model`（`force_new=false`，当前模型会复用现有会话）。
  - `/compact`（可填一段说明）、`/clear`、`Refresh`。
- **日志**：尾部显示 `logs/bridge.log` 与 `logs/bridge.error.log` 最近约 80 行（默认 80 行，单行超过 400 字符截断），仅在面板本地显示。
- **状态栏项**：`WeChat Bridge online` / `WeChat Bridge offline`，有 pending / 模型暂停 / 待复查时显示警告色，tooltip 说明原因。
- 后台每 10 秒（可调）读取一次只读状态并推送给面板和状态栏项；不每秒狂刷。
- 面板界面为英文（v0.3.1）；英文 README 见 [README.md](../README.md)。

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

在 Orca 的 Settings → Plugins → WeChat Bridge Panel 中可改（设置键保持不变）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dataDir` | 空（= `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`） | 微信桥数据目录（含 `state/` 与 `logs/`）。 |
| `pollSeconds` | `10` | 后台轮询间隔（秒，0–300）；`0` 关闭自动轮询，面板只在打开/手动刷新时读取。 |

## 权限与授权清单

`orca plugin inspect . --json` 的结果（版本 0.3.1）：

- **执行级别**：`trusted-worker` — Runs its own code in a separate Node.js process on the Orca host, with your user account’s access to that machine.
- **能力（capabilities）**：`settings:own` — Read and change the plugin's own settings
- **贡献（contributions）**：
  - `panels`: WeChat Bridge（`id: wechat-panel`，components 面板）
  - `statusBarItems`: WeChat Bridge（`id: wechat-status`）
- 不需要 `storage:own`、`agent:read`、`terminal:send` 等其它能力；面板不会读写 Orca 的终端或代理会话，只通过本机 loopback IPC 与微信桥守护进程通信。

## 工作原理

- 数据目录（默认 `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`）：
  - `state/bridge.endpoint.json` → `{"host":"127.0.0.1","port":<int>,"token":"<hex>"}`，守护进程在跑时才有。
  - `state/sessions.json`，`logs/bridge.log`，`logs/bridge.error.log`。
- ⚠️ **不读取、不显示、不提交 `config.json`**（凭据）；**IPC token 只在 worker 进程内使用**，不写日志、不进面板数据、不存 `orca.storage`、不进截图或仓库。
- IPC（Windows 为 loopback TCP）：连 `host:port`，发一行 JSON `{"action":"...","token":"...", ...}\n`，读回一行 JSON；单条请求上限 256 KiB。面板支持 `status`（只读握手）、`send`、`switch_model`（`force_new`）、`compact`、`clear`。
- 健康诊断只读 `state/sessions.json`：`pending_operations`、`model_paused`、`model_retry`、`model_bindings`。
- 轮询：worker 每 `pollSeconds` 秒做一次只读 `status` + 读 `sessions.json`（`status` 超时 20 s，超时重试一次；守护进程做模型校验时会短暂占锁）。面板打开时通过 `plugin.request` 主动刷新；worker 用 `orca.panels.post('wechat.state', ...)` 推送给所有打开的面板。
- 面板展示给用户的字段都做了收敛：主人 id 只显示末 4 位（`…xxxx`），会话 id 只显示前 8 位，`worktree` 只显示目录名并截断过长的 `folder:<uuid>`；完整值不会离开 worker，更不会写入日志或存储。
- `/compact` 与 `/clear` 在桥侧最多等待约 195 秒，而 `plugin.request` 上限 120 秒：如果面板超时，桥可能仍在后台完成该命令，稍后点 `Refresh` 确认结果。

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

- `src/worker.test.ts` 在临时目录搭一个假的 loopback TCP 桥（`node:net` 的 `createServer`）和假的 `state/`、`logs/`，验证 `status` 解析、健康诊断、日志/状态读取，以及 `send` / `switch_model(force_new)` / `compact` / `clear` 的转发与错误如实显示；并断言返回给面板的数据里没有 IPC token、完整主人 id、完整会话 id，且全部是纯 JSON（无 `undefined`）。
- `src/panel.test.tsx` 用 `mount` + `mockHost({ requests })` 渲染面板，验证状态卡、离线禁用、发送/换新会话/切换模型/compact/clear、worker 推送与失败提示。
- `src/bridge.ts` 的 `buildDiagnostics` 等是纯函数，便于审阅。
- **测试与开发过程中从未**对真实微信桥调用 `send` / `switch_model` / `compact` / `clear`；只对真守护进程做过只读的 `status` 握手验证渲染。

## 已知限制 / 未做

- **未做「登录二维码 + 重新登录」**（原任务里的可选项）。重新登录需要先停掉计划任务（`schtasks /End /TN com.orca.bot.im-bridge.weixin`）→ 运行 `orca-im weixin login --open-qr`（写 `state/login-qr.png`，约 8 分钟过期自动刷新）→ 再起服务（`schtasks /Run ...`）；在面板里做这件事容易误踢掉正在使用的登录态，v0.3.1 未实现。`state/login-qr.png` 也不会被读取或显示。需要重新登录时请按上面的命令手动操作。
- 模型列表：没有调用 `orca agent installed` / `orca agent models` 做下拉列表，只提供输入框（预设名或 `agent:model[:effort]`）；桥会按 `resolve(name, lookup)` 校验并如实返回 `Unknown model: ...`。
- 只在 Windows（loopback TCP 端点）上验证过；macOS/Linux 的 Unix socket 端点（`state/bridge.sock`）不支持。
- `dataDir` 默认取 `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`；非 Windows 或无 `LOCALAPPDATA` 时回退到 `~/.orca-im/weixin`（未验证）。

## 许可

[MIT](../LICENSE) © 2026 zrishen
