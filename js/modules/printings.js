/**
 * Card printings (#624): the exact printing a player owns, one per card per
 * deck, on the deck's card rows as
 *   printing: { key, updatedAt, imported?, importedAt? }
 * `key` is `set/number` plus `/foil` or `/etched`, and `updatedAt` decides which
 * deck's printing shows. `imported` is the key the deck's list last gave, at
 * `importedAt`: a merge must keep the last import, whichever deck save wins.
 * A printing never changes sharing, batches or marks: cards match by name.
 */
import { COLLECTOR_NUMBER } from '../core/utils.js';
import { normalizeCardName } from './parser.js';

const KEY = new RegExp(`^[a-z0-9]{2,6}/${COLLECTOR_NUMBER}(/(foil|etched))?$`);

/** The key of a printing as a source or Scryfall names it, or undefined. */
export function printingKey(set, number, finish) {
  if (!set || !number) return undefined;
  const kind = /etched/i.test(finish || '') ? '/etched' : /^foil$/i.test(finish || '') ? '/foil' : '';
  const key = `${String(set).toLowerCase()}/${number}${kind}`;
  return KEY.test(key) ? key : undefined;
}

/** `{ printing }` to spread onto an imported card row, or `{}` when the source names none. */
export const importedPrinting = (set, number, finish) => withPrinting({ key: printingKey(set, number, finish) });

/** A printing from outside (a file, the cloud) with only the fields it may have, or undefined. */
export function cleanPrinting(printing) {
  const isKey = (key) => typeof key === 'string' && KEY.test(key);
  if (!isKey(printing?.key)) return undefined;
  const { key, updatedAt, imported, importedAt } = printing;
  const isTime = (time) => typeof time === 'string' && Date.parse(time) > 0;
  return {
    key,
    ...(isTime(updatedAt) ? { updatedAt } : {}),
    ...(isKey(imported) ? { imported, ...(isTime(importedAt) ? { importedAt } : {}) } : {}),
  };
}

/** The same, to spread onto a card row. */
export function withPrinting(value) {
  const printing = cleanPrinting(value);
  return printing ? { printing } : {};
}

/** What each finish of a printing key is called; a key without one is a normal card. */
export const FINISHES = { '': 'Normal', foil: 'Foil', etched: 'Etched foil' };

export function printingParts(key) {
  const [set, number, finish = ''] = key.split('/');
  return { set, number, finish };
}

/** Gives each card the printing most of its copies in `listed` (the import's own rows) are. */
export function pickMostCopies(cards, listed) {
  const byName = new Map();
  for (const { name, quantity, printing } of listed) {
    if (!printing) continue;
    const card = normalizeCardName(name);
    const copies = byName.get(card) || byName.set(card, new Map()).get(card);
    copies.set(printing.key, (copies.get(printing.key) || 0) + quantity);
  }
  for (const card of cards) {
    delete card.printing;
    const [most] = [...(byName.get(normalizeCardName(card.name)) || [])].sort((a, b) => b[1] - a[1]);
    if (most) card.printing = { key: most[0] };
  }
}

const timeOf = (printing, field = 'updatedAt') => Date.parse(printing?.[field]) || 0;

/** The newest printing of each card in `rows`, by `field`: normalized name -> printing. */
export function newestPrintings(rows, field) {
  const newest = new Map();
  for (const { name, printing } of rows) {
    if (!printing) continue;
    const card = normalizeCardName(name);
    if (!newest.has(card) || timeOf(printing, field) > timeOf(newest.get(card), field)) newest.set(card, printing);
  }
  return newest;
}

/** Now, or 1 ms after the newest time in `printings` when another device's clock is ahead. */
const stampAfter = (printings) => new Date(Math.max(Date.now(), ...printings.flatMap((p) => [timeOf(p) + 1, timeOf(p, 'importedAt') + 1]))).toISOString();

/**
 * A saved list's printings, `oldCards` being the deck's rows before it (none
 * for a new deck, whose printings are only stamped as imported). A row
 * without one keeps the deck's. A hand pick stays unless the list's printing
 * is not the one the last import gave. A pick on a deck no import gave a
 * printing for stays too: the source did not change, it was just not read.
 */
