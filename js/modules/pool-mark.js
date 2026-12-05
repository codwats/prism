/**
 * Pool mark (#548): a dot painted through a jig hole on every sleeve of a
 * pool batch, so a deck can be broken up quickly. Shown while the PRISM's
 * Pool marks toggle (`usePoolMarks`) is on. Its Done tick is a markedCards
 * key per batch, apart from the stripe Done gate, so isCardDone never sees it.
 */

export const POOL_MARK_COLOR = '#EEEEEE'; // White: one fixed colour, no setting

// A render-only mark, never in processCards output: Swap costs, Sleeve reuse
// and the stripe rows of Marks to Clear never count it (a stale one gets its
// own row, trackStalePoolMarks). Position Infinity sorts it after every slot.
export const POOL_MARK = Object.freeze({
  markType: 'pool', side: 'b', position: Infinity, color: POOL_MARK_COLOR, deckName: 'Pool mark',
});

// The legend line, the same wherever the Pool mark is listed.
export const POOL_MARK_TEXT = 'White Pool mark, Side B, at the end away from Slot 1';

/**
 * A pool batch's Pool mark Done key, shaped like the stripe Done key: the card
 * name while the card has one batch, so a deck joining or leaving the batch
 * keeps the tick (trackStalePoolMarks retires it once more copies need the
 * mark); else the batch key, which re-keys with its decks and copies.
 */
export const poolMarkKey = (card, batch) => (card.batches.length === 1 ? poolNameKey(card.name) : `pool:${batch.key}`);

/** The tick of a one-batch card's Pool mark. */
export const poolNameKey = (name) => `pool:${name}`;

/** Whether a markedCards key is one of the card's Pool mark ticks: its name tick or a batch tick. */
export const isPoolTickOf = (key, name) => key === poolNameKey(name) || key.startsWith(`${poolNameKey(name)}|#b|`);

/**
 * A row's marks plus the Pool mark when it shows one: a pool batch, or a
 * single-batch card whose batch is pool, in a PRISM with Pool marks on.
 * Pass rows, token rows and multi-batch parents have none.
 */
export function marksWithPool(prism, row) {
  return hasPoolMark(prism, row) ? [...row.stripes, POOL_MARK] : row.stripes;
}

/** Whether a row shows the Pool mark: see marksWithPool. */
export function hasPoolMark(prism, row) {
  // A token row (#412) has processCards' batches, but a token is not a sleeve.
  return !!prism?.usePoolMarks && !row.isToken && !!(row.isPool ?? (row.batches?.length === 1 && row.batches[0].isPool));
}
