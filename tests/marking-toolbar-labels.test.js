// #477: Start marking leads the first toolbar row, and the stat and column
// labels are sentence case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../build.html', import.meta.url), 'utf8');

test('Start marking leads the first toolbar row, above the view switch', () => {
	const scry = html.indexOf('id="btn-scry"');
	const filter = html.indexOf('id="results-filter"');
	const actions = html.indexOf('id="marking-actions"');
	assert.ok(scry > 0 && scry < filter, 'Start marking comes before the view switch');
	assert.ok(actions < scry && actions < filter, 'the tools row comes first and holds Start marking');
});

test('stat and column labels are sentence case', () => {
	const area = html.slice(html.indexOf('id="results-stats"'), html.indexOf('id="results-tbody"'));
	const labels = [...area.matchAll(/<(?:th|span class="wa-caption-s(?: stat-note)?")>([^<]+)</g)].map(([, text]) => text.trim());
	labels.push(html.match(/id="overlap-matrix-container"[\s\S]*?<\/wa-icon>([^<]+)</)[1].trim());
	const progress = [...html.matchAll(/id="(?:stat|bar)-marked">[^<]*<\/span>([^<]+)</g)].map(([, text]) => text.trim());
	assert.deepEqual(progress, ['sleeves done', 'sleeves done'], 'progress, on desktop and in the phone bar');
	for (const known of ['Total cards', 'Card name', 'Deck overlap matrix']) assert.ok(labels.includes(known), known);
	// Only the first word takes a capital, apart from acronyms such as PRISM.
	assert.deepEqual(labels.filter((text) => /\s[A-Z][a-z]/.test(text)), []);
});
