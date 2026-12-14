import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isCdpConnectionError, listCdpTargets, withGeminiSession} from './cdp.mjs';

const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 1_200_000;
const QUIET_THINKING_MS = 90_000;
const STALL_WARN_MS = 240_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_SEC = 300;
const MAX_POLL_RECONNECTS = 4;
const CONFIG_DIR = path.join(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
  'gemini-desktop',
);
const PREFS_FILE = path.join(CONFIG_DIR, 'mcp-prefs.json');
const COOLDOWNS_FILE = path.join(CONFIG_DIR, 'mcp-cooldowns.json');
const SELECTORS_FILE =
  (process.env.GEMINI_MCP_SELECTORS_FILE || '').trim() || path.join(CONFIG_DIR, 'mcp-selectors.json');

const DEFAULT_SELECTORS = {
  editor: [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'rich-textarea [role="textbox"][contenteditable="true"]',
    '.ql-editor[contenteditable="true"]',
  ],
  sendButton: [
    'button.send-button',
    'button.submit',
    'button[data-test-id="send-button"]',
    'button[aria-label*="发送"]',
    'button[aria-label*="傳送"]',
    'button[aria-label*="Send"]',
    'button[aria-label*="Submit"]',
  ],
  stopButton: [
    'button.send-button.stop',
    'button.stop',
    'button[aria-label*="停止"]',
    'button[aria-label*="Stop"]',
    'button[mattooltip*="停止"]',
    'button[mattooltip*="Stop"]',
  ],
  modelButton: [
    '[data-test-id="bard-mode-menu-button"] button',
    '[data-test-id="bard-mode-menu-button"]',
    'bard-mode-switcher button',
    'button.input-area-switch',
  ],
  thinkingTrigger: ['.cdk-overlay-pane [value="thinking_level"]'],
  newChatButton: [
    'button[aria-label*="发起新对话"]',
    'button[aria-label*="新对话"]',
    'a[aria-label*="发起新对话"]',
    'a[aria-label*="新对话"]',
    'button[aria-label*="New chat"]',
    'a[aria-label*="New chat"]',
    '[data-test-id="new-chat-button"]',
  ],
  approvalContainer: [
    'remy-confirmation-card-v2',
    '[role="dialog"]',
    '[role="alertdialog"]',
    'mat-dialog-container',
    'mat-card',
    '[data-test-id*="confirmation"]',
    '[data-test-id*="approval"]',
  ],
};

const IMAGE_VIDEO_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|avif|mp4|webm|mov|mkv)$/i;

const THINKING_ALIASES = {
  low: ['低', 'low', '快速'],
  medium: ['中', 'medium', '适中'],
  high: ['高', 'high', '详尽'],
};

let queueTail = Promise.resolve();
let runSeq = 0;
const runs = new Map(); // runId -> runRecord
const MAX_STORED_RUNS = 30;

