/**
 * Shared utility functions.
 */

// A card's collector number, as part of a pattern (#624): letters, dashes and
// symbols too (C21-263, 1560★). It comes from decklists, backups and the cloud
// and reaches URLs and markup. Here because parser.js and printings.js import each other.
export const COLLECTOR_NUMBER = String.raw`[^\s/?#%&"'<>|*\\]{1,20}`;

/**
 * Get the "logical" deck count: standalone decks + split groups (each group = 1 deck).
 * Used for the header live count. Physical capacity is gated separately on the 48
 * stripe slots (see MAX_STRIPE_SLOTS / getUsedPositions in processor.js).
 */
export function getLogicalDeckCount(prism) {
  const standalone = prism.decks.filter(d => !d.splitGroupId).length;
  const groups = (prism.splitGroups || []).length;
  return standalone + groups;
}

/**
 * Debug logger. No-ops unless localStorage 'PRISM_DEBUG' is set (any truthy value).
 * Keeps developer trace logs out of the production console while leaving them
 * one localStorage flag away. Genuine console.error/warn are left untouched.
 */
export function debugLog(...args) {
  try {
    // eslint-disable-next-line no-console -- the one gated console.log
    if (localStorage.getItem('PRISM_DEBUG')) console.log(...args);
  } catch {
    // localStorage unavailable (private mode / blocked) — stay silent.
  }
}

/**
 * structuredClone of a PRISM that keeps its Symbol keys, as a spread does:
 * structuredClone drops them, and storage's read stamp is one (#499), so
 * savePrism can rebase a clone of a stale copy instead of saving it as is.
 */
export function clonePrism(prism) {
  const next = structuredClone(prism);
  for (const key of Object.getOwnPropertySymbols(prism)) next[key] = prism[key];
  return next;
}

/** Text as a search compares it: no case, accents or curly quotes. */
export const foldText = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').toLowerCase();

export function debounce(fn, ms = 150) {
  let t;
  return function(...args) { const ctx = this; clearTimeout(t); t = setTimeout(() => fn.apply(ctx, args), ms); };
}

/**
 * A wa-dropdown item chosen from the keyboard emits only `wa-select`, never
 * `click`, and menu actions here are click listeners on their items. Replay a
 * click for those. Links navigate and checkbox items toggle on their own, and
 * a pointer choice already clicked, so neither is replayed.
 */
export function clickItemsOnKeyboardSelect(dropdown) {
  let clicked = null;
  dropdown.addEventListener('click', (e) => { clicked = e.target.closest?.('wa-dropdown-item') || null; }, true);
  dropdown.addEventListener('wa-select', (e) => {
    const item = e.detail?.item;
    if (item && item !== clicked && !item.href && item.type !== 'checkbox') item.click();
    clicked = null;
  });
}

// Slots per side (Side A = 1-24, Side B = 25-48).
const SLOTS_PER_SIDE = 24;
// Anchor marker every Nth slot within each side.
const STRIPE_POSITION_ANCHOR_INTERVAL = 5;
// A card with this many or fewer visible marks is "sparse": every mark gets its
// exact slot number (not just anchors), since a lone stripe has no neighbours to
// count against. "Fewer than 6 marks" per the design decision.
export const STRIPE_SPARSE_MAX = 5;

function isValidPosition(position) {
  return Number.isFinite(position) && position >= 1 && position <= SLOTS_PER_SIDE * 2;
}

/**
 * Side-relative slot number (1-24) for any valid 1-48 position, or null.
 * Side A is 1-24, Side B is 25-48 → both map back to 1-24 on their own edge.
 * @param {number} position - Stripe position 1-48
 * @returns {string|null} Exact label string (e.g. "13") or null
 */
export function slotNumberLabel(position) {
  if (!isValidPosition(position)) return null;
  return String(position > SLOTS_PER_SIDE ? position - SLOTS_PER_SIDE : position);
}

/**
 * Side-relative slot number to overlay at "anchor" positions — every 5th slot
 * within each side (5/10/15/20 on Side A and Side B). Returns null for
 * non-anchor positions. Pure label logic; callers gate on the
 * stripeNumbersMode preference. Shared by the results table, card
 * preview, and printable guide so all three surfaces stay in parity.
 * @param {number} position - Stripe position 1-48
 * @returns {string|null} Label string (e.g. "10") or null
 */
export function stripePositionLabel(position) {
  if (!isValidPosition(position)) return null;
  const sideRelative = position > SLOTS_PER_SIDE ? position - SLOTS_PER_SIDE : position;
  return sideRelative % STRIPE_POSITION_ANCHOR_INTERVAL === 0 ? String(sideRelative) : null;
}