export function keepPrintings(oldCards, newCards) {
  const old = newestPrintings(oldCards);
  for (const card of newCards) {
    const had = old.get(normalizeCardName(card.name));
    const key = card.printing?.key;
    if (!key) {
      if (had) card.printing = { ...had };
    } else if (had && (had.imported || key) === key) {
      card.printing = { ...had, imported: key, importedAt: stampAfter([had]) };
    } else {
      const now = stampAfter([had]);
      card.printing = { key, updatedAt: now, imported: key, importedAt: now };
    }
  }
}

/**
 * A hand pick: every deck's row of the card. Changes `prism`; the caller saves.
 * It leaves deck.updatedAt alone: decks merge whole by it, so a pick on one
 * device would undo another's list edit. Printings merge on their own time,
 * so the pick is stamped after `stored`'s too, the PRISM as storage has it now.
 */
export function setPrinting(prism, name, key, stored) {
  const card = normalizeCardName(name);
  const rowsIn = (decks = []) => decks.flatMap((d) => d.cards).filter((c) => normalizeCardName(c.name) === card);
  const rows = rowsIn(prism.decks);
  const updatedAt = stampAfter([...rows, ...rowsIn(stored?.decks)].map((c) => c.printing));
  for (const row of rows) row.printing = { ...row.printing, key, updatedAt };
  prism.updatedAt = new Date().toISOString();
}

/**
 * A restored backup's printings count as set now, a millisecond apart in the
 * order the file had them, so the next cloud merge undoes none of them.
 */
export function restorePrintings(decks) {
  const rows = decks.flatMap((d) => d.cards).filter((c) => c.printing);
  const order = new Map([...new Set(rows.map((c) => timeOf(c.printing)))].sort((a, b) => a - b).map((time, i) => [time, i]));
  const now = Date.now();
  for (const row of rows) {
    row.printing = {
      ...row.printing,
      updatedAt: new Date(now + order.get(timeOf(row.printing))).toISOString(),
      ...(row.printing.imported ? { importedAt: new Date(now).toISOString() } : {}),
    };
  }
}

/** "C21 263, foil" */
export function printingLabel(key) {
  const { set, number, finish } = printingParts(key);
  return `${set.toUpperCase()} ${number}${finish ? `, ${FINISHES[finish].toLowerCase()}` : ''}`;
}

/** A Land plan batch's own printings (#625): "2 × C21 263, 1 in the deck's printing". */
export function batchPrintsLabel({ prints, copyCount }) {
  const own = copyCount - prints.reduce((n, p) => n + p.copies, 0);
  return [...prints.map((p) => `${p.copies} × ${printingLabel(p.key)}`), ...(own > 0 ? [`${own} in the deck's printing`] : [])].join(', ');
}

/** Whether every copy of a batch has a printing from its Land plan, so the deck's own shows on none. */
export const allPlanned = (batch) => !!batch?.prints && batch.prints.reduce((n, p) => n + p.copies, 0) >= batch.copyCount;

/**
 * A row or screen for one batch, showing its Land plan printing (the first) in
 * place of the deck's, with `prints` and `copyCount` for the label.
 */
export const withBatchPrints = (row, batch) => (batch?.prints
  ? { ...row, printingKey: batch.prints[0].key, prints: batch.prints, copyCount: batch.copyCount }
  : row);

/**
 * Merged `decks` with each card's newest printing, and newest import, from any
 * of the `sides`.
 */
export function mergePrintings(decks, sides) {
  return decks.map((deck) => {
    // The merged deck first: it wins a tie.
    const rows = [deck, ...sides.map((side) => side.find((d) => d.id === deck.id))].flatMap((d) => d?.cards || []);
    const newest = newestPrintings(rows);
    const lastImports = newestPrintings(rows.filter((c) => c.printing?.imported), 'importedAt');
    if (!newest.size) return deck;
    return {
      ...deck,
      cards: deck.cards.map((card) => {
        const name = normalizeCardName(card.name);
        if (!newest.has(name)) return card;
        const { key, updatedAt } = newest.get(name);
        const { imported, importedAt } = lastImports.get(name) || {};
        return { ...card, ...withPrinting({ key, updatedAt, imported, importedAt }) };
      }),
    };
  });
}
