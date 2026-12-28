// Surplus list (#514): the list itself, in this browser. Sync between devices
// is in surplus-sync.test.js, the search in owned-cards.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
let limit = Infinity; // characters, over every key, as browsers count
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => {
		const others = [...store].reduce((sum, [key, held]) => sum + (key === k ? 0 : held.length), 0);
		if (others + v.length > limit) throw new Error('QuotaExceededError');
		store.set(k, String(v));
	},
	removeItem: (k) => store.delete(k),
};

const L = await import('../js/modules/surplus.js');

function start(text = '') {
	store.clear();
	limit = Infinity;
	if (text) L.addSurplus(L.parseSurplus(text).cards);
}
const list = () => L.surplusCards().map(({ name, quantity }) => `${quantity} ${name}`).sort();

test('a pasted list is added with its quantities; a card already there gains the copies', () => {
	start('2 Sol Ring\r\n1 Opt (ELD) 59 *F*\n\n// comment\n1 sol ring');
	assert.deepEqual(list(), ['1 Opt', '3 Sol Ring']);
	L.addSurplus(L.parseSurplus('1 Sol Ring\n1 Fire // Ice').cards);
	assert.deepEqual(list(), ['1 Fire // Ice', '1 Opt', '4 Sol Ring']);
	L.addSurplus(L.parseSurplus('1 Fire').cards);
	assert.ok(list().includes('2 Fire'), 'a front face is the same card');
});

test('every section of a pasted list counts, and a line that is not a card is handed back', () => {
	start();
	const { cards, unread } = L.parseSurplus(`Commander\n1 Krenko, Mob Boss\n\nDeck\n1 Opt\nSol Ring\n\nSideboard\n2 Opt\n${`1 ${'x'.repeat(201)}`}\n1 a\u0000b`);
	assert.deepEqual(cards, [{ name: 'Krenko, Mob Boss', quantity: 1 }, { name: 'Opt', quantity: 3 }]);
	assert.deepEqual(unread, ['Sol Ring', `1 ${'x'.repeat(201)}`, '1 a\u0000b']);
	assert.deepEqual(L.parseSurplus('Maybeboard\n1 Shock').unread, ['Maybeboard', '1 Shock']);
});

test('a quantity can be changed, and a card removed', () => {
	start('2 Sol Ring\n1 Opt');
	L.setSurplus([{ name: 'Sol Ring', quantity: 5 }]);
	assert.deepEqual(list(), ['1 Opt', '5 Sol Ring']);
	L.setSurplus([{ name: 'Opt', quantity: 0 }]);
	assert.deepEqual(list(), ['5 Sol Ring']);
	L.setSurplus([{ name: 'Sol Ring', quantity: 1e9 }, { name: 'Shock', quantity: 1.5 }, { name: 'Bolt', quantity: -1 }, { name: '', quantity: 1 }, null]);
	assert.deepEqual(list(), ['9999 Sol Ring'], 'only what the cloud can hold');
});

test('replacing the list takes off what the new one lacks and leaves the rest untouched', () => {
	start('2 Sol Ring\n1 Opt\n1 Shock');
	const before = L.surplusCards().find((c) => c.name === 'Opt');
	L.replaceSurplus(L.parseSurplus('1 Opt\n4 Shock\n1 Ponder').cards);
	assert.deepEqual(list(), ['1 Opt', '1 Ponder', '4 Shock']);
	assert.deepEqual(L.surplusCards().find((c) => c.name === 'Opt'), before, 'an unchanged card is not a change to sync');
});

test('a full localStorage refuses the cards, keeps the list, and leaves room for decks', () => {
	start('1 Sol Ring');
	store.set('prism_data', 'd'.repeat(100_000));
	limit = 500_000;
	const big = Array.from({ length: 3000 }, (_, i) => ({ name: `Some card with a name ${i}`, quantity: 1 }));
	assert.throws(() => L.addSurplus(big), /storage is full/);
	assert.deepEqual(list(), ['1 Sol Ring']);
	L.addSurplus(big.slice(0, 500));
	assert.equal(list().length, 501);
	localStorage.setItem('prism_data', 'd'.repeat(300_000)); // the decks still have room to grow
	limit = [...store.values()].join('').length; // now completely full
	assert.throws(() => L.addSurplus([{ name: 'Opt', quantity: 1 }]), /storage is full/);
	L.setSurplus([{ name: 'Sol Ring', quantity: 0 }]);
	assert.equal(list().length, 500, 'a card can still come off');
	assert.equal(store.size, 2, 'nothing else is left behind');
});