/**
 * Count a card's visible slot marks (stripes + dots), excluding invisible
 * 'membership' anchors which only carry deckId for deck-filter matching, and
 * the Pool (#548) and proxy (#549) marks, which have no slot to number.
 * @param {Array} stripes - card.stripes
 * @returns {number}
 */
export function countVisibleMarks(stripes) {
  if (!Array.isArray(stripes)) return 0;
  return stripes.reduce((n, s) => (!['membership', 'pool', 'proxy'].includes(s.markType) ? n + 1 : n), 0);
}

/**
 * Resolve the slot-number label for a stripe given whether the card is sparse.
 * Sparse → exact number on every mark (always-on). Otherwise → anchor label
 * (caller still gates this branch on the stripeNumbersMode preference).
 * @param {number} position - Stripe position 1-48
 * @param {{ exact: boolean }} opts
 * @returns {string|null}
 */
export function stripeNumberLabel(position, { exact } = {}) {
  return exact ? slotNumberLabel(position) : stripePositionLabel(position);
}

/**
 * Pass keys for the one-mark-at-a-time view: one `<name>|<deckName>` key per
 * distinct visible mark across the card's batches (#151). Empty for
 * non-repeated cards (single physical copy). Shared by the pass-view row
 * builder and isCardDone so the two can't drift.
 * @param {Object} card - Processed card ({ name, totalQuantity, batches })
 * @returns {string[]}
 */
export function passKeysForCard(card) {
  if (!card.batches || card.totalQuantity <= 1) return [];
  const deckNames = new Set();
  for (const batch of card.batches) {
    for (const s of batch.stripes) {
      if (s.markType === 'membership') continue;
      deckNames.add(s.deckName);
    }
  }
  return [...deckNames].map(n => `${card.name}|${n}`);
}

/**
 * The markedCards key of a row with one Done tick: a token row's `token:` key
 * (#412), a pass row's `<name>|<deckName>` (#151), else the card name. A
 * batch screen's key is its batchKey (SCRY) or batch.key (table).
 * @param {Object} card - Processed card, token row or pass row
 * @returns {string}
 */
export const rowDoneKey = (card) =>
  card.doneKey || (card.isPassRow ? `${card.displayName}|${card.deckName}` : card.name);

/**
 * The name a row's image is fetched and previewed by: a token row's
 * `token:<oracleId>` (#412), a pass row's card name, else the card name. A
 * card with a printing (#624) is `print:<set>/<number>|<front face name>`.
 * @param {Object} card
 * @returns {string}
 */
export const rowImageName = (card) => {
  const name = card.imageName || (card.isPassRow ? card.displayName : card.name);
  return card.printingKey ? `print:${card.printingKey.split('/').slice(0, 2).join('/')}|${name.split(' // ')[0]}` : name;
};

/**
 * Whether a processed card is fully marked ("done"), per #151:
 * - single-batch card: plain name key (unchanged legacy path)
 * - multi-batch card: every batch key marked. A legacy plain-name mark is
 *   deliberately NOT honored here — the old single checkbox never said which
 *   copies got which pen, so those cards present as undone.
 * - OR every pass key marked (one-mark-at-a-time view)
 * - OR, for basics with no pass keys, every legacy per-deck Side A key marked
 *   (pre-batch shape, retained so existing Forest|DeckName marks keep counting)
 * Shared by the Marked progress stat and the undone-list exports so all
 * surfaces agree on what "done" means.
 * @param {Object} card - Processed card ({ name, isBasicLand, stripes, batches })
 * @param {Set<string>} markedSet - markedCards as a Set
 * @returns {boolean}
 */
export function isCardDone(card, markedSet) {
  // A token row (#412) has one `token:` key, re-keyed whenever its decks or pairing change.
  if (card.isToken) return markedSet.has(rowDoneKey(card));
  const batches = card.batches || [];
  const multiBatch = batches.length > 1;
  if (!multiBatch && markedSet.has(card.name)) return true;
  if (multiBatch && batches.every(b => markedSet.has(b.key))) return true;
  const passKeys = passKeysForCard(card);
  if (passKeys.length > 0 && passKeys.every(k => markedSet.has(k))) return true;
  // Pass keys, when present, already cover every legacy Side A key plus any
  // child-mark pass the Side A keys would miss (#418).
  if (card.isBasicLand && passKeys.length === 0) {
    const sideAKeys = (card.stripes || [])
      .filter(s => s.side === 'a')
      .map(s => `${card.name}|${s.deckName}`);
    if (sideAKeys.length > 0 && sideAKeys.every(k => markedSet.has(k))) return true;
  }
  return false;
}

