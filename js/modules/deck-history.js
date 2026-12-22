/**
 * Deck history (#495): the card changes each save made to a deck, newest
 * first. An entry is `{ id, at, kind, changes }` and never changes once
 * written; `changes` are lines like "+1 Sol Ring", "-2 SB: Duress".
 *
 * Kept in its own localStorage key, not in the PRISM: `prism_data` is parsed
 * and written on every mark, and it must win when storage runs out.
 */
import { cardRowKey } from './parser.js';
import { generateId } from './processor.js';
import { isObject } from '../core/utils.js';

const KEY = 'prism_deck_history';
export const HISTORY_LIMIT = 100; // entries per deck
// All history on this device: about a fifth of what browsers allow a site, and
// room for 48 decks at the limit with everyday edits. Past it the oldest go,
// whichever deck they are on; a Member's cloud copy still keeps them.
const MAX_CHARS = 1_000_000;

// Where a PRISM just read from a backup carries its history until it is stored:
// { [deckId]: entries }. A Symbol, so it never reaches prism_data.
export const HISTORY = Symbol('prismDeckHistory');

const KINDS = ['added', 'edit', 'import', 'swap'];
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// One change: sign, copies, Sideboard, card name.
export const HISTORY_LINE = /^([+-])(\d+) (SB: )?(\S.*)$/;

/** Entries from outside (a backup file, the cloud): only well-formed ones, dates in one format. */
export function cleanHistory(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => isObject(row) && ID.test(row.id) && KINDS.includes(row.kind) && Array.isArray(row.changes)
      && /^\d{4}-/.test(row.at) && !Number.isNaN(Date.parse(row.at)))
    .map(({ id, at, kind, changes }) => ({
      id, at: new Date(at).toISOString(), kind,
      changes: changes.filter((line) => typeof line === 'string' && HISTORY_LINE.test(line)),
    }));
}

function load() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || {};
  } catch {
    return {};
  }
}

const newestFirst = (a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1);

// The newest entries, over every deck, that fit in about `room` characters.
function newestWithin(history, room) {
  const rows = Object.entries(history).flatMap(([prismId, decks]) => Object.entries(decks)
    .flatMap(([deckId, entries]) => entries.map((entry) => ({ prismId, deckId, entry }))))
    .sort((a, b) => newestFirst(a.entry, b.entry));
  const kept = {};
  for (const { prismId, deckId, entry } of rows) {
    room -= JSON.stringify(entry).length + 1;
    if (room < 0) break;
    ((kept[prismId] ??= {})[deckId] ??= []).push(entry);
  }
  return kept;
}

// Never throws: the deck save this follows has already worked.
function save(history) {
  let raw = JSON.stringify(history);
  for (let room = Math.min(raw.length, MAX_CHARS); room >= 2; room /= 2) {
    if (raw.length > room) raw = JSON.stringify(newestWithin(history, room));
    try {
      localStorage.setItem(KEY, raw);
      return;
    } catch {
      // Storage full: try again with the older half gone.
    }
  }
}

/** localStorage is full: gives up the older half of the history. False when that freed nothing. */
export function shrinkDeckHistory() {
  const history = load();
  const before = JSON.stringify(history).length;
  try {
    save(newestWithin(history, before / 2));
  } catch (error) {
    console.error('Deck history could not be read, so all of it gave way:', error);
    localStorage.removeItem(KEY);
  }
  return JSON.stringify(load()).length < before;
}

// The save, sync or page load that records history goes on without it.
function neverThrows(record) {
  try {
    record();
  } catch (error) {
    console.error('Deck history was not updated:', error);
  }
}

/** One PRISM's history: { [deckId]: entries, newest first }. */
export const prismHistory = (prismId) => load()[prismId] || {};

