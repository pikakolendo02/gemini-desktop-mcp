#!/usr/bin/env node
import readline from 'node:readline';
import {
  askGemini,
  cancelGeminiRun,
  deleteGeminiChat,
  getGeminiRun,
  getGeminiStatus,
  listGeminiModels,
  newGeminiChat,
  readLastResponses,
  setGeminiModel,
} from './gemini.mjs';

const SERVER_INFO = {
  name: 'gemini-desktop-mcp',
  version: '1.5.1',
};

const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const SERVER_INSTRUCTIONS = [
  'gemini-desktop-mcp bridges a locally running Gemini Desktop client (via its local CDP debugging port) as a low-frequency external brain using your Gemini web 5h/weekly quota.',
  '',
  'Recommended usage & rules:',
  '1. Call gemini_status first to verify connectivity, active surfaces, cooldowns, and 5h/weekly quota (pass deep: true for a live DOM doctor check). Use gemini_list_models to inspect available/locked models and thinking levels, and gemini_set_model to persist defaults.',
  '2. For one-off lookups or reviews, pass ephemeral: true so the temporary chat is deleted from history automatically. For multi-turn work, keep and pass back the returned conversation_url. model also supports priority fallback chains like "Neon,Hydrogen" (automatically skips locked or cooled-down models).',
  '3. For deep reasoning, high thinking levels, or Task mode, pass async: true (default timeout is 600s / 10 min, max 1200s) and poll with gemini_get_run(run_id, wait_ms: 20000). gemini_get_run reports phase, health ("active" | "thinking_quiet" | "possibly_stalled" | "needs_human" | "rate_limited"), idle_seconds, status_hint, thinking_level, and thinking_chars. Transient CDP drops auto-reconnect during polling. If health is "needs_human", ask the user to approve/sign in manually; if "rate_limited", switch to another model (cooldown is recorded automatically).',
  '4. To inspect local images, PDFs, or large source files, pass absolute paths via files: ["/abs/path/..."] instead of pasting large blobs into the prompt.',
  '5. For multi-step local workspace tasks inside connected folders, pass mode: "task" and folder (requires the Gemini main window to be open or minimized; note that Task mode does NOT support manual thinking_level — Gemini manages reasoning depth automatically in Task mode).',
  '6. Keep usage serialized and low-frequency; do not spam concurrent requests.',
  '7. This server never launches Gemini Desktop and does not require it at login: if gemini_status reports a missing DevToolsActivePort/CDP connection, ask the user to start Gemini Desktop manually and wait for the page to load before retrying (avoid login autostart with --hide, which can hang on network startup).',
].join('\n');

const GUIDE_MARKDOWN = `# Gemini Desktop MCP Usage Guide

${SERVER_INSTRUCTIONS}

## Tool Quick Reference

- \`gemini_status\`: Check CDP connectivity, auto-discovered port, \`mini\`/\`main\` surfaces, saved defaults, and live 5h/weekly quota.
- \`gemini_list_models\`: Read live available models (e.g. Auto / 4 Hydrogen / 4 Neon / 4 Carbon) and thinking levels (low / medium / high).
- \`gemini_set_model\`: Persist default model and/or thinking level in \`~/.config/gemini-desktop/mcp-prefs.json\` without sending a prompt.
- \`gemini_ask\`: Primary prompt tool supporting \`model\`, \`thinking_level\` (Chat mode only; ignored in Task mode), \`mode\` (\`chat\`/\`task\`), \`folder\`, \`files\` (local file/image attachments), \`ephemeral\` (auto-delete), \`async\` (non-blocking), and \`conversation_url\`.
- \`gemini_get_run\` / \`gemini_cancel_run\`: Poll async run status/output or cancel an active generation.
- \`gemini_delete_chat\`: Silently delete a conversation by URL/ID via same-origin RPC.
- \`gemini_new_chat\` / \`gemini_read_last\`: Reset to a fresh chat or read recent turns cleanly as Markdown.
`;