function serialize(task) {
  const next = queueTail.then(task, task);
  queueTail = next.catch(() => {});
  return next;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function loadPrefs() {
  try {
    const raw = fs.readFileSync(PREFS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      default_model: typeof parsed?.default_model === 'string' ? parsed.default_model : '',
      default_thinking_level:
        typeof parsed?.default_thinking_level === 'string' ? parsed.default_thinking_level : '',
    };
  } catch {
    return {default_model: '', default_thinking_level: ''};
  }
}

function savePrefs(patch) {
  const cur = loadPrefs();
  const next = {
    default_model: patch.default_model !== undefined ? String(patch.default_model || '').trim() : cur.default_model,
    default_thinking_level:
      patch.default_thinking_level !== undefined
        ? String(patch.default_thinking_level || '').trim()
        : cur.default_thinking_level,
  };
  fs.mkdirSync(path.dirname(PREFS_FILE), {recursive: true});
  fs.writeFileSync(PREFS_FILE, JSON.stringify(next, null, 2) + '\n', {mode: 0o600});
  return next;
}

function loadSelectorsInfo() {
  const merged = {};
  for (const [k, arr] of Object.entries(DEFAULT_SELECTORS)) {
    merged[k] = [...arr];
  }
  const overridesApplied = [];
  let source = 'builtin';
  let error = '';
  if (fs.existsSync(SELECTORS_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(SELECTORS_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        source = 'override';
        for (const [k, val] of Object.entries(raw)) {
          if (!Object.hasOwn(DEFAULT_SELECTORS, k)) continue;
          const list = Array.isArray(val)
            ? val.map(s => String(s || '').trim()).filter(Boolean)
            : typeof val === 'string' && val.trim()
              ? [val.trim()]
              : [];
          if (list.length > 0) {
            merged[k] = [...list, ...DEFAULT_SELECTORS[k].filter(s => !list.includes(s))];
            overridesApplied.push(k);
          }
        }
      }
    } catch (err) {
      error = `Invalid selectors override JSON (${SELECTORS_FILE}): ${err?.message || err}`;
    }
  }
  return {selectors: merged, source, file: SELECTORS_FILE, overrides_applied: overridesApplied, ...(error ? {error} : {})};
}

function normalizeModelKey(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return '';
  const m = s.match(/\b(hydrogen|neon|carbon|argon|flash|pro|ultra)\b/i);
  if (m) return m[1].toLowerCase();
  if (/自动|auto/i.test(s)) return 'auto';
  return s.replace(/\s+/g, ' ');
}

function parseModelCandidates(raw) {
  if (Array.isArray(raw)) {
    return raw.map(x => String(x || '').trim()).filter(Boolean);
  }
  const str = String(raw || '').trim();
  if (!str) return [];
  return str
    .split(/[,|]+/)
    .map(x => x.trim())
    .filter(Boolean);
}

function loadCooldowns() {
  const now = Date.now();
  const active = {};
  try {
    const raw = JSON.parse(fs.readFileSync(COOLDOWNS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      let dirty = false;
      for (const [key, entry] of Object.entries(raw)) {
        const until = Number(entry?.until || 0);
        if (until > now) {
          active[key] = {
            until,
            until_iso: new Date(until).toISOString(),
            remaining_sec: Math.max(1, Math.ceil((until - now) / 1000)),
            reason: String(entry?.reason || 'rate_limited'),
          };
        } else {
          dirty = true;
        }
      }
      if (dirty) {
        saveCooldownsRaw(active);
      }
    }
  } catch {
    // no cooldown file yet
  }
  return active;
}

function saveCooldownsRaw(map) {
  try {
    const compact = {};
    for (const [k, v] of Object.entries(map)) {
      compact[k] = {until: v.until, reason: v.reason};
    }
    fs.mkdirSync(path.dirname(COOLDOWNS_FILE), {recursive: true});
    fs.writeFileSync(COOLDOWNS_FILE, JSON.stringify(compact, null, 2) + '\n', {mode: 0o600});
  } catch {
    // ignore persistence failure
  }
}

function recordModelCooldown(modelName, retryAfterSec = DEFAULT_RATE_LIMIT_COOLDOWN_SEC, reason = 'rate_limited') {
  const key = normalizeModelKey(modelName);
  if (!key) return null;
  const secs = Math.min(86_400, Math.max(30, Math.round(Number(retryAfterSec) || DEFAULT_RATE_LIMIT_COOLDOWN_SEC)));
  const until = Date.now() + secs * 1000;
  const map = loadCooldowns();
  map[key] = {until, until_iso: new Date(until).toISOString(), remaining_sec: secs, reason: String(reason).slice(0, 160)};
  saveCooldownsRaw(map);
  return {model_key: key, retry_after_sec: secs, until_iso: map[key].until_iso};
}

function getActiveCooldown(modelName, cooldowns = loadCooldowns()) {
  const key = normalizeModelKey(modelName);
  if (!key) return null;
  return cooldowns[key] || null;
}

function textFingerprint(text) {
  let hash = 0x811c9dc5;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    hash = Math.imul(hash ^ s.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function normalizeThinkingLevel(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return '';
  // Match exact or leading token first so sublabels like "低 快速、高效" never false-match "高" (高效)
  const head = v.split(/[\s·,，(（]/, 1)[0];
  if (head === '低' || head === 'low') return 'low';
  if (head === '中' || head === 'medium' || head === 'med') return 'medium';
  if (head === '高' || head === 'high') return 'high';
  for (const [canonical, aliases] of Object.entries(THINKING_ALIASES)) {
    if (aliases.some(a => v === a || v.startsWith(a))) return canonical;
  }
  return v;
}

function parseModelPill(rawPill) {
  const raw = String(rawPill || '').replace(/\s+/g, ' ').trim();
  if (!raw) return {raw: '', model: '', thinking: ''};
  // Examples: "Neon 高", "Hydrogen 中", "Hydrogen中", "Neon High", "Neon", "自动"
  const m = raw.match(/^(.*?)(?:\s+(低|中|高|low|medium|high)|(低|中|高))$/i);
  if (m) {
    const model = (m[1] || '').trim();
    const badge = (m[2] || m[3] || '').trim();
    if (model && badge) {
      return {raw, model, thinking: normalizeThinkingLevel(badge)};
    }
  }
  return {raw, model: raw, thinking: ''};
}

function pruneRuns() {
  if (runs.size <= MAX_STORED_RUNS) return;
  const keys = [...runs.keys()];
  for (const k of keys.slice(0, keys.length - MAX_STORED_RUNS)) {
    const r = runs.get(k);
    if (r && r.status !== 'running' && r.status !== 'queued') {
      runs.delete(k);
    }
  }
}

async function cdpClickPoint(session, x, y) {
  await session.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 1, y: 1});
  await session.evaluate(`(() => {
    for (const tip of document.querySelectorAll('.mat-mdc-tooltip-panel, mat-tooltip-component')) {
      tip.style.pointerEvents = 'none';
    }
  })()`);
  await session.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
  await session.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await session.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 1, y: 1});
}

async function cdpPressEscape(session) {
  await session.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await session.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
}

// Reusable in-page DOM -> Markdown extractor + live selector injection (zero innerHTML, TrustedHTML safe)
const IN_PAGE_EXTRACTORS_BODY = `
function __gdmIsVisible(el) {
  if (!(el instanceof Element)) return false;
  const st = window.getComputedStyle(el);
  if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function __gdmComputeFence(text) {
  const matches = String(text || '').match(/\`{3,}/g) || [];
  let maxLen = 2;
  for (const m of matches) {
    if (m.length > maxLen) maxLen = m.length;
  }
  return '\`'.repeat(maxLen + 1);
}

function __gdmExtractMath(el) {
  const dm = el.getAttribute?.('data-math');
  if (dm) return dm.trim();
  const ann = el.querySelector?.('annotation[encoding="application/x-tex"]');
  if (ann && ann.textContent) return ann.textContent.trim();
  return '';
}

function __gdmExtractCodeBlock(el) {
  const codeEl = el.matches?.('code') ? el : el.querySelector?.('code');
  const code = (codeEl ? codeEl.textContent : el.textContent || '').replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
  let lang = '';
  const langHeader = el.closest?.('code-block')?.querySelector?.('.code-block-decoration span, .header span');
  if (langHeader && langHeader.textContent) {
    lang = langHeader.textContent.trim().toLowerCase();
  }
  if (!lang && codeEl) {
    const m = (codeEl.className || '').match(/language-([a-z0-9_+-]+)/i);
    if (m) lang = m[1].toLowerCase();
  }
  const fence = __gdmComputeFence(code);
  return '\\n' + fence + lang + '\\n' + code + '\\n' + fence + '\\n\\n';
}

function __gdmTableToMd(table) {
  const rows = [...table.querySelectorAll('tr')].map(tr =>
    [...tr.querySelectorAll('th, td')].map(cell =>
      __gdmNodeToMd(cell).replace(/\\s+/g, ' ').replace(/\\|/g, '\\\\|').trim(),
    ),
  ).filter(r => r.length > 0);
  if (rows.length === 0) return '';
  const cols = Math.max(...rows.map(r => r.length));
  const norm = rows.map(r => {
    while (r.length < cols) r.push('');
    return r;
  });
  const lines = [
    '| ' + norm[0].join(' | ') + ' |',
    '| ' + norm[0].map(() => '---').join(' | ') + ' |',
    ...norm.slice(1).map(r => '| ' + r.join(' | ') + ' |'),
  ];
  return '\\n' + lines.join('\\n') + '\\n\\n';
}

function __gdmChildrenToMd(node, depth = 0) {
  let out = '';
  for (const child of node.childNodes) {
    out += __gdmNodeToMd(child, depth);
  }
  return out;
}

function __gdmNodeToMd(node, depth = 0) {
  if (!node) return '';
  if (node.nodeType === Node.TEXT_NODE) {
    return node.nodeValue || '';
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const tag = node.tagName.toLowerCase();
  if (tag === 'style' || tag === 'script' || tag === 'noscript' || tag === 'button' || tag === 'mat-icon') {
    return '';
  }
  if (node.matches?.('.code-block-decoration, copy-button, response-actions, .response-footer, model-thoughts, spark-thinking-steps')) {
    return '';
  }
  if (node.matches?.('.math-block, [data-math].math-block')) {
    const tex = __gdmExtractMath(node);
    return tex ? '\\n$$\\n' + tex + '\\n$$\\n\\n' : '';
  }
  if (node.matches?.('.math-inline, [data-math], .katex')) {
    const tex = __gdmExtractMath(node);
    if (tex) return node.classList.contains('katex-display') ? '\\n$$\\n' + tex + '\\n$$\\n\\n' : '$' + tex + '$';
  }
  if (tag === 'code-block') {
    const pre = node.querySelector('pre');
    return pre ? __gdmExtractCodeBlock(pre) : __gdmExtractCodeBlock(node);
  }
  if (tag === 'pre') {
    return __gdmExtractCodeBlock(node);
  }
  if (tag === 'code') {
    const txt = (node.textContent || '').replace(/\\n/g, ' ');
    return txt.includes('\`') ? '\`\` ' + txt + ' \`\`' : '\`' + txt + '\`';
  }
  if (tag === 'br') return '\\n';
  if (tag === 'hr') return '\\n---\\n\\n';
  if (tag === 'strong' || tag === 'b') {
    const inner = __gdmChildrenToMd(node, depth).trim();
    return inner ? '**' + inner + '**' : '';
  }
  if (tag === 'em' || tag === 'i') {
    const inner = __gdmChildrenToMd(node, depth).trim();
    return inner ? '*' + inner + '*' : '';
  }
  if (tag === 'del' || tag === 's') {
    const inner = __gdmChildrenToMd(node, depth).trim();
    return inner ? '~~' + inner + '~~' : '';
  }
  if (tag === 'a') {
    const href = node.getAttribute('href') || '';
    const inner = __gdmChildrenToMd(node, depth).trim();
    if (!inner) return '';
    return href && /^https?:\\/\\//i.test(href) ? '[' + inner + '](' + href + ')' : inner;
  }
  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const inner = __gdmChildrenToMd(node, depth).trim();
    return inner ? '\\n' + '#'.repeat(level) + ' ' + inner + '\\n\\n' : '';
  }
  if (tag === 'blockquote') {
    const inner = __gdmChildrenToMd(node, depth).trim();
    if (!inner) return '';
    return '\\n' + inner.split('\\n').map(l => '> ' + l).join('\\n') + '\\n\\n';
  }
  if (tag === 'table') {
    return __gdmTableToMd(node);
  }
  if (tag === 'ul' || tag === 'ol') {
    const ordered = tag === 'ol';
    const items = [...node.children].filter(c => c.tagName && c.tagName.toLowerCase() === 'li');
    const indent = '  '.repeat(depth);
    const lines = items.map((li, i) => {
      const marker = ordered ? (i + 1) + '. ' : '- ';
      const inner = __gdmChildrenToMd(li, depth + 1).trim().replace(/\\n{3,}/g, '\\n\\n');
      return indent + marker + inner.replace(/\\n/g, '\\n' + indent + '  ');
    });
    return '\\n' + lines.join('\\n') + (depth === 0 ? '\\n\\n' : '');
  }
  if (tag === 'p') {
    const inner = __gdmChildrenToMd(node, depth).trim();
    return inner ? inner + '\\n\\n' : '';
  }
  return __gdmChildrenToMd(node, depth);
}

function __gdmNormalizeMd(raw) {
  return String(raw || '')
    .replace(/\\r\\n/g, '\\n')
    .replace(/\\u200B/g, '')
    .replace(/[ \\t]+\\n/g, '\\n')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim();
}

function __gdmExtractResponse(respEl, includeThoughts = false) {
  if (!respEl) return {text: '', thoughts: '', hasCopyButton: false};
  const mdRoot =
    respEl.querySelector('message-content .markdown, message-content .markdown-main-panel, .markdown-main-panel') ||
    respEl.querySelector('message-content');
  let text = '';
  if (mdRoot) {
    text = __gdmNormalizeMd(__gdmNodeToMd(mdRoot));
    if (!text) {
      text = __gdmNormalizeMd(mdRoot.innerText || mdRoot.textContent || '');
    }
  }
  let thoughts = '';
  const th = respEl.querySelector('model-thoughts, [data-test-id="model-thoughts"], spark-thinking-steps');
  if (th) {
    thoughts = __gdmNormalizeMd(th.innerText || th.textContent || '');
  }
  const statusEl = respEl.querySelector(
    'model-thoughts button, [data-test-id="thoughts-header-button"], spark-thinking-steps .header, .thinking-status',
  );
  const statusText = statusEl ? __gdmNormalizeMd(statusEl.innerText || statusEl.textContent || '').slice(0, 120) : '';
  const copyBtn = respEl.querySelector('copy-button button, button[aria-label*="复制"], button[aria-label*="Copy"]');
  return {
    text,
    thoughts: includeThoughts ? thoughts : '',
    thoughtChars: thoughts.length,
    thoughtPreview: thoughts ? thoughts.slice(-240) : '',
    statusText,
    hasCopyButton: Boolean(copyBtn),
  };
}

function __gdmIsStopButton(btn) {
  if (!btn) return false;
  if (btn.classList.contains('stop')) return true;
  const label = (btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('mattooltip') || '');
  if (/stop|停止/i.test(label)) return true;
  if (btn.querySelector('mat-icon[fonticon="stop"], [data-mat-icon-name="stop"], .stop-icon')) return true;
  return false;
}

function __gdmFindStopButton() {
  for (const sel of __GDM_SEL.stopButton) {
    let candidates = [];
    try { candidates = document.querySelectorAll(sel); } catch { continue; }
    for (const btn of candidates) {
      if (btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') continue;
      if (__gdmIsVisible(btn) && __gdmIsStopButton(btn)) return btn;
    }
  }
  return null;
}

function __gdmFindSendButton() {
  for (const sel of __GDM_SEL.sendButton) {
    let btns = [];
    try { btns = document.querySelectorAll(sel); } catch { continue; }
    for (const btn of btns) {
      if (btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') continue;
      if (!__gdmIsVisible(btn)) continue;
      if (__gdmIsStopButton(btn)) continue;
      return btn;
    }
  }
  return null;
}

function __gdmFindEditor() {
  for (const sel of __GDM_SEL.editor) {
    let el = null;
    try { el = document.querySelector(sel); } catch { continue; }
    if (el) return el;
  }
  return null;
}

function __gdmFindModelButton() {
  for (const sel of __GDM_SEL.modelButton) {
    let el = null;
    try { el = document.querySelector(sel); } catch { continue; }
    if (el && __gdmIsVisible(el)) return el;
  }
  return null;
}

function __gdmActiveModelName() {
  const host = document.querySelector('[data-test-id="bard-mode-menu-button"]');
  const btn = (host && __gdmIsVisible(host)) ? host : __gdmFindModelButton();
  return (btn?.innerText || btn?.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
}

function __gdmDetectApprovalCard() {
  const allowRe = /^(?:allow(?: once| this time)?|always allow|confirm|approve|(?:始终|总是|仅|只)?(?:允许|确认)(?:一次|这次|此次)?)$/i;
  const denyRe = /^(?:don't allow|do not allow|deny|decline|reject|cancel|不允许|拒绝|取消)$/i;
  const waitTitleRe = /(?:waiting for your input|(?:正在)?等待(?:你|您|用户)?(?:的)?(?:输入|确认|操作|批准))/i;
  const norm = s => String(s || '').replace(/\\s+/g, ' ').replace(/[.!?:。！？：]+$/u, '').trim();

  for (const sel of __GDM_SEL.approvalContainer) {
    let nodes = [];
    try { nodes = document.querySelectorAll(sel); } catch { continue; }
    for (const card of nodes) {
      if (!__gdmIsVisible(card)) continue;
      if (card.closest('user-query, .cdk-overlay-pane gem-menu, [data-test-id="gem-mode-menu"]')) continue;
      const btns = [...card.querySelectorAll('button, [role="button"]')].filter(
        b => __gdmIsVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
      );
      let hasAllow = false;
      let hasDeny = false;
      for (const b of btns) {
        const lbl = norm(b.innerText || b.getAttribute('aria-label') || '');
        if (allowRe.test(lbl)) hasAllow = true;
        else if (denyRe.test(lbl)) hasDeny = true;
      }
      const cardText = norm(card.innerText || '');
      const hasWaitTitle = waitTitleRe.test(cardText.slice(0, 200));
      if ((hasAllow && hasDeny) || (hasWaitTitle && (hasAllow || btns.length > 0))) {
        return {visible: true, summary: cardText.slice(0, 180) || 'Confirmation dialog requires manual approval'};
      }
    }
  }
  return {visible: false, summary: ''};
}

function __gdmDetectRateLimit() {
  const limitRe = /(?:reached your (?:usage |daily |hourly |message )?limit|usage limit reached|too many requests|unusual traffic|temporarily unavailable due to high demand|已达到.*?(?:上限|限制)|达到.*?(?:使用|消息|频率)上限|请求过于频繁|异常流量)/i;
  const parseRetry = txt => {
    const h = txt.match(/(\\d+)\\s*(?:hours?|hrs?|小时|小時)/i);
    if (h) return Number(h[1]) * 3600;
    const m = txt.match(/(\\d+)\\s*(?:minutes?|mins?|分钟|分鐘)/i);
    if (m) return Number(m[1]) * 60;
    const s = txt.match(/(\\d+)\\s*(?:seconds?|secs?|秒)/i);
    if (s) return Number(s[1]);
    return 0;
  };
  const areas = [
    ...document.querySelectorAll('[role="alert"], [role="status"], mat-snack-bar-container, .mdc-snackbar__label, .error-banner, .rate-limit-banner, .quota-banner, [data-test-id*="error"], [data-test-id*="limit"]'),
  ];
  // Also check latest model-response if it is short and matches a system limit notice
  const resps = document.querySelectorAll('model-response');
  if (resps.length > 0) {
    const last = resps[resps.length - 1];
    const t = (last.innerText || '').trim();
    if (t.length > 0 && t.length < 400) areas.push(last);
  }
  for (const el of areas) {
    if (!__gdmIsVisible(el) || el.closest('user-query')) continue;
    const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!txt || txt.length > 500) continue;
    if (limitRe.test(txt)) {
      return {limited: true, message: txt.slice(0, 200), retryAfterSec: parseRetry(txt)};
    }
  }
  return {limited: false, message: '', retryAfterSec: 0};
}

function __gdmIsTaskModeActive() {
  // Check active segmented pill ("任务" / "Task") OR visible folder picker button ("文件夹" / "Folder")
  const segs = [...document.querySelectorAll('gem-segmented-button button, .gem-segmented-button-action')];
  for (const b of segs) {
    if (!__gdmIsVisible(b)) continue;
    const txt = (b.innerText || '').replace(/\\s+/g, ' ').trim();
    if (/^(任务|任務|Task|Tasks)$/i.test(txt) && b.getAttribute('aria-pressed') === 'true') {
      return true;
    }
  }
  const btns = [...document.querySelectorAll('button')];
  for (const b of btns) {
    if (!__gdmIsVisible(b)) continue;
    const txt = (b.innerText || '').replace(/\\s+/g, ' ').trim();
    const aria = b.getAttribute('aria-label') || '';
    if (/^(文件夹|資料夾|Folders?)$/i.test(txt) || /文件夹|資料夾|connected folder|attach folder/i.test(aria)) {
      return true;
    }
  }
  return false;
}
`;

const IN_PAGE_EXTRACTORS = {
  toString() {
    return `const __GDM_SEL = ${JSON.stringify(loadSelectorsInfo().selectors)};\n${IN_PAGE_EXTRACTORS_BODY}`;
  },
};

async function waitForEditorReady(session, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      const ed = __gdmFindEditor();
      return {
        hasEditor: Boolean(ed),
        hasModelBtn: Boolean(__gdmActiveModelName()),
        url: location.href,
        signedOut: location.hostname.includes('accounts.google.com'),
      };
    })()`);
    if (ready?.signedOut) {
      throw new Error('Gemini Desktop is on a sign-in page. Please sign in manually in Gemini Desktop.');
    }
    if (ready?.hasEditor) {
      if (!ready.hasModelBtn) await sleep(400);
      return ready;
    }
    await sleep(250);
  }
  throw new Error('Timed out waiting for Gemini prompt editor to become ready.');
}

async function navigateSurface(session, targetUrl) {
  await session.send('Page.navigate', {url: targetUrl});
  await sleep(700);
  await waitForEditorReady(session, 20_000);
}

async function resetToNewChat(session, surface) {
  const state = await session.evaluate(`(() => {
    ${IN_PAGE_EXTRACTORS}
    const prefix = (location.pathname.match(/^\\/u\\/\\d+(?=\\/|$)/) || [''])[0];
    return {
      url: location.href,
      pathname: location.pathname,
      prefix,
      responseCount: document.querySelectorAll('model-response').length,
      generating: Boolean(__gdmFindStopButton()),
    };
  })()`);

  if (state.generating) {
    const stopPoint = await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      const btn = __gdmFindStopButton();
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return {x: r.left + r.width / 2, y: r.top + r.height / 2};
    })()`);
    if (stopPoint) {
      await cdpClickPoint(session, stopPoint.x, stopPoint.y);
      await sleep(500);
    }
  }

  const desiredPath = surface === 'main' ? `${state.prefix}/app` : `${state.prefix}/mini`;
  if (state.responseCount === 0 && state.pathname === desiredPath) {
    return {url: state.url, reset: false};
  }

  const newChatPoint = await session.evaluate(`(() => {
    ${IN_PAGE_EXTRACTORS}
    for (const sel of __GDM_SEL.newChatButton) {
      let el = null;
      try { el = document.querySelector(sel); } catch { continue; }
      if (el && __gdmIsVisible(el)) {
        const r = el.getBoundingClientRect();
        return {x: r.left + r.width / 2, y: r.top + r.height / 2};
      }
    }
    return null;
  })()`);
  if (newChatPoint) {
    // Try fast DOM click first (10ms even on hidden /mini); fall back to CDP click if needed
    await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      for (const sel of __GDM_SEL.newChatButton) {
        let el = null;
        try { el = document.querySelector(sel); } catch { continue; }
        if (el && __gdmIsVisible(el)) {
          el.click();
          return true;
        }
      }
      return false;
    })()`);
    for (let i = 0; i < 12; i++) {
      await sleep(150);
      const afterCount = await session.evaluate(`document.querySelectorAll('model-response').length`);
      if (afterCount === 0) {
        const url = await session.evaluate('location.href');
        return {url, reset: true};
      }
      if (i === 4) {
        await cdpClickPoint(session, newChatPoint.x, newChatPoint.y);
      }
    }
  }

  // Never Page.navigate on /mini — full reload breaks MiniChat's hidden pill hydration
  if (surface === 'mini') {
    const url = await session.evaluate('location.href');
    return {url, reset: false};
  }

  await navigateSurface(session, `https://gemini.google.com${desiredPath}`);
  const url = await session.evaluate('location.href');
  return {url, reset: true};
}

