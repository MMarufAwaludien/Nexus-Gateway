#!/usr/bin/env node
'use strict';

/**
 * Runner eval untuk Nexus Gateway.
 *
 * Memakai endpoint /api/eval bawaan gateway (bukan HTTP baru), memaksa
 * temperature 0, menyimpan report ke evals/reports/, dan bisa diff antar run.
 *
 * Contoh:
 *   node evals/run.js                       # jalankan semua kasus
 *   node evals/run.js --dry-run             # validasi dataset, tanpa network
 *   node evals/run.js --limit 3             # smoke test 3 kasus
 *   node evals/run.js --compare evals/reports/2026-...json
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const EVALS_DIR = __dirname;
const REPORTS_DIR = path.join(EVALS_DIR, 'reports');
const MATCH_TYPES = new Set(['exact', 'contains', 'regex', 'numeric']);

function parseArgs(argv) {
  const opts = {
    file: path.join(EVALS_DIR, 'cases.jsonl'),
    url: process.env.GATEWAY_URL || 'http://127.0.0.1:8787',
    out: REPORTS_DIR,
    limit: 0,
    model: '',
    temperature: 0,
    timeoutMs: 180000,
    minAccuracy: 0,
    dryRun: false,
    compare: '',
    label: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`Nilai untuk ${arg} kosong.`);
      i += 1;
      return v;
    };
    switch (arg) {
      case '--file': opts.file = path.resolve(next()); break;
      case '--url': opts.url = next().replace(/\/+$/, ''); break;
      case '--out': opts.out = path.resolve(next()); break;
      case '--limit': opts.limit = Math.max(0, Math.floor(Number(next()) || 0)); break;
      case '--model': opts.model = next(); break;
      case '--temperature': opts.temperature = Number(next()); break;
      case '--timeout': opts.timeoutMs = Math.max(1000, Number(next()) || 180000); break;
      case '--min-accuracy': opts.minAccuracy = Number(next()); break;
      case '--label': opts.label = next(); break;
      case '--dry-run': opts.dryRun = true; break;
      case '--compare': opts.compare = path.resolve(next()); break;
      case '-h':
      case '--help':
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`Argumen tidak dikenal: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node evals/run.js [opsi]

  --file <path>          Dataset JSONL (default evals/cases.jsonl)
  --url <base>           Base URL gateway (default http://127.0.0.1:8787)
  --limit <n>            Batasi jumlah kasus (smoke test)
  --model <name>         Override model (default dari config.json gateway)
  --temperature <n>      Default 0
  --out <dir>            Folder report (default evals/reports)
  --min-accuracy <0..1>  Exit code 1 bila akurasi di bawah ambang
  --compare <report>     Diff terhadap report sebelumnya (regresi)
  --label <teks>         Label run, ikut tersimpan di report
  --dry-run              Validasi dataset saja, tanpa memanggil model`);
}

function loadCases(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const cases = [];
  const seen = new Set();
  raw.split(/\r?\n/).forEach((line, idx) => {
    const text = line.trim();
    if (!text || text.startsWith('//') || text.startsWith('#')) return;
    let item;
    try {
      item = JSON.parse(text);
    } catch (err) {
      throw new Error(`${path.basename(file)}:${idx + 1} JSON invalid — ${err.message}`);
    }
    const id = String(item.id || `c${idx + 1}`).trim();
    if (seen.has(id)) throw new Error(`ID duplikat: ${id}`);
    seen.add(id);
    const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
    if (!prompt) throw new Error(`${id}: prompt kosong`);
    const expected = item.expected == null ? '' : String(item.expected);
    let match = item.match == null || item.match === '' ? null : String(item.match);
    if (expected && !MATCH_TYPES.has(match)) {
      throw new Error(`${id}: match harus salah satu ${[...MATCH_TYPES].join('|')} bila expected diisi`);
    }
    if (!expected) match = null;
    cases.push({ id, prompt, expected, match });
  });
  if (!cases.length) throw new Error('Dataset kosong.');
  return cases;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POST JSON dengan retry/backoff untuk kegagalan transien (429, 5xx, network).
 * 4xx selain 429 langsung dilempar — itu bug request, bukan gangguan sesaat.
 */
async function postJson(url, body, timeoutMs, retries = 3) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = err;
      if (attempt === retries) break;
      const wait = Math.min(8000, 500 * 2 ** attempt);
      console.error(`  ! koneksi gagal (${err.message}), retry ${attempt + 1}/${retries} dalam ${wait}ms`);
      await sleep(wait);
      continue;
    }

    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* dibiarkan null */
    }

    if (res.ok) return json;

    const detail = (json && json.error && json.error.message) || text.slice(0, 400);
    const err = new Error(`HTTP ${res.status} dari ${url}: ${detail}`);
    if (res.status !== 429 && res.status < 500) throw err;

    lastError = err;
    if (attempt === retries) break;
    const retryAfter = Number(res.headers.get('retry-after'));
    const wait = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(30000, retryAfter * 1000)
      : Math.min(8000, 500 * 2 ** attempt);
    console.error(`  ! ${err.message.split(':')[0]}, retry ${attempt + 1}/${retries} dalam ${wait}ms`);
    await sleep(wait);
  }
  throw lastError;
}

function pad(text, width) {
  const s = String(text);
  return s.length >= width ? s.slice(0, width - 1) + '…' : s + ' '.repeat(width - s.length);
}

