import test from 'node:test';
import assert from 'node:assert/strict';

// layout.js reads matchMedia at import
globalThis.window ??= { matchMedia: () => ({ addEventListener() {} }), addEventListener() {}, location: { hash: '' } };
globalThis.document ??= { addEventListener() {}, getElementById: () => null, querySelector: () => null };
const { initLayout, navHtml, navFocusTarget, updateNavForMembership } = await import('../js/layout.js');

const hrefs = (html) => [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href);
const FREE = ['build', 'surplus', 'calendar', 'gallery', 'guide', 'tools'].map((p) => `${p}.html`);
const EXTRAS = ['swap-planner.html', 'compare-prisms.html', 'mpc-stripes.html', 'land-planner.html'];

for (const [who, member, pages] of [['anyone else', false, FREE], ['a Member', true, [...FREE, ...EXTRAS]]]) {
  test(`the nav for ${who} links each page once on desktop and once on phones, and no others`, () => {
    const { header, tabs, more } = navHtml('', member);
    assert.deepEqual(hrefs(header).sort(), [...pages].sort());
    assert.deepEqual(hrefs(tabs + more).sort(), [...pages].sort());
  });
}

test('the current page is marked, and so is the menu or More button that holds it', () => {
  const gallery = navHtml('gallery', false);
  assert.match(gallery.header, /href="gallery\.html" aria-current="page"/);
  assert.match(gallery.header, /class="has-current">Explore<span class="visually-hidden">, current section/);
  assert.match(gallery.tabs, /id="btn-nav-more"[^>]*aria-current="true"/);
  assert.match(gallery.more, /href="gallery\.html" class="nav-link" aria-current="page"/);

  const surplus = navHtml('surplus', true); // in Tools on desktop, its own tab on phones
  assert.match(surplus.header, /class="has-current">Tools/);
  assert.match(surplus.tabs, /href="surplus\.html" class="tab-bar-item" aria-current="page"/);
  assert.doesNotMatch(surplus.tabs, /aria-current="true"/);
  assert.doesNotMatch(Object.values(navHtml('profile', true)).join(''), /aria-current|has-current/);
});

test('the nav remembers only answers the server gave, and asks again after a save', async () => {
  const saved = new Map([['sb-clqxysoimlsjfmnjbxsa-auth-token', '{}']]);
  globalThis.localStorage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: (key) => saved.delete(key),
  };
  let answer, authChanged;
  let claim = Promise.resolve({ data: null, error: null });
  const session = { user: { id: 'u1', email: 'u1@example.com' } };
  const rows = new Proxy(() => {}, { get: (_, key) => (key === 'then' ? (done) => done({ data: null, error: { message: 'down' } }) : () => rows) });
  window.supabase = { createClient: () => ({
    auth: { getSession: async () => ({ data: { session } }), onAuthStateChange: (listener) => { authChanged = listener; return { data: { subscription: {} } }; } },
    from: () => rows,
    rpc: (name) => (name === 'is_entitled' ? Promise.resolve(answer) : { abortSignal: () => claim }),
  }) };
  const { ensureAuthReady, getCurrentUser } = await import('../js/modules/auth.js');
  const { clearEntitlementCache } = await import('../js/modules/billing.js');
  await ensureAuthReady();
  assert.equal(getCurrentUser()?.id, 'u1');

  const FAILED = { data: null, error: { message: 'down' } };
  const steps = [[FAILED, false], [{ data: true, error: null }, true], [FAILED, true], [{ data: false, error: null }, false], [FAILED, false]];
  for (const [next, remembered] of steps) {
    answer = next;
    clearEntitlementCache();
    await updateNavForMembership('');
    assert.equal(saved.has('prism_nav_member'), remembered, `after ${JSON.stringify(next)}`);
  }

  // This check fails, and another check's real "no" lands before the nav reads the result
  const { isEntitled } = await import('../js/modules/billing.js');
  clearEntitlementCache();
  let fail;
  answer = new Promise((done) => { fail = done; });
  const nav = updateNavForMembership('');
  let deny;
  answer = new Promise((done) => { deny = done; });
  const other = isEntitled();
  fail(FAILED);
  deny({ data: false, error: null });
  await Promise.all([nav, other]);
  assert.equal(saved.has('prism_nav_member'), false, 'a guess is not remembered as the other answer');

  // A redeemed code clears the cached answer and syncs, and the sync saves (profile.js)
  const listeners = {};
  window.addEventListener = (type, listener) => { listeners[type] = listener; };
  const el = new Proxy(() => el, { get: (_, key) => (key === Symbol.iterator ? [][Symbol.iterator].bind([]) : el), set: () => true });
  Object.assign(document, { head: el, body: el, documentElement: el, createElement: () => el, querySelectorAll: () => [] });
  initLayout({ activePage: 'profile' });
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(saved.has('prism_nav_member'), false);
  answer = { data: true, error: null };
  clearEntitlementCache();
  listeners['prism:saved']();
  await new Promise((done) => setTimeout(done, 350));
  assert.equal(saved.has('prism_nav_member'), true, 'a save checks Membership again');

  // While a sign-in waits on its claim there is a session but no user yet
  claim = new Promise(() => {});
  authChanged('SIGNED_IN', { user: { id: 'u2' } });
  assert.equal(getCurrentUser(), null);
  listeners['prism:saved']();
  await new Promise((done) => setTimeout(done, 350));
  assert.equal(saved.has('prism_nav_member'), true, 'a save during sign-in is not a sign-out');
});

test('focus follows its link through a redraw, to the menu or button that now holds it', () => {
  const link = (href, menu) => ({ href, getAttribute: () => href, closest: () => (menu ? { querySelector: () => menu } : null) });
  const trigger = (textContent) => { const t = { textContent, getAttribute: () => null }; t.closest = () => ({ querySelector: () => t }); return t; };
  const area = ({ links = [], triggers = [], more = null }) => ({
    querySelector: (selector) => (selector === '#btn-nav-more' ? more : selector === 'a' ? links[0] : links.find(({ href }) => selector === `[href="${href}"]`)) ?? null,
    querySelectorAll: () => triggers,
  });
  const tools = trigger('Tools'), explore = trigger('Explore'), more = { id: 'btn-nav-more' };
  const build = link('build.html'), surplusItem = link('surplus.html', tools);
  const header = area({ links: [build, surplusItem], triggers: [tools, explore] });
  const bar = area({ links: [build], more });

  assert.equal(navFocusTarget(header, link('build.html')), build);
  assert.equal(navFocusTarget(header, link('surplus.html')), tools, 'moved into a menu');
  assert.equal(navFocusTarget(header, trigger('Explore')), explore);
  assert.equal(navFocusTarget(header, link('gone.html')), build, 'gone: the first link');
  assert.equal(navFocusTarget(bar, link('guide.html')), more, 'moved off the tab bar');
});