test('a list made signed out becomes the first account\'s; another account never sees it as its own', () => {
	start('1 Sol Ring');
	L.claimSurplus('u1');
	assert.deepEqual(list(), ['1 Sol Ring']);
	L.claimSurplus('u2');
	assert.deepEqual(list(), []);
	assert.deepEqual(L.surplusToSync('u2', new Map()), [], 'nothing of u1\'s goes up as u2');
	assert.deepEqual(L.otherSurplus(), [{ name: 'Sol Ring', quantity: 1 }], 'but the page can say it is here');
	L.addSurplus([{ name: 'Opt', quantity: 1 }]);
	L.claimSurplus('u1');
	assert.deepEqual(list(), ['1 Sol Ring'], 'and it is back with its account');
});

test('another account\'s cards are copied only when asked, and once; its own list stays as it was', () => {
	start('2 Sol Ring\n1 Opt');
	L.claimSurplus('u1');
	L.setSurplus([{ name: 'Opt', quantity: 0 }]);
	const unsynced = L.surplusToSync('u1', new Map());
	L.claimSurplus('u2');
	L.addSurplus([{ name: 'Sol Ring', quantity: 1 }, { name: 'Opt', quantity: 1 }]);
	L.takeOtherSurplus();
	assert.deepEqual(list(), ['1 Opt', '3 Sol Ring'], 'a card u1 removed takes nothing off');
	assert.deepEqual(L.otherSurplus(), []);
	L.setSurplus([{ name: 'Sol Ring', quantity: 0 }]);
	assert.deepEqual(L.otherSurplus(), [], 'nor offered again once taken off the list');
	assert.deepEqual(L.surplusToSync('u1', new Map()), unsynced);

	L.claimSurplus('u1');
	assert.deepEqual(list(), ['2 Sol Ring']);
	L.addSurplus([{ name: 'Sol Ring', quantity: 3 }, { name: 'Shock', quantity: 1 }]);
	assert.deepEqual(L.otherSurplus(), [{ name: 'Opt', quantity: 1 }], 'u1 is offered what u2 has');
	L.claimSurplus('u2');
	assert.deepEqual(L.otherSurplus(), [{ name: 'Sol Ring', quantity: 3 }, { name: 'Shock', quantity: 1 }], 'only what u1 added since');
});

test('copies one account took are not offered back to the account they came from, nor twice to a third', () => {
	start('2 Sol Ring');
	L.claimSurplus('u1');
	L.claimSurplus('u2');
	L.addSurplus([{ name: 'Sol Ring', quantity: 1 }]);
	L.takeOtherSurplus();
	assert.deepEqual(list(), ['3 Sol Ring']);
	L.claimSurplus('u1');
	assert.deepEqual(L.otherSurplus(), [{ name: 'Sol Ring', quantity: 1 }], "u2's own copy only");
	L.claimSurplus('u3');
	assert.deepEqual(L.otherSurplus(), [{ name: 'Sol Ring', quantity: 3 }]);
});

test('cards taken while no account is signed in are not offered to the one that signs in', () => {
	start('1 Sol Ring');
	L.claimSurplus('u1');
	L.claimSurplus('u2');
	L.releaseSurplus('u2');
	L.takeOtherSurplus();
	L.claimSurplus('u3');
	assert.deepEqual(list(), ['1 Sol Ring']);
	assert.deepEqual(L.otherSurplus(), []);
});

