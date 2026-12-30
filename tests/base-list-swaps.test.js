// #644: a Swap of a card on a Base list changes the Base list, so every deck
// in the group. A Swap of a card a cartridge adds changes only that deck.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/two-devices.mjs';

const P = await import('../js/modules/processor.js');
const { fullCards, ownCards } = await import('../js/modules/base-list.js');
const { applySwap, canSleeveSwap, canSwap } = await import('../js/modules/swap.js');
const { applyDeck, queueByDeck, queueSwap } = await import('../js/modules/swap-queue.js');
const { isCardDone } = await import('../js/core/utils.js');

const NOW = '2027-01-02T12:00:00.000Z';
const card = (name, quantity = 1, extra = {}) => ({ name, quantity, isCommander: false, isBasicLand: false, ...extra });
const list = (cards) => cards.map((c) => `${c.quantity} ${c.name}${c.isSideboard ? ' SB' : ''}`).sort();
const find = (prism, name) => P.processCards(prism).find((c) => c.name === name);
const base = (prism) => prism.splitGroups[0].baseList.cards;
const own = (prism) => prism.decks.filter((d) => d.splitGroupId).map((d) => list(ownCards(d.cards, base(prism))));

// Base list: Ruka (commander), 4 Opt, Shock. `owns`: what each cartridge adds.
// `outside`: the cards of a deck outside the group.
function cartridges(owns, outside) {
	let prism = P.createPrism('T');
	prism.decks = [P.createDeck({
		name: 'Ruka', bracket: 3, color: '#FF0000', stripePosition: 1,
		cards: [card('Ruka', 1, { isCommander: true }), card('Opt', 4), card('Shock')],
	})];
	prism = P.splitIntoCartridges(prism, prism.decks[0].id, owns.length);
	prism.decks.forEach((d, i) => { d.cards = fullCards(base(prism), owns[i], d.cards); });
	if (outside) prism.decks.push(P.createDeck({ name: 'Outside', bracket: 3, color: '#00FF00', stripePosition: 9, cards: outside }));
	return prism;
}

test('a plain Swap on a base card changes the Base list and every deck in the group', () => {
	const prism = cartridges([[card('Bear')], [card('Cat')], []]);
	prism.markedCards = ['Shock'];
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: [prism.decks[1].id], now: NOW });

	assert.deepEqual(list(base(next)), ['1 Bolt', '1 Ruka', '4 Opt']);
	assert.deepEqual(own(next), [['1 Bear'], ['1 Cat'], []]);
	for (const d of next.decks) assert.ok(d.cards.some((c) => c.name === 'Bolt') && !d.cards.some((c) => c.name === 'Shock'), d.name);
	// One time on the group, its Base list and every deck: the merge reads them together.
	const [group] = next.splitGroups;
	assert.deepEqual([...new Set([group.updatedAt, group.baseList.updatedAt, ...next.decks.flatMap((d) => [d.updatedAt, d.cardsUpdatedAt])])], [NOW]);
	// One sleeve with the group's stripe goes, one comes.
	assert.deepEqual([summary.marksToAdd, summary.staleMarks, summary.copiesToBuy], [1, 1, 1]);
	assert.deepEqual(next.removedCards.map((r) => [r.cardName, r.deckId, !!r.parentStripe]), [['Shock', group.id, true]]);
	assert.deepEqual(list(base(prism)), ['1 Ruka', '1 Shock', '4 Opt'], 'input PRISM is untouched');
});

test('a Sleeve swap on a base card, from one cartridge, costs nothing and keeps the tick', () => {
	const prism = cartridges([[card('Bear')], []]);
	prism.markedCards = ['Shock'];
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: [prism.decks[0].id], sleeve: true, now: NOW });
	assert.deepEqual([summary.sleeveSwap, summary.marksToAdd, summary.staleMarks], [true, 0, 0]);
	assert.deepEqual(list(base(next)), ['1 Bolt', '1 Ruka', '4 Opt']);
	assert.deepEqual(own(next), [['1 Bear'], []]);
	assert.deepEqual(next.removedCards, []);
	assert.ok(isCardDone(find(next, 'Bolt'), new Set(next.markedCards)));
});

