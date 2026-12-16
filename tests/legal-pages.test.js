import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const pages = readdirSync('.').filter((f) => f.endsWith('.html'));

test('no page loads a cookie-setting tracker, and the Umami tag excludes URL hashes', () => {
  for (const page of pages) {
    const html = readFileSync(page, 'utf8');
    assert.doesNotMatch(html, /googletagmanager|google-analytics/, page);
    for (const [tag] of html.matchAll(/<script[^>]*umami[^>]*>/g)) assert.match(tag, /data-exclude-hash="true"/, page);
  }
});

// A template value must never ship on a public page.
test('no placeholders left to publish', () => {
  for (const page of pages) {
    assert.doesNotMatch(readFileSync(page, 'utf8'), /\[OPERATOR NAME\]|\[MAILING ADDRESS\]|UMAMI_WEBSITE_ID/, page);
  }
});

test('analytics gets counts and labels, never names, card names, URLs or error text', async () => {
  const sent = [];
  globalThis.window = { umami: { track: (event, data) => sent.push(data) } };
  const { trackEvent } = await import('../js/modules/supabase-client.js');
  trackEvent('deck_added', { level: 'info', name: 'n', commander: 'c', url: 'u', error: 'e', message: 'm', source: 's', email: 'a', cardCount: 99 });
  assert.deepEqual(sent, [{ level: 'info', cardCount: 99 }]);
  delete globalThis.window;
});
