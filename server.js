'use strict';
/**
 * Nexus Gateway — OpenAI-compatible relay + chat console
 * Zero dependencies. Node >= 18.
 *
 * Upstream can be any OpenAI-compatible provider (XRouter, 9Router, OpenAI,
 * OpenRouter, DeepSeek, Groq, Ollama, LM Studio, vLLM, ...).
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { scoreOutput } = require('./lib/score');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(ROOT, 'config.json');
const PORT = clampInt(process.env.PORT, 8787);
const HOST = process.env.HOST || '127.0.0.1';
const GATEWAY_KEY = process.env.GATEWAY_API_KEY || '';
const UPSTREAM_TIMEOUT_MS = clampInt(process.env.UPSTREAM_TIMEOUT_MS, 180000);
const VERSION = '1.0.0';

const DEFAULTS = {
  baseUrl: '',
  apiKey: '',
  model: '',
  systemPrompt: '',
  temperature: 0.7,
  maxTokens: 0,
};

const FALLBACK_MODELS = [
  'gpt-4o-mini',
  'gpt-4o',
  'gpt-4.1-mini',
  'claude-sonnet-4',
  'gemini-2.0-flash',
  'deepseek-chat',
  'qwen-2.5-72b-instruct',
  'llama-3.3-70b-versatile',
];

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function clampInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function clampFloat(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(2, Math.max(0, n));
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key, Accept',
    'Access-Control-Max-Age': '86400',
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...corsHeaders(),
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, message, type = 'invalid_request_error', code = null) {
  sendJson(res, status, { error: { message, type, code, param: null } });
}

/** Trim + ensure the base ends at a version root (e.g. /v1). */
function normalizeBaseUrl(raw) {
  let value = String(raw || '').trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) value = 'https://' + value;
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname || pathname === '/') pathname = '/v1';
  url.pathname = pathname;
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

function readJsonBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Payload terlalu besar (maks 25 MB).'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not an object');
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Body bukan JSON object yang valid.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* config                                                              */
/* ------------------------------------------------------------------ */

function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

/** File config merged with environment overrides (env wins). */
function getConfig() {
  const file = readConfigFile();
  return {
    baseUrl: process.env.UPSTREAM_BASE_URL || file.baseUrl || DEFAULTS.baseUrl,
    apiKey: process.env.UPSTREAM_API_KEY || file.apiKey || DEFAULTS.apiKey,
    model: process.env.DEFAULT_MODEL || file.model || DEFAULTS.model,
    systemPrompt: typeof file.systemPrompt === 'string' ? file.systemPrompt : DEFAULTS.systemPrompt,
    temperature: Number.isFinite(file.temperature) ? clampFloat(file.temperature, DEFAULTS.temperature) : DEFAULTS.temperature,
    maxTokens: Number.isFinite(file.maxTokens) ? Math.max(0, Math.floor(file.maxTokens)) : DEFAULTS.maxTokens,
  };
}

function saveConfig(patch) {
  const current = getConfig();
  const next = { ...current };
  for (const key of ['baseUrl', 'apiKey', 'model', 'systemPrompt', 'temperature', 'maxTokens']) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  if (next.baseUrl) {
    const normalized = normalizeBaseUrl(next.baseUrl);
    if (!normalized) {
      const error = new Error('Base URL tidak valid. Contoh: https://host-anda/v1');
      error.status = 400;
      throw error;
    }
    next.baseUrl = normalized;
  }
  next.model = String(next.model || '').trim();
  next.temperature = clampFloat(next.temperature, DEFAULTS.temperature);
  next.maxTokens = Math.max(0, Math.floor(Number(next.maxTokens) || 0));
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function redactKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '••••';
  return '••••' + key.slice(-4);
}

/* ------------------------------------------------------------------ */
/* upstream                                                            */
/* ------------------------------------------------------------------ */

