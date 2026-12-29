/**
 * Card printings (#624): the exact printing a player owns, one per card per
 * deck, on the deck's card rows as
 *   printing: { key, imported?, updatedAt }
 * `key` is `set/number` plus `/foil` or `/etched`, `imported` the key the
 * deck's list last gave, and `updatedAt` decides which deck's printing shows.
 * A printing never changes sharing, batches or marks: cards match by name.
 */
import { normalizeCardName } from './parser.js';

// Collector numbers hold letters, dashes and symbols (C21-263, 1560★). Keys
// come from decklists, backups and the cloud, and reach URLs and markup.
const KEY = /^[a-z0-9]{2,6}\/[^\s/?#%&"'<>|*\\]{1,20}(\/(foil|etched))?$/;

/** `{ printing }` to spread onto an imported card row, or `{}` when the source names none. */
export function importedPrinting(set, number, finish) {
  if (!set || !number) return {};
  const kind = /etched/i.test(finish || '') ? '/etched' : /^foil$/i.test(finish || '') ? '/foil' : '';
  return withPrinting({ key: `${String(set).toLowerCase()}/${number}${kind}` });
}

/** A printing from outside (a file, the cloud) with only the fields it may have, or undefined. */
export function cleanPrinting(printing) {
  const isKey = (key) => typeof key === 'string' && KEY.test(key);
  if (!isKey(printing?.key)) return undefined;
  const { key, imported, updatedAt } = printing;
  return {
    key,
    ...(isKey(imported) ? { imported } : {}),
    ...(typeof updatedAt === 'string' && Date.parse(updatedAt) ? { updatedAt } : {}),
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

const timeOf = (printing) => Date.parse(printing?.updatedAt) || 0;

/** The newest printing of each card in `rows`: normalized name -> printing. */
export function newestPrintings(rows) {
  const newest = new Map();
  for (const { name, printing } of rows) {
    if (!printing) continue;
    const card = normalizeCardName(name);
    if (!newest.has(card) || timeOf(printing) > timeOf(newest.get(card))) newest.set(card, printing);
  }
  return newest;
}

/** Now, or 1 ms after the newest of `printings` when another device's clock is ahead. */
const stampAfter = (printings) => new Date(Math.max(Date.now(), ...printings.map((p) => timeOf(p) + 1))).toISOString();

/**
 * A saved list's printings, `oldCards` being the deck's rows before it. A row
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
      card.printing = { ...had, imported: key };
    } else {
      card.printing = { key, imported: key, updatedAt: stampAfter([had]) };
    }
  }
}

/**
 * A hand pick: every deck's row of the card. Changes `prism`; the caller saves.
 * It leaves deck.updatedAt alone: decks merge whole by it, so a pick on one
 * device would undo another's list edit. Printings merge on their own time.
 */
export function setPrinting(prism, name, key) {
  const card = normalizeCardName(name);
  const rows = prism.decks.flatMap((d) => d.cards).filter((c) => normalizeCardName(c.name) === card);
  const updatedAt = stampAfter(rows.map((c) => c.printing));
  for (const row of rows) row.printing = { ...row.printing, key, updatedAt };
  prism.updatedAt = new Date().toISOString();
}

/**
 * A restored backup's printings count as set now, in the order the file had
 * them per card, so the next cloud merge does not undo the restore.
 */
export function restorePrintings(decks) {
  const rows = decks.flatMap((d) => d.cards).filter((c) => c.printing);
  const newest = newestPrintings(rows);
  const now = Date.now();
  for (const row of rows) {
    const age = timeOf(newest.get(normalizeCardName(row.name))) - timeOf(row.printing);
    row.printing = { ...row.printing, updatedAt: new Date(now - age).toISOString() };
  }
}

/** "C21 263, foil" */
export function printingLabel(key) {
  const { set, number, finish } = printingParts(key);
  return `${set.toUpperCase()} ${number}${finish ? `, ${FINISHES[finish].toLowerCase()}` : ''}`;
}

/**
 * Merged `decks` with each card's newest printing from any of the `sides`.
 * `imported` stays the merged deck's: it belongs to the list that won.
 */
export function mergePrintings(decks, sides) {
  return decks.map((deck) => {
    const newest = newestPrintings(sides.flatMap((side) => side.find((d) => d.id === deck.id)?.cards || []));
    if (!newest.size) return deck;
    return {
      ...deck,
      cards: deck.cards.map((card) => {
        const printing = newest.get(normalizeCardName(card.name));
        if (!printing || (card.printing && timeOf(printing) <= timeOf(card.printing))) return card;
        const imported = card.printing?.imported || printing.imported;
        return { ...card, printing: { ...printing, ...(imported ? { imported } : {}) } };
      }),
    };
  });
}
