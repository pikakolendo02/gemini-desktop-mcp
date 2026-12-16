import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_PORT_FILE = path.join(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
  'gemini-desktop',
  'electron',
  'DevToolsActivePort',
);

export function resolveCdpEndpoint() {
  const envUrl = (process.env.GEMINI_CDP_URL || '').trim();
  if (envUrl) {
    return {httpBase: envUrl.replace(/\/+$/, ''), source: 'env:GEMINI_CDP_URL'};
  }

  const envPort = (process.env.GEMINI_CDP_PORT || '').trim();
  if (/^\d+$/.test(envPort)) {
    return {httpBase: `http://127.0.0.1:${envPort}`, source: 'env:GEMINI_CDP_PORT'};
  }

  const portFile = (process.env.GEMINI_CDP_PORT_FILE || '').trim() || DEFAULT_PORT_FILE;
  let raw = '';
  try {
    raw = fs.readFileSync(portFile, 'utf8');
  } catch {
    throw new Error(
      `Cannot read Gemini Desktop CDP port file (${portFile}). ` +
        `Start Gemini Desktop manually and wait for it to finish loading, then make sure ` +
        `"Enable local CDP debugging" is turned on in Settings → Scripts. ` +
        `This MCP server does not launch Gemini (avoid login autostart with --hide; it can hang before the network is ready).`,
    );
  }

  const lines = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in ${portFile}: ${JSON.stringify(lines[0] || '')}`);
  }

  return {
    httpBase: `http://127.0.0.1:${port}`,
    port,
    browserWsPath: lines[1] || '',
    portFile,
    source: 'DevToolsActivePort',
  };
}

export async function listCdpTargets() {
  const endpoint = resolveCdpEndpoint();
  let resp;
  try {
    resp = await fetch(`${endpoint.httpBase}/json/list`, {
      signal: AbortSignal.timeout(4000),
    });
  } catch (err) {
    throw new Error(
      `Failed to connect to Gemini Desktop CDP at ${endpoint.httpBase} (${err?.message || err}). ` +
        `Check that Gemini Desktop is running with CDP enabled (start it manually; this MCP server does not launch it).`,
    );
  }
  if (!resp.ok) {
    throw new Error(`CDP /json/list returned HTTP ${resp.status} from ${endpoint.httpBase}`);
  }
  const targets = await resp.json();
  return {endpoint, targets: Array.isArray(targets) ? targets : []};
}

export function pickGeminiTarget(targets, surface = 'mini') {
  const pages = targets.filter(
    t => t && t.type === 'page' && typeof t.url === 'string' && t.url.includes('gemini.google.com'),
  );
  const isMini = t => /^https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/mini(?:\/|\?|$)/.test(t.url);
  const miniPages = pages.filter(isMini);
  const mainPages = pages.filter(t => !isMini(t));

  if (surface === 'main') {
    if (mainPages.length > 0) return mainPages[0];
    if (miniPages.length > 0) return miniPages[0];
  } else {
    if (miniPages.length > 0) return miniPages[0];
    if (mainPages.length > 0) return mainPages[0];
  }

  throw new Error(
    `No Gemini page target found via CDP (found ${targets.length} non-Gemini targets). ` +
      `Make sure you are signed in to Gemini Desktop.`,
  );
}

export function isCdpConnectionError(err) {
  const msg = String(err?.message || err || '');
  return (
    /CDP WebSocket (?:is not open|closed unexpectedly|error)/i.test(msg) ||
    /Timed out connecting to CDP WebSocket/i.test(msg) ||
    /CDP command .* timed out/i.test(msg) ||
    /Failed to connect to Gemini Desktop CDP/i.test(msg) ||
    /ECONNREFUSED|ECONNRESET|EPIPE|fetch failed/i.test(msg)
  );
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        reject(new Error(`Timed out connecting to CDP WebSocket ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve(this);
        },
        {once: true},
      );

      ws.addEventListener(
        'error',
        err => {
          clearTimeout(timer);
          reject(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
        },
        {once: true},
      );

      ws.addEventListener('message', ev => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          return;
        }
        if (msg && typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      });

      ws.addEventListener('close', () => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('CDP WebSocket closed unexpectedly'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {resolve, reject, timer});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }

  async evaluate(expression, {timeoutMs = 30000, awaitPromise = true} = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
      },
      timeoutMs,
    );
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown page exception';
      throw new Error(`Page evaluation error: ${desc}`);
    }
    return res?.result?.value;
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP WebSocket closed unexpectedly'));
    }
    this.pending.clear();
  }

  async reconnect(newWsUrl = '', timeoutMs = 5000) {
    this.close();
    if (newWsUrl) this.wsUrl = newWsUrl;
    return this.connect(timeoutMs);
  }
}

export async function reconnectGeminiSession(
  session,
  surface,
  {emulateFocus = false, backoffs = [250, 500, 1000]} = {},
) {
  let lastErr = null;
  for (let i = 0; i < backoffs.length; i++) {
    if (backoffs[i] > 0) {
      await new Promise(r => setTimeout(r, backoffs[i]));
    }
    try {
      const {targets} = await listCdpTargets();
      const target = pickGeminiTarget(targets, surface);
      if (!target.webSocketDebuggerUrl) {
        throw new Error(`Target ${target.id} has no webSocketDebuggerUrl`);
      }
      await session.reconnect(target.webSocketDebuggerUrl, 5000);
      if (emulateFocus) {
        await session.send('Emulation.setFocusEmulationEnabled', {enabled: true}).catch(() => {});
      }
      return target;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to reconnect CDP session for surface "${surface}"`);
}

export async function withGeminiSession(surface, fn, {emulateFocus = false} = {}) {
  const {endpoint, targets} = await listCdpTargets();
  const target = pickGeminiTarget(targets, surface);
  if (!target.webSocketDebuggerUrl) {
    throw new Error(`Target ${target.id} has no webSocketDebuggerUrl`);
  }
  const session = new CdpSession(target.webSocketDebuggerUrl);
  session.reconnectSurface = () => reconnectGeminiSession(session, surface, {emulateFocus});
  await session.connect();
  try {
    if (emulateFocus) {
      await session.send('Emulation.setFocusEmulationEnabled', {enabled: true}).catch(() => {});
    }
    return await fn(session, target, endpoint, targets);
  } finally {
    if (emulateFocus) {
      await session.send('Emulation.setFocusEmulationEnabled', {enabled: false}).catch(() => {});
    }
    session.close();
  }
}