async function fetchUpstreamModels(cfg, { timeoutMs = 12000 } = {}) {
  const base = normalizeBaseUrl(cfg.baseUrl);
  if (!base) return { ok: false, source: 'none', error: 'Base URL upstream belum diisi.', data: FALLBACK_MODELS };
  try {
    const headers = { Accept: 'application/json' };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const response = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status}${text ? ' — ' + text.slice(0, 160) : ''}`);
    }
    const json = await response.json();
    const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
    const ids = list
      .map((item) => (typeof item === 'string' ? item : item && (item.id || item.name)))
      .filter(Boolean);
    if (!ids.length) throw new Error('Upstream mengembalikan daftar model kosong.');
    return { ok: true, source: 'upstream', data: ids };
  } catch (error) {
    return { ok: false, source: 'fallback', error: error.message, data: FALLBACK_MODELS };
  }
}

function gatewayAuthorized(req) {
  if (!GATEWAY_KEY) return true;
  const header = req.headers.authorization || '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const apiKeyHeader = String(req.headers['x-api-key'] || '').trim();
  return bearer === GATEWAY_KEY || apiKeyHeader === GATEWAY_KEY;
}

/** Forward a /chat/completions call, streaming SSE byte-for-byte when asked. */
function upstreamChat({ baseUrl, apiKey, payload, stream, req, res }) {
  let target;
  try {
    target = new URL(`${baseUrl}/chat/completions`);
  } catch {
    return sendError(res, 500, 'Upstream URL tidak valid.', 'server_error', 'bad_upstream_url');
  }

  const transport = target.protocol === 'http:' ? http : https;
  const body = Buffer.from(JSON.stringify(payload));
  const headers = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'Content-Length': body.length,
    'User-Agent': `nexus-gateway/${VERSION}`,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const upReq = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: target.pathname + target.search,
      method: 'POST',
      headers,
    },
    (upRes) => {
      const status = upRes.statusCode || 502;

      if (status >= 400) {
        const chunks = [];
        upRes.on('data', (chunk) => chunks.push(chunk));
        upRes.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let message = text;
          try {
            const parsed = JSON.parse(text);
            message = parsed?.error?.message || parsed?.message || text;
          } catch {
            /* keep raw text */
          }
          const type = status === 401 || status === 403 ? 'authentication_error' : 'upstream_error';
          sendError(res, status, `Upstream ${status}: ${String(message).slice(0, 800)}`, type, 'upstream_error');
        });
        upRes.on('error', () => sendError(res, 502, 'Koneksi upstream terputus.', 'upstream_error'));
        return;
      }

      if (stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...corsHeaders(),
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        upRes.pipe(res);
        upRes.on('error', () => {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        });
        return;
      }

      const chunks = [];
      upRes.on('data', (chunk) => chunks.push(chunk));
      upRes.on('end', () => {
        if (res.headersSent) return;
        const buffer = Buffer.concat(chunks);
        res.writeHead(status, {
          'Content-Type': upRes.headers['content-type'] || 'application/json; charset=utf-8',
          'Content-Length': buffer.length,
          ...corsHeaders(),
        });
        res.end(buffer);
      });
    }
  );

  upReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    upReq.destroy(new Error(`Upstream timeout setelah ${Math.round(UPSTREAM_TIMEOUT_MS / 1000)} detik.`));
  });

  upReq.on('error', (error) => {
    if (res.headersSent) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    sendError(res, 502, `Gagal menghubungi upstream: ${error.message}`, 'upstream_error', 'connection_failed');
  });

  res.on('close', () => {
    if (!res.writableEnded) upReq.destroy();
  });

  upReq.end(body);
}

async function handleChat(req, res, body, { defaultStream = false } = {}) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return sendError(res, 400, "Field 'messages' wajib berupa array dan tidak boleh kosong.", 'invalid_request_error', 'messages_required');
  }

  const cfg = getConfig();
  const baseUrl = normalizeBaseUrl(cfg.baseUrl);
  if (!baseUrl) {
    return sendError(res, 503, 'Upstream belum dikonfigurasi. Buka Settings lalu isi Base URL + API key (mis. XRouter).', 'invalid_request_error', 'upstream_not_configured');
  }

  const model = String(body.model || cfg.model || '').trim();
  if (!model) {
    return sendError(res, 400, "Field 'model' kosong dan belum ada default model di Settings.", 'invalid_request_error', 'model_required');
  }

  const stream = body.stream === undefined ? defaultStream : Boolean(body.stream);
  const payload = { ...body, model, stream };

  if (cfg.systemPrompt && !payload.messages.some((m) => m && m.role === 'system')) {
    payload.messages = [{ role: 'system', content: cfg.systemPrompt }, ...payload.messages];
  }
  if (payload.temperature === undefined) payload.temperature = cfg.temperature;
  if (payload.max_tokens === undefined && cfg.maxTokens > 0) payload.max_tokens = cfg.maxTokens;

  upstreamChat({ baseUrl, apiKey: cfg.apiKey, payload, stream, req, res });
}

/* ------------------------------------------------------------------ */
/* eval runner — batch prompt, hambatan konkurensi, ringkasan          */
/* ------------------------------------------------------------------ */

const EVAL_MAX_PROMPTS = 100;
const EVAL_MAX_PROMPT_CHARS = 8000;
const EVAL_MAX_CONCURRENCY = 3;

function evalBadRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

/* scoreOutput diimpor dari ./lib/score.js (lihat bagian require di atas).
 * Dulu fungsi ini diduplikasi di sini dengan versi numeric yang lebih lemah:
 * "1.234,56" dan "1.500 dolar" salah dinilai, dan expected "0" dianggap kosong.
 * Jangan menghidupkan kembali salinan lokal — UI dan unit test harus memakai
 * kode yang sama. */

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * ratio;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1] === undefined ? sorted[base] : sorted[base + 1];
  return Math.round(sorted[base] + rest * (next - sorted[base]));
}

/** Terima array string, array {id,prompt}, atau satu teks dipisah baris kosong / --- */
function normalizeEvalPrompts(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    list = raw
      .split(/\r?\n\s*-{3,}\s*\r?\n|\r?\n\s*\r?\n/)
      .map((chunk) => chunk.trim())
      .filter(Boolean);
  }
  if (!Array.isArray(list)) throw evalBadRequest("Field 'prompts' wajib berupa array atau teks.");
  if (!list.length) throw evalBadRequest('Daftar prompt kosong.');
  if (list.length > EVAL_MAX_PROMPTS) throw evalBadRequest(`Maksimal ${EVAL_MAX_PROMPTS} prompt per run.`);

  const MATCH_TYPES = new Set(['exact', 'contains', 'regex', 'numeric']);

  return list.map((item, index) => {
    const isObject = item && typeof item === 'object';
    let text = typeof item === 'string' ? item : isObject && typeof item.prompt === 'string' ? item.prompt : '';
    let expected = isObject && typeof item.expected === 'string' ? item.expected.trim() : '';
    let match = isObject && typeof item.match === 'string' && MATCH_TYPES.has(item.match) ? item.match : 'contains';

    if (typeof item === 'string' && !expected) {
      const sep = text.lastIndexOf('=>');
      if (sep > 0) {
        const tail = text.slice(sep + 2).trim();
        if (tail) {
          expected = tail;
          text = text.slice(0, sep);
        }
      }
    }

    const prompt = String(text || '').trim();
    if (!prompt) throw evalBadRequest(`Prompt #${index + 1} kosong.`);
    if (prompt.length > EVAL_MAX_PROMPT_CHARS) {
      throw evalBadRequest(`Prompt #${index + 1} melebihi ${EVAL_MAX_PROMPT_CHARS} karakter.`);
    }
    const id = isObject && typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `p${index + 1}`;
    return { index, id, prompt, expected, match: expected ? match : null };
  });
}

