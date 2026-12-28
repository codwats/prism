import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBackers, buildEmail, sendAll } from '../scripts/send-backer-codes.mjs';

const HEAD = 'backer_number,email,tier,seats,own_code,bundle_codes';
const backers = n => Array.from({ length: n }, (_, i) => ({ number: String(i + 1), email: `b${i + 1}@example.invalid`, own: 'PRISM-TEST-0001', bundle: [] }));

test('each email goes to one backer and carries only their codes', () => {
  const [a, b] = readBackers(`${HEAD}\n1,a@x.io,T,1,PRISM-AAAA-1111,\n2,b@x.io,T,2,PRISM-BBBB-2222,PRISM-CCCC-3333\n`).map(buildEmail);
  assert.deepEqual([a.to, b.to], [['a@x.io'], ['b@x.io']]);
  for (const part of ['html', 'text']) {
    assert.match(a[part], /#claim=PRISM-AAAA-1111/);
    assert.doesNotMatch(a[part], /BBBB|CCCC|your group/);
    assert.match(b[part], /#claim=PRISM-BBBB-2222/);
    assert.match(b[part], /#claim=PRISM-CCCC-3333/);
  }
});

test('a bad email or code stops the run before anything is sent', () => {
  assert.throws(() => readBackers(`${HEAD}\n1,nope,T,1,PRISM-AAAA-1111,\n`), /Backer 1/);
  assert.throws(() => readBackers(`${HEAD}\n1,a@x.io,T,1,,\n`), /Backer 1/);
});

test('a failed batch is not logged, and a re-run resumes with the same idempotency key', async () => {
  const logPath = join(mkdtempSync(join(tmpdir(), 'send-')), 'sent.log');
  const calls = [];
  let failAt = 2;
  const run = (body, key) => {
    calls.push({ key, to: JSON.parse(body).map(e => e.to[0]) });
    if (calls.length === failAt) throw new Error('down');
  };
  await assert.rejects(sendAll(backers(150), { logPath, run }), /down/);
  failAt = 0;
  assert.deepEqual(await sendAll(backers(150), { logPath, run }), { sent: 50, left: 0 });
  assert.equal(calls[1].key, calls[2].key);
  assert.equal(new Set([...calls[0].to, ...calls[2].to]).size, 150);
  assert.deepEqual(await sendAll(backers(150), { logPath, run }), { sent: 0, left: 0 });
});
