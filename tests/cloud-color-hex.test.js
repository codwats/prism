/**
 * Colors in a cloud row reach inline style strings, so the cloud mapping clamps
 * them to strict hex (#572). Only the Supabase SDK is faked, as in
 * deck-card-sideboard-sync.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const T = '2026-10-01T00:00:00.000Z';

const cloudRow = {
	id: 'p1', name: 'P', created_at: T, updated_at: T, marked_cards: [], planned_swaps: [],
	split_groups: [{ id: 'g1', name: 'G', sideAPosition: 1, sideAColor: 'red;x:y', childDeckIds: ['d2', 'd4'], splitStyle: 'stripes' }],
	removed_cards: [{ cardName: 'Duress', deckId: 'd2', deckName: 'B', deckColor: 'url(javascript:1)', previousQuantity: 1, newQuantity: 0 },
		{ cardName: 'Opt', deckId: 'd3', deckName: 'C', previousQuantity: 1, newQuantity: 0 }, null, 7],
	decks: [
		{ id: 'd2', name: 'B', color: '"><img src=x>', bracket: 3, stripe_position: 26, split_group_id: 'g1', created_at: T, updated_at: T, deck_cards: [] },
		{ id: 'd4', name: 'D', color: '#0000ff', bracket: 3, stripe_position: 25, split_group_id: 'g1', created_at: T, updated_at: T, deck_cards: [] },
		{ id: 'd3', name: 'C', color: '#00ff00', bracket: 3, stripe_position: 3, created_at: T, updated_at: T, deck_cards: [] }
	]
};

function chain(result) {
	return {
		select: () => chain(result),
		eq: () => chain(result),
		in: () => chain(result),
		not: () => chain(result),
		order: () => chain(result),
		maybeSingle: () => chain({ data: null, error: null }),
		upsert: () => chain(result),
		delete: () => chain(result),
		insert: () => chain(result),
		then: (onOk, onErr) => Promise.resolve(result).then(onOk, onErr)
	};
}

const fakeClient = {
	from: (table) => {
		if (table === 'prisms') return chain({ data: [cloudRow], error: null });
		const c = chain({ data: [], error: null });
		return c;
	},
	rpc: (name) => {
		
		if (name === 'is_entitled') return Promise.resolve({ data: true, error: null });
		if (name === 'claim_backer_membership') {
			const result = Promise.resolve({ data: false, error: null });
			result.abortSignal = () => result;
			return result;
		}
		return Promise.resolve({ data: null, error: null });
	},
	auth: {
		getSession: async () => ({ data: { session: { user: { id: 'u1' } } } }),
		onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } })
	}
};

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear()
};
globalThis.window = {
	supabase: { createClient: () => fakeClient },
	location: { hash: '' },
	addEventListener: () => {},
	removeEventListener: () => {}
};
globalThis.document = { head: { querySelector: () => null } };

store.set('prism_data', JSON.stringify({
	version: 2, currentPrismId: 'p1',
	prisms: { p1: { id: 'p1', name: 'P', createdAt: T, updatedAt: T, splitGroups: [], markedCards: [], removedCards: [], plannedSwaps: [], decks: [] } },
	preferences: {},
	syncState: { deletedPrisms: {}, prismBaselines: {} }
}));

const { ensureAuthReady } = await import('../js/modules/auth.js');
const { clampHex } = await import('../js/core/utils.js');

test('a non-hex color in a cloud row becomes grey, valid colors stay', async () => {
	await ensureAuthReady();
	const p = JSON.parse(store.get('prism_data')).prisms.p1;
	assert.equal(p.decks.find((d) => d.id === 'd2').color, '#888888');
	assert.equal(p.decks.find((d) => d.id === 'd3').color, '#00ff00');
	assert.equal(p.splitGroups[0].sideAColor, '#888888');
	assert.equal(p.removedCards.find((r) => r.cardName === 'Duress').deckColor, '#888888');
	assert.ok(!('deckColor' in p.removedCards.find((r) => r.cardName === 'Opt')), 'a row without deckColor is kept as it is');
	assert.equal(p.removedCards.length, 2, 'malformed removal rows are skipped');
});

test('a non-string color becomes grey instead of passing or throwing', () => {
	assert.equal(clampHex(['#112233']), '#888888');
	assert.equal(clampHex({ toString: null }), '#888888');
	assert.equal(clampHex(undefined), '#888888');
});
