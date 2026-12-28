import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseCsv, normalizeClaimCode, claimCode, codeHash, buildBackers, seatCodes, toSql } from '../scripts/backer-codes.mjs';

const SECRET = 'x'.repeat(32);

test('a code is stable per backer, readable, and differs between backers', () => {
  const code = claimCode(SECRET, 42);
  assert.match(code, /^PRISM-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(claimCode(SECRET, 42), code);
  assert.equal(code, 'PRISM-YQ56-XG15', 'codes already mailed to backers must never change');
  assert.notEqual(claimCode(SECRET, 43), code);
  assert.notEqual(claimCode(SECRET, 42, 2), code, 'each seat gets its own code');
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

test('seats come from the Seats column, then the tier, then 1', () => {
  const rows = parseCsv('Backer Number,Email,Reward Title,Seats\n'
    + '1,a@example.invalid,Playgroup bundle,\n2,b@example.invalid,Playgroup bundle,6\n3,c@example.invalid,Solo,\n4,d@example.invalid,Solo,0\n');
  const { backers, skipped } = buildBackers(rows, [], { 'Playgroup bundle': 4 });
  assert.deepEqual(backers.map(b => b.seats), [4, 6, 1]);
  assert.equal(skipped.length, 1, 'zero seats is a bad row');
  assert.equal(new Set(seatCodes(SECRET, backers[0])).size, 4);
});

test('the SQL escapes quotes, ties only seat 1 to the email, and stores only hashes', () => {
  const sql = toSql([{ number: 7, email: "o'neil@example.invalid", tier: 'Lifetime', seats: 2 }], SECRET);
  assert.match(sql, /\('o''neil@example\.invalid'\)/);
  assert.match(sql, /'[0-9a-f]{64}', 7, 1, 'o''neil@example\.invalid'/);
  assert.match(sql, /'[0-9a-f]{64}', 7, 2, NULL/);
  assert.ok(!sql.includes(claimCode(SECRET, 7)));
});

test('short rows and uncollected pledges are skipped, not fatal', () => {
  const rows = parseCsv('Backer Number,Email,Reward Title,Pledged Status\n1,a@x.io,T,collected\n2,b@x.io,T,dropped\n3\n');
  const { backers, skipped } = buildBackers(rows);
  assert.deepEqual(backers.map(b => b.number), [1]);
  assert.equal(skipped.length, 2);
});

test('refunds skip a row; Pledge Manager-only backers count when that order is paid', () => {
  const head = 'Backer Number,Email,Reward Title,Pledged Status,Pledge Total Refunded,Pledge Manager Backer Only,Pledge Manager Total,Pledge Manager Total Refunded';
  const rows = parseCsv([head,
    '1,a@x.io,T,collected,$0.00,false,,',
    '2,b@x.io,T,collected,$5.00,false,,',
    '3,c@x.io,T,,,true,$45.00,$0.00',
    '4,d@x.io,T,,,true,$45.00,$45.00',
    '5,e@x.io,T,,,true,,',
  ].join('\n'));
  const { backers, skipped } = buildBackers(rows);
  assert.deepEqual(backers.map(b => b.number), [1, 3]);
  assert.deepEqual(skipped, ['pledge refunded: backer 2',
    'Pledge Manager order unpaid or refunded: backer 4', 'Pledge Manager order unpaid or refunded: backer 5']);
});