// --- Model & Thinking Level Inspection / Switching ---

async function closeModelMenu(session) {
  const hadMenu = await session.evaluate(`(() => {
    const hasMenu = Boolean(document.querySelector('.cdk-overlay-pane gem-menu, .cdk-overlay-pane [data-test-id="gem-mode-menu"]'));
    if (!hasMenu) return false;
    const shield = document.querySelector('.cdk-overlay-pane .popover-click-shield, .cdk-overlay-backdrop');
    if (shield instanceof HTMLElement) shield.click();
    return true;
  })()`);
  if (!hadMenu) return;
  for (let i = 0; i < 12; i++) {
    await sleep(60);
    const stillOpen = await session.evaluate(
      `Boolean(document.querySelector('.cdk-overlay-pane gem-menu, .cdk-overlay-pane [data-test-id="gem-mode-menu"]'))`,
    );
    if (!stillOpen) return;
    if (i === 4) {
      await cdpPressEscape(session);
    }
  }
}

async function readOpenModelMenu(session) {
  const raw = await session.evaluate(`(() => {
    ${IN_PAGE_EXTRACTORS}
    const items = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane button.mat-mdc-menu-item, .cdk-overlay-pane [role="option"]')];
    let triggerEl = null;
    for (const sel of __GDM_SEL.thinkingTrigger) {
      try { triggerEl = document.querySelector(sel); } catch { continue; }
      if (triggerEl) break;
    }
    const ctrlId = triggerEl?.getAttribute('aria-controls') || '';
    const subMenuEl = ctrlId ? document.getElementById(ctrlId) : null;
    const triggerRect = triggerEl ? triggerEl.getBoundingClientRect() : null;
    return {
      activeModel: __gdmActiveModelName(),
      hasThinkingTrigger: Boolean(triggerEl),
      thinkingExpanded: triggerEl?.getAttribute('aria-expanded') === 'true',
      thinkingTriggerPoint: triggerRect && triggerRect.width > 0
        ? {x: triggerRect.left + triggerRect.width / 2, y: triggerRect.top + triggerRect.height / 2}
        : null,
      items: items.map(el => {
        const r = el.getBoundingClientRect();
        const label = (el.querySelector('.label-container .label, .mode-title, .label')?.textContent || '').trim();
        const sublabel = (el.querySelector('.label-container .sublabel, .sublabel')?.textContent || '').trim();
        const text = (label && sublabel ? label + ' ' + sublabel : (el.innerText || el.textContent || '')).replace(/\\s+/g, ' ').trim();
        const jslog = el.getAttribute('jslog') || '';
        const modeId = el.getAttribute('data-mode-id') || '';
        const isThinkingTrigger = el.getAttribute('value') === 'thinking_level';
        const isThinkingOpt = !isThinkingTrigger && (
          jslog.startsWith('323336;') ||
          Boolean(el.closest('[value="thinking_level"]')) ||
          Boolean(subMenuEl && subMenuEl.contains(el))
        );
        const locked =
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('disabled') ||
          modeId.startsWith('upsell_') ||
          Boolean(el.querySelector('[fonticon="lock"], [data-mat-icon-name="lock"]'));
        const selected =
          el.getAttribute('aria-checked') === 'true' ||
          el.getAttribute('aria-selected') === 'true' ||
          el.classList.contains('selected') ||
          el.classList.contains('is-selected') ||
          Boolean(el.querySelector('[fonticon="check"], [data-mat-icon-name="check"]'));
        return {
          text,
          label,
          sublabel,
          modeId,
          isThinkingTrigger,
          isThinkingOpt,
          locked,
          selected,
          visible: r.width > 0 && r.height > 0,
          point: {x: r.left + r.width / 2, y: r.top + r.height / 2},
        };
      }).filter(x => x.text),
    };
  })()`);

  const models = [];
  const thinkingLevels = [];
  let inThinkingSection = false;

  for (const item of raw.items) {
    if (item.isThinkingTrigger || /^(思考等级|思考等級|Thinking level)$/i.test(item.text)) {
      inThinkingSection = true;
      continue;
    }
    if (item.isThinkingOpt || inThinkingSection || /^(?:低|中|高)(?:[\s·,，]|$)|^(?:low|medium|high)\b/i.test(item.text)) {
      thinkingLevels.push({
        ...item,
        canonical: normalizeThinkingLevel(item.label || item.text),
      });
    } else {
      models.push(item);
    }
  }

  return {
    activeModel: raw.activeModel,
    hasThinkingTrigger: raw.hasThinkingTrigger,
    thinkingExpanded: raw.thinkingExpanded,
    thinkingTriggerPoint: raw.thinkingTriggerPoint,
    models,
    thinkingLevels,
  };
}

async function openModelMenuAndRead(session, {expandThinking = false} = {}) {
  const alreadyOpen = await session.evaluate(`(() => {
    const m = document.querySelector('.cdk-overlay-pane gem-menu[data-visible="true"], .cdk-overlay-pane [data-test-id="gem-mode-menu"]');
    if (!m) return false;
    const r = m.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && Boolean(m.querySelector('[role="menuitemradio"]'));
  })()`);

  if (!alreadyOpen) {
    // Wait briefly if a previous overlay is mid-detach
    await closeModelMenu(session);
    // Fast DOM click works in ~5ms even on hidden /mini windows; fall back to CDP click if needed
    const opened = await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      const btn = __gdmFindModelButton();
      if (!btn || !__gdmIsVisible(btn)) return null;
      const r = btn.getBoundingClientRect();
      btn.click();
      return {x: r.left + r.width / 2, y: r.top + r.height / 2};
    })()`);
    if (!opened) {
      throw new Error('Model switcher button not found on the current Gemini surface.');
    }

    let menuVisible = false;
    for (let i = 0; i < 10; i++) {
      await sleep(60);
      menuVisible = await session.evaluate(`(() => {
        const m = document.querySelector('.cdk-overlay-pane gem-menu[data-visible="true"], .cdk-overlay-pane [data-test-id="gem-mode-menu"]');
        if (!m) return false;
        const r = m.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && Boolean(m.querySelector('[role="menuitemradio"]'));
      })()`);
      if (menuVisible) break;
      if (i === 4) {
        await session.evaluate(`(() => {
          ${IN_PAGE_EXTRACTORS}
          __gdmFindModelButton()?.click();
        })()`);
      }
    }
    if (!menuVisible) {
      await cdpClickPoint(session, opened.x, opened.y);
      await sleep(300);
    }
  }

  let menu = await readOpenModelMenu(session);

  if (expandThinking && menu.hasThinkingTrigger && !menu.thinkingLevels.some(x => x.visible)) {
    await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      let tl = null;
      for (const sel of __GDM_SEL.thinkingTrigger) {
        try { tl = document.querySelector(sel); } catch { continue; }
        if (tl) break;
      }
      if (!tl) return false;
      tl.dispatchEvent(new MouseEvent('mouseenter', {bubbles: true}));
      tl.click();
      return true;
    })()`);
    for (let i = 0; i < 10; i++) {
      await sleep(70);
      menu = await readOpenModelMenu(session);
      if (menu.thinkingLevels.some(x => x.visible)) break;
    }
    if (!menu.thinkingLevels.some(x => x.visible) && menu.thinkingTriggerPoint) {
      await cdpClickPoint(session, menu.thinkingTriggerPoint.x, menu.thinkingTriggerPoint.y);
      await sleep(250);
      menu = await readOpenModelMenu(session);
    }
  }

  return menu;
}