// The lines between two lists: copies lost and gained per card, a Sideboard row apart.
function cardChanges(oldCards = [], newCards = []) {
  const rows = new Map();
  const count = (cards, sign) => {
    for (const card of cards) {
      const key = cardRowKey(card);
      const copies = (rows.get(key)?.copies || 0) + sign * (card.quantity || 1);
      rows.set(key, { name: `${card.isSideboard ? 'SB: ' : ''}${card.name}`, copies });
    }
  };
  count(oldCards, -1);
  count(newCards, 1);
  return [...rows.values()].filter((row) => row.copies)
    .sort((a, b) => (b.copies > 0) - (a.copies > 0)) // gained first
    .map(({ name, copies }) => `${copies > 0 ? '+' : ''}${copies} ${name}`);
}

// Same rows in the same order: the quick answer for almost every deck a save holds.
const sameRows = (a = [], b = []) => a.length === b.length && a.every((card, i) => card.name === b[i].name
  && (card.quantity || 1) === (b[i].quantity || 1) && !card.isSideboard === !b[i].isSideboard);

// Per deck, the newest entries of every source, one per id.
function mergeSources(deckIds, ...sources) {
  return Object.fromEntries(deckIds
    .map((id) => {
      const byId = new Map(sources.flatMap((source) => source?.[id] || []).map((entry) => [entry.id, entry]));
      return [id, [...byId.values()].sort(newestFirst).slice(0, HISTORY_LIMIT)];
    })
    .filter(([, entries]) => entries.length));
}

/**
 * Add entries ({ [prismId]: { [deckId]: entries } }) to the stored history of
 * `prisms`, every PRISM in storage. What belongs to a PRISM or deck no longer
 * there goes.
 */
export function updateDeckHistory(prisms, incoming = {}) {
  neverThrows(() => {
    const stored = load();
    save(Object.fromEntries(Object.entries(prisms)
      .map(([id, prism]) => [id, mergeSources((prism.decks || []).map((deck) => deck.id), stored[id], incoming[id])])));
  });
}

/**
 * Called by every savePrism, once `prism` is in `prisms` (storage's PRISMs):
 * one entry per deck whose cards differ from `decksBefore`, or that is new.
 * A restored backup's own history (HISTORY) goes in with it.
 * @param {'edit'|'import'|'swap'} kind - what the save was, for decks that were there
 */
export function recordDeckHistory(prisms, prism, decksBefore, kind) {
  neverThrows(() => {
    const before = new Map(decksBefore.map((deck) => [deck.id, deck]));
    const incoming = prism[HISTORY] || {};
    let stored = prism[HISTORY] && prismHistory(prism.id);
    delete prism[HISTORY];
    for (const deck of prism.decks || []) {
      const old = before.get(deck.id);
      before.delete(deck.id);
      if (old && sameRows(old.cards, deck.cards)) continue;
      const changes = old ? cardChanges(old.cards, deck.cards) : [];
      if (old ? !changes.length : incoming[deck.id]) continue;
      stored ??= prismHistory(prism.id);
      // After the deck's newest entry, so another device's fast clock can't reorder them (#502).
      const after = Date.parse(stored[deck.id]?.[0]?.at) + 1 || 0;
      const at = new Date(Math.max(Date.now(), after)).toISOString();
      incoming[deck.id] = [...(incoming[deck.id] || []), { id: generateId(), at, kind: old ? kind : 'added', changes }];
    }
    if (before.size || stored) updateDeckHistory(prisms, { [prism.id]: incoming });
  });
}

/**
 * What a sync writes for one PRISM, given the history of every deck of it the
 * cloud has ({ [deckId]: entries }): the entries the cloud lacks, and the ids
 * past the limit it still holds. An entry never changes, so nothing else goes up.
 */
export function historyToSync(prismId, cloudHistory) {
  const deckIds = Object.keys(cloudHistory);
  const merged = mergeSources(deckIds, prismHistory(prismId), cloudHistory);
  const missing = (entries = [], from = []) => entries.filter(({ id }) => !from.some((entry) => entry.id === id));
  return {
    added: deckIds.flatMap((deckId) => missing(merged[deckId], cloudHistory[deckId]).map((entry) => ({ deckId, ...entry }))),
    dropped: deckIds.flatMap((deckId) => missing(cloudHistory[deckId], merged[deckId]).map((entry) => entry.id)),
  };
}
