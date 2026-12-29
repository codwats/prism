/**
 * Build a PRISM from an exported/backup JSON payload. Shared by the build
 * page's Import backup dialog (replaces the PRISM the file came from) and the profile
 * page's Restore from backup dialog (imports as a new PRISM).
 */

import { createPrism, createDeck, applyCommanderFallback, generateId } from './processor.js';
import { clampHex, cleanRemovedCard, isObject, isRemovedCardRow, validSlot } from '../core/utils.js';
import { cardRowKey } from './parser.js';
import { restorePrintings, withPrinting } from './printings.js';
import { cleanLandPlans } from './land-plan.js';
import { TOKEN_CHOICE_FIELDS, tokenChoiceKey } from './tokens.js';
import { HISTORY, cleanHistory } from './deck-history.js';
import { getAllPrisms } from './storage.js';

// The deckId of a Marks to Clear row no deck owns: a Pool mark's (#548) or a proxy mark's (#549).
const NO_DECK = ['pool', 'proxy'];

/** How many decks of a PRISM file are damaged: no deck row, or no card list. Never throws on a wrong file; buildPrismFromJson does. */
export const unreadableDecks = (jsonData) => [jsonData.prism?.decks || jsonData.decks].flat().filter((deck) => !Array.isArray(deck?.cards)).length;

/**
 * Validate and construct a PRISM object from parsed backup JSON.
 * @param {Object} jsonData - Parsed JSON (either `{ prism: {...} }` or the prism itself)
 * @param {Object} [options]
 * @param {boolean} [options.preserveId=true] - Keep the backup's prism id
 *   (overwrites any existing PRISM with that id) and the ids inside it, except
 *   one another PRISM on this device holds. Pass false to always create a new
 *   PRISM alongside existing ones, with new ids for everything inside it.
 * @returns {Object} A saveable PRISM
 * @throws on invalid format or empty deck list
 */