test('a list made signed out never lowers or removes a card the account has, here or in the cloud', () => {
	const cloudRow = (name, quantity) => ({ name, quantity, updatedAt: '2026-01-01T00:00:00.000Z' });
	start('3 Sol Ring\n2 Mox Opal\n9 Shock');
	L.setSurplus([{ name: 'Shock', quantity: 0 }]);
	L.claimSurplus('u1');
	assert.deepEqual(L.surplusToSync('u1', new Map()), [], 'nothing goes up before the cloud list is read');
	const cloud = [cloudRow('Sol Ring', 5), cloudRow('Mox Opal', 1), cloudRow('Shock', 4), cloudRow('Opt', 1)];
	assert.equal(L.mergeSurplus('u1', cloud), true);
	assert.deepEqual(list(), ['1 Opt', '2 Mox Opal', '4 Shock', '5 Sol Ring']);
	const times = new Map(cloud.map((row) => [row.name.toLowerCase(), row.updatedAt]));
	assert.deepEqual(L.surplusToSync('u1', times).map((row) => [row.name, row.quantity]), [['Mox Opal', 2]]);
	assert.equal(L.mergeSurplus('u1', cloud), false, 'and it is settled');

	start('1 Sol Ring');
	L.claimSurplus('u1');
	L.setSurplus([{ name: 'Sol Ring', quantity: 4 }]);
	L.releaseSurplus('u1');
	L.setSurplus([{ name: 'Sol Ring', quantity: 0 }, { name: 'Opt', quantity: 1 }]);
	L.claimSurplus('u1');
	L.mergeSurplus('u1', []);
	assert.deepEqual(list(), ['1 Opt']);
	assert.deepEqual(L.surplusToSync('u1', new Map()).map((row) => row.name), ['Opt'], 'a new card still goes up');
});

test('deleting the account leaves its list here, for the next account to sign in', () => {
	start('1 Sol Ring');
	L.claimSurplus('u1');
	L.releaseSurplus('u1');
	assert.deepEqual(list(), ['1 Sol Ring']);
	L.claimSurplus('u2');
	assert.deepEqual(list(), ['1 Sol Ring']);
	assert.deepEqual(L.otherSurplus(), []);
});

test('an account is recorded even with storage full, so its list never reaches the next one', () => {
	start('1 Sol Ring');
	limit = store.get('prism_surplus').length + 200;
	L.claimSurplus('u1');
	L.claimSurplus('u2');
	assert.deepEqual(list(), []);
	assert.equal(L.otherSurplus().length, 1);
	const { setItem } = localStorage;
	localStorage.setItem = () => { throw new Error('blocked'); };
	try {
		assert.doesNotThrow(() => L.claimSurplus('u1'), 'a sync calls it');
	} finally {
		localStorage.setItem = setItem;
	}
});

test('a backup holds the list, and restoring it sets those cards and keeps the rest', () => {
	start('2 Sol Ring\n1 Opt\n3 Lim-Dûl\'s Vault');
	L.setSurplus([{ name: 'Opt', quantity: 0 }]);
	const file = L.surplusBackup();
	start('9 Sol Ring\n1 Shock');
	assert.equal(L.restoreSurplus(JSON.parse(file)), 2);
	assert.deepEqual(list(), ['1 Shock', '2 Sol Ring', "3 Lim-Dûl's Vault"]);
	const kept = store.get('prism_surplus');
	assert.throws(() => L.restoreSurplus({ surplus: ['x', { name: 5, quantity: 1 }, { name: 'Opt', quantity: '2' }, { name: 'Opt', quantity: 0 }] }), /no cards/);
	assert.equal(store.get('prism_surplus'), kept);
	start('1 Opt');
	L.setSurplus([{ name: 'Opt', quantity: 0 }]);
	assert.equal(L.surplusBackup(), null, 'an empty list is nothing to download');
});

test('only a surplus list backup is taken for one: PRISM backups, old and new, still import as PRISMs', () => {
	assert.equal(L.isSurplusBackup({ surplus: [] }), true);
	for (const json of [{ prism: { name: 'P', decks: [] } }, { version: 2, prisms: {} }, [], null, 'x']) assert.equal(L.isSurplusBackup(json), false);
});

test('the list as text reads back as the same list', () => {
	localStorage.removeItem('prism_surplus');
	const cards = [{ name: 'Fire // Ice', quantity: 2 }, { name: "Urza's Saga", quantity: 1 }, { name: 'Borrowing 100,000 Arrows', quantity: 3 }];
	L.addSurplus(cards);
	assert.deepEqual(L.parseSurplus(L.surplusText()), { cards, unread: [] });
});
