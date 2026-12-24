import test from 'node:test';
import assert from 'node:assert/strict';

// layout.js reads matchMedia at import
globalThis.window ??= { matchMedia: () => ({ addEventListener() {} }), addEventListener() {}, location: { hash: '' } };
globalThis.document ??= { addEventListener() {}, getElementById: () => null, querySelector: () => null };
const { navHtml } = await import('../js/layout.js');

const hrefs = (html) => [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href);
const FREE = ['build', 'surplus', 'calendar', 'gallery', 'guide', 'tools'].map((p) => `${p}.html`);
const EXTRAS = ['swap-planner.html', 'compare-prisms.html', 'mpc-stripes.html'];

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