async function applyModelAndThinking(session, requestedModel, requestedThinking) {
  const candidates = parseModelCandidates(requestedModel);
  const wantThinking = normalizeThinkingLevel(requestedThinking);

  let selectedModelText = '';
  let selectedThinkingText = '';
  let verifiedThinking = '';
  let fallbackFrom = '';
  const skippedModels = [];

  if (candidates.length > 0) {
    const menu = await openModelMenuAndRead(session);
    const cooldowns = loadCooldowns();
    let chosen = null;
    let chosenCandidate = '';

    for (const cand of candidates) {
      const candLower = cand.toLowerCase();
      const match = menu.models.find(m => m.text.toLowerCase().includes(candLower));
      if (!match) {
        skippedModels.push({candidate: cand, reason: 'not_found'});
        continue;
      }
      if (match.locked) {
        skippedModels.push({candidate: cand, model: match.text, reason: 'locked'});
        continue;
      }
      const cd = getActiveCooldown(match.text, cooldowns) || getActiveCooldown(cand, cooldowns);
      if (cd) {
        skippedModels.push({
          candidate: cand,
          model: match.text,
          reason: `cooldown (${cd.remaining_sec}s left)`,
          retry_after_sec: cd.remaining_sec,
        });
        continue;
      }
      chosen = match;
      chosenCandidate = cand;
      break;
    }

    if (!chosen) {
      await closeModelMenu(session);
      const cooled = skippedModels.filter(s => typeof s.retry_after_sec === 'number');
      if (cooled.length > 0 && cooled.length === skippedModels.length) {
        const minWait = Math.min(...cooled.map(s => s.retry_after_sec));
        throw new Error(
          `[RATE_LIMITED] All requested model candidate(s) (${candidates.join(', ')}) are currently in cooldown (shortest retry_after_sec=${minWait}s).`,
        );
      }
      const locked = skippedModels.filter(s => s.reason === 'locked');
      if (candidates.length === 1 && locked.length === 1) {
        throw new Error(`Model "${locked[0].model}" is locked on the current Gemini subscription.`);
      }
      throw new Error(
        `No selectable model matched [${candidates.join(', ')}]. Skipped: ${JSON.stringify(skippedModels)}. ` +
          `Available models: ${menu.models.map(m => m.text + (m.locked ? ' [locked]' : '')).join(' | ') || 'none'}`,
      );
    }

    if (skippedModels.length > 0) {
      fallbackFrom = skippedModels.map(s => `${s.candidate}(${s.reason})`).join(', ');
    }

    selectedModelText = chosen.text;
    if (!chosen.selected) {
      const wantedLower = chosenCandidate.toLowerCase();
      const clicked = await session.evaluate(`(() => {
        const modeId = ${JSON.stringify(chosen.modeId || '')};
        let target = modeId ? document.querySelector('.cdk-overlay-pane gem-menu-item[data-mode-id="' + modeId + '"]') : null;
        if (!target) {
          const wanted = ${JSON.stringify(wantedLower)};
          const items = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitemradio"]')];
          target = items.find(el => (el.innerText || el.textContent || '').toLowerCase().includes(wanted));
        }
        if (!target) return false;
        target.click();
        return true;
      })()`);
      if (!clicked && chosen.visible) {
        await cdpClickPoint(session, chosen.point.x, chosen.point.y);
      }
      await sleep(280);
      await closeModelMenu(session);
    } else if (!wantThinking) {
      await closeModelMenu(session);
    }
  }

  if (wantThinking) {
    const menu = await openModelMenuAndRead(session, {expandThinking: true});
    if (menu.thinkingLevels.length > 0) {
      const aliases = THINKING_ALIASES[wantThinking] || [wantThinking];
      const match =
        menu.thinkingLevels.find(lvl => lvl.canonical === wantThinking) ||
        menu.thinkingLevels.find(lvl => {
          const lbl = (lvl.label || lvl.text).toLowerCase().trim();
          return aliases.some(a => lbl === a || lbl.startsWith(a));
        });
      if (!match) {
        await closeModelMenu(session);
        throw new Error(
          `Thinking level "${requestedThinking}" not found. Available levels: ${menu.thinkingLevels.map(l => l.text).join(' | ')}`,
        );
      }
      selectedThinkingText = match.text;
      if (match.selected) {
        verifiedThinking = match.canonical || wantThinking;
        await closeModelMenu(session);
      } else {
        const clicked = await session.evaluate(`(() => {
          const wantLabel = ${JSON.stringify(match.label || '')};
          const items = [...document.querySelectorAll('.cdk-overlay-pane gem-menu-item[role="menuitemradio"]')]
            .filter(el => (el.getAttribute('jslog') || '').startsWith('323336;') || Boolean(el.closest('[value="thinking_level"]')));
          const target = items.find(el => (el.querySelector('.label')?.textContent || '').trim() === wantLabel);
          if (!target) return false;
          target.click();
          return true;
        })()`);
        if (!clicked && match.visible) {
          await cdpClickPoint(session, match.point.x, match.point.y);
        }
        await sleep(280);
        await closeModelMenu(session);

        // Verify the thinking level actually switched
        const checkPill = parseModelPill(
          await session.evaluate(`(() => { ${IN_PAGE_EXTRACTORS} return __gdmActiveModelName(); })()`),
        );
        if (checkPill.thinking === wantThinking) {
          verifiedThinking = wantThinking;
        } else {
          const verifyMenu = await openModelMenuAndRead(session, {expandThinking: true});
          const activeOpt = verifyMenu.thinkingLevels.find(l => l.selected);
          verifiedThinking = activeOpt?.canonical || '';
          await closeModelMenu(session);
          if (verifiedThinking && verifiedThinking !== wantThinking) {
            throw new Error(
              `Requested thinking_level="${wantThinking}" but Gemini remained on "${verifiedThinking}" (${activeOpt?.text || 'unknown'}).`,
            );
          }
        }
      }
    } else {
      await closeModelMenu(session);
    }
  }

  // Always determine active model & verified thinking level for self-reporting
  const rawPill = await session.evaluate(`(() => { ${IN_PAGE_EXTRACTORS} return __gdmActiveModelName(); })()`);
  const parsedPill = parseModelPill(rawPill);
  if (!verifiedThinking) {
    if (parsedPill.thinking) {
      verifiedThinking = parsedPill.thinking;
    } else {
      // Pill omits default level badge (e.g. "low") — read exact selected thinking item quickly
      const inspectMenu = await openModelMenuAndRead(session, {expandThinking: true}).catch(() => null);
      if (inspectMenu) {
        const activeOpt = inspectMenu.thinkingLevels.find(l => l.selected);
        verifiedThinking = activeOpt?.canonical || '';
        await closeModelMenu(session);
      }
    }
  }

  return {
    active_model: parsedPill.model || rawPill,
    ...(verifiedThinking ? {active_thinking_level: verifiedThinking} : {}),
    ...(selectedModelText ? {matched_model: selectedModelText} : {}),
    ...(selectedThinkingText ? {matched_thinking_level: selectedThinkingText} : {}),
    ...(fallbackFrom ? {fallback_from: fallbackFrom} : {}),
    ...(skippedModels.length > 0 ? {skipped_models: skippedModels} : {}),
  };
}

// --- Chat / Task Mode & Connected Folder Selection ---