function printTable(rows) {
  const mark = { true: 'PASS', false: 'FAIL', null: ' -- ' };
  console.log(`${pad('ID', 14)}${pad('MODE', 10)}${pad('HASIL', 7)}${pad('LATENSI', 10)}OUTPUT`);
  console.log('-'.repeat(100));
  for (const r of rows) {
    const output = String(r.output || '').replace(/\s+/g, ' ').trim();
    console.log(
      `${pad(r.id, 14)}${pad(r.match || '-', 10)}${pad(mark[String(r.passed)], 7)}${pad(`${r.latencyMs}ms`, 10)}${output.slice(0, 50)}`,
    );
    if (r.error) console.log(`  ! ${r.error}`);
  }
}

function summarize(rows) {
  const scored = rows.filter((r) => r.passed === true || r.passed === false);
  const passed = rows.filter((r) => r.passed === true).length;
  const failed = rows.filter((r) => r.passed === false).length;
  const errors = rows.filter((r) => !r.ok).length;
  const lat = rows.map((r) => r.latencyMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const p = (q) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor((lat.length - 1) * q))] : 0);
  return {
    total: rows.length,
    scored: scored.length,
    passed,
    failed,
    errors,
    accuracy: scored.length ? Number((passed / scored.length).toFixed(3)) : null,
    accuracyIncludingErrors: rows.length ? Number((passed / rows.length).toFixed(3)) : null,
    avgLatencyMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : 0,
    p50LatencyMs: p(0.5),
    p95LatencyMs: p(0.95),
  };
}

function diffReports(prev, curr) {
  const before = new Map((prev.results || []).map((r) => [r.id, r.passed]));
  const out = { regressions: [], fixes: [], added: [], removed: [] };
  for (const r of curr.results) {
    if (!before.has(r.id)) out.added.push(r.id);
    else if (before.get(r.id) === true && r.passed === false) out.regressions.push(r.id);
    else if (before.get(r.id) === false && r.passed === true) out.fixes.push(r.id);
  }
  const currIds = new Set(curr.results.map((r) => r.id));
  for (const id of before.keys()) if (!currIds.has(id)) out.removed.push(id);
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allCases = loadCases(opts.file);
  const cases = opts.limit > 0 ? allCases.slice(0, opts.limit) : allCases;

  if (opts.dryRun) {
    const scored = cases.filter((c) => c.expected).length;
    console.log(`Dataset OK: ${cases.length} kasus (${scored} dinilai, ${cases.length - scored} tanpa expected).`);
    return 0;
  }

  const startedAt = new Date();
  console.log(`Gateway : ${opts.url}`);
  console.log(`Dataset : ${path.relative(ROOT, opts.file)} (${cases.length} kasus)`);
  console.log(`Scoring : temperature=${opts.temperature}\n`);

  const payload = {
    prompts: cases,
    temperature: opts.temperature,
    stream: false,
    concurrency: 3,
  };
  if (opts.model) payload.model = opts.model;

  let response;
  try {
    response = await postJson(`${opts.url}/api/eval`, payload, opts.timeoutMs);
  } catch (err) {
    console.error(`Gagal memanggil gateway: ${err.message}`);
    console.error('Pastikan gateway jalan (start.bat) dan Base URL upstream sudah diisi di Settings.');
    return 2;
  }

  const rows = (response.results || []).map((r) => ({
    id: r.id,
    prompt: r.prompt,
    expected: r.expected,
    match: r.match,
    output: r.output,
    passed: r.passed,
    ok: r.ok,
    latencyMs: r.latencyMs,
    error: r.error,
  }));

  printTable(rows);
  const summary = summarize(rows);
  console.log('-'.repeat(100));
  console.log(
    `Akurasi ${summary.accuracy === null ? 'n/a' : (summary.accuracy * 100).toFixed(1) + '%'} ` +
      `(${summary.passed}/${summary.scored})  |  error ${summary.errors}  |  ` +
      `latensi avg ${summary.avgLatencyMs}ms p50 ${summary.p50LatencyMs}ms p95 ${summary.p95LatencyMs}ms`,
  );

  const report = {
    label: opts.label,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    gateway: opts.url,
    model: response.model,
    temperature: opts.temperature,
    dataset: { file: path.relative(ROOT, opts.file), cases: cases.length },
    datasetHash: crypto.createHash('sha256').update(JSON.stringify(cases)).digest('hex').slice(0, 16),
    summary,
    results: rows,
  };

  fs.mkdirSync(opts.out, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safeModel = String(response.model || 'model').replace(/[^\w.-]+/g, '_').slice(0, 40);
  const reportPath = path.join(opts.out, `${stamp}_${safeModel}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Report  : ${path.relative(ROOT, reportPath)}`);

  if (opts.compare) {
    const prev = JSON.parse(fs.readFileSync(opts.compare, 'utf8'));
    const d = diffReports(prev, report);
    const fmt = (list) => (list.length ? list.join(', ') : '-');
    console.log(`\nDiff vs ${path.basename(opts.compare)}:`);
    console.log(`  regresi : ${fmt(d.regressions)}`);
    console.log(`  membaik : ${fmt(d.fixes)}`);
    console.log(`  baru    : ${fmt(d.added)}`);
    console.log(`  hilang  : ${fmt(d.removed)}`);
    if (d.regressions.length) return 1;
  }

  if (summary.accuracy !== null && summary.accuracy < opts.minAccuracy) {
    console.error(`Akurasi ${summary.accuracy} di bawah ambang ${opts.minAccuracy}.`);
    return 1;
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  });
