import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimCode, codeHash, normalizeClaimCode } from '../scripts/backer-codes.mjs';
import { yearCode, toSql } from '../scripts/year-codes.mjs';
import { isYearCode } from '../js/modules/billing.js';

const SECRET = 'x'.repeat(32);

test('a 1-year code is stable, reads like a lifetime code, and can never be one', () => {
  const code = yearCode(SECRET, 'kit-1', 1);
  assert.match(code, /^PRISM(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.equal(yearCode(SECRET, 'kit-1', 1), code);
  assert.notEqual(yearCode(SECRET, 'kit-1', 2), code);
  assert.notEqual(yearCode(SECRET, 'kit-2', 1), code);
  assert.equal(normalizeClaimCode(code).length, 12);
  assert.equal(normalizeClaimCode(claimCode(SECRET, 1)).length, 8);
});

test('the page tells the two kinds apart however they are typed', () => {
  const year = yearCode(SECRET, 'kit-1', 1);
  for (const typed of [year, year.toLowerCase(), ` ${year.replace(/-/g, ' ')} `, year.replace(/-/g, ''), year.slice('PRISM-'.length)]) {
    assert.equal(isYearCode(typed), true, typed);
  }
  for (const typed of [claimCode(SECRET, 42), 'abcd 2345', '', year.slice(0, -1)]) assert.equal(isYearCode(typed), false, typed);
});

test('the SQL stores only hashes, under the batch', () => {
  const sql = toSql('kit-1', [yearCode(SECRET, 'kit-1', 1), yearCode(SECRET, 'kit-1', 2)]);
  assert.ok(sql.includes(`('${codeHash(yearCode(SECRET, 'kit-1', 2))}', 'kit-1')`));
  assert.doesNotMatch(sql, /PRISM-/);
});

test('the script writes private files outside the repo and refuses bad input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'year-codes-'));
  const run = (args, secret = SECRET) => execFileSync(process.execPath, ['scripts/year-codes.mjs', ...args],
    { env: { ...process.env, BACKER_CODE_SECRET: secret }, stdio: 'pipe' });
  try {
    run(['kit-1', '3', dir]);
    const csv = join(dir, 'year-codes-kit-1.csv');
    assert.deepEqual(readFileSync(csv, 'utf8').trim().split('\n'), ['code', 1, 2, 3].map(n => (n === 'code' ? n : yearCode(SECRET, 'kit-1', n))));
    assert.equal(statSync(csv).mode & 0o777, 0o600);
    assert.match(readFileSync(join(dir, 'year-codes-kit-1.sql'), 'utf8'), /INSERT INTO public\.year_codes/);
    assert.throws(() => run(['kit-1', '3', 'docs']), /outside the repo/);
    assert.throws(() => run(["kit'1", '3', dir]), /batch/);
    assert.throws(() => run(['kit-1', '0', dir]), /count/);
    assert.throws(() => run(['kit-1', '3', dir], 'short'), /32 characters/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