/**
 * Done batches over total batches ("1/4") for a multi-batch card's parent row
 * (#452). Derived from batch keys only, never clickable, never a mark union.
 * @param {Object} card - Processed card with `batches`
 * @param {Set<string>} markedSet
 * @returns {{ done: number, total: number }}
 */
export function batchTally(card, markedSet) {
  const batches = card.batches || [];
  return { done: batches.filter(b => markedSet.has(b.key)).length, total: batches.length };
}

/**
 * Mark a single-batch card Done: its plain name plus its batch key (#382), so
 * Sleeve up can tell when the card later gains copies. The card's other batch
 * keys are dropped: they would count as sleeves in hand on top of this one.
 * @returns {{ markedCards: string[], unmarkedKeys: string[] }} unmarkedKeys:
 *   the keys dropped (savePrism records the un-mark for sync, #500).
 */
export function markSingleBatchDone(markedCards, name, batchKey) {
  const stale = (k) => k.startsWith(`${name}|#b|`) && k !== batchKey;
  return {
    markedCards: [...new Set([...markedCards.filter((k) => !stale(k)), name, batchKey])],
    unmarkedKeys: markedCards.filter(stale),
  };
}

export function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A sync date as the reader sees it: "12 March", with the year added only
 * when it isn't the current one — a paused copy from a previous year must not
 * read as a fortnight old.
 * @param {string} isoDate
 * @returns {string}
 */
function formatSyncDate(isoDate) {
  const date = new Date(isoDate);
  const options = { day: 'numeric', month: 'long' };
  if (date.getFullYear() !== new Date().getFullYear()) options.year = 'numeric';
  return date.toLocaleDateString(undefined, options);
}

/**
 * The dated half of the paused-sync notice, shared by build.html and the
 * profile page. CONTEXT.md fixes this wording — paused, never frozen or
 * locked, and always with the date — so it lives in one place rather than in
 * two copies free to drift.
 * @param {string} isoDate - When the cloud copy is from
 * @returns {string}
 */
export function pausedSyncDetail(isoDate) {
  return `Your collection is safe; the last synced copy is from ${formatSyncDate(isoDate)}.`;
}

/**
 * Clamp an untrusted color to strict #RRGGBB: colors reach inline style
 * strings. Anything else becomes grey (#572).
 */
export function clampHex(c) {
  return typeof c === 'string' && /^#[0-9A-Fa-f]{6}$/.test(c) ? c : '#888888';
}

/** Most copies of one card a list, a removal row or a loop over copies counts. */
export const MAX_COPIES = 9999;

/** A slot is a whole number from 1 to 48. Anything else is undefined: slots reach markup (#435). */
export const validSlot = (n) => (Number.isInteger(n) && isValidPosition(n) ? n : undefined);

/**
 * A removedCards row from a file or the cloud, with its slots, colors and copy
 * counts made safe to render and to loop over. Adds no field the row lacks.
 */
export function cleanRemovedCard(row) {
  const clean = { ...row };
  if ('stripePosition' in row) clean.stripePosition = validSlot(row.stripePosition) ?? null;
  if ('deckColor' in row) clean.deckColor = clampHex(row.deckColor);
  for (const key of ['previousQuantity', 'newQuantity', 'clearedQuantity', 'deckQuantity', 'reusedQuantity']) {
    if (key in row) clean[key] = Number.isInteger(row[key]) ? Math.min(Math.max(row[key], 0), MAX_COPIES) : undefined;
  }
  if ('goneMarks' in row) {
    clean.goneMarks = Object.fromEntries(Object.entries(isObject(row.goneMarks) ? row.goneMarks : {})
      .filter(([, gone]) => isObject(gone) && Number.isInteger(gone.copies) && gone.copies > 0)
      .map(([mark, { copies, at }]) => [mark, { copies: Math.min(copies, MAX_COPIES), at }]));
  }
  if (row.splitGroup) {
    clean.splitGroup = {
      ...row.splitGroup,
      sideAPosition: validSlot(row.splitGroup.sideAPosition) ?? null,
      sideAColor: clampHex(row.splitGroup.sideAColor),
      variants: (Array.isArray(row.splitGroup.variants) ? row.splitGroup.variants : []).filter(isObject)
        .map((v) => ({ ...v, stripePosition: validSlot(v.stripePosition) ?? null, color: clampHex(v.color) })),
    };
  }
  return clean;
}

/** A null or non-object entry in a saved or imported list is dropped, not read (#587). */
export const isObject = (row) => typeof row === 'object' && row !== null;

/** A removedCards row without a card name is malformed: merge and import skip it. */
export const isRemovedCardRow = (row) => typeof row?.cardName === 'string' && row.cardName !== '';