async function setChatOrTaskMode(session, desiredMode, folderName) {
  const targetMode = folderName ? 'task' : desiredMode;
  if (!targetMode) return {mode: 'unchanged'};

  const cur = await session.evaluate(`(() => {
    ${IN_PAGE_EXTRACTORS}
    return {
      isTask: __gdmIsTaskModeActive(),
      responseCount: document.querySelectorAll('model-response').length,
    };
  })()`);

  const wantTask = targetMode === 'task';
  if (cur.isTask !== wantTask) {
    if (cur.responseCount > 0) {
      throw new Error(
        `Cannot switch between Chat and Task mode mid-conversation. Pass new_chat: true to start a fresh ${targetMode} session.`,
      );
    }

    // Try clicking the visible "任务"/"Task" (or "对话"/"Chat") segmented button via fast DOM click first, else Ctrl+.
    const toggleRes = await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      const wantTask = ${JSON.stringify(wantTask)};
      const re = wantTask ? /^(任务|任務|Task|Tasks)$/i : /^(对话|對話|Chat)$/i;
      const btns = [...document.querySelectorAll('gem-segmented-button button, .gem-segmented-button-action, button')];
      for (const b of btns) {
        if (!__gdmIsVisible(b)) continue;
        const txt = (b.innerText || '').replace(/\\s+/g, ' ').trim();
        if (re.test(txt)) {
          const r = b.getBoundingClientRect();
          b.click();
          return {clicked: true, x: r.left + r.width / 2, y: r.top + r.height / 2};
        }
      }
      return null;
    })()`);

    if (!toggleRes) {
      await session.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: '.',
        code: 'Period',
        windowsVirtualKeyCode: 190,
        modifiers: 2, // Ctrl+.
      });
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: '.',
        code: 'Period',
        windowsVirtualKeyCode: 190,
        modifiers: 2,
      });
    }
    await sleep(550);

    let afterToggle = await session.evaluate(`(() => { ${IN_PAGE_EXTRACTORS} return __gdmIsTaskModeActive(); })()`);
    if (wantTask && !afterToggle && toggleRes) {
      await cdpClickPoint(session, toggleRes.x, toggleRes.y);
      await sleep(550);
      afterToggle = await session.evaluate(`(() => { ${IN_PAGE_EXTRACTORS} return __gdmIsTaskModeActive(); })()`);
    }
    if (wantTask && !afterToggle) {
      throw new Error(
        'Could not activate Task mode. Make sure the Gemini Desktop main window is open on a new chat and Task mode is enabled.',
      );
    }
  }

  let selectedFolder = '';
  if (wantTask && folderName) {
    const folderBtnRes = await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      const btns = [...document.querySelectorAll('button')];
      for (const b of btns) {
        if (!__gdmIsVisible(b)) continue;
        const txt = (b.innerText || '').replace(/\\s+/g, ' ').trim();
        const aria = b.getAttribute('aria-label') || '';
        if (/^(文件夹|資料夾|Folders?)$/i.test(txt) || /文件夹|資料夾|connected folder|attach folder/i.test(aria)) {
          const r = b.getBoundingClientRect();
          b.click();
          return {x: r.left + r.width / 2, y: r.top + r.height / 2};
        }
      }
      return null;
    })()`);

    if (!folderBtnRes) {
      throw new Error(
        'Folder dropdown button not found in Task mode (note: connected folders only appear in the main window /app, not /mini).',
      );
    }

    await sleep(400);

    const wantedLower = String(folderName).trim().toLowerCase();
    const scanFolders = () =>
      session.evaluate(`(() => {
        ${IN_PAGE_EXTRACTORS}
        const wanted = ${JSON.stringify(wantedLower)};
        const candidates = [...document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane mat-list-item, .cdk-overlay-pane li')];
        const available = [];
        let match = null;
        for (const el of candidates) {
          if (!__gdmIsVisible(el)) continue;
          const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
          if (!txt || /搜索文件夹|添加新文件夹|Search folders|Add new folder/i.test(txt)) continue;
          available.push(txt);
          if (!match && txt.toLowerCase().includes(wanted)) {
            const r = el.getBoundingClientRect();
            match = {text: txt, point: {x: r.left + r.width / 2, y: r.top + r.height / 2}};
          }
        }
        return {available, match};
      })()`);

    let scan = await scanFolders();
    if (!scan?.available?.length) {
      await cdpClickPoint(session, folderBtnRes.x, folderBtnRes.y);
      await sleep(400);
      scan = await scanFolders();
    }

    if (!scan?.match) {
      await cdpPressEscape(session);
      throw new Error(
        `Folder "${folderName}" not found in Task folder list. Available connected folders: ${(scan?.available || []).join(' | ') || 'none'}`,
      );
    }

    const picked = await session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      const wanted = ${JSON.stringify(wantedLower)};
      const candidates = [...document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane mat-list-item, .cdk-overlay-pane li')];
      for (const el of candidates) {
        if (!__gdmIsVisible(el)) continue;
        const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (!txt || /搜索文件夹|添加新文件夹|Search folders|Add new folder/i.test(txt)) continue;
        if (txt.toLowerCase().includes(wanted)) {
          el.click();
          return true;
        }
      }
      return false;
    })()`);
    if (!picked) {
      await cdpClickPoint(session, scan.match.point.x, scan.match.point.y);
    }
    await sleep(350);
    selectedFolder = scan.match.text;
  }

  return {mode: targetMode, ...(selectedFolder ? {folder: selectedFolder} : {})};
}

// --- Local File & Image Upload via CDP DOM.setFileInputFiles ---

async function attachLocalFiles(session, filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return [];

  const resolved = [];
  for (const fp of filePaths) {
    const abs = path.resolve(String(fp || '').trim());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Attachment file not found or not a regular file: ${abs}`);
    }
    resolved.push(abs);
  }

  await session.send('DOM.enable');
  const doc = await session.send('DOM.getDocument', {depth: 1});
  const rootId = doc?.root?.nodeId;
  if (!rootId) throw new Error('Failed to get DOM root for file upload');

  const query = await session.send('DOM.querySelectorAll', {
    nodeId: rootId,
    selector: 'input[type="file"]',
  });
  const nodeIds = query?.nodeIds || [];
  if (nodeIds.length === 0) {
    throw new Error('No <input type="file"> element found on the Gemini page.');
  }

  // Classify inputs by accept attribute
  let mediaInputId = null;
  let docInputId = null;
  for (const nid of nodeIds) {
    const attrsRes = await session.send('DOM.getAttributes', {nodeId: nid}).catch(() => ({attributes: []}));
    const attrs = attrsRes?.attributes || [];
    let accept = '';
    for (let i = 0; i < attrs.length; i += 2) {
      if (attrs[i] === 'accept') accept = attrs[i + 1] || '';
    }
    if (!mediaInputId && accept.includes('image/')) {
      mediaInputId = nid;
    } else if (!docInputId && accept) {
      docInputId = nid;
    }
  }
  const fallbackId = docInputId || mediaInputId || nodeIds[0];

  const mediaFiles = resolved.filter(f => IMAGE_VIDEO_EXT_RE.test(f));
  const otherFiles = resolved.filter(f => !IMAGE_VIDEO_EXT_RE.test(f));

  if (mediaFiles.length > 0) {
    await session.send('DOM.setFileInputFiles', {
      nodeId: mediaInputId || fallbackId,
      files: mediaFiles,
    });
    await sleep(300);
  }
  if (otherFiles.length > 0) {
    await session.send('DOM.setFileInputFiles', {
      nodeId: docInputId || fallbackId,
      files: otherFiles,
    });
    await sleep(300);
  }

  // Wait for upload spinners to settle (up to 15s)
  const uploadDeadline = Date.now() + 15_000;
  await sleep(600);
  while (Date.now() < uploadDeadline) {
    const uploading = await session.evaluate(`(() => {
      const spinners = document.querySelectorAll(
        'uploader-file-preview mat-progress-spinner, uploader-file-preview .loading, [class*="upload"] mat-progress-spinner, [aria-label*="上传中"], [aria-label*="Uploading"]',
      );
      for (const s of spinners) {
        const r = s.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
      return false;
    })()`);
    if (!uploading) break;
    await sleep(300);
  }

  return resolved;
}

// --- Delete Conversation (Same-origin RPC GzXR5e with native fallback) ---

function extractConversationId(urlOrId) {
  const s = String(urlOrId || '').trim();
  if (!s) return '';
  if (/^c_[a-f0-9]+$/i.test(s)) return s;
  if (/^[a-f0-9]{10,}$/i.test(s)) return `c_${s}`;
  const m = s.match(/\/(?:app|mini)\/([a-f0-9]{8,})/i);
  return m ? `c_${m[1]}` : '';
}

async function deleteConversationOnPage(session, convId) {
  return session.evaluate(`(async () => {
    try {
      const wiz = window.WIZ_global_data || {};
      const at = wiz.SNlM0e;
      if (!at) return {ok: false, error: 'missing_wiz_token'};
      const prefix = (location.pathname.match(/^\\/u\\/\\d+(?=\\/|$)/) || [''])[0];
      const args = JSON.stringify([${JSON.stringify(convId)}]);
      const freq = JSON.stringify([[['GzXR5e', args, null, 'generic']]]);
      const body = 'f.req=' + encodeURIComponent(freq) + '&at=' + encodeURIComponent(at) + '&';
      const reqid = 100000 + (Math.floor(performance.now()) % 800000);
      const url = location.origin + prefix + '/_/BardChatUi/data/batchexecute?rpcids=GzXR5e'
        + '&source-path=' + encodeURIComponent(prefix + '/app')
        + '&bl=' + encodeURIComponent(wiz.cfb2h || '')
        + '&f.sid=' + encodeURIComponent(wiz.FdrFJe || '')
        + '&hl=en&_reqid=' + reqid + '&rt=c';
      const resp = await fetch(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'},
        body,
        credentials: 'include',
      });
      const text = await resp.text();
      const ok = resp.ok && text.includes('wrb.fr') && !text.includes('null,null,null,null,null,null,null');
      return {ok: resp.ok && text.includes('wrb.fr'), status: resp.status, rpc: 'GzXR5e', deleted_id: ${JSON.stringify(convId)}};
    } catch (e) {
      return {ok: false, error: String(e)};
    }
  })()`);
}

// --- Quota RPC ---

async function fetchQuotaOnPage(session) {
  return session.evaluate(`(async () => {
    try {
      const wiz = window.WIZ_global_data || {};
      const at = wiz.SNlM0e;
      if (!at) return null;
      const prefix = (location.pathname.match(/^\\/u\\/\\d+(?=\\/|$)/) || [''])[0];
      const freq = JSON.stringify([[['jSf9Qc', '[]', null, 'generic']]]);
      const body = 'f.req=' + encodeURIComponent(freq) + '&at=' + encodeURIComponent(at) + '&';
      const reqid = 100000 + (Math.floor(performance.now()) % 800000);
      const url = location.origin + prefix + '/_/BardChatUi/data/batchexecute?rpcids=jSf9Qc'
        + '&source-path=' + encodeURIComponent(prefix + '/usage')
        + '&bl=' + encodeURIComponent(wiz.cfb2h || '')
        + '&f.sid=' + encodeURIComponent(wiz.FdrFJe || '')
        + '&hl=en&_reqid=' + reqid + '&rt=c';
      const resp = await fetch(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'},
        body,
        credentials: 'include',
      });
      if (!resp.ok) return null;
      const text = await resp.text();
      const idx = text.indexOf('[["wrb.fr"');
      if (idx < 0) return null;
      let depth = 0, inStr = false, esc = false, end = -1;
      for (let i = idx; i < text.length; i++) {
        const c = text[i];
        if (inStr) { if (esc) esc = false; else if (c === '\\\\') esc = true; else if (c === '"') inStr = false; }
        else if (c === '"') inStr = true;
        else if (c === '[') depth++;
        else if (c === ']') { depth--; if (depth === 0) { end = i; break; } }
      }
      if (end < 0) return null;
      const outer = JSON.parse(text.slice(idx, end + 1));
      for (const item of outer) {
        if (Array.isArray(item) && item[0] === 'wrb.fr' && typeof item[2] === 'string') {
          const payload = JSON.parse(item[2]);
          if (!Array.isArray(payload)) continue;
          const list = payload.find(a => Array.isArray(a) && a.some(x => Array.isArray(x) && x.length >= 4 && typeof x[1] === 'number' && typeof x[2] === 'number'));
          if (!list) continue;
          const out = {};
          for (const entry of list) {
            if (!Array.isArray(entry) || entry.length < 4) continue;
            const pct = Math.min(100, Math.max(0, Math.round(entry[1] * 100)));
            const resetEpoch = Array.isArray(entry[3]?.[0]) ? entry[3][0][0] : null;
            const resetAt = typeof resetEpoch === 'number' ? new Date(resetEpoch * 1000).toISOString() : null;
            if (entry[2] === 1) out.five_hour = {used_percent: pct, reset_at: resetAt};
            if (entry[2] === 2) out.weekly = {used_percent: pct, reset_at: resetAt};
          }
          return out;
        }
      }
      return null;
    } catch {
      return null;
    }
  })()`);
}

// --- Surface Resolution ---

async function resolveSurface(requestedSurface, {requireMain = false, preferMain = false} = {}) {
  const {targets} = await listCdpTargets();
  const pages = targets.filter(
    t => t && t.type === 'page' && typeof t.url === 'string' && t.url.includes('gemini.google.com'),
  );
  const isMini = t => /^https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/mini(?:\/|\?|$)/.test(t.url);
  const hasMini = pages.some(isMini);
  const hasMain = pages.some(t => !isMini(t));

  if (requireMain) {
    if (!hasMain) {
      throw new Error(
        'Task mode / folder selection requires the Gemini Desktop main window, which is currently closed. ' +
          'Click the Gemini tray icon to show the main window (minimizing it afterwards is fine), or use mode: "chat".',
      );
    }
    return 'main';
  }

  if (requestedSurface === 'main') {
    if (hasMain) return 'main';
    if (hasMini) return 'mini';
  }
  if (requestedSurface === 'mini') {
    if (hasMini) return 'mini';
    if (hasMain) return 'main';
  }

  // Heavy requests (file attachments, long prompts, high thinking) are far more reliable on main when open
  if (preferMain && hasMain) {
    return 'main';
  }

  // 'auto': prefer hydrated mini so we don't disturb main window; fall back to main
  if (hasMini) {
    try {
      const miniHealthy = await withGeminiSession('mini', async session => {
        return session.evaluate(`(() => {
          ${IN_PAGE_EXTRACTORS}
          return Boolean(__gdmFindEditor() && __gdmActiveModelName());
        })()`);
      });
      if (miniHealthy) return 'mini';
    } catch {}
  }
  if (hasMain) return 'main';
  if (hasMini) return 'mini';
  throw new Error('No Gemini Desktop page target found via CDP.');
}

