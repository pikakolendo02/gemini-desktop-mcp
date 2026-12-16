# gemini-desktop-mcp

[English](README.md) | [简体中文](README.zh-CN.md)

A **zero-dependency** local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) stdio server (pure Node.js 22+ built-in `WebSocket` and `fetch`) that connects MCP hosts (such as Cherry Studio, Claude Desktop, Cursor, or other coding agents) to your locally running **Gemini Desktop** client (e.g. [`xxnuo/gemini-desktop-linux`](https://github.com/xxnuo/gemini-desktop-linux)) via its local Chrome DevTools Protocol (CDP) debugging port.

> **Disclaimer**: This project automates your local Gemini Desktop UI strictly for personal, low-frequency, serialized assistance. It is not an official Google API. Do not use it for high-frequency polling, concurrent scraping, or commercial proxying, and always respect Google's Terms of Service.

## Features

- **Zero dependencies**: No `npm install`, no Playwright/Puppeteer — runs directly on Node.js >= 22.
- **Auto-discovers random CDP ports**: Reads `~/.config/gemini-desktop/electron/DevToolsActivePort` on every request, so restarting Gemini Desktop never breaks your MCP config.
- **Works while hidden in the tray**: Uses CDP `Emulation.setFocusEmulationEnabled` so Gemini Desktop stays usable even when minimized or hidden to the system tray — without stealing window focus.
- **Full MCP primitives**: Exposes **9 tools**, **3 resources**, **3 prompt templates**, and built-in **server instructions** (`initialize.instructions`).
- **Model & thinking level control**: Inspect live available/locked models and thinking levels (`low` / `medium` / `high`), verify switches after clicking, self-report verified `model` & `thinking` in every reply, and pass priority fallback chains like `"Neon,Hydrogen"` that auto-skip locked or rate-limited tiers.
- **Resilient long-reasoning automation**: Auto-reconnects CDP WebSocket on transient drops during polling, detects Allow/Deny confirmation cards (`needs_human`) and rate-limit banners (`rate_limited` + persistent cooldowns), and supports external selector hot-overrides via `~/.config/gemini-desktop/mcp-selectors.json` + live DOM doctor checks (`gemini_status(deep: true)`).
- **Local file & image attachments**: Upload local images, PDFs, or source files directly via CDP `DOM.setFileInputFiles`.
- **Chat & Task mode support**: Switch between Chat mode and Task mode with connected folders (requires the main window to be open or minimized; Task mode manages reasoning depth automatically and ignores `thinking_level`).
- **Ephemeral chats & async runs**: Pass `ephemeral: true` to auto-delete temporary conversations after receiving the reply, and `async: true` + `gemini_get_run` to prevent timeouts during long reasoning turns.
- **Clean Markdown extraction**: Converts Gemini DOM output back into clean Markdown (code blocks with language labels, tables, lists, links, inline/block LaTeX math).

## Prerequisites

1. **Node.js >= 22** (for native global `WebSocket` and `fetch`).
2. **Gemini Desktop** running and signed in, with local CDP debugging enabled:
   - In [`gemini-desktop-linux`](https://github.com/xxnuo/gemini-desktop-linux): open **Settings → Scripts → Enable local CDP debugging (random port)**, then restart Gemini Desktop.

## Startup & On-Demand Usage (Recommended)

This MCP server **never launches Gemini Desktop**; it only connects to an existing CDP endpoint. Avoid starting Gemini at login and connect the MCP server only when needed:

1. **Disable Gemini's launch-at-login**: turn off `openAtLogin` in Gemini settings (on Linux it writes `~/.config/autostart/com.google.Gemini.desktop` with `Exec=/usr/bin/gemini-desktop --hide`). Starting hidden at login before the network/proxy is ready can leave the hidden window stuck at `ERR_NETWORK_CHANGED` — an apparently broken Gemini.
2. **Keep the MCP server disabled by default**: hosts such as OpenCode V2 eagerly spawn configured MCP servers (one `node` process per instance/location). Set `"disabled": true` in the host config to avoid boot-time processes; connect it manually via `/mcps` when needed (or set `disabled: false` and run `opencode reload` / restart the host).
3. **Recommended flow**: start Gemini Desktop manually and wait for the page to load → connect/enable `gemini-desktop` in the host → verify with `gemini_status` → disconnect when done. If the host config directory is a symlink (e.g. `~/.config/opencode`), OpenCode's file watcher may fail to hot-reload; run `opencode reload` after editing config.

## Quick Start (Cherry Studio / MCP Clients)

Add a **STDIO** MCP server in Cherry Studio (or any MCP-compatible host):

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

### Optional Environment Variables

| Variable | Description |
| --- | --- |
| `GEMINI_CDP_PORT_FILE` | Override path to `DevToolsActivePort` (default: `${XDG_CONFIG_HOME:-~/.config}/gemini-desktop/electron/DevToolsActivePort`). |
| `GEMINI_CDP_PORT` | Explicitly specify a fixed local CDP port on `127.0.0.1`. |
| `GEMINI_CDP_URL` | Explicitly specify a full CDP HTTP base URL (e.g. `http://127.0.0.1:9222`). |
| `GEMINI_MCP_SELECTORS_FILE` | Optional JSON file path to hot-override DOM selectors without editing source code (default: `${XDG_CONFIG_HOME:-~/.config}/gemini-desktop/mcp-selectors.json`). |

## MCP Tools (9)

| Tool | Description |
| --- | --- |
| `gemini_ask` | Send a prompt and return the Markdown reply with verified metadata (`model`, `thinking`, `fallback_from`, `surface`, `elapsed`, `url`). Supports single model or fallback chains (`"Neon,Hydrogen"` / `["Carbon", "Neon", "Hydrogen"]`), `thinking_level` (Chat mode only), `mode` (`chat`/`task`), `folder`, `files` (absolute paths), `new_chat`, `conversation_url`, `ephemeral`, `async`, `include_thoughts`, `surface` (`auto`/`mini`/`main`), and `timeout_ms` (default 600s / 10 min, max 1200s). |
| `gemini_get_run` | Poll an asynchronous `gemini_ask(async: true)` run with optional long-polling (`wait_ms`, up to 30000 ms). Reports live `phase`, `health` (`active` / `thinking_quiet` / `possibly_stalled` / `needs_human` / `rate_limited`), `idle_seconds`, `status_hint`, `thinking_level`, `thinking_chars`, `reconnects`, and partial/final output. |
| `gemini_cancel_run` | Cancel an active async run by `run_id`, or stop the current generation on the active surface. |
| `gemini_list_models` | Read live models (with `locked` status for subscription-gated tiers) and thinking levels from Gemini Desktop's mode selector menu, including `active_thinking_level`. |
| `gemini_set_model` | Persist default `model` and/or `thinking_level` to `~/.config/gemini-desktop/mcp-prefs.json` and switch immediately (with post-switch verification) without sending a message. |
| `gemini_delete_chat` | Silently delete a conversation by URL or ID via same-origin RPC. |
| `gemini_new_chat` | Reset the target surface to a fresh empty conversation. |
| `gemini_read_last` | Read the last N turns from the target surface as clean Markdown without sending a prompt. |
| `gemini_status` | Check CDP connectivity, discovered port, open surfaces, saved defaults, selector overrides, active model cooldowns, recent async runs, and live 5h/weekly quota usage. Pass `deep: true` for a live DOM doctor check. |

## MCP Resources (3) & Prompts (3)

- **Resources**:
  - `gemini://guide` — Usage guide and best practices (Markdown)
  - `gemini://status` — Live connectivity, surfaces, and 5h/weekly quota (JSON)
  - `gemini://models` — Available models and thinking levels (JSON)
- **Prompts**:
  - `deep_review` — Adversarial deep review using Gemini 4 Neon (High thinking)
  - `visual_inspect` — Upload a local figure/screenshot via `files` for visual inspection
  - `web_research` — Structured web research using Gemini's Google Search integration

## Architecture

```text
gemini-desktop-mcp/
├── server.mjs      # MCP stdio JSON-RPC 2.0 server (tools, resources, prompts, instructions)
├── gemini.mjs      # Serialized page automation, Markdown extractor, async run queue, quota & delete RPCs
├── cdp.mjs         # Zero-dependency native WebSocket CDP client + DevToolsActivePort auto-discovery
├── package.json
├── LICENSE         # MIT
├── README.md
└── README.zh-CN.md
```

## Acknowledgements

- Resilient CDP reconnect, model candidate fallback chains, structured `needs_human` / rate-limit cooldown diagnostics, and external selector overrides were architecturally inspired by [`DicSeek/gemlatch`](https://github.com/DicSeek/gemlatch) (clean-room Node.js implementation).

## License

[MIT](LICENSE)
