import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('the surplus list is a free, indexable page in the nav', () => {
	const html = read('surplus.html');
	assert.ok(html.includes('<link rel="canonical" href="https://prismmtg.com/surplus.html" />'));
	assert.ok(html.includes('<meta property="og:url" content="https://prismmtg.com/surplus.html" />'));
	assert.ok(read('sitemap.xml').includes('<loc>https://prismmtg.com/surplus.html</loc>'));
	assert.ok(read('js/layout.js').includes("{ href: 'surplus.html', label: 'Surplus list', page: 'surplus' }"));
	assert.ok(!html.includes('data-extra-'), 'no Extras gate');
});

test('every element the page script reaches for is on the page', () => {
	const html = read('surplus.html');
	const ids = [...read('js/surplus.js').matchAll(/'(surplus-[a-z-]+)'/g)].map(([, id]) => id);
	assert.ok(ids.length > 20);
	for (const id of ids) assert.ok(html.includes(`id="${id}"`), id);
});
