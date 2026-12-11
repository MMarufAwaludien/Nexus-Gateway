#!/usr/bin/env node
'use strict';

/**
 * Selftest offline untuk tool layer agent (agent/tools.js).
 * Tidak memanggil model, tidak butuh API key, tidak menyentuh file asli repo.
 *
 *   node agent/selftest.js
 *
 * Exit code 0 = semua lulus, 1 = ada yang gagal.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execute, schemas, ROOT } = require('./tools');

const TMP = path.join(__dirname, '.selftest-tmp');
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
  }
}

function cleanup() {
  fs.rmSync(TMP, { recursive: true, force: true });
}

async function main() {
  cleanup();

  await test('schemas: 4 tool terdaftar, nama unik', () => {
    assert.strictEqual(schemas.length, 4);
    const names = schemas.map((s) => s.function.name);
    assert.strictEqual(new Set(names).size, names.length);
  });

  await test('list_dir: menampilkan isi root repo', async () => {
    const out = await execute('list_dir', { path: '.' });
    assert.match(out, /server\.js/);
    assert.match(out, /package\.json/);
  });

  await test('read_file: membaca file nyata', async () => {
    const out = await execute('read_file', { path: 'package.json' });
    assert.match(out, /"name": "nexus-gateway"/);
  });

  await test('write_file + read_file: roundtrip & buat folder induk', async () => {
    const rel = '.selftest-tmp/nested/a.txt';
    const w = await execute('write_file', { path: rel, content: 'halo dunia' });
    assert.match(w, /^OK: /);
    const r = await execute('read_file', { path: rel });
    assert.strictEqual(r, 'halo dunia');
  });

  await test('write_file: menimpa file, bukan menambah', async () => {
    const rel = '.selftest-tmp/nested/a.txt';
    await execute('write_file', { path: rel, content: 'baru' });
    assert.strictEqual(await execute('read_file', { path: rel }), 'baru');
  });

  await test('truncate: file besar dipotong, ada penanda', async () => {
    const rel = '.selftest-tmp/besar.txt';
    await execute('write_file', { path: rel, content: 'x'.repeat(7000) });
    const r = await execute('read_file', { path: rel });
    assert.match(r, /dipotong/);
    assert.ok(r.length < 7000);
  });

  await test('safePath: path keluar repo ditolak', async () => {
    const r1 = await execute('read_file', { path: '../rahasia.txt' });
    assert.match(r1, /^ERROR: .*di luar root repo/);
    const r2 = await execute('write_file', { path: '../jahat.txt', content: 'x' });
    assert.match(r2, /^ERROR: .*di luar root repo/);
    assert.strictEqual(fs.existsSync(path.join(ROOT, '..', 'jahat.txt')), false);
  });

  await test('execute: tool tak dikenal & argumen kosong -> ERROR, bukan throw', async () => {
    assert.match(await execute('tidak_ada', {}), /^ERROR: tool tidak dikenal/);
    assert.match(await execute('read_file', {}), /^ERROR: path wajib diisi/);
    assert.match(await execute('write_file', { content: 'x' }), /^ERROR: path wajib diisi/);
  });

  await test('run_command: jalan di root repo, melaporkan exit code', async () => {
    const out = await execute('run_command', { command: 'echo halo-selftest' });
    assert.match(out, /exit=0/);
    assert.match(out, /halo-selftest/);
    const bad = await execute('run_command', { command: 'exit 7' });
    assert.match(bad, /exit=7/);
  });

  cleanup();

  const pass = results.filter((r) => r.ok).length;
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `\n      ${r.err}`}`);
  }
  console.log(`\n${pass}/${results.length} lulus`);
  process.exit(pass === results.length ? 0 : 1);
}

main();