const TOOLS = [
  {
    name: 'gemini_ask',
    description:
      'Send a prompt to the local Gemini Desktop app and return the complete Markdown response. Supports model & thinking_level selection, Chat/Task mode with connected folder, local file/image attachments (`files`), ephemeral auto-delete (`ephemeral: true`), and async execution (`async: true`) to avoid client timeouts.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The prompt or question to send to Gemini.',
        },
        model: {
          description:
            'Optional model name or priority fallback chain (partial match, e.g. "Neon", "Hydrogen", "Neon,Hydrogen", or ["Carbon", "Neon", "Hydrogen"]). Automatically skips locked or rate-limited models. Defaults to saved preference.',
          oneOf: [{type: 'string'}, {type: 'array', items: {type: 'string'}}],
        },
        thinking_level: {
          type: 'string',
          enum: ['low', 'medium', 'high', '低', '中', '高'],
          description: 'Optional thinking level (low/medium/high) for Chat mode only; ignored in Task mode where Gemini manages reasoning depth automatically. Defaults to saved preference.',
        },
        mode: {
          type: 'string',
          enum: ['chat', 'task'],
          description: 'Optional mode for a new session: "chat" or "task" (Task mode requires the Gemini main window and does not support manual thinking_level).',
        },
        folder: {
          type: 'string',
          description: 'Connected folder name/path snippet for Task mode (e.g. "my-project"). Automatically enables mode="task" and new_chat=true.',
        },
        files: {
          type: 'array',
          items: {type: 'string'},
          description: 'Optional list of absolute local file or image paths to attach directly via Gemini file upload.',
        },
        new_chat: {
          type: 'boolean',
          description: 'Start a fresh conversation before sending (default: false).',
          default: false,
        },
        conversation_url: {
          type: 'string',
          description: 'Optional existing https://gemini.google.com/... URL to resume.',
        },
        ephemeral: {
          type: 'boolean',
          description: 'If true, starts a fresh chat and automatically deletes it from history once the reply is retrieved.',
          default: false,
        },
        async: {
          type: 'boolean',
          description: 'If true, returns a run_id immediately; poll with gemini_get_run to avoid long-thinking timeouts.',
          default: false,
        },
        include_thoughts: {
          type: 'boolean',
          description: 'Include Gemini thinking summary when available (default: false).',
          default: false,
        },
        surface: {
          type: 'string',
          enum: ['auto', 'mini', 'main'],
          description: 'Target surface: "auto" (prefers hydrated background mini window, falls back to main), "mini", or "main".',
          default: 'auto',
        },
        timeout_ms: {
          type: 'number',
          description: 'Max milliseconds to wait for completion (default: 600000 / 10 min, max: 1200000 / 20 min).',
          default: 600000,
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'gemini_get_run',
    description:
      'Poll an asynchronous gemini_ask(async: true) run. Returns live phase, health ("active" | "thinking_quiet" | "possibly_stalled" | "needs_human" | "rate_limited"), idle_seconds, status_hint, thinking_level, thinking progress, partial output, or the final Markdown response.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: {
          type: 'string',
          description: 'The run_id returned by gemini_ask(async: true).',
        },
        wait_ms: {
          type: 'number',
          description: 'Optional long-poll wait in milliseconds (0–30000, default: 0). Recommended: 15000.',
          default: 0,
        },
      },
      required: ['run_id'],
    },
  },
  {
    name: 'gemini_cancel_run',
    description:
      'Cancel an active async run by run_id, or click Stop on the active Gemini Desktop surface if run_id is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: {
          type: 'string',
          description: 'Optional run_id to cancel.',
        },
        surface: {
          type: 'string',
          enum: ['auto', 'mini', 'main'],
          description: 'Target surface when run_id is omitted (default: "auto").',
          default: 'auto',
        },
      },
    },
  },
  {
    name: 'gemini_list_models',
    description:
      'Read all available models and thinking levels from Gemini Desktop\'s live mode selector menu, plus saved defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        surface: {
          type: 'string',
          enum: ['auto', 'mini', 'main'],
          description: 'Target surface (default: "auto").',
          default: 'auto',
        },
      },
    },
  },
  {
    name: 'gemini_set_model',
    description:
      'Persist default model and/or thinking_level for future gemini_ask calls and switch Gemini Desktop immediately without sending a message.',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: 'Model name (partial match, e.g. "Neon", "Carbon", "Hydrogen", "自动").',
        },
        thinking_level: {
          type: 'string',
          enum: ['low', 'medium', 'high', '低', '中', '高'],
          description: 'Thinking level to set (low / medium / high).',
        },
        surface: {
          type: 'string',
          enum: ['auto', 'mini', 'main'],
          description: 'Target surface (default: "auto").',
          default: 'auto',
        },
      },
    },
  },
  {
    name: 'gemini_delete_chat',
    description:
      'Delete an unwanted or temporary Gemini conversation from history (via same-origin RPC). Defaults to deleting the currently open conversation if conversation_url is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_url: {
          type: 'string',
          description: 'Gemini conversation URL (https://gemini.google.com/app/<id>) or hex/c_<id> string.',
        },
        surface: {
          type: 'string',
          enum: ['auto', 'mini', 'main'],
          description: 'Target surface (default: "auto").',
          default: 'auto',
        },
      },
    },
  },
  {
    name: 'gemini_new_chat',
    description: 'Reset the chosen Gemini Desktop surface to a fresh empty conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        surface: {
          type: 'string',
          enum: ['auto', 'mini', 'main'],
          description: 'Target surface to reset (default: "auto").',
          default: 'auto',
        },
      },
    },
  },
  {
    name: 'gemini_read_last',
    description:
      'Read the latest conversation turns (as clean Markdown) from Gemini Desktop without sending a new prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        surface: {
          type: 'string',
          enum: ['auto', 'mini', 'main'],
          description: 'Target surface to read from (default: "main").',
          default: 'main',
        },
        turns: {
          type: 'number',
          description: 'Number of most recent turns to return (1–20, default: 1).',
          default: 1,
        },
        include_thoughts: {
          type: 'boolean',
          description: 'Include thinking summaries when present (default: false).',
          default: false,
        },
      },
    },
  },
  {
    name: 'gemini_status',
    description:
      'Check Gemini Desktop CDP connectivity, active port (auto-read from DevToolsActivePort), open surfaces/models, saved defaults, selector overrides, active model cooldowns, recent async runs, and live 5h/weekly quota usage. Pass deep: true to run a live DOM doctor check on each surface.',
    inputSchema: {
      type: 'object',
      properties: {
        deep: {
          type: 'boolean',
          description: 'If true, runs a live DOM doctor check (verifies editor, model menu open/close, unlocked/locked models, thinking levels) on each open surface. Default: false.',
          default: false,
        },
      },
    },
  },
];

