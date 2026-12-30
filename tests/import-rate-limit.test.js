import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchMoxfieldDeck } from '../js/modules/moxfield.js';
import { fetchArchidektDeck } from '../js/modules/archidekt.js';
import { fetchDeckCheckDeck } from '../js/modules/deckcheck.js';
import { importFromCommanderTemplate } from '../js/modules/commandertemplate.js';

const fetchers = { moxfield: fetchMoxfieldDeck, archidekt: fetchArchidektDeck, deckcheck: fetchDeckCheckDeck, commandertemplate: importFromCommanderTemplate };

const canRun = process.features.typescript;
const deckPage = readFileSync(new URL('./fixtures/commandertemplate-deck.html', import.meta.url), 'utf8');
const bodies = {
	moxfield: { publicId: 'abc' },
	archidekt: { deckId: '42' },
	deckcheck: { deckUrl: 'https://deckcheck.co/app/decklist/abc' },
	commandertemplate: { deckUrl: 'https://commandertemplate.com/decks/6491b290-a75f-4668-bf4d-2af564d15258' },
};

for (const [name, fn] of Object.entries(fetchers)) {
	test(`${name} 429 reads as busy, not not-found`, async () => {
		const real = globalThis.fetch;
		globalThis.fetch = async () => new Response('Too many requests', { status: 429 });
		try {
			await assert.rejects(() => fn('https://commandertemplate.com/decks/6491b290-a75f-4668-bf4d-2af564d15258'), { message: 'Import is busy, try again in a moment.' });
		} finally {
			globalThis.fetch = real;
		}
	});

	test(`${name} proxy limits each visitor to 30 imports a minute, and its answers carry no Cache-Control`, { skip: !canRun && 'Needs Node with native TypeScript support' }, async (t) => {
		const { default: handler, config } = await import(`../netlify/edge-functions/${name}-edge.ts`);
		assert.deepEqual(config.rateLimit, { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] });

		const previousDeno = globalThis.Deno;
		const realFetch = globalThis.fetch;
		t.after(() => { globalThis.Deno = previousDeno; globalThis.fetch = realFetch; });
		t.mock.method(console, 'error', () => {});
		globalThis.Deno = { env: { get: () => undefined } };
		for (const status of [200, 404]) {
			globalThis.fetch = async () => new Response(name === 'commandertemplate' ? deckPage : '{}', { status, headers: { 'Cache-Control': 'max-age=60' } });
			const res = await handler(new Request(`https://prism.example/api/${name}-edge`, { method: 'POST', body: JSON.stringify(bodies[name]) }));
			assert.equal(res.status, status);
			assert.equal(res.headers.get('cache-control'), null);
		}
	});
}