async function runEvalItem({ baseUrl, apiKey, model, systemPrompt, temperature, maxTokens, prompt, timeoutMs }) {
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: prompt });

  const payload = { model, messages, stream: false };
  if (Number.isFinite(temperature)) payload.temperature = temperature;
  if (maxTokens > 0) payload.max_tokens = maxTokens;

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `nexus-gateway/${VERSION}`,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const started = Date.now();
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await response.text();
    const latencyMs = Date.now() - started;
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {
      /* ditangani di bawah */
    }
    if (!response.ok) {
      const detail = (json && json.error && json.error.message) || (json && json.message) || raw.slice(0, 400);
      return {
        ok: false,
        latencyMs,
        output: '',
        usage: null,
        finishReason: null,
        error: `HTTP ${response.status}: ${String(detail).slice(0, 600)}`,
      };
    }
    const choice = (json && json.choices && json.choices[0]) || {};
    let output = choice.message ? choice.message.content : '';
    if (Array.isArray(output)) {
      output = output.map((part) => (typeof part === 'string' ? part : (part && part.text) || '')).join('');
    }
    return {
      ok: true,
      latencyMs,
      output: typeof output === 'string' ? output : output == null ? '' : JSON.stringify(output),
      usage: (json && json.usage) || null,
      finishReason: choice.finish_reason || null,
      error: null,
    };
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ok: false,
      latencyMs: Date.now() - started,
      output: '',
      usage: null,
      finishReason: null,
      error: timedOut ? `Timeout setelah ${Math.round(timeoutMs / 1000)} detik.` : error.message,
    };
  }
}