// --- Exported MCP Operations ---

export async function getGeminiStatus({deep = false} = {}) {
  const {endpoint, targets} = await listCdpTargets();
  const geminiPages = targets.filter(
    t => t && t.type === 'page' && typeof t.url === 'string' && t.url.includes('gemini.google.com'),
  );

  const surfaces = [];
  let quota = null;
  const selInfo = loadSelectorsInfo();
  const activeCooldowns = loadCooldowns();

  for (const target of geminiPages) {
    const isMini = /^https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/mini(?:\/|\?|$)/.test(target.url);
    const kind = isMini ? 'mini' : 'main';
    try {
      const details = await withGeminiSession(
        kind,
        async session => {
          const info = await session.evaluate(`(() => {
            ${IN_PAGE_EXTRACTORS}
            const approval = __gdmDetectApprovalCard();
            const rateLimit = __gdmDetectRateLimit();
            return {
              url: location.href,
              title: document.title,
              visibility: document.visibilityState,
              signed_in: !location.hostname.includes('accounts.google.com'),
              model_raw: __gdmActiveModelName(),
              model_button_ready: Boolean(__gdmFindModelButton()),
              task_mode: __gdmIsTaskModeActive(),
              generating: Boolean(__gdmFindStopButton()),
              response_count: document.querySelectorAll('model-response').length,
              editor_ready: Boolean(__gdmFindEditor()),
              approval_card_visible: approval.visible,
              ...(approval.visible ? {approval_summary: approval.summary} : {}),
              rate_limited: rateLimit.limited,
              ...(rateLimit.limited ? {rate_limit_message: rateLimit.message} : {}),
            };
          })()`);
          if (!quota) {
            quota = await fetchQuotaOnPage(session);
          }
          const parsed = parseModelPill(info.model_raw);
          const {model_raw, ...rest} = info;
          let doctor = undefined;
          let verifiedThinking = info.task_mode ? 'auto' : parsed.thinking || 'default';
          if (deep && info.signed_in && info.model_button_ready) {
            try {
              const menu = await openModelMenuAndRead(session, {expandThinking: true});
              await closeModelMenu(session);
              const activeOpt = menu.thinkingLevels.find(t => t.selected);
              if (!info.task_mode && activeOpt?.canonical) {
                verifiedThinking = activeOpt.canonical;
              }
              doctor = {
                ok: Boolean(info.editor_ready && menu.models.length > 0 && !info.rate_limited && !info.approval_card_visible),
                menu_open_ok: menu.models.length > 0,
                models_count: menu.models.length,
                unlocked_models: menu.models.filter(m => !m.locked).map(m => m.text),
                locked_models: menu.models.filter(m => m.locked).map(m => m.text),
                thinking_levels_count: menu.thinkingLevels.length,
                active_thinking_level: activeOpt?.canonical || verifiedThinking,
              };
            } catch (docErr) {
              doctor = {ok: false, menu_open_ok: false, error: docErr?.message || String(docErr)};
            }
          }
          return {
            ...rest,
            model: parsed.model || model_raw,
            thinking_level: verifiedThinking,
            ...(doctor ? {doctor} : {}),
          };
        },
        {emulateFocus: Boolean(deep)},
      );
      surfaces.push({surface: kind, ...details});
    } catch (err) {
      surfaces.push({surface: kind, url: target.url, error: err?.message || String(err)});
    }
  }

  const recentRuns = [...runs.values()].slice(-5).map(r => ({
    run_id: r.id,
    status: r.status,
    surface: r.surface,
    started_at: r.startedAt,
    elapsed_ms: (r.finishedAt || Date.now()) - r.startedAt,
  }));

  return {
    connected: true,
    cdp_endpoint: endpoint.httpBase,
    cdp_source: endpoint.source,
    saved_defaults: loadPrefs(),
    selectors: {
      source: selInfo.source,
      file: selInfo.file,
      overrides_applied: selInfo.overrides_applied,
      ...(selInfo.error ? {error: selInfo.error} : {}),
    },
    active_cooldowns: activeCooldowns,
    surfaces,
    quota,
    recent_runs: recentRuns,
  };
}

export async function listGeminiModels({surface = 'auto'} = {}) {
  return serialize(async () => {
    const resolved = await resolveSurface(surface);
    return withGeminiSession(
      resolved,
      async session => {
        const menu = await openModelMenuAndRead(session);
        await closeModelMenu(session);
        const parsed = parseModelPill(menu.activeModel);
        const selectedThinking = menu.thinkingLevels.find(t => t.selected);
        return {
          surface: resolved,
          active_model: parsed.model || menu.activeModel,
          active_thinking_level: selectedThinking?.canonical || parsed.thinking || '',
          models: menu.models.map(({text, selected, locked}) => ({
            name: text,
            selected,
            ...(locked ? {locked: true} : {}),
          })),
          thinking_levels: menu.thinkingLevels.map(({text, canonical, selected}) => ({
            name: text,
            level: canonical,
            selected,
          })),
          saved_defaults: loadPrefs(),
        };
      },
      {emulateFocus: true},
    );
  });
}

export async function setGeminiModel({model = '', thinking_level = '', surface = 'auto'} = {}) {
  const cleanModel = String(model || '').trim();
  const cleanThinking = normalizeThinkingLevel(thinking_level);
  if (!cleanModel && !cleanThinking) {
    throw new Error('Provide at least one of `model` or `thinking_level`.');
  }

  return serialize(async () => {
    const resolved = await resolveSurface(surface);
    const applied = await withGeminiSession(
      resolved,
      async session => applyModelAndThinking(session, cleanModel, cleanThinking),
      {emulateFocus: true},
    );
    const saved = savePrefs({
      ...(cleanModel ? {default_model: cleanModel} : {}),
      ...(cleanThinking ? {default_thinking_level: cleanThinking} : {}),
    });
    return {
      surface: resolved,
      ...applied,
      saved_defaults: saved,
    };
  });
}

export async function deleteGeminiChat({conversation_url = '', surface = 'auto'} = {}) {
  return serialize(async () => {
    const resolved = await resolveSurface(surface);
    return withGeminiSession(
      resolved,
      async session => {
        let convId = extractConversationId(conversation_url);
        let curUrl = await session.evaluate('location.href');
        if (!convId) {
          convId = extractConversationId(curUrl);
        }
        if (!convId) {
          throw new Error(
            `No conversation ID found in "${conversation_url || curUrl}". Pass a full Gemini conversation URL (https://gemini.google.com/app/<id>) or hex ID.`,
          );
        }

        const res = await deleteConversationOnPage(session, convId);
        // If we just deleted the currently open conversation, reset surface to a fresh chat
        if (res.ok && extractConversationId(curUrl) === convId) {
          await resetToNewChat(session, resolved).catch(() => {});
        }
        return {surface: resolved, ...res};
      },
      {emulateFocus: true},
    );
  });
}

export async function newGeminiChat({surface = 'auto'} = {}) {
  return serialize(async () => {
    const resolved = await resolveSurface(surface);
    return withGeminiSession(
      resolved,
      async session => {
        const res = await resetToNewChat(session, resolved);
        const model = await session.evaluate(`(() => { ${IN_PAGE_EXTRACTORS} return __gdmActiveModelName(); })()`);
        return {surface: resolved, ...res, model};
      },
      {emulateFocus: true},
    );
  });
}

export async function readLastResponses({surface = 'main', turns = 1, include_thoughts = false} = {}) {
  const limit = Math.min(20, Math.max(1, Number(turns) || 1));
  const resolved = await resolveSurface(surface);
  return withGeminiSession(resolved, async session => {
    return session.evaluate(`(() => {
      ${IN_PAGE_EXTRACTORS}
      const resps = [...document.querySelectorAll('model-response')];
      const queries = [...document.querySelectorAll('user-query')];
      const count = ${limit};
      const start = Math.max(0, resps.length - count);
      const items = [];
      for (let i = start; i < resps.length; i++) {
        const extracted = __gdmExtractResponse(resps[i], ${Boolean(include_thoughts)});
        const q = queries[i];
        items.push({
          turn: i + 1,
          user: q ? __gdmNormalizeMd(q.innerText || '') : '',
          assistant: extracted.text,
          ...(extracted.thoughts ? {thoughts: extracted.thoughts} : {}),
        });
      }
      return {
        surface: ${JSON.stringify(resolved)},
        url: location.href,
        title: document.title,
        model: __gdmActiveModelName(),
        task_mode: __gdmIsTaskModeActive(),
        generating: Boolean(__gdmFindStopButton()),
        total_responses: resps.length,
        turns: items,
      };
    })()`);
  });
}

