import test from 'node:test';
import assert from 'node:assert/strict';

// A session in the URL hash can be anyone's: an email link, or a link a stranger
// built around their own account. auth.js holds it in a client that stores
// nothing until the visitor accepts it. Only a Discord sign-in this tab started
// is used at once.

const el = () => ({
  style: {}, attrs: {}, hidden: true, textContent: '', value: '', listeners: {}, children: [],
  setAttribute(k, v) { this.attrs[k] = v; },
  removeAttribute(k) { delete this.attrs[k]; },
  hasAttribute(k) { return k in this.attrs; },
  addEventListener(type, cb) { this.listeners[type] = cb; },
  replaceChildren(...rows) { this.children = rows; },
  append(...rows) { this.children.push(...rows); },
  remove() { this.removed = true; },
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// supabase-client.js caches the page's client, so every test shares this one.
let stored;
let mainSessions;
let onAuth;
const main = {
  auth: {
    getSession: async () => ({ data: { session: stored } }),
    onAuthStateChange(cb) { onAuth = cb; },
    async setSession(session) { mainSessions.push(session.access_token); stored = { ...session, user: { id: 'link-user' } }; return { data: {}, error: null }; },
  },
  rpc() { const r = Promise.resolve({ data: false, error: null }); r.abortSignal = () => r; return r; },
  from() { throw new Error('no tables in this test'); },
};

async function land(t, name, { hash = 'access_token=abc&refresh_token=def', search = '', session = null, nonce, identities = [{ provider: 'email' }], heldError = null, updateError = null } = {}) {
  t.mock.method(console, 'error', () => {}); // the cloud sync after sign-in has no tables here
  stored = session;
  mainSessions = [];
  const els = {};
  const emailLine = el();
  const calls = [];
  const url = `http://localhost/gallery.html${search}#${hash}`;
  const held = {
    auth: {
      async setSession(s) { calls.push('hold'); this.session = { ...s, user: { id: 'link-user', email: 'kay@example.invalid' } }; return heldError ? { data: {}, error: heldError } : { data: { user: this.session.user }, error: null }; },
      async getSession() { return { data: { session: this.session } }; },
      async updateUser({ password }) { calls.push(`password ${password}`); return { error: updateError }; },
      async getUserIdentities() { return { data: { identities }, error: null }; },
      async unlinkIdentity(identity) { calls.push(`unlink ${identity.provider}`); return { error: null }; },
    },
  };
  const storage = new Map(nonce ? [['prism_sign_in', nonce]] : []);
  globalThis.sessionStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.document = {
    getElementById: (id) => (id === 'toast-container' ? null : els[id] ??= el()),
    querySelectorAll: (sel) => (sel === '.landing-email' ? [emailLine] : []),
    createElement: el,
  };
  const options = [];
  globalThis.window = {
    supabase: { createClient: (u, k, opts) => { options.push(opts.auth); return opts.auth.persistSession === false ? held : main; } },
    location: Object.assign(new URL(url), { reload() {} }),
    history: { replaceState: (s, title, to) => { globalThis.window.url = String(to); } },
    addEventListener() {}, matchMedia: () => ({ matches: false }),
  };
  const { startAuth } = await import(`../js/modules/auth.js?${name}`);
  await startAuth();
  await startAuth(); // layout.js and the page both call it
  await settle();
  const shown = (view) => els[`auth-${view}-view`]?.style.display === '';
  return { els, calls, emailLine, options, shown, dialog: els['auth-dialog'],
    submit: async (password) => {
      els['recovery-password'] = { value: password };
      els['recovery-password-confirm'] = { value: password };
      await els['recovery-form'].listeners.submit({ preventDefault() {} });
      await settle();
    },
    click: async (id) => { await els[id].listeners.click({ currentTarget: els[id], preventDefault() {} }); await settle(); } };
}

test('a stranger\'s link asks first, naming the account, and nothing is stored before the answer', async t => {
  const page = await land(t, 'stranger', { hash: 'access_token=abc&refresh_token=def&type=magiclink' });
  assert.equal(page.dialog.attrs.open, '');
  assert.ok(page.shown('landing'));
  assert.equal(page.emailLine.textContent, 'kay@example.invalid');
  assert.deepEqual(mainSessions, []);
  assert.deepEqual(page.calls, ['hold'], 'one held client, though startAuth ran twice');
  assert.ok(page.options.every((o) => o.detectSessionInUrl === false), 'no client may read the URL itself');

  await page.click('btn-landing-accept');
  assert.deepEqual(mainSessions, ['abc']);
  assert.equal(window.url, 'http://localhost/gallery.html');
  assert.equal(page.dialog.attrs.open, undefined);
});

test('closing the dialog drops the session for good', async t => {
  const page = await land(t, 'closed');
  page.dialog.listeners['wa-hide']({ target: page.dialog });
  assert.equal(window.url, 'http://localhost/gallery.html');
  page.dialog.listeners['wa-after-hide']();
  assert.ok(page.shown('login'), 'the next login click must not show the link again');
  assert.deepEqual(mainSessions, []);
});

for (const [type, intro] of [['signup', /confirmed/i], ['invite', /invited/i], ['recovery', /reset/i]]) {
  test(`a ${type} link signs in only after a new password is saved`, async t => {
    const page = await land(t, type, { hash: `access_token=abc&refresh_token=def&type=${type}`, search: '?artist=1' });
    assert.ok(page.shown('recovery'));
    assert.match(page.els['recovery-intro'].textContent, intro);
    assert.equal(page.els['recovery-username'].value, 'kay@example.invalid', 'a password manager saves it for this account');
    assert.deepEqual(mainSessions, []);
    await page.submit('new-password');
    assert.deepEqual(page.calls, ['hold', 'password new-password']);
    assert.deepEqual(mainSessions, ['abc']);
    assert.equal(window.url, 'http://localhost/gallery.html?artist=1');
  });
}

test('a password Supabase refuses signs nobody in and shows why', async t => {
  const updateError = Object.assign(new Error('should be different'), { code: 'same_password' });
  const reset = await land(t, 'same-reset', { hash: 'access_token=abc&refresh_token=def&type=recovery', updateError });
  await reset.submit('first-password');
  assert.deepEqual(mainSessions, []);
  assert.equal(reset.els['recovery-error'].hidden, false);
});

test('a new password is followed by a look at the other sign-ins on the account', async t => {
  const page = await land(t, 'identities', { hash: 'access_token=abc&refresh_token=def&type=recovery',
    identities: [{ provider: 'email' }, { provider: 'discord', identity_data: { full_name: 'intruder' } }] });
  await page.submit('new-password');
  assert.deepEqual(mainSessions, [], 'not signed in until the list is answered');
  const [row] = page.els['recovery-identity-list'].children;
  assert.equal(row.children[0].textContent, 'Discord: intruder');
  await row.children[1].listeners.click();
  assert.ok(row.removed);
  await page.click('btn-recovery-continue');
  assert.deepEqual(page.calls.slice(-1), ['unlink discord']);
  assert.deepEqual(mainSessions, ['abc']);
});

test('a Discord sign-in this tab started is used at once; a wrong or missing marker asks', async t => {
  const mine = await land(t, 'mine', { search: '?view=uploads&signin=n1', nonce: 'n1' });
  assert.deepEqual(mainSessions, ['abc']);
  assert.equal(mine.dialog?.attrs.open, undefined);
  assert.equal(window.url, 'http://localhost/gallery.html?view=uploads');
  assert.equal(sessionStorage.getItem('prism_sign_in'), null, 'the marker works once');

  for (const [name, options] of [['wrong', { search: '?signin=n2', nonce: 'n1' }], ['missing', { nonce: 'n1' }], ['unknown', { search: '?signin=n1' }]]) {
    const page = await land(t, name, options);
    assert.deepEqual(mainSessions, [], name);
    assert.ok(page.shown('landing'), name);
  }
});

test('a dead link shows a message and leaves a signed-in account alone', async t => {
  const page = await land(t, 'dead', { hash: 'access_token=old&refresh_token=def&type=invite', heldError: new Error('expired') });
  assert.deepEqual(mainSessions, []);
  assert.match(page.els['login-error'].textContent, /expired/);
  assert.equal(window.url, 'http://localhost/gallery.html');
});

test('a login service that cannot be reached keeps the link for a reload', async t => {
  const page = await land(t, 'offline', { heldError: Object.assign(new Error('fetch'), { name: 'AuthRetryableFetchError' }) });
  assert.match(page.els['login-error'].textContent, /Reload/);
  assert.equal(window.url, undefined);
});

test('a link for the account already signed in, such as an email change, asks nothing', async t => {
  const session = { access_token: 'current', user: { id: 'link-user' } };
  const page = await land(t, 'same-account', { hash: 'access_token=abc&refresh_token=def&type=email_change', session });
  assert.deepEqual(mainSessions, ['abc']);
  assert.ok(!page.shown('landing'));
  assert.equal(typeof onAuth, 'function');
});
