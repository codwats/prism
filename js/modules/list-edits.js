/**
 * #565: a wrong list pasted over a deck, then the right one put back. Each
 * decklist save remembers, per card it changed, how the card stood before.
 * The next save of that deck takes the cards nobody ticked or cleared since
 * back to that point first, so it costs marks against what is really painted.
 * Device-only: what it restores (ticks, rows) syncs like any other change.
 */
import { normalizeCardName } from './parser.js';
import { closeRemoval, markTallies, openRemovals, removalKey } from './swap.js';
import { renameCards } from './card-names.js';
import { getPrism } from './storage.js';

const KEY = 'prism_recent_list_edits';
const KEEP = 5; // decks, latest first: this shares the browser's storage with the PRISMs

function load() {
  try {
    const edits = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(edits) ? edits : [];
  } catch {
    return [];
  }
}

// The card a markedCards key is for: any key shape, `pool:` and `proxy:` ticks included.
const cardOfKey = (key) => normalizeCardName(String(key).replace(/^(pool|proxy):/, '').split('|')[0]);
const rowState = (row) => JSON.stringify([removalKey(row), row.previousQuantity ?? null, row.newQuantity ?? null,
  row.clearedQuantity || 0, row.sleeveSwappedQuantity || 0, row.generation || 0, !!row.stillInDeck]);
const rowsOf = (cards, name) => cards.filter((c) => normalizeCardName(c.name) === name);
const listState = (rows) => JSON.stringify(rows.map((c) => [c.quantity || 1, !!c.isCommander, !!c.isSideboard]).sort());

// Per card, its ticks with their times and its Marks to Clear rows: a tick, an
// un-tick or a clear on any device changes it, even one undone since.
function touchStates(prism) {
  const states = new Map();
  const add = (name, part) => states.set(name, [...(states.get(name) || []), part]);
  const marked = new Set(prism.markedCards || []);
  for (const key of new Set([...marked, ...Object.keys(prism.markTimes || {})])) {
    add(cardOfKey(key), JSON.stringify([key, marked.has(key), prism.markTimes?.[key] ?? null]));
  }
  for (const row of prism.removedCards || []) {
    if (typeof row?.cardName === 'string') add(normalizeCardName(row.cardName), rowState(row));
  }
  for (const [name, time] of Object.entries(prism.landPlanTimes || {})) add(name, time); // a plan saved since (#625)
  return (name) => (states.get(name) || []).sort().join();
}

// Per card, the copies each physical mark is on: slot, color and count.
function paintStates(prism) {
  const tallies = new Map([...markTallies(prism)].map(([name, t]) => [normalizeCardName(name), JSON.stringify([...t].sort())]));
  return (name) => tallies.get(name) || '';
}

// Per card, the copies each mark of the PRISM's other decks is on.
function otherMarks(prism, deckId) {
  const others = { ...prism, decks: prism.decks.filter((d) => d.id !== deckId) };
  const tallies = new Map([...markTallies(others)].map(([name, t]) => [normalizeCardName(name), Object.fromEntries(t)]));
  return (name) => tallies.get(name) || {};
}

/**
 * Call before a decklist save reads the old list: takes the deck's untouched
 * cards back to how they stood before the edits that changed them (list rows,
 * ticks, Marks to Clear rows). A card whose marks would now differ from then
 * (another deck gained it, a deck moved) stays as it is. Then the cards held
 * under one half get their `fullNames` (#598), after, since an edit remembers
 * the names it found. Changes `prism`.
 * Returns what finishListEdit needs.
 */
