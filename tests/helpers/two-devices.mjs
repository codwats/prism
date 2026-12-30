// Two devices, one cloud (#416). Each device is its own localStorage; the cloud
// is an in-memory stand-in for the Supabase tables storage.js reads and writes
// (prisms, decks and deck_cards via save_prism_decks (#597), planned_swaps,
// token_choices, deck_history, surplus_cards), with the schema's cascades and ownership RLS (each account sees and writes only its
// own PRISMs) and no updated_at triggers. Each device's clock is the
// mocked Date, so a scenario sets the time each action happens at, skew included.
//
// Import this before js/modules/*: it installs the globals the real module
// graph reads at import. node:test runs each file in its own process.
import { mock } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

const stores = { A: new Map(), B: new Map() };
let active = stores.A;
globalThis.localStorage = {
	getItem: (k) => (active.has(k) ? active.get(k) : null),
	setItem: (k, v) => active.set(k, String(v)),
	removeItem: (k) => active.delete(k),
	clear: () => active.clear(),
};

// What an inserted row gets for a column the upsert left out (supabase-schema.sql).
const columnDefaults = { prisms: { split_groups: [] }, decks: { updated_at: new Date(0).toISOString() } };
const tables = { prisms: new Map(), decks: new Map(), deck_cards: new Map(), planned_swaps: new Map(), token_choices: new Map(), deck_history: new Map(), surplus_cards: new Map() };
// token_choices, deck_history and surplus_cards have a composite primary key; every other table has `id`.
const keyOf = (table, r) => (table === 'token_choices' ? `${r.prism_id}|${r.kind}|${r.oracle_id}|${r.deck_id}`
	: table === 'deck_history' ? `${r.deck_id}|${r.id}`
	: table === 'surplus_cards' ? `${r.user_id}|${r.card_key}` : r.id);
// deck_history rows as each upload sent them, one array per request.
export const historyUploads = [];
// The select of each read of `prisms`.
export const prismReads = [];
// deck_history: 'missing' (schema not run), 'hangs' (never answers), or null.
export const historyTable = { fault: null };
// The same for surplus_cards, plus 'refuses' (every write fails).
export const surplusTable = { fault: null };
// surplus_cards rows as each upload sent them, one array per request.
export const surplusUploads = [];
// Async fn run once after the next read of surplus_cards has its rows.
export const afterSurplusRead = { fn: null };
const PAGE = 1000; // the most rows PostgREST returns for one read
// As PostgREST prints a timestamptz.
const timestamptz = (iso) => new Date(iso).toISOString().replace(/\.?0*Z$/, '+00:00');
// Deck ids whose next save_prism_decks call fails, as a dropped request would.
export const failDecksOnce = new Set();
// Deck id -> async fn run once just before the next save_prism_decks with that
// deck applies, so a scenario can let another device save in between.
export const beforeDeckWrite = new Map();
// Runs `fn` once just before the n-th request from now reaches the cloud, so a
// scenario can put another device's sync at any point of a save.
export const beforeRequest = { n: 0, fn: null };
async function arrive() {
	if (!beforeRequest.fn || --beforeRequest.n > 0) return;
	const hook = beforeRequest.fn;
	beforeRequest.fn = null;
	await hook();
}
// RPC names the project lacks (schema not run): calls fail as PostgREST does.
export const missingRpcs = new Set();

// Async fn run once after the next read of `prisms` has its rows, before the
// reader gets them: whatever it does, the read is older.
export const afterPrismsRead = { fn: null };

// A deleted account: its token still reads (nothing), getUser does not.
// Lapsed: is_entitled() is false, so cloud writes pause at the next load.
export const account = { deleted: false, lapsed: false };

// Whose token requests carry. Every tab of a browser shares it.
let session = { user: { id: 'u1' } };
let authChanged;
const RLS = 'new row violates row-level security policy';
const visible = (table, r, uid) => (table === 'prisms' || table === 'surplus_cards' ? r
	: tables.prisms.get(table === 'deck_history' ? tables.decks.get(r.deck_id)?.prism_id : r.prism_id))?.user_id === uid;
// What Postgres answers an upsert row it refuses: the INSERT policy first, then
// the UPDATE policy of the row the id already has (tests/prism-cap.sql).
function refusal(table, r, uid) {
	const refused = (message) => ({ code: '42501', message: `${message} for table "${table}"` });
	if (!visible(table, r, uid)) return refused(RLS);
	if (['prisms', 'decks', 'planned_swaps', 'surplus_cards'].includes(table) && account.lapsed) return refused(RLS); // their INSERT policies, an upsert's too
	const existing = tables[table].get(keyOf(table, r));
	return existing && !visible(table, existing, uid) ? refused(`${RLS} (USING expression)`) : null;
}