async function executeAsk(opts, runRecord = null) {
  const {
    prompt,
    new_chat = false,
    conversation_url = '',
    model = '',
    thinking_level = '',
    mode = '',
    folder = '',
    files = [],
    ephemeral = false,
    include_thoughts = false,
    surface = 'auto',
    timeout_ms = DEFAULT_TIMEOUT_MS,
  } = opts;

  const cleanPrompt = String(prompt ?? '').trim();
  if (!cleanPrompt) {
    throw new Error('`prompt` must be a non-empty string.');
  }

  const prefs = loadPrefs();
  const effectiveModel =
    Array.isArray(model) && model.length > 0
      ? model
      : String(model || prefs.default_model || '').trim();
  const effectiveThinking = normalizeThinkingLevel(thinking_level || prefs.default_thinking_level || '');
  const wantMode = folder ? 'task' : String(mode || '').trim().toLowerCase();
  const requireMain = wantMode === 'task' || Boolean(folder) || Boolean(conversation_url);
  const preferMain = Boolean(
    (Array.isArray(files) && files.length > 0) ||
      cleanPrompt.length > 800 ||
      effectiveThinking === 'high',
  );
  const needNewChat = Boolean(new_chat || wantMode === 'task' || folder || ephemeral);
  const maxWaitMs = Math.min(MAX_TIMEOUT_MS, Math.max(15_000, Number(timeout_ms) || DEFAULT_TIMEOUT_MS));

  const resolved = await resolveSurface(surface, {requireMain, preferMain});
  if (runRecord) {
    runRecord.surface = resolved;
    runRecord.status = 'running';
    runRecord.phase = 'preparing';
    runRecord.lastProgressAt = Date.now();
  }

  return withGeminiSession(
    resolved,
    async session => {
      if (runRecord?.cancelled) throw new Error('Run cancelled before starting.');

      // 1. Navigate to target URL or start a fresh chat
      if (conversation_url) {
        let parsed;
        try {
          parsed = new URL(conversation_url);
        } catch {
          throw new Error(`Invalid conversation_url: ${conversation_url}`);
        }
        if (parsed.hostname !== 'gemini.google.com') {
          throw new Error('conversation_url must be on https://gemini.google.com');
        }
        const curUrl = await session.evaluate('location.href');
        if (curUrl !== parsed.href) {
          await navigateSurface(session, parsed.href);
        }
      } else if (needNewChat) {
        await resetToNewChat(session, resolved);
      } else {
        await waitForEditorReady(session, 15_000);
      }

      if (resolved === 'mini') {
        const hasModel = await session.evaluate(`(() => { ${IN_PAGE_EXTRACTORS} return Boolean(__gdmActiveModelName()); })()`);
        if (!hasModel) {
          throw new Error(
            'Gemini MiniChat surface is not hydrated (model selector missing). ' +
              'Open the Gemini main window or toggle MiniChat once, or pass surface: "main".',
          );
        }
      }

      // 2. Ensure not busy
      const busy = await session.evaluate(`(() => { ${IN_PAGE_EXTRACTORS} return Boolean(__gdmFindStopButton()); })()`);
      if (busy) {
        throw new Error(
          `Gemini Desktop (${resolved}) is currently generating a response. Wait for it to finish, call gemini_cancel_run, or pass new_chat: true.`,
        );
      }

      // 3. Optional Chat/Task mode + connected folder
      let modeInfo = {};
      if (wantMode || folder) {
        modeInfo = await setChatOrTaskMode(session, wantMode || 'chat', folder);
      }

      // 4. Optional model & thinking level switch (Task mode manages thinking automatically)
      const appliedThinking = wantMode === 'task' ? '' : effectiveThinking;
      const appliedModelInfo = await applyModelAndThinking(session, effectiveModel, appliedThinking);
      const verifiedThinkingLevel = wantMode === 'task' ? 'auto' : appliedModelInfo.active_thinking_level || '';
      if (runRecord) {
        if (appliedModelInfo.active_model) runRecord.model = appliedModelInfo.active_model;
        if (verifiedThinkingLevel) runRecord.thinkingLevel = verifiedThinkingLevel;
      }

      // 5. Optional local file/image attachments via CDP DOM.setFileInputFiles
      let attachedFiles = [];
      if (Array.isArray(files) && files.length > 0) {
        attachedFiles = await attachLocalFiles(session, files);
      }

      // 6. Focus editor, clear draft, insert prompt via genuine CDP Input.insertText, click Send
      const pre = await session.evaluate(`(() => {
        ${IN_PAGE_EXTRACTORS}
        const editor = __gdmFindEditor();
        if (!editor) return {ok: false, error: 'Prompt editor not found'};
        editor.scrollIntoView?.({block: 'nearest'});
        const r = editor.getBoundingClientRect();
        return {
          ok: true,
          prevCount: document.querySelectorAll('model-response').length,
          prevQueryCount: document.querySelectorAll('user-query').length,
          edPoint: {x: r.left + Math.min(24, r.width / 2), y: r.top + Math.min(14, r.height / 2)},
        };
      })()`);
      if (!pre?.ok) {
        throw new Error(`Failed to locate prompt editor: ${pre?.error || 'unknown error'}`);
      }

      await session.evaluate(`(() => {
        ${IN_PAGE_EXTRACTORS}
        const ed = __gdmFindEditor();
        if (ed) {
          ed.focus();
          ed.click();
        }
      })()`);
      await session.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers: 2,
      });
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers: 2,
      });
      await session.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
      await sleep(80);
      await session.send('Input.insertText', {text: cleanPrompt});

      const sendResult = await session.evaluate(`(async () => {
        ${IN_PAGE_EXTRACTORS}
        let sendBtn = null;
        let lastRect = null;
        let stableCount = 0;
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 100));
          sendBtn = __gdmFindSendButton();
          if (!sendBtn) {
            lastRect = null;
            stableCount = 0;
            continue;
          }
          sendBtn.scrollIntoView?.({block: 'nearest', inline: 'nearest'});
          const r = sendBtn.getBoundingClientRect();
          if (lastRect && Math.abs(r.left - lastRect.left) < 1 && Math.abs(r.top - lastRect.top) < 1) {
            stableCount++;
            if (stableCount >= 2) break;
          } else {
            stableCount = 0;
          }
          lastRect = {left: r.left, top: r.top, width: r.width, height: r.height};
        }
        if (!sendBtn) return {ok: false, error: 'Send button did not become available'};
        const r = sendBtn.getBoundingClientRect();
        return {
          ok: true,
          sendPoint: {x: r.left + r.width / 2, y: r.top + r.height / 2},
        };
      })()`);

      if (!sendResult?.ok || !sendResult.sendPoint) {
        throw new Error(`Failed to send prompt: ${sendResult?.error || 'send button unavailable'}`);
      }

      if (runRecord) {
        runRecord.phase = 'submitting';
        runRecord.lastProgressAt = Date.now();
      }
      const domSent = await session.evaluate(`(() => {
        ${IN_PAGE_EXTRACTORS}
        const b = __gdmFindSendButton();
        if (!b) return false;
        b.click();
        return true;
      })()`);
      if (!domSent) {
        await cdpClickPoint(session, sendResult.sendPoint.x, sendResult.sendPoint.y);
      }

      const prevCount = pre.prevCount;
      const prevQueryCount = pre.prevQueryCount;
      const startedAt = Date.now();
      const deadline = startedAt + maxWaitMs;

      let seenActivity = false;
      let retriedSend = false;
      let lastText = '';
      let lastHash = '';
      let lastUrl = '';
      let lastGenerating = false;
      let lastThoughtChars = 0;
      let stableSince = 0;
      let stablePolls = 0;
      let reconnectCount = 0;
      let approvalSeenSince = 0;

      // 7. Poll until generation finishes (or cancelled) with resilient CDP reconnect
      while (Date.now() < deadline) {
        if (runRecord?.cancelled) {
          const stopPt = await session
            .evaluate(`(() => {
              ${IN_PAGE_EXTRACTORS}
              const b = __gdmFindStopButton();
              if (!b) return null;
              const r = b.getBoundingClientRect();
              return {x: r.left + r.width / 2, y: r.top + r.height / 2};
            })()`)
            .catch(() => null);
          if (stopPt) await cdpClickPoint(session, stopPt.x, stopPt.y).catch(() => {});
          throw new Error('Run cancelled by user.');
        }

        await sleep(400);

        let snap;
        try {
          snap = await session.evaluate(`(() => {
            ${IN_PAGE_EXTRACTORS}
            if (location.hostname.includes('accounts.google.com')) {
              return {blocked: '[NEEDS_HUMAN] Signed out — redirected to accounts.google.com'};
            }
            const captcha = document.querySelector('iframe[src*="recaptcha"], #captcha-form');
            if (captcha && __gdmIsVisible(captcha)) {
              return {blocked: '[NEEDS_HUMAN] CAPTCHA / human verification challenge detected in Gemini Desktop'};
            }
            const approval = __gdmDetectApprovalCard();
            const rateLimit = __gdmDetectRateLimit();
            const responses = [...document.querySelectorAll('model-response')];
            const queryCount = document.querySelectorAll('user-query').length;
            const generating = Boolean(__gdmFindStopButton());
            const hasNew = responses.length > ${prevCount};
            const latestEl = hasNew ? responses[responses.length - 1] : null;
            const latest = latestEl ? __gdmExtractResponse(latestEl, ${Boolean(include_thoughts)}) : null;
            const latestRaw = latestEl ? (latestEl.innerText || '').trim() : '';
            const stoppedNotice = Boolean(
              hasNew && !generating && !latest?.text && /停止这条回答|停止了此回答|stopped this response/i.test(latestRaw),
            );
            const ed = __gdmFindEditor();
            const editorNonEmpty = Boolean((ed?.innerText || '').replace(/\\u200B/g, '').trim());
            const sb = __gdmFindSendButton();
            const sbRect = sb ? sb.getBoundingClientRect() : null;
            return {
              url: location.href,
              model: __gdmActiveModelName(),
              generating,
              responseCount: responses.length,
              hasNewQuery: queryCount > ${prevQueryCount},
              hasNew,
              stoppedNotice,
              approval,
              rateLimit,
              text: latest?.text || '',
              thoughts: latest?.thoughts || '',
              thoughtChars: latest?.thoughtChars || 0,
              thoughtPreview: latest?.thoughtPreview || '',
              statusText: latest?.statusText || '',
              hasCopyButton: Boolean(latest?.hasCopyButton),
              editorNonEmpty,
              sendPoint: sbRect ? {x: sbRect.left + sbRect.width / 2, y: sbRect.top + sbRect.height / 2} : null,
            };
          })()`);
        } catch (pollErr) {
          if (isCdpConnectionError(pollErr) && typeof session.reconnectSurface === 'function' && reconnectCount < MAX_POLL_RECONNECTS) {
            reconnectCount++;
            if (runRecord) {
              runRecord.reconnects = reconnectCount;
              runRecord.statusText = `Reconnecting CDP (attempt ${reconnectCount}/${MAX_POLL_RECONNECTS})...`;
            }
            await session.reconnectSurface();
            continue;
          }
          throw pollErr;
        }

        if (snap?.blocked) {
          if (runRecord) {
            runRecord.blockedReason = 'needs_human';
            runRecord.blockedDetail = snap.blocked;
          }
          throw new Error(snap.blocked);
        }
        if (snap?.rateLimit?.limited) {
          const activeMod = parseModelPill(snap.model).model || appliedModelInfo.active_model || String(effectiveModel || '');
          const retrySec = snap.rateLimit.retryAfterSec || DEFAULT_RATE_LIMIT_COOLDOWN_SEC;
          const cd = recordModelCooldown(activeMod, retrySec, snap.rateLimit.message);
          if (runRecord) {
            runRecord.blockedReason = 'rate_limited';
            runRecord.blockedDetail = snap.rateLimit.message;
            runRecord.retryAfterSec = cd?.retry_after_sec || retrySec;
          }
          throw new Error(
            `[RATE_LIMITED] Gemini reported a rate limit on "${activeMod || 'current model'}": ${snap.rateLimit.message}` +
              ` (cooldown recorded: ${cd?.retry_after_sec || retrySec}s). Switch to another model (e.g. Hydrogen) or retry later.`,
          );
        }
        if (snap?.approval?.visible) {
          if (!approvalSeenSince) approvalSeenSince = Date.now();
          if (runRecord) {
            runRecord.blockedReason = 'approval_card';
            runRecord.blockedDetail = snap.approval.summary;
            runRecord.lastProgressAt = Date.now();
          } else if (Date.now() - approvalSeenSince >= 15_000) {
            throw new Error(
              `[NEEDS_HUMAN] Gemini Desktop is showing an Allow/Deny confirmation card: "${snap.approval.summary}". ` +
                `Please approve or deny it manually in Gemini Desktop.`,
            );
          }
          stableSince = 0;
          continue;
        } else if (approvalSeenSince) {
          approvalSeenSince = 0;
          if (runRecord && runRecord.blockedReason === 'approval_card') {
            runRecord.blockedReason = '';
            runRecord.blockedDetail = '';
          }
        }
        if (snap.stoppedNotice) {
          throw new Error('Gemini response was stopped before any output was produced.');
        }

        lastUrl = snap.url || lastUrl;
        lastGenerating = Boolean(snap.generating);
        lastThoughtChars = snap.thoughtChars || lastThoughtChars;

        if (snap.generating || snap.hasNew || snap.hasNewQuery) {
          seenActivity = true;
        }

        if (!seenActivity) {
          if (
            !retriedSend &&
            Date.now() - startedAt > 4000 &&
            snap.editorNonEmpty &&
            !snap.hasNewQuery &&
            snap.sendPoint
          ) {
            retriedSend = true;
            await cdpClickPoint(session, snap.sendPoint.x, snap.sendPoint.y);
            continue;
          }
          if (Date.now() - startedAt > 20_000) {
            throw new Error(
              'Prompt was submitted but Gemini did not start responding within 20s. Check Gemini Desktop window.',
            );
          }
          continue;
        }

        if (runRecord) {
          const nowMs = Date.now();
          let progressed = false;
          runRecord.conversationUrl = snap.url || runRecord.conversationUrl;
          const snapParsed = parseModelPill(snap.model);
          runRecord.model = snapParsed.model || runRecord.model;
          if (snapParsed.thinking) runRecord.thinkingLevel = snapParsed.thinking;
          runRecord.generating = Boolean(snap.generating);
          if (snap.statusText && snap.statusText !== runRecord.statusText) {
            runRecord.statusText = snap.statusText;
            progressed = true;
          }
          if (snap.thoughtChars > runRecord.thinkingChars) {
            runRecord.thinkingChars = snap.thoughtChars;
            progressed = true;
          }
          if (snap.thoughtPreview) runRecord.thinkingPreview = snap.thoughtPreview;
          if (snap.text) {
            if (snap.text.length !== runRecord.partialText.length) progressed = true;
            runRecord.partialText = snap.text;
            if (runRecord.phase !== 'streaming') {
              runRecord.phase = 'streaming';
              progressed = true;
            }
          } else if (snap.generating) {
            if (runRecord.phase !== 'thinking') {
              runRecord.phase = 'thinking';
              progressed = true;
            }
          }
          if (progressed) {
            runRecord.lastProgressAt = nowMs;
          }
        }

        if (snap.generating) {
          stableSince = 0;
          stablePolls = 0;
          if (snap.text) {
            lastText = snap.text;
            lastHash = textFingerprint(snap.text);
          }
          continue;
        }

        if (snap.hasNew && snap.text) {
          const curHash = textFingerprint(snap.text);
          if (curHash === lastHash && snap.text === lastText) {
            if (!stableSince) stableSince = Date.now();
            stablePolls++;
            const settleNeeded = snap.hasCopyButton ? 600 : 1200;
            const minPolls = snap.hasCopyButton ? 2 : 3;
            if (Date.now() - stableSince >= settleNeeded && stablePolls >= minPolls) {
              let deletedEphemeral = false;
              if (ephemeral) {
                const cid = extractConversationId(snap.url);
                if (cid) {
                  const del = await deleteConversationOnPage(session, cid).catch(() => ({ok: false}));
                  deletedEphemeral = Boolean(del?.ok);
                }
                await resetToNewChat(session, resolved).catch(() => {});
              }
              const finalParsed = parseModelPill(snap.model);
              const finalThinking =
                wantMode === 'task'
                  ? 'auto'
                  : finalParsed.thinking || verifiedThinkingLevel || '';
              return {
                response: snap.text,
                ...(include_thoughts && snap.thoughts ? {thoughts: snap.thoughts} : {}),
                model: finalParsed.model || appliedModelInfo.active_model || snap.model,
                ...(finalThinking ? {thinking_level: finalThinking} : {}),
                ...(appliedModelInfo.fallback_from ? {fallback_from: appliedModelInfo.fallback_from} : {}),
                ...(reconnectCount > 0 ? {reconnects: reconnectCount} : {}),
                surface: resolved,
                ...(modeInfo.mode && modeInfo.mode !== 'unchanged' ? {mode: modeInfo.mode} : {}),
                ...(modeInfo.folder ? {folder: modeInfo.folder} : {}),
                ...(attachedFiles.length > 0 ? {attached_files: attachedFiles} : {}),
                ...(ephemeral ? {ephemeral_deleted: deletedEphemeral} : {}),
                conversation_url: snap.url,
                elapsed_ms: Date.now() - startedAt,
              };
            }
          } else {
            lastText = snap.text;
            lastHash = curHash;
            stableSince = Date.now();
            stablePolls = 1;
          }
        }
      }

      throw new Error(
        `Timed out after ${Math.round(maxWaitMs / 1000)}s waiting for Gemini response` +
          ` (surface=${resolved}, still_generating=${lastGenerating}, thinking_chars=${lastThoughtChars}` +
          (lastUrl ? `, url=${lastUrl}` : '') +
          ').' +
          (lastText ? ` Partial response (${lastText.length} chars) received.` : '') +
          ` If Gemini finishes shortly, call gemini_read_last(surface: "${resolved}") to retrieve it.`,
      );
    },
    {emulateFocus: true},
  );
}

