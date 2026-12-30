// The redeem box on profile.html (#574): lifetime and 1-year codes, and /redeem.
// Also the page's restore from the back/forward cache, which needs the same stand-in page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Every id in the real markup gets a stand-in element, so a renamed id fails here.
const html = readFileSync(new URL('../profile.html', import.meta.url), 'utf8');
let els;
const element = (hidden = false) => ({
  hidden, style: {}, value: '', textContent: '', attrs: {}, listeners: {}, scrolled: 0,
  setAttribute(k, v) { this.attrs[k] = v; },
  removeAttribute(k) { delete this.attrs[k]; },
  addEventListener(type, cb) { this.listeners[type] = cb; },
  querySelectorAll: () => [], scrollIntoView() { this.scrolled++; }, focus() {},
});
const freshPage = () => {
  els = new Map();
  for (const [tag, id] of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) els.set(id, element(/\shidden[\s>]/.test(tag)));
  els.delete('membership-drawer'); // membership.js has its own tests
};
const $ = id => els.get(id);

const store = new Map();
globalThis.localStorage = globalThis.sessionStorage = {
  getItem: key => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: key => store.delete(key),
};
globalThis.document = {
  readyState: 'complete', getElementById: id => els?.get(id) ?? null,
  querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
};
globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
globalThis.fetch = async () => Response.json([]);
globalThis.history = { replaceState() {} };

// The account and database the page talks to. `rpcs` maps a redeem RPC to its
// answer; one that is not there answers as PostgREST does before the SQL is applied.
let server;
let authCallback;
const client = {
  auth: {
    getSession: async () => ({ data: { session: null } }),
    onAuthStateChange(cb) { authCallback = cb; },
    getUser: async () => ({ data: { user: USER } }),
    getUserIdentities: async () => ({ data: { identities: [] } }),
  },
  rpc(name, args) {
    if (name.startsWith('redeem_')) server.redeems.push([name, args.p_code]);
    let result;
    if (name === 'claim_backer_membership') result = { data: false, error: null };
    else if (name === 'is_entitled') result = { data: server.entitled, error: null };
    else if (name in server.rpcs) {
      const answer = server.rpcs[name];
      result = { data: typeof answer === 'function' ? answer() : answer, error: null };
    } else result = { data: null, error: { code: 'PGRST202', message: `no function ${name}` } };
    const promise = Promise.resolve(result);
    promise.abortSignal = () => promise;
    return promise;
  },
  from(table) {
    const query = {
      maybeSingle: async () => ({ data: table === 'app_config' ? { value: true } : table === 'subscriptions' ? server.subscription : null }),
      then: (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject),
    };
    for (const m of ['select', 'eq', 'in', 'order', 'insert', 'limit', 'delete', 'upsert']) query[m] = () => query;
    return query;
  },
};
let windowListeners = {};
globalThis.window = {
  supabase: { createClient: () => client }, dispatchEvent() {}, addEventListener: (type, cb) => (windowListeners[type] ??= []).push(cb),
  matchMedia: () => ({ matches: false, addEventListener() {} }),
};

const { clearEntitlementCache } = await import('../js/modules/billing.js');

const settle = () => new Promise(resolve => setTimeout(resolve, 30));
let boots = 0;
/** Load profile.html, signed in as USER unless `user` is null. */
async function open({ search = '', user = USER, ...rest } = {}) {
  server = { entitled: false, subscription: null, rpcs: {}, redeems: [], ...rest };
  store.clear();
  windowListeners = {};
  freshPage();
  clearEntitlementCache();
  globalThis.location = window.location = { hash: '', search, pathname: '/profile.html', origin: 'https://prism.example', reload() {} };
  await import(`../js/profile.js?boot=${++boots}`);
  await new Promise(resolve => setTimeout(resolve, 130)); // init waits 100 ms for Web Awesome
  await settle();
  authCallback(user ? 'SIGNED_IN' : 'SIGNED_OUT', user && { user });
  await settle();
}
const USER = { id: 'u1', email: 'player@example.invalid' };
async function submit(code) {
  $('backer-code').value = code;
  await $('backer-code-form').listeners.submit({ preventDefault() {} });
  await settle();
}
async function confirmYear() {
  await $('btn-confirm-year-code').listeners.click();
  await settle();
}
const YEAR = 'PRISM-AAAA-BBBB-CCCC';
const LIFETIME = 'PRISM-AAAA-BBBB';
const IN_A_YEAR = '2027-12-21T12:00:00+00:00';

test('/redeem signed out asks for a sign-in, then shows the box', async () => {
  await open({ search: '?redeem=1', user: null });
  assert.equal($('profile-logged-out').style.display, '');
  assert.match($('profile-logged-out-text').textContent, /Sign in or create a free account to redeem your code/);
  authCallback('SIGNED_IN', { user: USER });
  await settle();
  assert.equal($('profile-logged-out').style.display, 'none');
  assert.equal($('backer-code-card').hidden, false);
  assert.equal($('backer-code-card').scrolled, 1);
});

test('a 1-year code is redeemed only after the page has said it lasts one year and does not renew', async () => {
  await open({ rpcs: { redeem_year_code: () => { server.entitled = true; server.rpcs.year_membership_ends_at = IN_A_YEAR; return 'claimed'; } } });
  assert.equal($('backer-code-card').hidden, false);
  await submit(YEAR);
  assert.ok('open' in $('year-code-dialog').attrs);
  assert.deepEqual(server.redeems, [], 'nothing is spent before the confirm');
  const dialog = html.slice(html.indexOf('id="year-code-dialog"'), html.indexOf('id="btn-confirm-year-code"'));
  assert.match(dialog, /one year/);
  assert.match(dialog, /does not renew/);

  await confirmYear();
  assert.ok(!('open' in $('year-code-dialog').attrs));
  assert.deepEqual(server.redeems, [['redeem_year_code', YEAR]]);
  assert.match($('backer-code-message').textContent, /one year/);
  assert.match($('subscription-caption').textContent, /Membership ends Dec 21, 2027\./);
  assert.equal($('backer-code-card').hidden, false, 'a lifetime code can still be entered during the year');
});

