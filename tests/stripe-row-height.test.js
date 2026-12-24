import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the stripes button grows with its stripes, so they stay in their own row (#602)', () => {
  const css = readFileSync(new URL('../css/custom.css', import.meta.url), 'utf8');
  const rule = css.match(/^\.stripe-cell-toggle \{[^}]*\}/m)[0];
  assert.match(rule, /^\s*height: auto;/m);
  assert.match(rule, /min-height: var\(--wa-form-control-height\);/);
});
