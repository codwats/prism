/**
 * Surplus list (#514): cards the player owns that are in none of their decks,
 * with a quantity each. One list per player, outside every PRISM.
 *
 * Its own localStorage key holds `{ owner, lists: { [account id]: rows }, taken }`:
 * the list `owner` names is the one shown, and '' is a list no account has used
 * yet. A row is `{ name, quantity, updatedAt }`, one per card. A removed card
 * stays as quantity 0, so a removal syncs like any other change. `taken` counts
 * the copies one account took from another's list, per card. `joined` marks a row
 * that came from the '' list and has not met the account's cloud list yet.
 */
import { markingCards, normalizeCardName, parseDecklist } from './parser.js';
import { isObject, MAX_COPIES } from '../core/utils.js';

const KEY = 'prism_surplus';
// Characters a growing list must leave free, so later deck saves still fit
// (about 30 decks). Tried out under a key of its own.
const ROOM = 250_000;
const ROOM_KEY = 'prism_surplus_room';

// What the surplus_cards table can store: one row it refuses would fail every upload.
const canHold = (row) => isObject(row) && typeof row.name === 'string' && row.name.length <= 200
  && !/[\p{Cc}\p{Cs}]/u.test(row.name) && normalizeCardName(row.name) !== ''
  && Number.isInteger(row.quantity) && row.quantity >= 0;

function load() {
  try {
    const store = JSON.parse(localStorage.getItem(KEY));
    if (isObject(store?.lists)) return store;
  } catch { /* unreadable: as if there were none */ }
  return { owner: '', lists: {} };
}

const listOf = (store, owner) => new Map((store.lists[owner] || []).map((row) => [normalizeCardName(row.name), row]));

function save(store, room = ROOM) {
  const raw = JSON.stringify(store);
  try {
    const growth = raw.length - (localStorage.getItem(KEY) || '').length;
    if (growth > 0) {
      localStorage.setItem(ROOM_KEY, ' '.repeat(growth + room));
      localStorage.removeItem(ROOM_KEY);
    }
    localStorage.setItem(KEY, raw);
  } catch (error) {
    throw new Error("This browser's storage is full, so the surplus list was not changed.", { cause: error });
  }
}

/**
 * Read a pasted or uploaded list with the decklist parser. `unread` holds the
 * lines that gave no card, as written.
 */
export function parseSurplus(text) {
  const { cards, errors, excludedLines } = parseDecklist(text, { keepSideboard: true });
  const rows = markingCards(cards).map(({ name, quantity }) => ({ name, quantity }));
  return {
    cards: rows.filter(canHold),
    unread: [...errors.map((e) => e.content), ...rows.filter((r) => !canHold(r)).map((r) => `${r.quantity} ${r.name}`), ...excludedLines],
  };
}

/** The cards on the list, as `{ name, quantity, updatedAt }`. */
export function surplusCards() {
  const store = load();
  return (store.lists[store.owner] || []).filter((row) => row.quantity > 0);
}

/** The account the list shown belongs to, '' for none. */
export const surplusOwner = () => load().owner;

/** The list as text, one card a line: parseSurplus reads it back. */
export const surplusText = () => surplusCards().map(({ name, quantity }) => `${quantity} ${name}`).join('\n');

// Every edit: `quantitiesFor` gets the list as stored now, not as a page last
// showed it, and returns the cards to change with their new quantities.
function change(quantitiesFor) {
  const store = load();
  const list = listOf(store, store.owner);
  for (const { name, quantity } of quantitiesFor(list, store).filter(canHold)) {
    const key = normalizeCardName(name);
    const held = list.get(key);
    const copies = Math.min(quantity, MAX_COPIES);
    if ((held?.quantity || 0) === copies) continue;
    // After the change it replaces, so another device's fast clock can't undo it (#502).
    const at = Math.max(Date.now(), Date.parse(held?.updatedAt) + 1 || 0);
    list.set(key, { name, quantity: copies, updatedAt: new Date(at).toISOString() });
  }
  store.lists[store.owner] = [...list.values()];
  save(store);
}

const added = (list, cards) => cards.filter(canHold)
  .map(({ name, quantity }) => ({ name, quantity: quantity + (list.get(normalizeCardName(name))?.quantity || 0) }));

/** Set the quantity of each of these cards; 0 takes it off the list. Throws when storage is full. */
export const setSurplus = (cards) => change(() => cards);

/** Add copies of these cards, one entry per card. Throws when storage is full. */
export const addSurplus = (cards) => change((list) => added(list, cards));

/** Make these cards the whole list. Throws when storage is full. */
export function replaceSurplus(cards) {
  const kept = new Set(cards.map((card) => normalizeCardName(card.name)));
  change((list) => [...cards, ...[...list].filter(([key]) => !kept.has(key)).map(([, { name }]) => ({ name, quantity: 0 }))]);
}

// ---------------------------------------------------------------------------
// Backup: a file of its own beside the PRISMs' in a full backup
// ---------------------------------------------------------------------------