export function buildPrismFromJson(jsonData, { preserveId = true } = {}) {
  let prismData = null;
  if (jsonData.prism && jsonData.prism.decks) {
    prismData = jsonData.prism;
  } else if (jsonData.decks && Array.isArray(jsonData.decks)) {
    prismData = jsonData;
  } else {
    throw new Error('Invalid PRISM JSON format. Expected decks array.');
  }

  // A damaged file can hold null rows; drop them so the rest imports.
  const decks = (prismData.decks || []).filter(isObject);
  if (decks.length === 0) {
    throw new Error('No decks found in the imported file.');
  }

  // Untrusted file: clamp colors to strict hex before they reach
  // style="background-color: ${color}" in render code. Invalid → grey fallback.
  // Untrusted file (#435): ids reach data-* attributes, slots reach markup.
  // A kept id stays exactly (markedCards batch keys embed deck ids); any other
  // id gets one fresh id per original value, so every reference follows it.
  const remapped = new Map();
  const keepsId = (id) => typeof id === 'string' && /^[\w-]+$/.test(id);
  const safeId = (id) => {
    if (id == null || id === '') return id;
    if (preserveId && keepsId(id) && !taken.has(id)) return id;
    if (!remapped.has(id)) remapped.set(id, generateId());
    return remapped.get(id);
  };

  const newPrism = createPrism(prismData.name || 'Imported PRISM');
  if (preserveId && keepsId(prismData.id)) newPrism.id = prismData.id;
  // Deck and Planned swap ids are primary keys over every PRISM in the cloud: a
  // kept id that another PRISM holds would move its row to this one (#595).
  const taken = new Set(!preserveId ? [] : getAllPrisms().filter(p => p.id !== newPrism.id)
    .flatMap(p => [...(p.decks || []), ...(p.plannedSwaps || [])]).map(row => row?.id));
  newPrism.createdAt = prismData.createdAt || newPrism.createdAt;
  newPrism.updatedAt = new Date().toISOString();
  newPrism.markedCards = Array.isArray(prismData.markedCards) ? prismData.markedCards : [];
  // Timestamp stays createPrism()'s `now`: restore is a user act happening
  // now, so the restored value wins the next cloud merge (#145).
  newPrism.useDedicatedCommanderCopies = prismData.useDedicatedCommanderCopies || false;
  newPrism.useProxies = prismData.useProxies === true; // #547, timestamp as above
  newPrism.usePoolMarks = prismData.usePoolMarks === true; // #548, timestamp as above
  newPrism.useProxyMarks = prismData.useProxyMarks === true; // #549, timestamp as above
  // Untrusted file: card name -> whole positive copies (an array or string yields none).
  newPrism.proxies = Object.fromEntries(Object.entries(prismData.proxies || {})
    .filter(([, copies]) => Number.isInteger(copies) && copies > 0));
  newPrism.removedCards = (prismData.removedCards || []).filter(isRemovedCardRow).map(cleanRemovedCard).map(removed => ({
    ...removed,
    deckId: NO_DECK.includes(removed.deckId) ? removed.deckId : safeId(removed.deckId),
    ...(removed.splitGroup ? { splitGroup: {
      ...removed.splitGroup,
      id: safeId(removed.splitGroup.id),
      variants: removed.splitGroup.variants.map(v => ({ ...v, id: safeId(v.id) })),
    } } : {}),
  }));

  // Untrusted file: one row per card per deck with a numeric quantity, else
  // processCards double-stripes the card or derives a 0-copy batch (#425).
  // Repeated rows sum, as repeated decklist lines do (#413); any row's
  // commander flag or sleeve carries onto the merged row.
  const normalizeCards = (cards) => {
    const byName = new Map();
    for (const row of Array.isArray(cards) ? cards : []) {
      if (!row || typeof row.name !== 'string' || !row.name.trim()) continue;
      const n = Number(row.quantity);
      const quantity = Number.isInteger(n) && n > 0 ? n : 1;
      // processCards' card identity; a Sideboard row (#29) stays its own row
      const key = cardRowKey(row);
      const existing = byName.get(key);
      if (!existing) {
        const { printing, ...fields } = row;
        byName.set(key, { ...fields, quantity, ...withPrinting(printing) });
        continue;
      }
      existing.quantity += quantity;
      if (row.isCommander) existing.isCommander = true;
      if (row.sleeve && !existing.sleeve) existing.sleeve = row.sleeve;
    }
    return [...byName.values()];
  };

  newPrism[HISTORY] = {}; // savePrism stores it (#495)
  for (const deck of decks) {
    const deckCards = normalizeCards(deck.cards);
    const newDeck = createDeck({
      id: safeId(deck.id),
      name: deck.name,
      bracket: deck.bracket,
      color: clampHex(deck.color),
      stripePosition: validSlot(deck.stripePosition),
      splitGroupId: safeId(deck.splitGroupId) || null,
      cards: deckCards,
      createdAt: deck.createdAt,
      updatedAt: deck.updatedAt,
      cardsUpdatedAt: deck.cardsUpdatedAt,
      sourceUrl: typeof deck.sourceUrl === 'string' ? deck.sourceUrl : null
    });
    // Backup flags win; a pre-#147 backup's commander scalar is the fallback
    applyCommanderFallback(newDeck, deck.commander);
    newPrism.decks.push(newDeck);
    const history = cleanHistory(deck.history);
    if (history.length) newPrism[HISTORY][newDeck.id] = history;
  }

  restorePrintings(newPrism.decks);

  // Batch keys embed sorted participant deck ids (processCards); follow replaced ids and re-sort.
  if (remapped.size) {
    newPrism.markedCards = newPrism.markedCards.map(key => {
      if (typeof key !== 'string') return key;
      const at = key.indexOf('|#b|');
      const end = key.lastIndexOf('|');
      if (at < 0 || end <= at + 4) return key;
      // Whole ids only: a short id ("a") can be part of another one.
      let ids = `,${key.slice(at + 4, end)},`;
      for (const [from, to] of remapped) ids = ids.split(`,${from},`).join(`,${to},`);
      return `${key.slice(0, at + 4)}${ids.slice(1, -1).split(',').sort().join(',')}${key.slice(end)}`;
    });
  }

  const deckIds = new Set(newPrism.decks.map(d => d.id));
  newPrism.splitGroups = (prismData.splitGroups || [])
    .filter(isObject)
    .map(group => {
      const groupId = safeId(group.id);
      const explicit = (group.childDeckIds || []).map(safeId).filter(id => deckIds.has(id));
      const childDeckIds = explicit.length > 0
        ? explicit
        : newPrism.decks.filter(d => d.splitGroupId === groupId).map(d => d.id);
      if (childDeckIds.length === 0) return null;
      return {
        id: groupId,
        name: group.name,
        sideAPosition: validSlot(group.sideAPosition),
        sideAColor: clampHex(group.sideAColor),
        splitStyle: group.splitStyle || 'stripes',
        childDeckIds,
        createdAt: group.createdAt,
        updatedAt: group.updatedAt
      };
    })
    .filter(Boolean);

  // Untrusted file: Land plans (#625), their deck ids following the replaced ones.
  newPrism.landPlans = cleanLandPlans(prismData.landPlans, deckIds, safeId);

  // Untrusted file: keep only Planned swaps shaped like queueSwap writes them,
  // on a deck that came with the backup.
  const isText = (v) => typeof v === 'string' && v.length > 0;
  const isDate = (v) => isText(v) && !Number.isNaN(Date.parse(v));
  newPrism.plannedSwaps = (Array.isArray(prismData.plannedSwaps) ? prismData.plannedSwaps : [])
    .filter(swap => swap && isText(swap.id) && isText(swap.incoming) && deckIds.has(safeId(swap.deckId)))
    .map(swap => ({
      id: safeId(swap.id),
      incoming: swap.incoming,
      deckId: safeId(swap.deckId),
      copies: Number.isInteger(swap.copies) && swap.copies > 0 ? swap.copies : 1,
      ...(isText(swap.outgoing) ? { outgoing: swap.outgoing } : {}),
      ...(isText(swap.note) ? { note: swap.note } : {}),
      createdAt: isDate(swap.createdAt) ? swap.createdAt : newPrism.updatedAt,
      updatedAt: isDate(swap.updatedAt) ? swap.updatedAt : newPrism.updatedAt
    }));

  // Untrusted file: Token pack choices (#412) shaped like tokens.js writes
  // them. Oracle ids reach data-* attributes, so they must be plain ids; ids
  // and names stay inside the token_choices CHECKs, or every sync would fail.
  const isOracleId = (v) => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);
  // One cleaner per field of TOKEN_CHOICE_FIELDS; a hand-added entry whose
  // deck didn't come with the backup is dropped (deckId undefined).
  const cleanField = {
    deckId: (v) => { const id = safeId(v); return deckIds.has(id) ? id : undefined; },
    name: (v) => (isText(v) ? v.slice(0, 200) : 'Token'),
    included: (v) => v === true,
    pairedWith: (v) => (isOracleId(v) ? v : null),
    hidden: (v) => v === true,
  };
  newPrism.tokenChoices = [...(Array.isArray(prismData.tokenChoices) ? prismData.tokenChoices : [])
    .filter(c => c && Object.hasOwn(TOKEN_CHOICE_FIELDS, c.kind) && isOracleId(c.oracleId))
    .map(c => ({
      kind: c.kind,
      oracleId: c.oracleId,
      ...Object.fromEntries(Object.keys(TOKEN_CHOICE_FIELDS[c.kind]).map(field => [field, cleanField[field](c[field])])),
      updatedAt: isDate(c.updatedAt) ? c.updatedAt : newPrism.updatedAt
    }))
    .filter(c => c.kind !== 'added' || c.deckId !== undefined)
    // One choice per key (readers take the first match): a duplicate keeps the newer.
    .reduce((byKey, c) => {
      const kept = byKey.get(tokenChoiceKey(c));
      if (!kept || c.updatedAt > kept.updatedAt) byKey.set(tokenChoiceKey(c), c);
      return byKey;
    }, new Map())
    .values()];

  const validGroupIds = new Set(newPrism.splitGroups.map(g => g.id));
  for (const deck of newPrism.decks) {
    if (deck.splitGroupId && !validGroupIds.has(deck.splitGroupId)) {
      deck.splitGroupId = null;
    }
  }

  return newPrism;
}
