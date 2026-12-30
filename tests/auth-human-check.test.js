import test from 'node:test';
import assert from 'node:assert/strict';

// The login, sign-up and reset forms send a Turnstile token to Supabase (#600).
// They ship before Supabase asks for one, so no token must never mean no request.

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const el = () => ({
  style: {}, attrs: {}, hidden: true, textContent: '', value: '', listeners: {}, isConnected: true,
  setAttribute(k, v) { this.attrs[k] = v; },
  removeAttribute(k) { delete this.attrs[k]; },
  hasAttribute(k) { return k in this.attrs; },
  addEventListener(type, cb) { this.listeners[type] = cb; },
});

// Cloudflare's side: a widget gives its token after render or reset, never during.
let blocked = false;
let solves = true;
let scripts = 0;
let issued = 0;
let renders = [];
const widgets = {};
const solve = (id) => { if (solves) setTimeout(() => widgets[id].callback(`token-${++issued}`)); };
const turnstile = {
  render(node, options) { const id = `w${renders.push(node)}`; widgets[id] = options; solve(id); return id; },
  reset: solve,
};

// Supabase's side. auth.js keeps one client, so the tests share it.
let sent = [];
let answer = null;
const record = (method, args) => { sent.push([method, ...args]); return { data: {}, error: answer }; };
const client = {
  auth: {
    getSession: async () => ({ data: { session: null } }),
    onAuthStateChange() {},
    signUp: async (...args) => record('signUp', args),
    signInWithPassword: async (...args) => record('signInWithPassword', args),
    resetPasswordForEmail: async (...args) => record('resetPasswordForEmail', args),
  },
  from: () => ({ insert: async () => ({ error: null }) }),
};

async function page(t, name) {
  t.mock.method(console, 'error', () => {});
  blocked = false; solves = true; scripts = 0; renders = []; sent = []; answer = null;
  const els = {};
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = {
    head: {
      querySelector: () => null,
      appendChild(script) {
        if (!script.src?.includes('challenges.cloudflare.com')) return;
        scripts++;
        setTimeout(blocked ? script.onerror : script.onload);
      },
    },
    getElementById: (id) => (els[id] ??= el()),
    querySelectorAll: (selector) => selector.split(', ').filter((s) => s.startsWith('#')).map((s) => (els[s.slice(1)] ??= el())),
    createElement: el,
  };
  globalThis.window = {
    turnstile, supabase: { createClient: () => client }, matchMedia: () => ({ matches: false }),
    location: { href: 'http://localhost/', origin: 'http://localhost', hash: '', search: '' }, addEventListener() {},
  };
  const auth = await import(`../js/modules/auth.js?${name}`);
  await auth.startAuth();
  await settle();
  const click = async (id) => { els[id].listeners.click({ preventDefault() {} }); await settle(); };
  const submit = async (form) => { await els[`${form}-form`].listeners.submit({ preventDefault() {} }); await settle(); };
  return { els, click, submit };
}

const tokenOf = ([, first, second]) => second?.captchaToken ?? first.options?.captchaToken;

test('a blocked Turnstile shows in the form, is tried again, and never stops the request', async (t) => {
  const { els, click, submit } = await page(t, 'blocked');
  blocked = true;
  await click('btn-login');
  assert.equal(els['login-error'].hidden, false);
  assert.match(els['login-error'].textContent, /human check/);

  // Supabase's switch is off: the login goes through as before.
  await submit('login');
  assert.equal(scripts, 2, 'pressing the button tries the script again');
  assert.equal(sent.length, 1);
  assert.equal(tokenOf(sent[0]), undefined);
  assert.equal(els['login-error'].hidden, true);

  // The switch is on: Supabase refuses, in our words.
  answer = Object.assign(new Error('captcha protection: request disallowed (no captcha_token found)'), { code: 'captcha_failed' });
  await submit('login');
  assert.equal(els['login-error'].hidden, false);
  assert.match(els['login-error'].textContent, /human check/);

  blocked = false;
  answer = null;
  await submit('login');
  assert.match(tokenOf(sent[2]), /^token-/, 'unblocked, the same form gets a token');
});

test('nothing loads or renders until the dialog opens, then only the form in view', async (t) => {
  const { els, click } = await page(t, 'lazy');
  assert.equal(scripts, 0);
  assert.equal(renders.length, 0);
  await click('btn-login');
  assert.deepEqual(renders, [els['login-turnstile']]);
  await click('btn-show-signup');
  await click('btn-show-login');
  assert.deepEqual(renders, [els['login-turnstile'], els['signup-turnstile']], 'coming back keeps the widget');
});

for (const [form, open, method] of [
  ['login', null, 'signInWithPassword'],
  ['signup', 'btn-show-signup', 'signUp'],
  ['forgot', 'btn-forgot-password', 'resetPasswordForEmail'],
]) {
  test(`the ${form} form sends a token, and a new one after a failed attempt`, async (t) => {
    const { els, click, submit } = await page(t, form);
    await click('btn-login');
    if (open) await click(open);
    answer = new Error('Nope.');
    await submit(form);
    assert.equal(els[`${form}-error`].textContent, 'Nope.');
    answer = null;
    await submit(form);
    assert.deepEqual(sent.map(([m]) => m), [method, method]);
    assert.match(tokenOf(sent[0]), /^token-/);
    assert.match(tokenOf(sent[1]), /^token-/);
    assert.notEqual(tokenOf(sent[0]), tokenOf(sent[1]));
    assert.equal(els[`${form}-error`].hidden, true);
  });
}

test('a form sent before the check finishes waits for it, once', async (t) => {
  const { els, click, submit } = await page(t, 'early');
  solves = false;
  await click('btn-login');
  const first = submit('login');
  await submit('login'); // Enter pressed twice
  assert.equal(sent.length, 0);
  widgets[`w${renders.length}`].callback('late');
  await first;
  assert.deepEqual(sent.map(tokenOf), ['late']);
  assert.equal(els['btn-login-submit'].loading, false);
});

test('a check that never answers does not hold the form for good', async (t) => {
  const { click, submit } = await page(t, 'hung');
  solves = false;
  await click('btn-login');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const done = submit('login');
  await new Promise(setImmediate);
  t.mock.timers.tick(10000);
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  t.mock.timers.tick(5);
  await done;
  assert.equal(sent.length, 1);
  assert.equal(tokenOf(sent[0]), undefined);
});

test('a widget error does not cover the form\'s own message, and clears when the check recovers', async (t) => {
  const { els, click, submit } = await page(t, 'widget-error');
  await click('btn-login');
  const widget = widgets[`w${renders.length}`];
  widget['error-callback']();
  assert.match(els['login-error'].textContent, /human check/);
  assert.equal(els['login-error'].hidden, false);
  widget.callback('again');
  assert.equal(els['login-error'].hidden, true);

  answer = new Error('Invalid login credentials');
  await submit('login');
  widget['error-callback']();
  widget.callback('more');
  assert.equal(els['login-error'].textContent, 'Invalid login credentials');
  assert.equal(els['login-error'].hidden, false);
});