/** The list as a backup file's JSON, or null when it is empty. */
export function surplusBackup() {
  const surplus = surplusCards().map(({ name, quantity }) => ({ name, quantity }));
  return surplus.length > 0 ? JSON.stringify({ surplus }, null, 2) : null;
}

export const isSurplusBackup = (json) => Array.isArray(json?.surplus);

/**
 * Put a backup's cards back at their quantities, keeping the other cards.
 * Returns how many cards it held. Throws when it held none, or storage is full.
 */
export function restoreSurplus({ surplus }) {
  const cards = surplus.filter((row) => canHold(row) && row.quantity > 0);
  if (cards.length === 0) throw new Error('This backup has no cards in it.');
  setSurplus(cards);
  return cards.length;
}

// ---------------------------------------------------------------------------
// Accounts (#579): each account's list stays apart on a shared browser
// ---------------------------------------------------------------------------

// A copy taken from another list is on both, so `taken` comes off the count,
// whichever account is signed in.
const othersIn = ({ owner, lists, taken = [] }) => {
  const took = new Map(taken.map(({ name, quantity }) => [normalizeCardName(name), quantity]));
  return markingCards(Object.keys(lists).filter((id) => id !== owner).flatMap((id) => lists[id].filter((row) => row.quantity > 0)))
    .map(({ name, quantity }) => ({ name, quantity: quantity - (took.get(normalizeCardName(name)) || 0) }))
    .filter(({ quantity }) => quantity > 0);
};

/** The cards on lists other accounts left in this browser, less those already taken. */
export const otherSurplus = () => othersIn(load());

/** Copy those cards onto the list shown; the other lists stay as they are. Throws when storage is full. */
export const takeOtherSurplus = () => change((list, store) => {
  const cards = othersIn(store);
  store.taken = markingCards([...(store.taken || []), ...cards]);
  return added(list, cards);
});

/**
 * An account signed in: show its own list. A list no account has used yet
 * adds its cards to it; another account's stays that account's. True when that
 * changed the list shown. Never throws, since a sync calls it.
 */
export function claimSurplus(accountId) {
  const store = load();
  if (store.owner === accountId) return false;
  const list = listOf(store, accountId);
  // Whoever made the '' list, it only adds: a removal or a lower count in it is
  // no change to this account's own cards.
  for (const row of store.lists[''] || []) {
    const key = normalizeCardName(row.name);
    if (row.quantity > (list.get(key)?.quantity || 0)) list.set(key, { ...row, joined: true });
  }
  delete store.lists[''];
  store.owner = accountId;
  store.lists[accountId] = [...list.values()];
  try {
    save(store, 0);
    return true;
  } catch (error) {
    console.error('Surplus list did not change accounts:', error);
    return false;
  }
}

/** The account was deleted: its list goes to whoever signs in here next. */
export function releaseSurplus(accountId) {
  const store = load();
  if (store.owner !== accountId) return;
  store.lists[''] = store.lists[accountId];
  delete store.lists[accountId];
  store.owner = '';
  save(store);
}

// ---------------------------------------------------------------------------
// Sync: the requests are storage.js's
// ---------------------------------------------------------------------------

// Per card the newest change wins, removals included. An exact tie goes to
// `rows`, the cloud's, so every device settles on the same one. Times are
// toISOString() strings, which sort by time.
function takeNewer(list, rows) {
  let changed = false;
  for (const row of rows) {
    const key = normalizeCardName(row.name);
    const held = list.get(key);
    if (held && (held.updatedAt > row.updatedAt || (held.updatedAt === row.updatedAt && held.quantity === row.quantity))) continue;
    list.set(key, row);
    changed = true;
  }
  return changed;
}

/** Merge the cloud's rows into this account's list. True when that changed it. */
export function mergeSurplus(accountId, rows) {
  const store = load();
  const list = listOf(store, accountId);
  let changed = takeNewer(list, rows.filter((row) => !list.get(normalizeCardName(row.name))?.joined));
  // A row that joined before the cloud was read: the larger count stays.
  const cloud = new Map(rows.map((row) => [normalizeCardName(row.name), row]));
  for (const [key, { joined, ...row }] of list) {
    if (!joined) continue;
    const held = cloud.get(key);
    const at = Math.max(Date.parse(row.updatedAt) || 0, Date.parse(held?.updatedAt) + 1 || 0);
    list.set(key, held?.quantity >= row.quantity ? held : { ...row, updatedAt: new Date(at).toISOString() });
    changed = true;
  }
  if (!changed) return false;
  store.lists[accountId] = [...list.values()];
  save(store);
  return true;
}

/** This account's rows newer than the cloud's, given when each of those changed (`Map` of card key to time). */
export const surplusToSync = (accountId, cloudTimes) => [...listOf(load(), accountId)]
  .filter(([key, row]) => !row.joined && !(cloudTimes.get(key) >= row.updatedAt))
  .map(([key, row]) => ({ key, ...row }));
