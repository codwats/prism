// #625: the logic behind the Land Planner page: what each deck still needs, the
// cost of sharing copies, printings, the confirm window rows and the copied text.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
globalThis.window ??= { addEventListener() {}, dispatchEvent() {} };
globalThis.document ??= { addEventListener() {}, querySelector: () => null };

const P = await import('../js/modules/processor.js');
const L = await import('../js/modules/land-plan.js');
const N = await import('../js/modules/land-planner.js');
const S = await import('../js/modules/storage.js');
const { poolMarkKey } = await import('../js/modules/pool-mark.js');

const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const deck = (id, stripePosition, color, quantity) =>
	P.createDeck({ id, name: id, bracket: 2, color, stripePosition, cards: [card('Island', quantity)] });
const prismOf = (...decks) => Object.assign(P.createPrism('P'), { decks });
const abc = () => prismOf(deck('A', 1, '#FF0000', 2), deck('B', 2, '#0000FF', 5), deck('C', 3, '#00FF00', 9));
const group = (copies, decks, extra = {}) => ({ copies, decks, ...extra });
const shape = (groups) => groups.map((g) => `${g.copies} ${g.decks.join('')}`);
const island = (prism) => P.processCards(prism).find((c) => c.name === 'Island');
// One batch is ticked by the card's name, several by their keys.
const tickAll = (prism) => {
	const { batches } = island(prism);
	return Object.assign(prism, { markedCards: batches.length === 1 ? ['Island'] : batches.map((b) => b.key) });
};
// "repaint 3 -A +C" for a row
const brief = (rows) => rows.map((r) => [r.kind, r.count, ...r.clear.map((m) => `-${m.name}`), ...r.add.map((m) => `+${m.name}`), `(${r.marks.map((m) => m.name).join(',')})`].join(' '));

// --- The draft ---

test('with no plan the draft is the suggested split and every deck is in it', () => {
	const draft = N.loadDraft(abc(), 'island');
	assert.deepEqual(shape(draft.groups), ['2 ABC', '3 BC', '4 C']);
	assert.deepEqual(draft.planned, ['A', 'B', 'C']);
	assert.equal(draft.stored, false);
});

test('a saved plan leaves a deck added later outside it', () => {
	const prism = abc();
	L.saveLandPlan(prism, 'Island', [group(2, ['A', 'B', 'C']), group(3, ['B']), group(7, ['C'])]);
	prism.decks.push(deck('D', 4, '#FF00FF', 6));
	const draft = N.loadDraft(prism, 'island');
	assert.deepEqual(draft.planned, ['A', 'B', 'C']);
	assert.deepEqual(N.outsidePlan(prism), { copies: 6, decks: ['D'] });
});

test('a deck the plan names that is not on this device is counted, not shown', () => {
	const prism = abc();
	prism.landPlans = { island: [group(2, ['A', 'B', 'C', 'elsewhere'])] };
	const draft = N.loadDraft(prism, 'island');
	assert.equal(draft.unknown, 1);
	assert.deepEqual(shape(draft.groups), ['2 ABC']);
});

test('each deck shows what is placed, and saving waits for all of them', () => {
	const prism = abc();
	const draft = N.loadDraft(prism, 'island');
	assert.equal(N.canSave(prism, 'island', draft), true);
	draft.groups[2].copies = 2;
	assert.deepEqual(N.deckCounts(prism, 'island', draft).map((d) => `${d.id} ${d.placed}/${d.need}`), ['A 2/2', 'B 5/5', 'C 7/9']);
	assert.equal(N.canSave(prism, 'island', draft), false);
	draft.groups[2].copies = 4;
	draft.groups.push(group(1, []));
	assert.equal(N.canSave(prism, 'island', draft), false);
});

test('the suggested total counts only the decks in the plan', () => {
	const prism = abc();
	assert.equal(N.suggestedCopies(prism, 'island', ['A', 'B', 'C']), 9);
	assert.equal(N.suggestedCopies(prism, 'island', ['A', 'B']), 5);
});