// While on, every read of `prisms` fails as PostgREST does when PRISM_SELECT
// names a column the database lacks (#563).
export const failReads = { on: false };

function nest(row) {
	const decks = [...tables.decks.values()]
		.filter((d) => d.prism_id === row.id)
		.map((d) => ({
			...d,
			deck_cards: tables.deck_cards.get(d.id) || [],
			deck_history: [...tables.deck_history.values()].filter((h) => h.deck_id === d.id),
		}));
	const planned_swaps = [...tables.planned_swaps.values()].filter((s) => s.prism_id === row.id);
	const token_choices = [...tables.token_choices.values()].filter((c) => c.prism_id === row.id);
	return { ...row, decks, planned_swaps, token_choices };
}

function remove(table, id) {
	tables[table].delete(id);
	if (table === 'prisms') {
		for (const d of [...tables.decks.values()]) if (d.prism_id === id) remove('decks', d.id);
		for (const s of [...tables.planned_swaps.values()]) if (s.prism_id === id) tables.planned_swaps.delete(s.id);
		for (const [k, c] of [...tables.token_choices]) if (c.prism_id === id) tables.token_choices.delete(k);
	}
	if (table === 'decks') {
		tables.deck_cards.delete(id);
		for (const [k, h] of [...tables.deck_history]) if (h.deck_id === id) tables.deck_history.delete(k);
		for (const s of [...tables.planned_swaps.values()]) if (s.deck_id === id) tables.planned_swaps.delete(s.id);
	}
}

