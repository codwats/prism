import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { lightStrength } from '../js/hero-light.js';

const root = new URL('../', import.meta.url);

test('the light is full at the logo and fades to its resting strength far away', () => {
  assert.equal(lightStrength(0), 1);
  const steps = [0, 50, 150, 300, 600].map(lightStrength);
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] < steps[i - 1], `weaker at step ${i}`);
  const rest = lightStrength(Infinity);
  assert.ok(rest > 0 && rest < 0.5, 'rests faint, not off');
  assert.ok(lightStrength(300) - rest < 0.15 * (1 - rest), 'most of the change is within 300px');
});

// DESIGN.md allows this effect on the home page hero and nowhere else.
test('only the home page uses the hero light', () => {
  const pages = readdirSync(root).filter(f => f.endsWith('.html') && readFileSync(new URL(f, root), 'utf8').includes('hero-light'));
  assert.deepEqual(pages, ['index.html']);
});
