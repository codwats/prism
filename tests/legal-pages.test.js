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

// Fails on purpose until the real values are in: these pages must not ship with placeholders.
test('no placeholders left to publish', () => {
  for (const page of pages) {
    assert.doesNotMatch(readFileSync(page, 'utf8'), /\[OPERATOR NAME\]|\[MAILING ADDRESS\]|UMAMI_WEBSITE_ID/, page);
  }
});