test('a Sleeve swap gives a card the PRISM already runs a Separate sleeve on the decks, not on the Base list', () => {
	const prism = cartridges([[], []], [card('Bolt')]);
	const { prism: next } = applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: prism.decks.slice(0, 2).map((d) => d.id), sleeve: true, now: NOW });
	const sleeves = next.decks.map((d) => d.cards.find((c) => c.name === 'Bolt').sleeve);
	assert.ok(sleeves[0] && sleeves[0] === sleeves[1] && !sleeves[2]);
	assert.ok(!('sleeve' in base(next).find((c) => c.name === 'Bolt')));
	assert.deepEqual(own(next), [[], []]);
});

test("a card in both lists: the cartridge's own copies leave first, then the Base list's", () => {
	const prism = cartridges([[card('Opt', 1), card('Shock', 1, { isSideboard: true })], []]);
	const deckIds = [prism.decks[0].id];
	const swap = (outgoing, copies) => applySwap(prism, { outgoing, incoming: 'Bolt', deckIds, copies, now: NOW });

	const one = swap('Opt', 1);
	assert.deepEqual(list(base(one.prism)), list(base(prism)));
	assert.deepEqual(own(one.prism), [['1 Bolt', '1 Shock SB'], []]);
	assert.deepEqual(one.prism.decks[1], prism.decks[1]);
	assert.deepEqual([one.summary.baseLists, one.summary.deckIds], [[], deckIds]);

	// Its own Sideboard copy goes before the Base list's main one.
	assert.deepEqual(own(swap('Shock', 1).prism), [['1 Bolt SB', '1 Opt'], []]);

	const three = swap('Opt', 3);
	assert.deepEqual(list(base(three.prism)), ['1 Ruka', '1 Shock', '2 Bolt', '2 Opt']);
	assert.deepEqual(own(three.prism), [['1 Bolt', '1 Shock SB'], []]);
	assert.deepEqual(three.summary.baseLists, [{ name: 'Ruka', decks: 2, doubled: [], short: [], over: [] }]);
});

test('a deck another tab took the card out of, or deleted, can no longer Swap it; the others still can', () => {
	const prism = cartridges([[card('Bear')], [card('Cat')]], [card('Shock')]);
	const [a, , outside] = prism.decks;
	const can = (...decks) => canSwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: decks.map((d) => d.id), copies: 1 });
	assert.deepEqual([can(a), can(outside), can(a, outside)], [true, true, true]);
	outside.cards = [card('Bolt')];
	assert.deepEqual([can(a), can(outside), can(a, outside)], [true, false, false]);
	prism.decks.pop();
	assert.deepEqual([can(a), can(outside)], [true, false]);
});

test("a Swap of a cartridge's own card changes only that deck", () => {
	const prism = cartridges([[card('Bear')], [card('Bear')]]);
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Bear', incoming: 'Bolt', deckIds: [prism.decks[0].id], now: NOW });
	assert.deepEqual(own(next), [['1 Bolt'], ['1 Bear']]);
	assert.deepEqual(next.splitGroups, prism.splitGroups);
	assert.deepEqual(next.decks[1], prism.decks[1]);
	assert.deepEqual(summary.baseLists, []);
});

test('a base card a deck outside the group also runs: that deck keeps its copy, so no Sleeve swap of the group alone', () => {
	const prism = cartridges([[], []], [card('Shock')]);
	const [a, b, outside] = prism.decks;
	const { prism: next } = applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: [a.id], now: NOW });
	assert.deepEqual(find(next, 'Shock').batches.map((x) => x.participantIds), [[outside.id]]);
	assert.deepEqual(find(next, 'Bolt').batches.map((x) => x.participantIds), [[a.id, b.id].sort()]);
	assert.throws(() => applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: [a.id], sleeve: true }), /No Sleeve swap/);
	// All three decks share the sleeve, so they can swap it together.
	const all = applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: [a.id, outside.id], sleeve: true, now: NOW });
	assert.ok(all.prism.decks.every((d) => list(d.cards).includes('1 Bolt')));
});

test('no Sleeve swap of a base card for one cartridge whose copy has its own sleeve', () => {
	const prism = cartridges([[], []]);
	prism.decks[0].cards.find((c) => c.name === 'Shock').sleeve = 's1';
	const batch = find(prism, 'Shock').batches.find((b) => b.participantIds.join() === prism.decks[0].id);
	assert.ok(batch);
	assert.equal(canSleeveSwap(prism, batch, { outgoing: 'Shock', incoming: 'Bolt' }), false);
});

