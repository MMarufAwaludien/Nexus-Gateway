'use strict';

/**
 * Scorer tunggal — dipakai server.js (/api/eval) DAN unit test.
 * Jangan duplikasi logika ini di tempat lain.
 *
 * Kontrak:
 *   - expected kosong/null  -> null  (tidak dinilai, tidak masuk denominator akurasi)
 *   - mode tidak dikenal    -> diperlakukan sebagai 'contains'
 *
 * Mode:
 *   exact    : sama persis setelah trim (case-sensitive)
 *   contains : substring, case-insensitive (default)
 *   regex    : pola case-insensitive; pola invalid -> false, bukan throw
 *   numeric  : angka pertama, toleransi 1e-9
 *
 * Numeric sengaja toleran terhadap format: "1,5", "1.234,56", "1,234.56",
 * "≈ 1.5", "$1,200". Bila pemisahnya ambigu ("1.500" bisa 1500 atau 1.5),
 * kedua tafsiran diterima — lebih baik daripada salah menilai karena locale.
 */

const NUMBER_TOKEN = /-?\d+(?:[.,]\d+)*/;

/** Semua tafsiran angka yang masuk akal dari sebuah teks. */
function numberCandidates(text) {
  const m = String(text).replace(/\s+/g, '').match(NUMBER_TOKEN);
  if (!m) return [];
  const raw = m[0];
  const values = new Set();
  const push = (token) => {
    const n = Number(token);
    if (Number.isFinite(n)) values.add(n);
  };
  const lastDot = raw.lastIndexOf('.');
  const lastComma = raw.lastIndexOf(',');
  const lastSep = Math.max(lastDot, lastComma);

  if (lastSep === -1) {
    push(raw);
  } else {
    // Tafsiran 1: pemisah terakhir = desimal, sisanya ribuan.
    const intPart = raw.slice(0, lastSep).replace(/[.,]/g, '');
    const fracPart = raw.slice(lastSep + 1);
    push(`${intPart}.${fracPart}`);
    // Tafsiran 2: semua pemisah = ribuan ("1.500", "1,234,567").
    if (/^-?\d{1,3}(?:[.,]\d{3})+$/.test(raw)) push(raw.replace(/[.,]/g, ''));
  }
  return [...values];
}

/** Tafsiran utama (pemisah terakhir sebagai desimal); null bila tak ada angka. */
function normalizeNumber(text) {
  const values = numberCandidates(text);
  return values.length ? values[0] : null;
}

function scoreOutput(output, expected, match) {
  if (expected == null || expected === '') return null;
  const out = output == null ? '' : String(output);
  const exp = String(expected);
  switch (match) {
    case 'exact':
      return out.trim() === exp.trim();
    case 'regex':
      try {
        return new RegExp(exp, 'i').test(out);
      } catch {
        return false;
      }
    case 'numeric': {
      const got = numberCandidates(out);
      const want = numberCandidates(exp);
      if (!got.length || !want.length) return false;
      return got.some((g) => want.some((w) => Math.abs(g - w) < 1e-9));
    }
    case 'contains':
    default:
      return out.toLowerCase().includes(exp.trim().toLowerCase());
  }
}

module.exports = { scoreOutput, normalizeNumber, numberCandidates };