// --- Sharing and splitting ---

test('sharing costs one mark per copy, up to the copies there are', () => {
	const groups = [group(2, ['A', 'B']), group(3, ['B'])];
	assert.equal(N.shareCost(groups, 4), 4);
	assert.equal(N.shareCost(groups, 8), 5);
});

test('sharing adds the deck to existing copies, then gives it its own', () => {
	const groups = [group(2, ['A', 'B']), group(3, ['B'])];
	assert.deepEqual(shape(N.shareDeck(groups, 'D', 3)), ['2 ABD', '1 BD', '2 B']);
	assert.deepEqual(shape(N.shareDeck(groups, 'D', 7)), ['2 ABD', '3 BD', '2 D']);
	assert.deepEqual(shape(groups), ['2 AB', '3 B'], 'the groups given are left alone');
});

// --- Printings ---

const prints = (g) => (g.prints || []).map((p) => `${p.copies} ${p.key}`);

test('changing some copies of a printing keeps the rest', () => {
	const g = group(5, ['A'], { prints: [{ key: 'c21/263', copies: 4 }] });
	N.changePrint(g, 0, 'znr/269/foil', 1);
	assert.deepEqual(prints(g), ['3 c21/263', '1 znr/269/foil']);
	N.changePrint(g, 0, 'znr/269/foil', 3);
	assert.deepEqual(prints(g), ['4 znr/269/foil']);
});

test('a chosen printing takes copies from those already chosen only when none are free', () => {
	const g = group(3, ['A'], { prints: [{ key: 'c21/263', copies: 2 }] });
	N.choosePrint(g, 'znr/269', 1);
	assert.deepEqual(prints(g), ['2 c21/263', '1 znr/269']);
	N.choosePrint(g, 'unf/235', 2);
	assert.deepEqual(prints(g), ['1 znr/269', '2 unf/235']);
});

test('copies moved out or cut take their printings with them', () => {
	const groups = [group(4, ['A'], { prints: [{ key: 'c21/263', copies: 3 }] })];
	const split = N.splitGroup(groups, 0, 2);
	assert.deepEqual(split.map(prints), [['2 c21/263'], ['1 c21/263']]);
	N.setCopies(split[0], 1);
	assert.deepEqual(prints(split[0]), ['1 c21/263']);
});

test('a batch carries its group\'s printings', () => {
	const prism = abc();
	L.saveLandPlan(prism, 'Island', [group(2, ['A', 'B', 'C'], { prints: [{ key: 'c21/263', copies: 2 }] }), group(3, ['B']), group(7, ['C'])]);
	const batch = island(prism).batches.find((b) => b.participantIds.length === 3);
	assert.deepEqual(batch.prints, [{ key: 'c21/263', copies: 2 }]);
});

// --- The confirm window ---

test('painted sleeves that match need no work', () => {
	const prism = tickAll(abc());
	assert.deepEqual(N.saveRows(prism, 'island', N.loadDraft(prism, 'island').groups), []);
});

test('a shared new deck repaints, and copies with no sleeve are new', () => {
	const prism = prismOf(deck('A', 1, '#FF0000', 5), deck('B', 2, '#0000FF', 3));
	prism.landPlans = { island: [group(3, ['A', 'B']), group(2, ['A'])] };
	tickAll(prism);
	prism.decks.push(deck('D', 4, '#FF00FF', 6));
	const groups = N.shareDeck(N.loadDraft(prism, 'island').groups, 'D', 6);
	assert.deepEqual(brief(N.saveRows(prism, 'island', groups)), ['repaint 3 +D (A,B)', 'repaint 2 +D (A)', 'new 1 (D)']);
});

test('a cleared mark and leftover sleeves', () => {
	const prism = tickAll(prismOf(deck('A', 1, '#FF0000', 2), deck('B', 2, '#0000FF', 2)));
	assert.deepEqual(brief(N.saveRows(prism, 'island', [group(2, ['A']), group(2, ['B'])])), ['repaint 2 -B (A,B)', 'new 2 (B)']);
	prism.landPlans = { island: [group(2, ['A']), group(2, ['B'])] };
	tickAll(prism);
	assert.deepEqual(brief(N.saveRows(prism, 'island', [group(2, ['A', 'B'])])), ['repaint 2 +B (A)', 'spare 2 (B)']);
});