test('an account change while the 1-year question is open spends nothing', async () => {
  await open({ rpcs: { redeem_year_code: 'claimed' } });
  await submit(YEAR);
  authCallback('SIGNED_IN', { user: { id: 'u2', email: 'other@example.invalid' } });
  await settle();
  await confirmYear();
  assert.deepEqual(server.redeems, []);
  assert.ok(!('open' in $('year-code-dialog').attrs));
});

test('a 1-year code is not sent while the page does not know who is signed in', async () => {
  await open({ rpcs: { redeem_year_code: 'claimed' } });
  authCallback('SIGNED_IN', { user: { id: 'u3', email: 'third@example.invalid' } });
  $('backer-code').value = YEAR; // before the switch has settled
  $('backer-code-form').listeners.submit({ preventDefault() {} });
  $('btn-confirm-year-code').listeners.click();
  await settle();
  assert.deepEqual(server.redeems, []);
});

test('a lifetime code redeems with no 1-year question, also before the new SQL is applied', async () => {
  await open({ rpcs: { redeem_backer_code: () => { server.entitled = true; return 'claimed'; } } });
  await submit(LIFETIME);
  assert.ok(!('open' in $('year-code-dialog').attrs));
  assert.deepEqual(server.redeems, [['redeem_backer_code', LIFETIME]]);
  assert.match($('backer-code-message').textContent, /lifetime Membership is on this account/);
  assert.equal($('backer-code-card').hidden, true);
});

test('a 1-year code before the new SQL is applied says to try again, and claims nothing', async t => {
  t.mock.method(console, 'error', () => {});
  await open();
  await submit(YEAR);
  await confirmYear();
  assert.match($('backer-code-message').textContent, /Try again/);
});

test('each refusal has its own message, and says when the code was not used', async () => {
  const seen = new Set();
  for (const [status, expected] of [
    ['invalid', /does not match/],
    ['used', /already been redeemed/],
    ['yours', /this account/],
    ['cancelled', /cancelled/],
    ['already_founder', /Founder.*not used/],
    ['already_member', /not used/],
    ['already_running', /not used/],
    ['rate_limited', /Wait an hour/],
  ]) {
    await open({ rpcs: { redeem_year_code: status } });
    await submit(YEAR);
    await confirmYear();
    const text = $('backer-code-message').textContent;
    assert.match(text, expected, status);
    assert.ok(!seen.has(text), `${status} repeats another message`);
    seen.add(text);
  }
});

test('/redeem shows the box to a Founder, who otherwise has no use for it', async () => {
  await open({ entitled: true });
  assert.equal($('backer-code-card').hidden, true);
  await open({ entitled: true, search: '?redeem=1' });
  assert.equal($('backer-code-card').hidden, false);
  assert.equal($('backer-code-card').scrolled, 1);
});

test('the end date follows the source that lasts longest', async () => {
  const later = '2028-03-01T12:00:00+00:00';
  const caption = async (subscription, yearEnd) => {
    await open({ entitled: true, subscription, rpcs: { year_membership_ends_at: yearEnd } });
    return $('subscription-caption').textContent;
  };
  const past = '2026-01-05T12:00:00+00:00';
  // A lapsed member on a code: the old subscription row says nothing about the year.
  const lapsed = await caption({ status: 'canceled', current_period_end: past }, IN_A_YEAR);
  assert.match(lapsed, /Membership ends Dec 21, 2027/);
  assert.doesNotMatch(lapsed, /Renews|2026|cancel/);
  // A checkout paid after the code was redeemed: billing leads while it renews.
  assert.match(await caption({ status: 'active', current_period_end: later }, IN_A_YEAR), /Renews Mar 1, 2028.*cancel/);
  assert.match(await caption({ status: 'active', cancel_at_period_end: true, current_period_end: past }, IN_A_YEAR), /ends Dec 21, 2027/);
  assert.match(await caption({ status: 'active', cancel_at_period_end: true, current_period_end: later }, IN_A_YEAR), /ends Mar 1, 2028/);
  // A Founder: the server gives no end date.
  assert.equal(await caption(null, null), 'Thanks for supporting PRISM.');
});

test('a page restored by Back from Stripe or Discord drops the spinner its button left with', async () => {
  await open();
  const spinning = [$('btn-manage-billing'), $('btn-connect-discord')];
  const pageshow = persisted => windowListeners.pageshow.forEach(cb => cb({ persisted }));
  for (const button of spinning) button.loading = true;
  pageshow(false); // an ordinary load has nothing to reset
  assert.deepEqual(spinning.map(b => b.loading), [true, true]);
  pageshow(true);
  assert.deepEqual(spinning.map(b => b.loading), [false, false]);
});

test('/redeem goes to the redeem box, and a hash on it (a linked code) survives', () => {
  const toml = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
  const rule = toml.split('[[redirects]]').find(block => /from = "\/redeem"/.test(block));
  assert.match(rule, /to = "\/profile\.html\?redeem=1"/); // no fragment, so the browser keeps the visitor's
  assert.match(rule, /status = 302/);
});
