'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreOutput, normalizeNumber } = require('./score.js');

test('exact: peka huruf & trim', () => {
  assert.equal(scoreOutput('OK', 'OK', 'exact'), true);
  assert.equal(scoreOutput('  OK \n', 'OK', 'exact'), true);
  assert.equal(scoreOutput('ok', 'OK', 'exact'), false);
  assert.equal(scoreOutput('OK.', 'OK', 'exact'), false);
});

test('contains: case-insensitive, default mode', () => {
  assert.equal(scoreOutput('Ibu kota adalah Jakarta.', 'jakarta', 'contains'), true);
  assert.equal(scoreOutput('tidak ada di sini', 'jakarta', 'contains'), false);
  assert.equal(scoreOutput('Jakarta!', 'jakarta'), true);
  assert.equal(scoreOutput(null, 'jakarta'), false);
});

test('regex: pola invalid -> false, bukan throw', () => {
  assert.equal(scoreOutput('Jakarta Selatan', '^jakarta', 'regex'), true);
  assert.equal(scoreOutput('Sumbawa Besar', '^jakarta', 'regex'), false);
  assert.equal(scoreOutput('apa aja', '[', 'regex'), false);
});

test('numeric: format angka campuran', () => {
  assert.equal(scoreOutput('Hasilnya 391', '391', 'numeric'), true);
  assert.equal(scoreOutput('Hasilnya 391.', '391', 'numeric'), true);
  assert.equal(scoreOutput('391', '391.0', 'numeric'), true);
  assert.equal(scoreOutput('1,5', '1.5', 'numeric'), true);
  assert.equal(scoreOutput('≈ 1.5', '1.5', 'numeric'), true);
  assert.equal(scoreOutput('1.234,56', '1234.56', 'numeric'), true);
  assert.equal(scoreOutput('1,234.56', '1234.56', 'numeric'), true);
  assert.equal(scoreOutput('$1,200', '1200', 'numeric'), true);
  assert.equal(scoreOutput('1.500 dolar', '1500', 'numeric'), true);
  assert.equal(scoreOutput('390', '391', 'numeric'), false);
  assert.equal(scoreOutput('tidak ada angka', '5', 'numeric'), false);
  assert.equal(scoreOutput('1200', '1200.5', 'numeric'), false);
});

test('expected kosong -> null (tidak dinilai)', () => {
  assert.equal(scoreOutput('apapun', '', 'contains'), null);
  assert.equal(scoreOutput('apapun', null, 'exact'), null);
  assert.equal(scoreOutput('apapun', undefined, 'numeric'), null);
});

test('normalizeNumber', () => {
  assert.equal(normalizeNumber('≈ 1,5'), 1.5);
  assert.equal(normalizeNumber('x 1234 y'), 1234);
  assert.equal(normalizeNumber('-7'), -7);
  assert.equal(normalizeNumber('abc'), null);
});
