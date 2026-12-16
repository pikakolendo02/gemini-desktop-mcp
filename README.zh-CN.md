# gemini-desktop-mcp

[English](README.md) | [简体中文](README.zh-CN.md)

一个**零依赖**的本地 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) `stdio` 服务端（仅依赖 Node.js 22+ 原生内置 `WebSocket` 与 `fetch`），通过本地 Chrome DevTools Protocol（CDP）调试端口，将正在运行的 **Gemini Desktop**（如 [`xxnuo/gemini-desktop-linux`](https://github.com/xxnuo/gemini-desktop-linux)）接入 Cherry Studio、Claude Desktop、Cursor 等任意 MCP 客户端，作为低频备用外置大脑使用。

> **免责声明**：本项目仅用于个人本机低频、串行的辅助交互，并非 Google 官方 API。请勿用于高频并发请求、批量抓取或商业反代，并注意遵守 Google 服务条款。

## 核心特性

- **真正零依赖**：无需 `npm install`，不依赖 Playwright / Puppeteer，Node.js >= 22 开箱即跑。
- **自动发现随机 CDP 端口**：每次请求自动读取 `~/.config/gemini-desktop/electron/DevToolsActivePort`，重启 Gemini Desktop 无需手动修改端口配置。
- **隐藏进任务栏 / 系统托盘照常可用**：通过 CDP `Emulation.setFocusEmulationEnabled` 模拟焦点，主窗口最小化或缩进系统托盘时仍可在后台静默完成问答，不抢焦点、不弹窗。
- **完整 MCP 协议原语**：除 **9 个工具** 外，内置 **服务器指令（`instructions`）**、**3 个资源（Resources）** 与 **3 个提示模板（Prompts）**，接入 Cherry Studio 后所有页签开箱即显。
- **模型与思考等级精准控制**：实时读取当前账号可选/加锁模型与思考等级（`低` / `中` / `高`），切换后自动二次核验并在每条回复末尾自报真实 `model` 与 `thinking`；支持传优先级降级链（如 `"Neon,Hydrogen"`），自动跳过未解锁或限流冷却中的模型。
- **高稳健长思考容错**：轮询期间 CDP 断线自动退避重连；内置 Allow/Deny 确认卡片（`needs_human`）与限流横幅检测（`rate_limited` + 本地冷却持久化）；支持通过 `~/.config/gemini-desktop/mcp-selectors.json` 热覆盖 DOM 选择器，以及 `gemini_status(deep: true)` 一键 DOM 体检。
- **本地文件与图片直传**：通过 CDP `DOM.setFileInputFiles` 直接将本地图片、PDF 或代码文件作为附件传给 Gemini，适合看图审图和大文件分析。
- **对话模式 / 任务模式切换**：支持 `mode: "chat" | "task"` 与关联文件夹 `folder`（注：任务模式需主窗口打开或最小化，且任务模式由后端自动调度推理深度，不支持手动指定 `thinking_level`）。
- **阅后即焚与异步防超时**：支持 `ephemeral: true` 拿到回复后自动清理临时历史记录，以及 `async: true` + `gemini_get_run` 长轮询避免长思考超时。
- **原生 Markdown 还原**：自动保留代码块语言标识、表格、列表、链接及行内/块级 LaTeX 公式。

## 前置条件

1. **Node.js >= 22**（需内置全局 `WebSocket` 与 `fetch`）。
2. 本地已运行并登录 **Gemini Desktop**，且已开启本地 CDP 调试：
   - 在 [`gemini-desktop-linux`](https://github.com/xxnuo/gemini-desktop-linux) 中：打开 **设置 → 脚本 → 启用本地 CDP 调试（随机端口）**，然后重启 Gemini。

## 启动方式与按需连接（推荐）

本 MCP 服务端本身**不会拉起 Gemini Desktop**，只通过已有 CDP 端口连接；请避免 Gemini 开机自启，按需手动启动：

1. **关闭 Gemini 的开机启动**：设置里关闭 `openAtLogin`（Linux 上它会在 `~/.config/autostart/com.google.Gemini.desktop` 写入 `Exec=/usr/bin/gemini-desktop --hide`）。开机时网络/代理尚未就绪，`--hide` 隐藏窗口可能卡在 `ERR_NETWORK_CHANGED`，表现为“动不了的 Gemini”。
2. **MCP 宿主侧默认禁用、用时再连**：OpenCode V2 等会随服务启动自动连接已配置 MCP 的宿主，建议在配置中写 `"disabled": true` 防止开机常驻 `node` 进程；需要时在 `/mcps` 手动 connect（或改回 `disabled: false` 后 `opencode reload` / 重启宿主）。
3. **推荐使用顺序**：用户手动打开 Gemini Desktop 并等页面加载完成 → 在宿主中 connect/enable `gemini-desktop` → 调用 `gemini_status` 确认连通；用完后 disconnect。若宿主配置目录是符号链接（如 `~/.config/opencode`），OpenCode 的文件监听可能不会热重载，改配置后需 `opencode reload`。

## 快速接入（Cherry Studio 等 MCP 客户端）

在 Cherry Studio 中添加 **`STDIO`** 类型 MCP 服务器（或直接导入以下 JSON）：

```json
{
  "mcpServers": {
    "gemini-desktop": {
      "command": "node",
      "args": ["/path/to/gemini-desktop-mcp/server.mjs"]
    }
  }
}
```

### 可选环境变量

| 变量名 | 说明 |
| --- | --- |
| `GEMINI_CDP_PORT_FILE` | 覆盖 `DevToolsActivePort` 文件路径（默认 `${XDG_CONFIG_HOME:-~/.config}/gemini-desktop/electron/DevToolsActivePort`）。 |
| `GEMINI_CDP_PORT` | 显式指定 `127.0.0.1` 上的固定 CDP 端口。 |
| `GEMINI_CDP_URL` | 显式指定完整 CDP HTTP 地址（如 `http://127.0.0.1:9222`）。 |
| `GEMINI_MCP_SELECTORS_FILE` | 可选外置 DOM 选择器热覆盖 JSON 路径（默认 `${XDG_CONFIG_HOME:-~/.config}/gemini-desktop/mcp-selectors.json`），Google 前端改版时无需改源码即可热修。 |

## MCP 工具一览（9 个）

| 工具名 | 说明 |
| --- | --- |
| `gemini_ask` | 核心提问工具，返回清洗后的 Markdown 回复及真实核验后的元数据（`model`、`thinking`、`fallback_from`、`surface`、`elapsed`、`url`）。支持单模型或候选降级链（`"Neon,Hydrogen"` / `["Carbon","Neon","Hydrogen"]`）、`thinking_level`（仅对话模式有效，任务模式自动忽略）、`mode`（`chat`/`task`）、`folder`、`files`（本地文件/图片绝对路径数组）、`new_chat`、`conversation_url`、`ephemeral`、`async`、`include_thoughts`、`surface`（`auto`/`mini`/`main`）、`timeout_ms`（默认 600 秒 / 10 分钟，上限 1200 秒）。 |
| `gemini_get_run` | 查询异步 `gemini_ask(async: true)` 任务的状态、增量预览或最终回复（支持 `wait_ms` 长轮询，最高 30 秒），实时返回 `phase`、`health`（`active` / `thinking_quiet` / `possibly_stalled` / `needs_human` / `rate_limited`）、`idle_seconds`、`status_hint`、`thinking_level`、`thinking_chars` 与 `reconnects`。 |
| `gemini_cancel_run` | 按 `run_id` 取消异步任务，或不传参数直接点击当前窗口的「停止回答」。 |
| `gemini_list_models` | 实时读取 Gemini Desktop 模式选择器中的全部可选模型（含订阅加锁标记 `locked`）、思考等级及当前 `active_thinking_level`。 |
| `gemini_set_model` | 持久化默认 `model` 与/或 `thinking_level` 至 `~/.config/gemini-desktop/mcp-prefs.json` 并立即切换且二次核验（不发消息、不耗额度）。 |
| `gemini_delete_chat` | 通过同源 RPC 静默删除指定或当前历史对话。 |
| `gemini_new_chat` | 将指定视图重置为干净的新对话。 |
| `gemini_read_last` | 无副作用读取指定视图最近 N 轮对话（干净 Markdown）。 |
| `gemini_status` | 检查 CDP 连通性、自动发现端口、各视图状态、默认配置、选择器覆盖、活跃模型冷却、近期异步任务及实时 5h / 每周额度；传 `deep: true` 可执行全项 DOM 体检。 |

## MCP 资源（3 个）与提示模板（3 个）

- **资源（Resources）**：
  - `gemini://guide` — 完整使用指南与最佳实践（Markdown）
  - `gemini://status` — 实时连通性、窗口状态与 5h / 每周额度（JSON）
  - `gemini://models` — 当前账号可选模型与思考等级列表（JSON）
- **提示（Prompts）**：
  - `deep_review` — 调用 Gemini 4 Neon（高思考）对方案、代码或论文段落进行对抗性深度审阅
  - `visual_inspect` — 将本地科研图件或界面截图通过 `files` 直传给 Gemini 进行视觉验收
  - `web_research` — 借助 Gemini 网页端 Google 搜索能力进行结构化主题调研

## 目录结构

```text
gemini-desktop-mcp/
├── server.mjs      # MCP stdio JSON-RPC 2.0 服务端（工具、资源、提示、服务器指令）
├── gemini.mjs      # 串行队列驱动、Markdown 还原、异步任务管理、额度与删除 RPC
├── cdp.mjs         # 零依赖原生 WebSocket CDP 客户端 + DevToolsActivePort 自动发现
├── package.json
├── LICENSE         # MIT
├── README.md       # English README
└── README.zh-CN.md # 简体中文说明书
```

## 致谢

- 断线重连、模型候选降级链、`needs_human`/限流冷却诊断与外置选择器覆盖的工程思路受 [`DicSeek/gemlatch`](https://github.com/DicSeek/gemlatch) 启发（本项目为纯 Node.js 独立净室实现）。

## 开源许可

[MIT](LICENSE)
