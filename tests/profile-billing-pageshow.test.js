import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../js/profile.js', import.meta.url), 'utf8');

test('Manage billing is reset to idle when a persisted page is restored', () => {
  assert.match(src, /addEventListener\('pageshow', \(e\) => \{\s*if \(e\.persisted\) elements\.btnManageBilling\.loading = false;\s*\}\);/);
});
