import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { statText } from '../js/stats.js';

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('formats the six stats', () => {
  assert.deepEqual(statText({
    usd: 12345, copies: 900, perPrism: 412, decksPerPrism: 6.5, decks: 1200,
    topCard: { name: 'Sol Ring', copies: 300 }, solRings: 300,
  }), {
    usd: '$12,345', perPrism: '$412', decksPerPrism: '6.5', decks: '1,200', topCard: 'Sol Ring', solRings: '300',
  });
});

test('a missing or zero stat is never shown as a number', () => {
  const text = statText({ usd: 500, copies: 40, decks: 0 });
  assert.equal(text.usd, '$500');
  for (const key of ['perPrism', 'decksPerPrism', 'decks', 'topCard', 'solRings']) assert.equal(text[key], null, key);
});

test('the page has a slot for every stat, share tags, a sitemap entry and a home page link', () => {
  const html = read('stats.html');
  for (const key of Object.keys(statText({}))) assert.ok(html.includes(`data-stat="${key}"`), key);
  assert.ok(html.includes('<link rel="canonical" href="https://prismmtg.com/stats.html" />'));
  assert.ok(html.includes('<meta property="og:url" content="https://prismmtg.com/stats.html" />'));
  assert.ok(read('sitemap.xml').includes('<loc>https://prismmtg.com/stats.html</loc>'));
  assert.ok(read('index.html').includes('href="stats.html"'));
});
