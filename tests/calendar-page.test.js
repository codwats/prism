import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const html = read('calendar.html');

// ---------- js/calendar.js, started on a stand-in page ----------

// Anything asked of it that the test did not set is another callable stand-in.
function element(own = {}) {
  const el = new Proxy(() => el, {
    get: (_, key) => (key in own ? own[key] : key === 'then' ? undefined : key === Symbol.iterator ? [][Symbol.iterator].bind([]) : el),
    set: (_, key, value) => { own[key] = value; return true; },
  });
  return el;
}
const blank = element();
// escapeHtml reads back the innerHTML of an element it gave a textContent.
const created = () => element({
  textContent: '', set innerHTML(_) {},
  get innerHTML() { return String(this.textContent).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]); },
});
// Every id in the real markup, so a renamed id fails here; the nav's three are drawn by layout.js.
const els = {};
for (const id of [...[...html.matchAll(/\bid="(cal-[^"]+)"/g)].map(([, id]) => id), 'header-nav', 'tab-bar', 'nav-more', 'btn-nav-more']) {
  const attrs = {};
  els[id] = element({ innerHTML: '', offsetTop: 0, scrollTop: 0, querySelector: () => null, textContent: '', getAttribute: name => attrs[name] ?? null, setAttribute: (name, value) => { attrs[name] = value; } });
}

// Opened on 2026-11-24. Made-up sets: Alpha's Spotlight has ended, Beta's has no next set to end it.
const set = (code, released, extra) => ({ code, name: `${code} set`, premier: true, released, color: '#123456', symbol: null, url: 'https://example.com', ...extra });
const DATA = {
  sets: [set('alpha', '2026-10-02'), set('beta', '2026-11-13', { color: null }), set('extra', '2026-12-04', { premier: false })],
  events: [
    { id: 'beta-prerelease', kind: 'prerelease', title: 'Beta Prerelease', start: '2026-11-24', end: '2026-11-26', set: 'beta', url: 'https://example.com/beta' },
    { id: 'extra-release', kind: 'supplemental', title: 'Extra Cards', start: '2026-12-04', set: 'extra', url: 'https://example.com/extra' },
  ],
};
const requests = [];
const clickListeners = [];
globalThis.fetch = async url => { requests.push(String(url)); return Response.json(DATA); };
globalThis.localStorage = globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.requestAnimationFrame = cb => setImmediate(cb);
globalThis.location = { search: '?today=2026-11-24', hash: '', pathname: '/calendar.html' };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.window = { matchMedia, location, addEventListener() {}, dispatchEvent() {} };
globalThis.document = {
  head: element({ querySelector: () => null }), body: blank, documentElement: blank, activeElement: null,
  getElementById: id => els[id] ?? null, createElement: created,
  querySelector: () => blank, querySelectorAll: () => [],
  addEventListener: (type, cb) => { if (type === 'click') clickListeners.push(cb); },
};
await import('../js/calendar.js');
// Drawn, then wired up a frame later; naming the month is the last step.
for (let i = 0; i < 200 && !els['cal-month'].textContent; i++) await new Promise(resolve => setTimeout(resolve, 5));

/** The attributes of each <button> in `markup`, by data attribute name. */
const buttons = (markup, data) => [...markup.matchAll(/<button\b([^>]*)>/g)].map(([, attrs]) => attrs).filter(attrs => attrs.includes(`${data}="`));
const attr = (attrs, name) => attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1];
/** Click a drawn button, given its attributes. */
const press = (attrs, data) => clickListeners.forEach(listener => listener({
  preventDefault() {},
  target: { closest: sel => (sel === `[${data}]` ? { id: attr(attrs, 'id'), dataset: { [data.replace('data-', '')]: attr(attrs, data) } } : null) },
}));