test('a cartridge that already runs the incoming card has two after a base Swap, and one with the outgoing card as commander keeps it', () => {
	const prism = cartridges([[], [card('Bolt')], [card('Shock', 1, { isCommander: true })]]);
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: [prism.decks[0].id], now: NOW });
	assert.deepEqual(own(next), [[], ['1 Bolt'], ['1 Shock']]);
	assert.deepEqual(list(next.decks[1].cards), ['1 Ruka', '2 Bolt', '4 Opt']);
	assert.deepEqual(summary.baseLists, [{ name: 'Ruka', decks: 3, doubled: [prism.decks[1].name], short: [], over: [prism.decks[2].name] }]);
});

test("a base Swap for a card that is a cartridge's own commander leaves that deck one card short, not with two copies", () => {
	const prism = cartridges([[], [card('Bolt', 1, { isCommander: true })]]);
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Shock', incoming: 'Bolt', deckIds: [prism.decks[0].id], now: NOW });
	assert.deepEqual(next.decks.map((d) => list(d.cards)), [['1 Bolt', '1 Ruka', '4 Opt'], ['1 Bolt', '1 Ruka', '4 Opt']]);
	assert.deepEqual(summary.baseLists, [{ name: 'Ruka', decks: 2, doubled: [], short: [prism.decks[1].name], over: [] }]);
});

test('Swap Queue: a base card goes in as a Sleeve swap of the whole group', () => {
	let prism = cartridges([[card('Bear')], []]);
	prism = queueSwap(prism, { incoming: 'Bolt', deckId: prism.decks[0].id, outgoing: 'Shock' });
	const { prism: next, steps, pullList, summary } = applyDeck(prism, [{ id: prism.plannedSwaps[0].id, sleeve: true }], NOW);
	assert.deepEqual([steps[0].sleeve, steps[0].sleeveSwap, summary.marksToAdd], ['available', true, 0]);
	assert.deepEqual(steps[0].baseLists, [{ name: 'Ruka', decks: 2, doubled: [], short: [], over: [] }]);
	assert.deepEqual(list(base(next)), ['1 Bolt', '1 Ruka', '4 Opt']);
	assert.deepEqual(pullList, ['Shock']);
});

test('Swap Queue: two cartridges cutting the same base card change the Base list once', () => {
	let prism = cartridges([[], []]);
	const [a, b] = prism.decks;
	prism = queueSwap(prism, { incoming: 'Bolt', deckId: a.id, outgoing: 'Shock' });
	prism = queueSwap(prism, { incoming: 'Bolt', deckId: b.id, outgoing: 'Shock' });
	prism = queueSwap(prism, { incoming: 'Cat', deckId: b.id, outgoing: 'Shock' });
	const { prism: next, pullList } = applyDeck(prism, [{ id: prism.plannedSwaps[0].id }], NOW);
	assert.deepEqual(pullList, ['Shock']);

	// The second cartridge's cut is gone with the Base list's copy: both are ideas again.
	const { prism: after, groups } = queueByDeck(next, NOW);
	assert.deepEqual(groups.map((g) => [g.deck.id, g.swaps.map((s) => [s.incoming, s.outgoing, s.flag])]), [[b.id, [['Bolt', null, 'in-deck'], ['Cat', null, null]]]]);
	assert.deepEqual(after.decks.map((d) => list(d.cards)), [['1 Bolt', '1 Ruka', '4 Opt'], ['1 Bolt', '1 Ruka', '4 Opt']]);
});

test('Swap Queue: a card in both lists leaves the Pull list empty while the Base list keeps it', () => {
	let prism = cartridges([[card('Shock')], []]);
	prism = queueSwap(prism, { incoming: 'Bolt', deckId: prism.decks[0].id, outgoing: 'Shock' });
	const { prism: next, pullList } = applyDeck(prism, [{ id: prism.plannedSwaps[0].id }], NOW);
	assert.deepEqual(pullList, []);
	assert.deepEqual(own(next), [['1 Bolt'], []]);
});
