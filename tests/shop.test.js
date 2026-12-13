import test from 'node:test';
import assert from 'node:assert/strict';

// shop.js keeps only the cart id on the device; the cart lives in Shopify.
// Fake fetch answers by operation name, so these run offline.

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

let respond;
const ops = [];
globalThis.fetch = async (_url, { body }) => {
  const { query } = JSON.parse(body);
  const op = query.match(/(?:query|mutation) (\w+)/)[1];
  ops.push(op);
  return { ok: true, json: async () => respond(op) };
};

const { addToCart, getCart } = await import('../js/modules/shop.js');
const cart = (id) => ({ id, totalQuantity: 1, lines: { nodes: [] } });

test.beforeEach(() => { mem.clear(); ops.length = 0; });

test('a dead cart id is forgotten and the add starts a new cart', async () => {
  mem.set('prism_cart_id', 'dead');
  respond = (op) => ({
    Add: { errors: [{ message: 'The specified cart does not exist.' }] },
    Cart: { data: { cart: null } },
    Create: { data: { cartCreate: { cart: cart('new'), userErrors: [], warnings: [] } } },
  })[op];
  const result = await addToCart('v1', 1);
  assert.equal(result.id, 'new');
  assert.equal(mem.get('prism_cart_id'), 'new');
  assert.deepEqual(ops, ['Add', 'Cart', 'Create']);
});

test('a failed add on a live cart reaches the buyer, and the cart is kept', async () => {
  mem.set('prism_cart_id', 'live');
  respond = (op) => ({
    Add: { errors: [{ message: 'Sold out' }] },
    Cart: { data: { cart: cart('live') } },
  })[op];
  await assert.rejects(addToCart('v1', 1), /Sold out/);
  assert.equal(mem.get('prism_cart_id'), 'live');
});

test("Shopify's stock warning rides along on the cart", async () => {
  respond = () => ({ data: { cartCreate: {
    cart: cart('c1'), userErrors: [],
    warnings: [{ message: 'Only 1 item was added to your cart due to availability.' }],
  } } });
  const result = await addToCart('v1', 3);
  assert.deepEqual(result.warnings, ['Only 1 item was added to your cart due to availability.']);
});

test('no stored id means no cart and no request', async () => {
  assert.equal(await getCart(), null);
  assert.deepEqual(ops, []);
});

test('a description keeps its formatting tags and loses everything else', async () => {
  const { safeDescriptionHtml } = await import('../js/modules/shop.js');
  assert.equal(
    safeDescriptionHtml('<p>Kit<br>includes:</p><ul><li><strong>1x</strong> Guide</li></ul>'),
    '<p>Kit<br>includes:</p><ul><li><strong>1x</strong> Guide</li></ul>');
  assert.equal(safeDescriptionHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(safeDescriptionHtml('<p onclick="x()">Hi</p>'), '&lt;p onclick=&quot;x()&quot;&gt;Hi</p>');
  assert.equal(safeDescriptionHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(safeDescriptionHtml('Tom & Jerry'), 'Tom &amp; Jerry');
});