async function handleEval(req, res, body) {
  const cfg = getConfig();
  const baseUrl = normalizeBaseUrl(cfg.baseUrl);
  if (!baseUrl) {
    return sendError(res, 503, 'Upstream belum dikonfigurasi. Buka Settings lalu isi Base URL + API key (mis. XRouter).', 'invalid_request_error', 'upstream_not_configured');
  }

  const model = String(body.model || cfg.model || '').trim();
  if (!model) {
    return sendError(res, 400, "Field 'model' kosong dan belum ada default model di Settings.", 'invalid_request_error', 'model_required');
  }

  const prompts = normalizeEvalPrompts(body.prompts === undefined ? body.prompt : body.prompts);
  const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : cfg.systemPrompt;
  const temperature = body.temperature === undefined ? cfg.temperature : clampFloat(body.temperature, cfg.temperature);
  const maxTokens = body.maxTokens === undefined ? cfg.maxTokens : Math.max(0, Math.floor(Number(body.maxTokens) || 0));
  const concurrency = Math.min(EVAL_MAX_CONCURRENCY, Math.max(1, Math.floor(Number(body.concurrency) || 1)));
  const streamProgress = body.stream !== false;

  const startedAt = Date.now();
  const results = new Array(prompts.length);
  let aborted = false;
  res.on('close', () => {
    if (!res.writableEnded) aborted = true;
  });

  if (streamProgress) {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeaders(),
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
  }

  const emit = (payload) => {
    if (!streamProgress || res.writableEnded) return;
    try {
      res.write(JSON.stringify(payload) + '\n');
    } catch {
      /* klien sudah pergi */
    }
  };

  emit({ type: 'start', total: prompts.length, model, concurrency, startedAt: new Date(startedAt).toISOString() });

  let cursor = 0;
  const runWorker = async () => {
    while (!aborted) {
      const myIndex = cursor++;
      if (myIndex >= prompts.length) return;
      const item = prompts[myIndex];
      const outcome = await runEvalItem({
        baseUrl,
        apiKey: cfg.apiKey,
        model,
        systemPrompt,
        temperature,
        maxTokens,
        prompt: item.prompt,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
      });
      const record = { ...item, ...outcome };
      record.passed = outcome.ok ? scoreOutput(outcome.output, item.expected, item.match) : null;
      results[myIndex] = record;
      emit({ type: 'item', ...record });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  const finished = results.filter(Boolean);
  const okCount = finished.filter((item) => item.ok).length;
  const latencies = finished.map((item) => item.latencyMs);
  const promptTokens = finished.reduce((sum, item) => sum + (Number(item.usage && item.usage.prompt_tokens) || 0), 0);
  const completionTokens = finished.reduce((sum, item) => sum + (Number(item.usage && item.usage.completion_tokens) || 0), 0);
  const scoredCount = finished.filter((item) => item.passed === true || item.passed === false).length;
  const passedCount = finished.filter((item) => item.passed === true).length;
  const summary = {
    total: prompts.length,
    completed: finished.length,
    ok: okCount,
    failed: finished.length - okCount,
    cancelled: aborted,
    scored: scoredCount,
    passed: passedCount,
    accuracy: scoredCount ? Math.round((passedCount / scoredCount) * 1000) / 1000 : null,
    durationMs: Date.now() - startedAt,
    avgLatencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };

  if (streamProgress) {
    emit({ type: 'done', model, summary, results: finished });
    if (!res.writableEnded) res.end();
    return undefined;
  }
  return sendJson(res, 200, { ok: true, model, summary, results: finished });
}

/* ------------------------------------------------------------------ */
/* static files                                                        */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const filePath = path.normalize(path.join(PUBLIC_DIR, relative));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    return sendJson(res, 403, { error: { message: 'Forbidden', type: 'invalid_request_error', code: 'forbidden' } });
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      if (pathname === '/favicon.ico') {
        res.writeHead(204, corsHeaders());
        return res.end();
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

/* ------------------------------------------------------------------ */
/* router                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: { message: 'Bad request URL', type: 'invalid_request_error' } });
  }
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    return res.end();
  }

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      const cfg = getConfig();
      return sendJson(res, 200, {
        ok: true,
        service: 'nexus-gateway',
        version: VERSION,
        uptimeSeconds: Math.round(process.uptime()),
        upstream: {
          baseUrl: cfg.baseUrl || null,
          configured: Boolean(normalizeBaseUrl(cfg.baseUrl) && cfg.apiKey),
          apiKeySet: Boolean(cfg.apiKey),
          model: cfg.model || null,
        },
        gatewayAuth: Boolean(GATEWAY_KEY),
        time: new Date().toISOString(),
      });
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      const cfg = getConfig();
      return sendJson(res, 200, {
        ...cfg,
        apiKey: '',
        apiKeySet: Boolean(cfg.apiKey),
        apiKeyMasked: redactKey(cfg.apiKey),
        envOverrides: Boolean(process.env.UPSTREAM_BASE_URL || process.env.UPSTREAM_API_KEY || process.env.DEFAULT_MODEL),
        gatewayEndpoint: `http://${req.headers.host || `${HOST}:${PORT}`}/v1`,
      });
    }

    if (pathname === '/api/config' && req.method === 'POST') {
      const patch = await readJsonBody(req);
      if (typeof patch.apiKey === 'string' && patch.apiKey.trim() === '') delete patch.apiKey;
      if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim() === '') patch.baseUrl = '';
      const saved = saveConfig(patch);
      return sendJson(res, 200, {
        ok: true,
        config: { ...saved, apiKey: '', apiKeySet: Boolean(saved.apiKey), apiKeyMasked: redactKey(saved.apiKey) },
      });
    }

    if (pathname === '/api/models' && req.method === 'GET') {
      const cfg = getConfig();
      const result = await fetchUpstreamModels(cfg);
      return sendJson(res, 200, {
        ok: result.ok,
        source: result.source,
        error: result.error || null,
        models: result.data,
        defaultModel: cfg.model || null,
      });
    }

    if (pathname === '/api/test' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const cfg = getConfig();
      const probe = {
        baseUrl: body.baseUrl ? normalizeBaseUrl(body.baseUrl) : cfg.baseUrl,
        apiKey: typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : cfg.apiKey,
      };
      const started = Date.now();
      const result = await fetchUpstreamModels(probe, { timeoutMs: 12000 });
      return sendJson(res, 200, {
        ok: result.ok,
        latencyMs: Date.now() - started,
        baseUrl: probe.baseUrl || null,
        modelCount: result.ok ? result.data.length : 0,
        sample: result.data.slice(0, 8),
        error: result.error || null,
      });
    }

    if (pathname === '/api/eval' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return await handleEval(req, res, body);
    }

    if (pathname === '/v1/models' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!gatewayAuthorized(req)) return sendError(res, 401, 'Gateway API key tidak valid.', 'authentication_error', 'invalid_api_key');
      const result = await fetchUpstreamModels(getConfig());
      return sendJson(res, 200, {
        object: 'list',
        data: result.data.map((id) => ({ id, object: 'model', created: 0, owned_by: result.ok ? 'upstream' : 'gateway' })),
      });
    }

    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      if (!gatewayAuthorized(req)) return sendError(res, 401, 'Gateway API key tidak valid.', 'authentication_error', 'invalid_api_key');
      const body = await readJsonBody(req);
      return handleChat(req, res, body, { defaultStream: false });
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return handleChat(req, res, body, { defaultStream: true });
    }

    if ((pathname === '/' || pathname.startsWith('/public')) && req.method === 'GET') {
      return serveStatic(req, res, pathname === '/' ? '/' : pathname.replace(/^\/public/, ''));
    }

    if (req.method === 'GET' && path.extname(pathname)) {
      return serveStatic(req, res, pathname);
    }

    return sendJson(res, 404, {
      error: { message: `Route ${req.method} ${pathname} tidak ditemukan.`, type: 'invalid_request_error', code: 'not_found' },
    });
  } catch (error) {
    const status = error.status || 500;
    if (!res.headersSent) sendError(res, status, error.message || 'Internal server error', status >= 500 ? 'server_error' : 'invalid_request_error');
  }
});

server.on('clientError', (error, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.listen(PORT, HOST, () => {
  const cfg = getConfig();
  const lines = [
    '',
    '  NEXUS GATEWAY  v' + VERSION,
    '  ────────────────────────────────────────────',
    `  Console     http://${HOST}:${PORT}/`,
    `  OpenAI API  http://${HOST}:${PORT}/v1/chat/completions`,
    `  Upstream    ${cfg.baseUrl ? normalizeBaseUrl(cfg.baseUrl) : '(belum diatur — buka Settings di UI)'}`,
    `  Model       ${cfg.model || '(belum diatur)'}`,
    `  Gateway key ${GATEWAY_KEY ? 'aktif' : 'nonaktif (localhost only)'}`,
    '',
  ];
  console.log(lines.join('\n'));
});