test('sleeves the player already painted are not listed', () => {
	const prism = tickAll(prismOf(deck('A', 1, '#FF0000', 2), deck('B', 2, '#0000FF', 2)));
	const groups = [group(2, ['A'], { painted: true }), group(2, ['B'], { painted: true })];
	assert.deepEqual(N.saveRows(prism, 'island', groups), []);
});

test('sleeves never painted are not repainted', () => {
	const prism = prismOf(deck('A', 1, '#FF0000', 2), deck('B', 2, '#0000FF', 2));
	assert.deepEqual(N.saveRows(prism, 'island', N.loadDraft(prism, 'island').groups), []);
	assert.deepEqual(brief(N.saveRows(prism, 'island', [group(2, ['A']), group(2, ['B'])])), ['new 2 (A)', 'new 2 (B)']);
});

test('a painted Pool mark on copies leaving the Pool is listed', () => {
	const prism = tickAll(prismOf(deck('A', 1, '#FF0000', 2), deck('B', 2, '#0000FF', 2)));
	const c = island(prism);
	prism.markedCards.push(poolMarkKey(c, c.batches[0]));
	assert.deepEqual(brief(N.saveRows(prism, 'island', [group(2, ['A']), group(2, ['B'])])),
		['repaint 2 -B -Pool mark (A,B,Pool mark)', 'new 2 (B)']);
});

test('a painted Pool mark is listed even with the stripes unticked', () => {
	const prism = prismOf(deck('A', 1, '#FF0000', 2), deck('B', 2, '#0000FF', 2));
	const c = island(prism);
	prism.markedCards = [poolMarkKey(c, c.batches[0])];
	const rows = N.saveRows(prism, 'island', [group(2, ['A']), group(2, ['B'])]);
	assert.ok(brief(rows).includes('repaint 2 -Pool mark (Pool mark)'), brief(rows).join(' / '));
});

test('going back to the suggested split lists its work too', () => {
	const prism = abc();
	L.saveLandPlan(prism, 'Island', [group(2, ['A']), group(5, ['B']), group(9, ['C'])]);
	tickAll(prism);
	const rows = N.saveRows(prism, 'island', null);
	assert.equal(rows.filter((r) => r.kind === 'spare').reduce((n, r) => n + r.count, 0), 7);
});

test('Copy list says the job, the marks and the printing', () => {
	const mark = (name) => ({ name });
	const text = N.listText('Island', [
		{ kind: 'repaint', count: 3, marks: [mark('A'), mark('B')], clear: [mark('B')], add: [mark('C')], prints: ['c21/263'] },
		{ kind: 'new', count: 1, marks: [mark('D')], clear: [], add: [], prints: [] },
		{ kind: 'spare', count: 2, marks: [mark('A')], clear: [], add: [], prints: [] },
	]);
	assert.equal(text, [
		'Island plan',
		'- Repaint 3 sleeves: clear B; add C (marked now: A, B; C21 263)',
		'- Mark 1 new sleeve: D',
		'- 2 sleeves left over (marked now: A)',
	].join('\n'));
});

// --- Saving ---

const reload = (prism) => S.getPrism(prism.id);

test('a saved draft is stored, and going back to the suggestion removes it', () => {
	const prism = abc();
	S.savePrism(prism);
	const draft = N.loadDraft(prism, 'island');
	draft.groups = [group(2, ['A']), group(5, ['B']), group(9, ['C'])];
	N.saveDraft(prism, 'island', draft);
	S.savePrism(prism);
	assert.deepEqual(shape(reload(prism).landPlans.island), ['2 A', '5 B', '9 C']);

	const back = N.loadDraft(prism, 'island');
	back.groups = N.suggestedGroups(prism, 'island', back.planned);
	N.saveDraft(prism, 'island', back);
	S.savePrism(prism);
	assert.equal(reload(prism).landPlans.island, undefined);
});