const RESOURCES = [
  {
    uri: 'gemini://guide',
    name: 'Gemini Desktop MCP Usage Guide',
    description: '完整使用说明、推荐工作流、参数速查与注意事项',
    mimeType: 'text/markdown',
  },
  {
    uri: 'gemini://status',
    name: 'Live Gemini Desktop Status & Quota',
    description: '实时 CDP 端口、窗口状态、默认模型与 5h/每周额度 JSON',
    mimeType: 'application/json',
  },
  {
    uri: 'gemini://models',
    name: 'Available Gemini Models & Thinking Levels',
    description: '当前账号可选模型与思考等级列表 JSON',
    mimeType: 'application/json',
  },
];

const PROMPTS = [
  {
    name: 'deep_review',
    description: '调用 Gemini 4 Neon（高思考）对方案、代码或论文段落进行对抗性挑刺与风险审阅',
    arguments: [
      {name: 'subject', description: '待审阅的方案、代码逻辑或文稿内容', required: true},
      {name: 'files', description: '可选：逗号分隔的本地绝对文件路径列表', required: false},
    ],
  },
  {
    name: 'visual_inspect',
    description: '将本地科研图件或界面截图作为附件上传给 Gemini 进行视觉质量与信息准确性验收',
    arguments: [
      {name: 'image_path', description: '本地图片绝对路径', required: true},
      {name: 'criteria', description: '可选：重点核查项（如排版、字号、标注遮挡、数据一致性）', required: false},
    ],
  },
  {
    name: 'web_research',
    description: '利用 Gemini 网页端 Google 搜索能力进行主题调研并输出带关键依据的结构化结论',
    arguments: [
      {name: 'topic', description: '调研主题或具体问题', required: true},
    ],
  },
];

function writeMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  if (id === undefined) return;
  writeMessage({jsonrpc: '2.0', id, result});
}

function sendError(id, code, message, data) {
  if (id === undefined) return;
  const err = {code, message};
  if (data !== undefined) err.data = data;
  writeMessage({jsonrpc: '2.0', id, error: err});
}