// PostgREST-shaped builder: filters collect, awaiting runs the statement.
function from(table) {
	const filters = [];
	let action = 'select';
	let rows = [];
	let one = false;
	let ignoreDuplicates = false;
	let columns = '';
	let deckId = null;
	let max = PAGE;
	const run = (uid) => {
		if (historyTable.fault === 'missing' && (table === 'deck_history' || columns.includes('deck_history'))) {
			return { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.deck_history' in the schema cache" } };
		}
		if (table === 'surplus_cards') {
			if (surplusTable.fault === 'missing') return { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.surplus_cards' in the schema cache" } };
			if (surplusTable.fault === 'refuses' && action !== 'select') return { data: null, error: { code: '23514', message: 'violates check constraint' } };
		}
		// deck_cards is kept per deck (as PRISM_SELECT nests it), so the
		// fallback's DELETE + INSERT go by deck id.
		if (table === 'app_logs') return { data: null, error: null };
		if (table === 'deck_cards') {
			if (action === 'delete') tables.deck_cards.delete(deckId);
			else for (const r of rows) tables.deck_cards.set(r.deck_id, [...(tables.deck_cards.get(r.deck_id) || []), structuredClone(r)]);
			return { data: null, error: null };
		}
		const match = () => [...tables[table].values()].filter((r) => visible(table, r, uid) && filters.every((f) => f(r)));
		if (action === 'upsert') {
			const error = rows.map((r) => refusal(table, r, uid)).find(Boolean);
			if (error) return { data: null, error };
			if (table === 'deck_history') historyUploads.push(structuredClone(rows));
			if (table === 'surplus_cards') {
				surplusUploads.push(structuredClone(rows));
				// The keep_newest trigger (tests/surplus-cards.sql): an older change leaves the row as it is.
				rows = rows.filter((r) => !(Date.parse(tables[table].get(keyOf(table, r))?.updated_at) > Date.parse(r.updated_at)));
			}
			for (const r of rows) if (!ignoreDuplicates || !tables[table].has(keyOf(table, r))) tables[table].set(keyOf(table, r), { ...(tables[table].get(keyOf(table, r)) || columnDefaults[table]), ...structuredClone(r) });
			return { data: null, error: null };
		}
		if (action === 'update') {
			for (const r of match()) Object.assign(r, structuredClone(rows));
			return { data: null, error: null };
		}
		if (action === 'delete') {
			for (const r of match()) remove(table, keyOf(table, r));
			return { data: null, error: null };
		}
		if (table === 'prisms' && failReads.on) return { data: null, error: { code: '42703', message: 'column prisms.proxy_times does not exist' } };
		const data = match().map((r) => structuredClone(table === 'prisms' ? nest(r) : r));
		if (table === 'surplus_cards') {
			data.sort((a, b) => (a.card_key < b.card_key ? -1 : 1));
			for (const r of data) r.updated_at = timestamptz(r.updated_at);
			data.length = Math.min(data.length, max, PAGE);
		}
		if (table === 'prisms') {
			prismReads.push(columns);
			if (!columns.includes('deck_history')) for (const r of data) for (const d of r.decks) delete d.deck_history;
		}
		return { data: one ? (data[0] ?? null) : data, error: null };
	};
	const q = {
		select: (list = '') => { columns = list; return q; },
		order: () => q,
		limit: (n) => { max = n; return q; },
		gt: (col, val) => { filters.push((r) => r[col] > val); return q; },
		eq: (col, val) => { if (col === 'deck_id') deckId = val; filters.push((r) => r[col] === val); return q; },
		lte: (col, val) => { filters.push((r) => Date.parse(r[col]) <= Date.parse(val)); return q; },
		in: (col, vals) => { filters.push((r) => vals.includes(r[col])); return q; },
		maybeSingle: () => { one = true; return q; },
		upsert: (r, options) => { action = 'upsert'; rows = [].concat(r); ignoreDuplicates = !!options?.ignoreDuplicates; return q; },
		insert: (r) => { action = 'insert'; rows = [].concat(r); return q; },
		update: (fields) => { action = 'update'; rows = fields; return q; },
		delete: () => { action = 'delete'; return q; },
		then: (ok, err) => Promise.resolve(session.user.id).then(async (uid) => {
			await arrive();
			if (historyTable.fault === 'hangs' && (table === 'deck_history' || columns.includes('deck_history'))) await new Promise(() => {});
			if (surplusTable.fault === 'hangs' && table === 'surplus_cards') await new Promise(() => {});
			const result = run(uid);
			if (table === 'prisms' && action === 'select' && afterPrismsRead.fn) {
				const hook = afterPrismsRead.fn;
				afterPrismsRead.fn = null;
				await hook();
			}
			if (table === 'surplus_cards' && action === 'select' && afterSurplusRead.fn) {
				const hook = afterSurplusRead.fn;
				afterSurplusRead.fn = null;
				await hook();
			}
			return result;
		}).then(ok, err),
	};
	return q;
}

// save_prism_decks (tests/save-prism-decks.sql): everything, or nothing when the
// split groups or a deck are not as the save read them.
async function savePrismDecks(args) {
	const uid = session.user.id;
	await arrive();
	const ids = args.p_decks.map((d) => d.id);
	for (const id of ids) {
		const hook = beforeDeckWrite.get(id);
		beforeDeckWrite.delete(id);
		await hook?.();
	}
	if (ids.filter((id) => failDecksOnce.delete(id)).length) return { data: null, error: { message: 'network error' } };

	if (account.lapsed) return { data: null, error: { code: '42501', message: 'not a Member: cloud saves are paused' } };
	const refused = (message) => ({ data: null, error: { code: 'P0001', message } });
	const row = tables.prisms.get(args.p_prism_id);
	if (!row || !visible('prisms', row, uid) || !isDeepStrictEqual(row.split_groups ?? [], args.p_expected_split_groups)) return refused('split groups saved on another device during this save');
	for (const { id, expected_updated_at: expected } of args.p_decks) {
		const stored = tables.decks.get(id);
		if (stored && !visible('decks', stored, uid)) return { data: null, error: { code: '42501', message: `${RLS} (USING expression) for table "decks"` } };
		const held = stored && stored.prism_id === args.p_prism_id ? stored.updated_at : new Date(0).toISOString();
		if ((!stored && Date.parse(expected) !== 0) || Date.parse(held) !== Date.parse(expected)) return refused(`deck ${id} saved or deleted on another device during this save`);
	}

	row.split_groups = structuredClone(args.p_split_groups);
	for (const { cards, created_at, ...deck } of structuredClone(args.p_decks)) {
		delete deck.expected_updated_at;
		tables.decks.set(deck.id, { created_at, ...tables.decks.get(deck.id), ...deck, prism_id: args.p_prism_id });
		replaceDeckCards(deck.id, cards);
	}
	for (const [id, deletedAt] of Object.entries(args.p_deleted_decks)) {
		const deck = tables.decks.get(id);
		if (deck?.prism_id === args.p_prism_id && Date.parse(deck.updated_at) <= Date.parse(deletedAt)) remove('decks', id);
	}
	return { data: null, error: null };
}

// The newer printing and the newer import stay (#624, tests/replace-deck-cards.sql).
function replaceDeckCards(deckId, cards) {
	const stored = tables.deck_cards.get(deckId) || [];
	tables.deck_cards.set(deckId, cards.map((card) => {
		const old = stored.find((c) => c.card_name === card.card_name && c.printing)?.printing;
		if (!old || !card.printing) return { ...card, printing: card.printing || old || null };
		const newer = (field) => ((old[field] || '') > (card.printing[field] || '') ? old : card.printing);
		const { key, updatedAt } = newer('updatedAt');
		const { imported, importedAt } = newer('importedAt');
		return { ...card, printing: { key, updatedAt, ...(imported ? { imported, importedAt } : {}) } };
	}));
}

function rpc(name, args) {
	let p;
	if (missingRpcs.has(name)) p = Promise.resolve({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } });
	else if (name === 'save_prism_decks') p = savePrismDecks(args);
	else p = Promise.resolve({ data: name === 'is_entitled' ? !account.lapsed : null, error: null });
	p.abortSignal = () => p;
	return p;
}

const client = {
	from,
	rpc,
	auth: {
		getSession: async () => ({ data: { session } }),
		signOut: async () => ({ error: null }),
		getUser: async () => (account.deleted
			? { data: { user: null }, error: { code: 'user_not_found', message: 'User from sub claim in JWT does not exist' } }
			: { data: { user: session.user }, error: null }),
		onAuthStateChange: (fn) => { authChanged = fn; return { data: { subscription: { unsubscribe() {} } } }; },
	},
};

// window.supabase present => auth skips the CDN wait.
globalThis.window = {
	supabase: { createClient: () => client },
	location: { hash: '', pathname: '/build.html' },
	addEventListener: () => {},
	removeEventListener: () => {},
};
globalThis.document = { head: { querySelector: () => null }, querySelector: () => null };

// Debounced syncs never fire on their own; a scenario syncs explicitly.
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-01T10:00:00.000Z') });

/**
 * Run `fn` on device `name` with its clock reading `iso`, and what it left
 * going in the background (the deck history sync) before the next device's turn.
 */
export async function on(name, iso, fn) {
	active = stores[name];
	mock.timers.setTime(Date.parse(iso));
	const result = await fn();
	await new Promise((resolve) => setImmediate(resolve));
	return result;
}

export const signOut = () => authChanged('SIGNED_OUT', null);

/** Sign out, then in to an account, through auth.js: resolves once its sync is done and the page would reload. */
export async function signInAs(userId) {
	account.deleted = false;
	signOut();
	useToken(userId);
	const reload = new Promise((resolve) => { window.location.reload = resolve; });
	authChanged('SIGNED_IN', session);
	mock.timers.tick(1);
	await reload;
}

/** Another tab went straight from one account to this one: this tab hears of it, and does not sync. */
export async function switchedElsewhere(userId) {
	useToken(userId);
	authChanged('SIGNED_IN', session);
	mock.timers.tick(1);
	await new Promise((resolve) => setImmediate(resolve));
}

/** Another tab signed in to this account, and this tab has not heard yet. */
export function useToken(userId) {
	session = { user: { id: userId } };
}

export function deleteCloudAccount() {
	account.deleted = true;
	for (const t of Object.values(tables)) t.clear();
}

/** Wipe both devices and the cloud. */
export function reset() {
	stores.A.clear();
	stores.B.clear();
	for (const t of Object.values(tables)) t.clear();
	account.deleted = false;
	account.lapsed = false;
	historyUploads.length = 0;
	prismReads.length = 0;
	historyTable.fault = null;
	surplusTable.fault = null;
	surplusUploads.length = 0;
	afterSurplusRead.fn = null;
	failReads.on = false;
	beforeRequest.fn = null;
	failDecksOnce.clear();
	beforeDeckWrite.clear();
	missingRpcs.clear();
	afterPrismsRead.fn = null;
	active = stores.A;
}

/** The cloud's copy of one PRISM row, nested the way PRISM_SELECT reads it. */
export const cloudRow = (prismId) => (tables.prisms.has(prismId) ? nest(tables.prisms.get(prismId)) : null);

/** The cloud's surplus list of one account, as `quantity name`, removed cards included. */
export const cloudSurplus = (userId) => [...tables.surplus_cards.values()].filter((r) => r.user_id === userId).map((r) => `${r.quantity} ${r.name}`).sort();
