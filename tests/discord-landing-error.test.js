import test from 'node:test';
import assert from 'node:assert/strict';

// A Discord sign-in or Connect Discord that fails or is cancelled lands with
// error params in the query and the hash (#556). The Supabase SDK reads those
// when it starts and signs the user out, so auth.js takes them off the URL at
// import, before any SDK exists, and shows the message itself.
test('a failed Discord sign-in is taken off the URL and shown in the login dialog', async () => {
  const query = 'error=access_denied&error_code=access_denied&error_description=Call+this+number+to+unlock+your+account';
  const replaced = [];
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = {
    location: {
      href: `http://localhost/build.html?${query}#${query}`,
      hash: `#${query}`, search: `?${query}`, pathname: '/build.html', origin: 'http://localhost',
    },
    history: { replaceState: (state, title, url) => replaced.push(String(url)) },
    addEventListener() {}, matchMedia: () => ({ matches: false }),
  };
  const el = () => ({
    hidden: true, textContent: '', style: {}, attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; },
    hasAttribute(name) { return name in this.attrs; },
    addEventListener() {},
  });
  const els = {};
  const head = { querySelector: () => null, appendChild: c => c };
  globalThis.document = {
    head,
    getElementById: id => (els[id] ??= el()),
    querySelectorAll: () => [],
    createElement: () => ({ addEventListener() {} }),
  };

  const { startAuth } = await import('../js/modules/auth.js');
  assert.deepEqual(replaced, ['http://localhost/build.html'], 'the error must leave the URL before the SDK reads it');

  await startAuth();
  assert.ok('open' in els['auth-dialog'].attrs, 'a signed-out visitor sees the login dialog');
  assert.equal(els['login-error'].textContent, 'The sign-in was cancelled.');
  assert.equal(els['login-error'].hidden, false, 'and reads our words, never the link\'s');
});