function formatAskOutput(res) {
  if (res.async) {
    return JSON.stringify(res, null, 2);
  }
  const parts = [];
  if (res.thoughts) {
    parts.push(`<thoughts>\n${res.thoughts}\n</thoughts>\n`);
  }
  parts.push(res.response);
  const meta = [
    `surface=${res.surface}`,
    `model=${res.model || 'unknown'}`,
    ...(res.thinking_level ? [`thinking=${res.thinking_level}`] : []),
    ...(res.fallback_from ? [`fallback_from=${res.fallback_from}`] : []),
    ...(res.mode ? [`mode=${res.mode}`] : []),
    ...(res.folder ? [`folder=${res.folder}`] : []),
    ...(res.attached_files ? [`files=${res.attached_files.length}`] : []),
    ...(res.ephemeral_deleted !== undefined ? [`ephemeral_deleted=${res.ephemeral_deleted}`] : []),
    ...(res.reconnects ? [`reconnects=${res.reconnects}`] : []),
    `elapsed=${(res.elapsed_ms / 1000).toFixed(1)}s`,
    `url=${res.conversation_url}`,
  ];
  parts.push(`\n---\n[gemini-desktop-mcp | ${meta.join(' | ')}]`);
  return parts.join('\n');
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'gemini_ask': {
      const res = await askGemini(args);
      return {content: [{type: 'text', text: formatAskOutput(res)}]};
    }
    case 'gemini_get_run': {
      const res = await getGeminiRun(args);
      if (res.status === 'completed' && res.response) {
        return {content: [{type: 'text', text: formatAskOutput(res)}]};
      }
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    case 'gemini_cancel_run': {
      const res = await cancelGeminiRun(args);
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    case 'gemini_list_models': {
      const res = await listGeminiModels(args);
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    case 'gemini_set_model': {
      const res = await setGeminiModel(args);
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    case 'gemini_delete_chat': {
      const res = await deleteGeminiChat(args);
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    case 'gemini_new_chat': {
      const res = await newGeminiChat(args);
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    case 'gemini_read_last': {
      const res = await readLastResponses(args);
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    case 'gemini_status': {
      const res = await getGeminiStatus(args);
      return {content: [{type: 'text', text: JSON.stringify(res, null, 2)}]};
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), {code: -32601});
  }
}

async function handleResourceRead(uri) {
  switch (uri) {
    case 'gemini://guide':
      return {
        contents: [{uri, mimeType: 'text/markdown', text: GUIDE_MARKDOWN}],
      };
    case 'gemini://status': {
      const status = await getGeminiStatus();
      return {
        contents: [{uri, mimeType: 'application/json', text: JSON.stringify(status, null, 2)}],
      };
    }
    case 'gemini://models': {
      const models = await listGeminiModels({});
      return {
        contents: [{uri, mimeType: 'application/json', text: JSON.stringify(models, null, 2)}],
      };
    }
    default:
      throw Object.assign(new Error(`Resource not found: ${uri}`), {code: -32002});
  }
}

function handlePromptGet(name, args = {}) {
  switch (name) {
    case 'deep_review': {
      const subject = String(args.subject || '').trim();
      const files = String(args.files || '').trim();
      const fileHint = files ? `\n附件文件路径（请传给 gemini_ask 的 files 参数）：${files}` : '';
      return {
        description: '使用 Gemini 4 Neon (High) 进行对抗性深度审阅',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `请调用 gemini_ask（model: "Neon", thinking_level: "high", async: true, ephemeral: true），` +
                `让 Gemini 对以下内容做严格对抗性审阅：指出隐含假设、逻辑漏洞、边界失败条件与具体改进建议。${fileHint}\n\n${subject}`,
            },
          },
        ],
      };
    }
    case 'visual_inspect': {
      const imagePath = String(args.image_path || '').trim();
      const criteria = String(args.criteria || '整体排版、文字清晰度、标注遮挡、坐标轴/图例一致性与出版级美感').trim();
      return {
        description: '将本地图片上传给 Gemini 进行视觉验收',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `请调用 gemini_ask，将 files 设为 [${JSON.stringify(imagePath)}]，ephemeral: true，` +
                `请 Gemini 按以下标准逐项检查这张图片并给出可执行的修改建议：${criteria}`,
            },
          },
        ],
      };
    }
    case 'web_research': {
      const topic = String(args.topic || '').trim();
      return {
        description: '利用 Gemini 网页端搜索进行主题调研',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `请调用 gemini_ask（ephemeral: true, async: true），让 Gemini 联网检索以下主题，` +
                `输出清晰结论、关键事实对比、潜在局限及参考来源：\n\n${topic}`,
            },
          },
        ],
      };
    }
    default:
      throw Object.assign(new Error(`Prompt not found: ${name}`), {code: -32602});
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const {id, method, params} = msg;

  if (id === undefined && typeof method === 'string') {
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' && SUPPORTED_PROTOCOLS.has(requested)
            ? requested
            : '2024-11-05';
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        });
        return;
      }
      case 'ping':
        sendResult(id, {});
        return;
      case 'tools/list':
        sendResult(id, {tools: TOOLS});
        return;
      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          sendResult(id, result);
        } catch (err) {
          sendResult(id, {
            isError: true,
            content: [{type: 'text', text: `Error: ${err?.message || String(err)}`}],
          });
        }
        return;
      }
      case 'resources/list':
        sendResult(id, {resources: RESOURCES});
        return;
      case 'resources/read': {
        const uri = params?.uri;
        const result = await handleResourceRead(uri);
        sendResult(id, result);
        return;
      }
      case 'prompts/list':
        sendResult(id, {prompts: PROMPTS});
        return;
      case 'prompts/get': {
        const result = handlePromptGet(params?.name, params?.arguments || {});
        sendResult(id, result);
        return;
      }
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, err?.code || -32603, err?.message || String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err?.message || err}`);
    return;
  }
  handleRequest(msg).catch(err => {
    process.stderr.write(`[gemini-desktop-mcp] unhandled error: ${err?.stack || err}\n`);
  });
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
