import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseCsv, normalizeClaimCode, claimCode, codeHash, buildBackers, toSql } from '../scripts/backer-codes.mjs';

const SECRET = 'x'.repeat(32);

test('a code is stable per backer, readable, and differs between backers', () => {
  const code = claimCode(SECRET, 42);
  assert.match(code, /^PRISM-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(claimCode(SECRET, 42), code);
  assert.notEqual(claimCode(SECRET, 43), code);
  assert.notEqual(claimCode('y'.repeat(32), 42), code);
});

test('loose typing hashes like the printed code, as redeem_backer_code reads it', () => {
  assert.equal(normalizeClaimCode(' prism-mnpq-o1il '), 'MNPQ0111');
  // tests/backer-codes.sql stores sha256 of the bare body.
  const expected = createHash('sha256').update('ABCD2345').digest('hex');
  assert.equal(codeHash('prism abcd-2345'), expected);
  assert.equal(codeHash('PRISM-ABCD-2345'), expected);
});

test('the report parses quoted fields, dedupes emails and filters tiers', () => {
  const csv = 'Backer Number,Backer Name,Email,Reward Title\r\n'
    + '1,"Doe, Jo",One@Example.invalid,Lifetime\r\n'
    + '2,"Say ""hi""",two@example.invalid,Pins only\n'
    + '3,Dup,one@example.invalid,Lifetime\n'
    + 'x,Bad,bad,Lifetime\n';
  const rows = parseCsv(csv);
  assert.deepEqual(rows[1], ['1', 'Doe, Jo', 'One@Example.invalid', 'Lifetime']);
  assert.equal(rows[2][1], 'Say "hi"');
  const all = buildBackers(rows);
  assert.deepEqual(all.backers.map(b => b.email), ['one@example.invalid', 'two@example.invalid']);
  assert.equal(all.skipped.length, 2);
  assert.deepEqual(buildBackers(rows, ['Lifetime']).backers.map(b => b.number), [1]);
  assert.throws(() => buildBackers([['Name'], ['a']]), /No column named backer number/);
});

test('the SQL escapes quotes and stores only hashes', () => {
  const sql = toSql([{ number: 7, email: "o'neil@example.invalid", tier: 'Lifetime' }], SECRET);
  assert.match(sql, /'o''neil@example\.invalid', 7, '[0-9a-f]{64}'/);
  assert.ok(!sql.includes(claimCode(SECRET, 7)));
});