test('the calendar is a free, indexable page with share tags and a canonical link', () => {
  assert.ok(html.includes('<link rel="canonical" href="https://prismmtg.com/calendar.html" />'));
  assert.ok(html.includes('<meta property="og:url" content="https://prismmtg.com/calendar.html" />'));
  assert.ok(/twitter:card/.test(html) && /og:image" content="https:\/\/prismmtg\.com\/assets\/og-card\.png"/.test(html));
  assert.ok(!/noindex|initExtraGate|data-extra-tool/.test(html));
});

test('the calendar is in the sitemap', () => {
  assert.ok(read('sitemap.xml').includes('<loc>https://prismmtg.com/calendar.html</loc>'));
});

test('the page marks Calendar as the current page in the nav', () => {
  assert.match(els['header-nav'].innerHTML, /href="calendar\.html" aria-current="page"/);
});

test('the page makes no runtime API calls: its data is the static file', () => {
  assert.deepEqual(requests, ['assets/calendar.json']);
});

test('events are keyboard buttons that open one shared popover; days open the day panel', () => {
  // A <button> takes Enter/Space; wa-popover closes on Escape and returns focus to its anchor
  assert.match(html, /<wa-popover [^>]*id="cal-pop"/);
  const chips = buttons(els['cal-grid'].innerHTML, 'data-ev');
  assert.deepEqual([...new Set(chips.map(a => attr(a, 'data-ev')))], ['beta-prerelease', 'extra-release']);
  for (const chip of chips) {
    press(chip, 'data-ev');
    const { title } = DATA.events.find(e => e.id === attr(chip, 'data-ev'));
    assert.equal(els['cal-pop'].getAttribute('for'), attr(chip, 'id'));
    assert.ok(els['cal-pop'].innerHTML.includes(title), title);
  }

  assert.match(els['cal-panel'].innerHTML, /Tuesday, November 24/, 'opens on today');
  press(buttons(els['cal-grid'].innerHTML, 'data-day').find(a => attr(a, 'data-day') === '2026-12-04'), 'data-day');
  assert.match(els['cal-panel'].innerHTML, /Friday, December 4/);
  assert.match(els['cal-panel'].innerHTML, /Extra Cards/);
});

test('an event that is not a set release shows the Font Awesome icon of its kind', () => {
  const chip = id => els['cal-grid'].innerHTML.split('<button').find(part => part.includes(`data-ev="${id}"`));
  assert.match(chip('beta-prerelease'), /<wa-icon name="ticket"/);
  assert.match(chip('extra-release'), /<wa-icon name="layer-group"/);
});

test('the agenda lists each event as a button that opens the popover', () => {
  const rows = buttons(els['cal-agenda'].innerHTML, 'data-ev');
  assert.deepEqual(rows.map(a => attr(a, 'data-ev')), ['beta-prerelease', 'extra-release']);
  press(rows[0], 'data-ev');
  assert.equal(els['cal-pop'].getAttribute('for'), attr(rows[0], 'id'));
  assert.match(els['cal-pop'].innerHTML, /Beta Prerelease/);
});

test('a set with no color breaks --set-color inheritance, so it never takes the hero color', () => {
  // `initial` makes the custom property invalid, so var(--set-color, neutral) falls back
  const chapter = name => els['cal-grid'].innerHTML.split('class="cal-chap').find(part => part.includes(`<h3>${name}</h3>`));
  assert.match(chapter('beta set'), /^[^>]*--set-color:\s*initial;/);
  assert.match(chapter('alpha set'), /^[^>]*--set-color:\s*#123456;/);
});

test('an open Spotlight says the next Premier set is not announced, never TBA', () => {
  const drawn = Object.values(els).map(el => el.innerHTML).join('');
  assert.match(els['cal-grid'].innerHTML, /Next Premier set not announced/);
  assert.ok(!/TBA/.test(drawn));
});

// ---------- design rules in css/custom.css ----------

/** Declarations of every rule whose selector list matches `wanted`, in a stylesheet or a part of one. */
const declarations = (css, wanted) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter(([, selectors]) => selectors.split(',').some(s => wanted(s.trim())))
  .flatMap(([, , body]) => body.split(';').map(d => d.trim().replace(/\s*:\s*/, ': '))).filter(Boolean);
const css = read('css/custom.css');
/** What the calendar's rules set below 768px: the contents of each such media query. */
const phone = css.split(/@media \(max-width: 767px\) \{/).slice(1).map(part => part.split(/^\}/m)[0]).join('\n');

test('event chips are never colored bars: no rule for them takes the set color', () => {
  const chip = declarations(css, s => /^\.cal-ev\b/.test(s));
  assert.ok(chip.length > 0);
  assert.deepEqual(chip.filter(d => /--c\b|--set-color/.test(d)), []);
});

test('below 768px the agenda replaces the weeks and the day panel, with 44px rows', () => {
  for (const [selector, declaration] of [['.cal-scroller', 'display: none'], ['.cal-panel', 'display: none'], ['.cal-agenda', 'display: block'], ['.cal-arow', 'min-height: 44px']]) {
    assert.ok(declarations(phone, s => s === selector).includes(declaration), `${selector} { ${declaration} }`);
  }
});

test('the strip Today marker is neutral and not solid, so it never reads as a stripe', () => {
  const marker = declarations(css, s => s === '.cal-strip .today');
  assert.ok(marker.some(d => /^border-left: .*(dashed|dotted).*neutral/.test(d)), marker.join('; '));
  assert.deepEqual(marker.filter(d => /background|brand/.test(d)), []);
});

test('mobile agenda headers keep the dark-mode tint: below 768px only an untinted header sets a background', () => {
  const background = wanted => declarations(phone, wanted).filter(d => d.startsWith('background'));
  assert.deepEqual(background(s => s.startsWith('.cal-ahead') && s !== '.cal-ahead:not(.cal-tint)'), []);
  assert.equal(background(s => s === '.cal-ahead:not(.cal-tint)').length, 1);
});
