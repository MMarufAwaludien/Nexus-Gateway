#!/usr/bin/env node
'use strict';

/**
 * Loop agent tool-calling lewat Nexus Gateway (/v1/chat/completions).
 *
 *   node agent/loop.js "tugas" [--steps 8] [--model nama] [--url http://127.0.0.1:8787]
 *
 * Tanpa dependency. Setiap langkah dicatat ke agent/episodes/<timestamp>.jsonl.
 */

const fs = require('node:fs');
const path = require('node:path');
const { schemas, execute, ROOT } = require('./tools');

function parseArgs(argv) {
  const opts = { task: '', steps: 8, model: '', url: process.env.GATEWAY_URL || 'http://127.0.0.1:8787', label: '' };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--steps') opts.steps = Math.max(1, Number(argv[++i]) || 8);
    else if (a === '--model') opts.model = argv[++i] || '';
    else if (a === '--url') opts.url = argv[++i] || opts.url;
    else if (a === '--label') opts.label = argv[++i] || '';
    else rest.push(a);
  }
  opts.task = rest.join(' ').trim();
  return opts;
}

function makeLogger(label) {
  const dir = path.join(__dirname, 'episodes');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${stamp}${label ? `-${label}` : ''}.jsonl`);
  return {
    file,
    log(obj) {
      fs.appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), ...obj })}\n`, 'utf8');
    },
  };
}

async function chat({ url, model, messages }) {
  const body = { messages, tools: schemas, tool_choice: 'auto', temperature: 0 };
  if (model) body.model = model;
  const res = await fetch(`${url.replace(/\/+$/, '')}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Respons bukan JSON: ${text.slice(0, 300)}`); }
  const msg = data?.choices?.[0]?.message;
  if (!msg) throw new Error(`Respons tanpa choices[0].message: ${text.slice(0, 300)}`);
  return msg;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.task) {
    console.error('Pakai: node agent/loop.js "tugas" [--steps N] [--model nama] [--url URL]');
    process.exit(2);
  }

  const log = makeLogger(opts.label);
  log.log({ type: 'start', task: opts.task, model: opts.model || '(gateway default)', steps: opts.steps, cwd: ROOT });

  const messages = [
    {
      role: 'system',
      content: [
        'Kamu agent yang mengerjakan tugas dengan tool. Bekerja di root repo.',
        'Aturan: (1) pakai tool untuk memeriksa keadaan nyata, jangan mengarang hasil;',
        '(2) setelah tugas selesai, balas dengan ringkasan singkat tanpa tool_call;',
        '(3) jangan menulis di luar repo; (4) kalau tool error, baca pesannya dan perbaiki.',
      ].join(' '),
    },
    { role: 'user', content: opts.task },
  ];

  let finished = false;
  for (let step = 1; step <= opts.steps; step += 1) {
    const msg = await chat({ url: opts.url, model: opts.model, messages });
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    log.log({
      type: 'assistant',
      step,
      content: msg.content || '',
      tool_calls: calls.map((c) => ({ id: c.id, name: c.function?.name, args: c.function?.arguments })),
    });

    messages.push({
      role: 'assistant',
      content: msg.content || null,
      ...(calls.length ? { tool_calls: calls } : {}),
    });

    if (!calls.length) {
      finished = true;
      console.log(`\n${msg.content || '(selesai tanpa pesan)'}\n`);
      break;
    }

    for (const call of calls) {
      const name = call.function?.name;
      let args = {};
      try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; }
      catch { args = {}; }
      const result = await execute(name, args);
      log.log({ type: 'tool', step, id: call.id, name, args, result });
      console.log(`[${step}] ${name}(${JSON.stringify(args).slice(0, 120)}) -> ${String(result).slice(0, 200).replace(/\n/g, ' ⏎ ')}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: String(result) });
    }
  }

  log.log({ type: 'done', finished, steps: opts.steps });
  console.log(`\nLog : ${path.relative(ROOT, log.file)}`);
  if (!finished) console.log('Catatan: cap langkah tercapai sebelum model menyatakan selesai (naikkan --steps).');
}

main().catch((e) => {
  console.error(`FATAL: ${e.message}`);
  process.exit(1);
});