export async function askGemini(opts = {}) {
  if (opts.async) {
    const id = `run_${Date.now().toString(36)}_${++runSeq}`;
    const now = Date.now();
    const record = {
      id,
      status: 'queued',
      phase: 'queued',
      surface: opts.surface || 'auto',
      model: '',
      thinkingLevel: '',
      conversationUrl: '',
      statusText: '',
      blockedReason: '',
      blockedDetail: '',
      retryAfterSec: 0,
      reconnects: 0,
      generating: false,
      startedAt: now,
      lastProgressAt: now,
      finishedAt: null,
      thinkingChars: 0,
      thinkingPreview: '',
      partialText: '',
      result: null,
      error: null,
      cancelled: false,
      promise: null,
    };
    runs.set(id, record);
    pruneRuns();

    record.promise = serialize(async () => {
      try {
        const res = await executeAsk(opts, record);
        record.result = res;
        record.phase = 'done';
        record.status = 'completed';
      } catch (err) {
        record.error = err?.message || String(err);
        record.status = record.cancelled ? 'cancelled' : 'failed';
      } finally {
        record.finishedAt = Date.now();
      }
    });

    return {
      async: true,
      run_id: id,
      status: record.status,
      message: 'Started asynchronously. Poll with gemini_get_run(run_id, wait_ms: 15000) to retrieve the response.',
    };
  }

  return serialize(() => executeAsk(opts));
}

export async function getGeminiRun({run_id, wait_ms = 0} = {}) {
  const id = String(run_id || '').trim();
  if (!id || !runs.has(id)) {
    throw new Error(
      `Unknown run_id "${id}". Known runs: ${[...runs.keys()].slice(-10).join(', ') || 'none'}`,
    );
  }
  const rec = runs.get(id);
  const wait = Math.min(30_000, Math.max(0, Number(wait_ms) || 0));
  if (wait > 0 && (rec.status === 'queued' || rec.status === 'running') && rec.promise) {
    await Promise.race([rec.promise, sleep(wait)]);
  }

  const elapsedMs = (rec.finishedAt || Date.now()) - rec.startedAt;
  if (rec.status === 'completed') {
    return {
      run_id: rec.id,
      status: rec.status,
      elapsed_ms: elapsedMs,
      ...rec.result,
    };
  }
  if (rec.status === 'failed' || rec.status === 'cancelled') {
    return {
      run_id: rec.id,
      status: rec.status,
      ...(rec.blockedReason ? {health: rec.blockedReason === 'rate_limited' ? 'rate_limited' : 'needs_human', blocked_reason: rec.blockedReason} : {}),
      ...(rec.retryAfterSec ? {retry_after_sec: rec.retryAfterSec} : {}),
      surface: rec.surface,
      phase: rec.phase,
      ...(rec.model ? {model: rec.model} : {}),
      ...(rec.thinkingLevel ? {thinking_level: rec.thinkingLevel} : {}),
      ...(rec.conversationUrl ? {conversation_url: rec.conversationUrl} : {}),
      ...(rec.reconnects ? {reconnects: rec.reconnects} : {}),
      elapsed_ms: elapsedMs,
      error: rec.error,
      ...(rec.thinkingChars ? {thinking_chars: rec.thinkingChars} : {}),
      ...(rec.partialText ? {partial_response: rec.partialText} : {}),
    };
  }
  const idleMs = Math.max(0, Date.now() - (rec.lastProgressAt || rec.startedAt));
  const idleSec = Math.round(idleMs / 1000);
  let health = 'active';
  let statusHint = '';

  if (rec.blockedReason === 'approval_card') {
    health = 'needs_human';
    statusHint = `Gemini Desktop is showing an Allow/Deny confirmation card (${rec.blockedDetail || 'action requires approval'}). Approve or deny manually in Gemini Desktop.`;
  } else if (rec.status === 'queued') {
    health = 'active';
    statusHint = 'Waiting in local serial queue for previous run to finish.';
  } else if (rec.phase === 'streaming') {
    if (idleMs >= 60_000) {
      health = 'possibly_stalled';
      statusHint = `Output stream paused for ${idleSec}s (stop button ${rec.generating ? 'still active' : 'gone'}). Consider checking gemini_read_last or gemini_cancel_run.`;
    } else {
      health = 'active';
      statusHint = `Actively streaming response (${rec.partialText.length} chars so far).`;
    }
  } else if (rec.phase === 'thinking') {
    if (!rec.generating && idleMs >= 30_000) {
      health = 'possibly_stalled';
      statusHint = `Stop button disappeared ${idleSec}s ago without text output. Check gemini_read_last or cancel.`;
    } else if (idleMs >= STALL_WARN_MS) {
      health = 'possibly_stalled';
      statusHint = `No visible thinking/output change for ${idleSec}s (stop button still active). May be genuinely stalled — consider gemini_cancel_run or inspect Gemini Desktop.`;
    } else if (idleMs >= QUIET_THINKING_MS) {
      health = 'thinking_quiet';
      statusHint = `Deep thinking still active (stop button present; ${idleSec}s since last DOM update — normal for collapsed high-thinking turns).`;
    } else {
      health = 'active';
      statusHint = `Thinking in progress (stop button active${rec.statusText ? `: ${rec.statusText}` : ''}).`;
    }
  } else {
    health = idleMs >= 60_000 ? 'possibly_stalled' : 'active';
    statusHint = `Phase: ${rec.phase} (${idleSec}s since last update).`;
  }

  return {
    run_id: rec.id,
    status: rec.status,
    phase: rec.phase,
    health,
    status_hint: statusHint,
    idle_seconds: idleSec,
    surface: rec.surface,
    ...(rec.model ? {model: rec.model} : {}),
    ...(rec.thinkingLevel ? {thinking_level: rec.thinkingLevel} : {}),
    ...(rec.blockedReason ? {blocked_reason: rec.blockedReason, blocked_detail: rec.blockedDetail} : {}),
    ...(rec.reconnects ? {reconnects: rec.reconnects} : {}),
    ...(rec.conversationUrl ? {conversation_url: rec.conversationUrl} : {}),
    ...(rec.statusText ? {ui_status: rec.statusText} : {}),
    generating: rec.generating,
    elapsed_ms: elapsedMs,
    thinking_chars: rec.thinkingChars,
    ...(rec.thinkingPreview ? {thinking_preview: rec.thinkingPreview} : {}),
    partial_chars: rec.partialText.length,
    ...(rec.partialText ? {partial_preview: rec.partialText.slice(-300)} : {}),
  };
}

export async function cancelGeminiRun({run_id = '', surface = 'auto'} = {}) {
  const id = String(run_id || '').trim();
  if (id) {
    const rec = runs.get(id);
    if (!rec) throw new Error(`Unknown run_id "${id}".`);
    rec.cancelled = true;
    return {run_id: id, status: 'cancelling'};
  }

  // No run_id -> click Stop directly on the active surface
  const resolved = await resolveSurface(surface);
  return withGeminiSession(
    resolved,
    async session => {
      const stopPt = await session.evaluate(`(() => {
        ${IN_PAGE_EXTRACTORS}
        const b = __gdmFindStopButton();
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return {x: r.left + r.width / 2, y: r.top + r.height / 2};
      })()`);
      if (!stopPt) {
        return {surface: resolved, stopped: false, message: 'No active generation found.'};
      }
      await cdpClickPoint(session, stopPt.x, stopPt.y);
      return {surface: resolved, stopped: true};
    },
    {emulateFocus: true},
  );
}
