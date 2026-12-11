'use strict';

/**
 * Tool set untuk agent — zero dependency, dibatasi ke root repo.
 * Setiap tool: { schema } untuk dikirim ke model, dan { run(args) } untuk dieksekusi.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function safePath(p) {
  const abs = path.resolve(ROOT, String(p == null || p === '' ? '.' : p));
  const rel = path.relative(ROOT, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path di luar root repo ditolak: ${p}`);
  }
  return abs;
}

function truncate(text, max = 6000) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[dipotong ${s.length - max} karakter]`;
}

const tools = {
  list_dir: {
    schema: {
      type: 'function',
      function: {
        name: 'list_dir',
        description: 'Daftar isi direktori di dalam repo (nama, tipe, ukuran).',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Path relatif terhadap root repo, default "."' } },
        },
      },
    },
    async run({ path: p = '.' } = {}) {
      const abs = safePath(p);
      const entries = fs.readdirSync(abs, { withFileTypes: true })
        .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
        .map((e) => {
          const full = path.join(abs, e.name);
          let size = 0;
          try { if (e.isFile()) size = fs.statSync(full).size; } catch {}
          return `${e.isDirectory() ? '[dir] ' : '      '}${e.name}${e.isFile() ? ` (${size}B)` : ''}`;
        });
      return entries.length ? entries.join('\n') : '(kosong)';
    },
  },

  read_file: {
    schema: {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Baca isi file teks di dalam repo.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Path relatif terhadap root repo' } },
          required: ['path'],
        },
      },
    },
    async run({ path: p } = {}) {
      if (!p) throw new Error('path wajib diisi');
      return truncate(fs.readFileSync(safePath(p), 'utf8'));
    },
  },

  write_file: {
    schema: {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Tulis (timpa) file teks di dalam repo. Membuat folder induk bila perlu.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path relatif terhadap root repo' },
            content: { type: 'string', description: 'Isi file lengkap' },
          },
          required: ['path', 'content'],
        },
      },
    },
    async run({ path: p, content = '' } = {}) {
      if (!p) throw new Error('path wajib diisi');
      const abs = safePath(p);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, String(content), 'utf8');
      return `OK: ${Buffer.byteLength(String(content))} byte ditulis ke ${path.relative(ROOT, abs)}`;
    },
  },

  run_command: {
    schema: {
      type: 'function',
      function: {
        name: 'run_command',
        description: 'Jalankan satu perintah shell di root repo (timeout 30 detik).',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string', description: 'Perintah shell' } },
          required: ['command'],
        },
      },
    },
    async run({ command } = {}) {
      if (!command) throw new Error('command wajib diisi');
      return await new Promise((resolve) => {
        const shell = process.env.SHELL || 'bash';
        execFile(shell, ['-lc', command], { cwd: ROOT, timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          const out = [
            `exit=${err ? (err.code == null ? 'error' : err.code) : 0}`,
            truncate(stdout, 4000).trim() ? `stdout:\n${truncate(stdout, 4000).trim()}` : '',
            truncate(stderr, 2000).trim() ? `stderr:\n${truncate(stderr, 2000).trim()}` : '',
          ].filter(Boolean).join('\n');
          resolve(out);
        });
      });
    },
  },
};

const schemas = Object.values(tools).map((t) => t.schema);

async function execute(name, args) {
  const tool = tools[name];
  if (!tool) return `ERROR: tool tidak dikenal: ${name}`;
  try {
    return String(await tool.run(args || {}));
  } catch (e) {
    return `ERROR: ${e.message}`;
  }
}

module.exports = { tools, schemas, execute, ROOT };