test('"already painted" holds when the draft is the suggestion', () => {
	const prism = abc();
	const draft = N.loadDraft(prism, 'island');
	draft.groups = draft.groups.map((g) => ({ ...g, painted: true }));
	N.saveDraft(prism, 'island', draft);
	assert.equal(prism.landPlans.island, undefined);
	assert.deepEqual(prism.markedCards.filter((k) => k.includes('#b')).length, 3);
});

test('a group is Done when as many copies are painted for its decks', () => {
	const prism = tickAll(abc());
	const painted = N.paintedCopies(prism, 'island');
	const groups = [group(1, ['A', 'B', 'C']), group(1, ['A', 'B', 'C']), group(4, ['B', 'C'])];
	assert.equal(N.isGroupDone(painted, groups, groups[0]), true);
	assert.equal(N.isGroupDone(painted, groups, groups[2]), false);
});

// --- Mark sleeves and SCRY-Mode ---

test('a batch with its own printings shows them, then the deck\'s', async () => {
	const { batchPrintsLabel, withBatchPrints, allPlanned } = await import('../js/modules/printings.js');
	const batch = { copyCount: 3, prints: [{ key: 'c21/263', copies: 2 }] };
	assert.equal(batchPrintsLabel(batch), "2 × C21 263, 1 in the deck's printing");
	assert.equal(withBatchPrints({ printingKey: 'znr/269' }, batch).printingKey, 'c21/263');
	assert.equal(allPlanned(batch), false);
	assert.equal(allPlanned({ copyCount: 2, prints: batch.prints }), true);
});

test('more copies than the player said were painted need paint again', () => {
	const g = group(2, ['A'], { painted: true });
	N.setCopies(g, 1);
	assert.equal(g.painted, true);
	N.setCopies(g, 3);
	assert.equal(g.painted, false);
});

test('lands are offered in WUBRG order, Snow-Covered after plain, Wastes last', () => {
	const names = ['wastes', 'forest', 'snow-covered swamp', 'mountain', 'swamp', 'island', 'plains'];
	assert.deepEqual(names.sort(N.byLandColor),
		['plains', 'island', 'swamp', 'snow-covered swamp', 'mountain', 'forest', 'wastes']);
});

test('choosing more copies of a printing already chosen adds to it', () => {
	const g = group(4, ['A'], { prints: [{ key: 'c21/263', copies: 3 }] });
	N.choosePrint(g, 'c21/263', 1);
	assert.deepEqual(g.prints, [{ key: 'c21/263', copies: 4 }]);
});

test('the confirm window lists what the save leaves to mark when a claim overlaps a tick', () => {
	const prism = prismOf(deck('A', 1, '#FF0000', 3), deck('B', 2, '#0000FF', 1));
	L.saveLandPlan(prism, 'Island', [group(1, ['A', 'B']), group(2, ['A'])]);
	prism.markedCards = [island(prism).batches.find((b) => b.participantIds.join() === 'A').key];
	const next = [group(1, ['A'], { painted: true }), group(2, ['A']), group(1, ['B'])];
	const listed = brief(N.saveRows(prism, 'island', next));
	L.saveLandPlan(prism, 'Island', next);
	const a = island(prism).batches.find((b) => b.participantIds.join() === 'A');
	assert.equal(prism.markedCards.includes(a.key), false);
	assert.deepEqual(listed, ['new 1 (A)', 'new 1 (B)']);
});

test('a land whose every group is claimed painted is all Done after saving', () => {
	const prism = abc();
	const draft = N.loadDraft(prism, 'island');
	assert.equal(N.doneAfterSave(prism, 'island', draft), false);
	draft.groups.forEach((g) => { g.painted = true; });
	assert.equal(N.doneAfterSave(prism, 'island', draft), true);
	assert.deepEqual(prism.markedCards, [], 'asking changes nothing');
});