export function startListEdit(prism, deck, fullNames = new Map()) {
  const edit = load().find((e) => e.prismId === prism.id && e.deckId === deck.id);
  // Storage, not the page's copy: it has what other tabs and devices changed.
  const stored = edit && getPrism(prism.id);
  if (stored) {
    const touchState = touchStates(stored);
    const untouched = Object.entries(edit.cards).filter(([name, c]) => touchState(name) === c.touchState);
    const rewound = (cards) => {
      const names = new Set(cards.map(([name]) => name));
      return [...deck.cards.filter((c) => !names.has(normalizeCardName(c.name))), ...cards.flatMap(([, c]) => c.rows)];
    };
    // The land's plan as the edit found it, before its cuts (#625).
    const plansFor = (cards) => ({ ...prism.landPlans, ...Object.fromEntries(cards.filter(([, c]) => c.plan).map(([name, c]) => [name, c.plan])) });
    const paintState = paintStates({ ...prism, landPlans: plansFor(untouched), decks: prism.decks.map((d) => (d.id === deck.id ? { ...d, cards: rewound(untouched) } : d)) });
    // The page can lack a deck another tab or device added since: its marks are not painted yet.
    const marksNow = otherMarks(stored, deck.id);
    const gained = (name, c) => Object.entries(marksNow(name)).some(([mark, copies]) => copies > (c.otherMarks?.[mark] || 0));
    const back = untouched.filter(([name, c]) => paintState(name) === c.paintState && !gained(name, c));
    deck.cards = rewound(back);
    if (back.some(([, c]) => c.plan)) prism.landPlans = plansFor(back);
    prism.markedCards = [...new Set([...(prism.markedCards || []), ...back.flatMap(([, c]) => c.lostKeys)])];
    for (const [name, c] of back) {
      const before = new Set(c.openRows.map(rowState));
      const open = openRemovals(prism).filter((rc) => normalizeCardName(rc.cardName) === name);
      for (const row of open) if (!before.has(rowState(row))) closeRemoval(row);
      const kept = new Set(open.map(rowState)); // a row just closed no longer matches
      for (const row of c.openRows.filter((r) => !kept.has(rowState(r)))) {
        const at = prism.removedCards.findIndex((rc) => removalKey(rc) === removalKey(row));
        // A generation on, so a merge takes it whole over the edited row (#501).
        const generation = (prism.removedCards[at]?.generation || 0) + 1;
        if (at >= 0) prism.removedCards.splice(at, 1);
        prism.removedCards.push({ ...row, generation });
      }
    }
  }
  renameCards(prism, fullNames);
  return {
    cards: deck.cards,
    markedCards: prism.markedCards || [],
    openRows: openRemovals(prism).map((row) => ({ ...row })),
    paintState: paintStates(prism),
    plans: prism.landPlans || {},
  };
}

/** Call after the save: remembers how each card the edit changed stood in `before` (startListEdit). */
export function finishListEdit(prism, deck, before) {
  const stored = getPrism(prism.id);
  if (!stored) return;
  const touchState = touchStates(stored);
  const marksThen = otherMarks(stored, deck.id);
  const marked = new Set(prism.markedCards || []);
  const cards = {};
  for (const name of new Set([...before.cards, ...deck.cards].map((c) => normalizeCardName(c.name)))) {
    const rows = rowsOf(before.cards, name);
    if (listState(rows) === listState(rowsOf(deck.cards, name))) continue;
    cards[name] = {
      rows,
      plan: before.plans[name],
      lostKeys: before.markedCards.filter((key) => cardOfKey(key) === name && !marked.has(key)),
      openRows: before.openRows.filter((row) => normalizeCardName(row.cardName) === name),
      paintState: before.paintState(name),
      otherMarks: marksThen(name),
      touchState: touchState(name),
    };
  }
  const others = load().filter((e) => e.prismId !== prism.id || e.deckId !== deck.id);
  const edits = Object.keys(cards).length ? [{ prismId: prism.id, deckId: deck.id, cards }, ...others] : others;
  try {
    localStorage.setItem(KEY, JSON.stringify(edits.slice(0, KEEP)));
  } catch {
    // Storage full or blocked: a restore costs marks as any other edit does.
  }
}
