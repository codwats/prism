import test from 'node:test';
import assert from 'node:assert/strict';

// Each is_entitled call waits here until the test answers it.
const calls = [];
globalThis.window = {
  supabase: { createClient: () => ({ rpc: () => new Promise((resolve) => calls.push(resolve)) }) },
  location: { hash: '' },
  addEventListener() {},
};
const { isEntitled, isEntitlementKnown, clearEntitlementCache } = await import('../js/modules/billing.js');

const YES = { data: true, error: null };
const NO = { data: false, error: null };
const FAILED = { data: null, error: { message: 'down' } };
const settle = () => new Promise((done) => setTimeout(done));

test('a check that fails gives the answer an overlapping check got, and a guess is never known', async () => {
  const first = isEntitled();
  const second = isEntitled();
  calls.shift()(NO);
  assert.equal(await first, false);
  calls.shift()(FAILED);
  assert.equal(await second, false);

  clearEntitlementCache();
  const alone = isEntitled();
  calls.shift()(FAILED);
  assert.equal(await alone, true, 'fails open');
  assert.equal(isEntitlementKnown(), false);
});

test("an answer that lands after an account switch is dropped, and the new account's is used", async () => {
  clearEntitlementCache();
  const check = isEntitled();
  clearEntitlementCache(); // the switch
  calls.shift()(NO); // the old account's answer
  await settle();
  assert.equal(isEntitlementKnown(), false);
  calls.shift()(YES);
  assert.equal(await check, true);
  assert.equal(isEntitlementKnown(), true);
});
