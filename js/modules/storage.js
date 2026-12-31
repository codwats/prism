/**
 * PRISM Storage Module
 * Handles localStorage persistence with Supabase sync when authenticated
 */

import { DEFAULT_COLORS, formatSlotLabel, getNextStripePosition, getNextVariantPosition, isDotVariant, processCards } from './processor.js';
import { cleanBaseList, fullCards, likelyBase, moveToBase, ownCards, runsWholeBase } from './base-list.js';
import { copiesOf, countsDeckCopies, mergeGoneMarks, removalKey, removalOpenCopies, rowDeckCopies, unsplitWithRemovals, clearReturnedRemovals, trackStaleProxyMarks } from './swap.js';
import { renamedAs, shareFullNames } from './card-names.js';
import { cleanLandPlans } from './land-plan.js';
import { TOKEN_CHOICE_FIELDS, tokenChoiceKey } from './tokens.js';
import { getSupabase, isConfigured } from './supabase-client.js';
import { getCurrentUser } from './auth.js';
import { isEntitled } from './billing.js';
import { showToast } from '../core/notifications.js';
import { debugLog, clampHex, cleanRemovedCard, isObject, isRemovedCardRow, validSlot } from '../core/utils.js';
import { PRISM_SELECT } from './prism-select.js';
import { cleanHistory, recordDeckHistory, updateDeckHistory, shrinkDeckHistory, historyToSync } from './deck-history.js';
import { mergePrintings, withPrinting } from './printings.js';
import { claimSurplus, mergeSurplus, surplusToSync } from './surplus.js';

const STORAGE_KEY = 'prism_data';
const CURRENT_VERSION = 2;
// token_choices columns a kind doesn't use; deck_id is in the primary key, so '' not NULL.
const TOKEN_CHOICE_EMPTY_ROW = Object.fromEntries(
  Object.values(TOKEN_CHOICE_FIELDS).flatMap(Object.values).map(column => [column, column === 'deck_id' ? '' : null])
);

/**
 * Get the default storage structure
 * @returns {Object} Default storage object
 */
function getDefaultStorage() {
  return {
    version: CURRENT_VERSION,
    currentPrismId: null,
    prisms: {},
    preferences: {
      colorScheme: 'auto',
      defaultColors: [...DEFAULT_COLORS],
      stripeStartCorner: 'top-right',
      showStripePositionNumbers: false
    },
    syncState: {
      prismBaselines: {},
      deletedPrisms: {}
    }
  };
}

function readRawStorage() {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch (error) {
    console.error('Error loading PRISM data:', error);
    return null;
  }
}

/**
 * Load data from localStorage
 * @param {string|null} [raw] - The stored string, when the caller already read it
 * @returns {Object} The stored data or default structure
 */
export function loadStorage(raw = readRawStorage()) {
  try {
    if (!raw) {
      return getDefaultStorage();
    }

    const data = JSON.parse(raw);

    // Handle version migrations
    if (data.version !== CURRENT_VERSION) {
      return migrateStorage(data);
    }

    ensureSyncState(data);
    foldLegacyUnmarks(data);
    return data;
  } catch (error) {
    console.error('Error loading PRISM data:', error);
    return getDefaultStorage();
  }
}

/**
 * Save data to localStorage
 * @param {Object} data - The data to save
 */
export function saveStorage(data) {
  const raw = JSON.stringify(data);
  for (;;) {
    try {
      localStorage.setItem(STORAGE_KEY, raw);
      break;
    } catch (error) {
      if (shrinkDeckHistory()) continue; // full: deck history gives way first (#495)
      console.error('Error saving PRISM data:', error);
      throw new Error('Failed to save data. LocalStorage may be full.');
    }
  }
  // Every write lands here (edits, marks, cloud merges); the nav's Extras count listens
  if (typeof window !== 'undefined') window.dispatchEvent?.(new Event('prism:saved'));
  return raw;
}

/**
 * Migrate storage from older versions
 * @param {Object} data - The old data
 * @returns {Object} Migrated data
 */
function migrateStorage(data) {
  const migrated = {
    ...getDefaultStorage(),
    ...data,
    syncState: {
      ...getDefaultStorage().syncState,
      ...(data.syncState || {})
    },
    version: CURRENT_VERSION
  };

  saveStorage(migrated);
  return migrated;
}

function ensureSyncState(storage) {
  if (!storage.syncState) {
    storage.syncState = getDefaultStorage().syncState;
  }

  storage.syncState.prismBaselines = storage.syncState.prismBaselines || {};
  storage.syncState.deletedPrisms = storage.syncState.deletedPrisms || {};

  return storage.syncState;
}

// Before #500 an un-mark waited for sync as a tombstone in this device's
// baseline (unmarkedCards). One left over joins the PRISM's markTimes, so it
// syncs like any other un-mark.
function foldLegacyUnmarks(storage) {
  for (const [prismId, baseline] of Object.entries(storage.syncState.prismBaselines)) {
    if (!baseline.unmarkedCards) continue;
    const prism = storage.prisms[prismId];
    if (prism) {
      const marked = new Set(prism.markedCards || []);
      const unmarks = Object.entries(baseline.unmarkedCards).filter(([key]) => !marked.has(key));
      prism.markTimes = newerTimes(Object.fromEntries(unmarks), prism.markTimes);
    }
    delete baseline.unmarkedCards;
  }
}

function getPrismBaseline(storage, prismId) {
  const syncState = ensureSyncState(storage);

  if (!syncState.prismBaselines[prismId]) {
    syncState.prismBaselines[prismId] = {
      updatedAt: null,
      deckUpdatedAts: {},
      splitGroupUpdatedAts: {},
      deletedDecks: {},
      deletedSplitGroups: {},
      plannedSwapUpdatedAts: {},
      deletedPlannedSwaps: {}
    };
  }

  const baseline = syncState.prismBaselines[prismId];
  baseline.deckUpdatedAts = baseline.deckUpdatedAts || {};
  baseline.splitGroupUpdatedAts = baseline.splitGroupUpdatedAts || {};
  baseline.deletedDecks = baseline.deletedDecks || {};
  baseline.deletedSplitGroups = baseline.deletedSplitGroups || {};
  baseline.plannedSwapUpdatedAts = baseline.plannedSwapUpdatedAts || {};
  baseline.deletedPlannedSwaps = baseline.deletedPlannedSwaps || {};
  baseline.deletedDeckCopies = baseline.deletedDeckCopies || {};

  return baseline;
}

function getTimestampMs(value) {
  const ms = value ? new Date(value).getTime() : 0;
  return Number.isFinite(ms) ? ms : 0;
}

// time, or 1 ms after floor when time is not later (another device's clock ahead).
function stampAfter(time, floor) {
  const floorMs = getTimestampMs(floor);
  return getTimestampMs(time) > floorMs ? time : new Date(floorMs + 1).toISOString();
}

// What the slot repair stamps a deck or group it moves (#596): just after the version
// it moved, not the clock, so a delete made after that version still wins. Plus the
// slot, so two devices that pick different slots never stamp alike and end on one.
// In steps of 3 ms: a rename steps 2 (card-names.js), so it never shares a date with
// a repair of the same version.
function slotMoveStamp(updatedAt, slot) {
  return new Date(getTimestampMs(updatedAt) + 3 * slot).toISOString();
}

// Where a player's change to `version` starts on a clock that is behind it (148 ms on):
// past every date a repair or rename gives that version, renamed and repaired too
// (so 49, not 48). An edit of a repaired deck is then past a delete of the deck
// before the repair, as it is when the clocks are right.
export const stampPlayer = (time, version) => stampAfter(time, slotMoveStamp(version, 49));

function getEntityUpdatedAt(entity, fallback = null) {
  return entity?.updatedAt || fallback || null;
}

function uniqueById(items = []) {
  const map = new Map();

  for (const item of items) {
    if (item?.id) {
      map.set(item.id, item);
    }
  }

  return [...map.values()];
}

function normalizeSplitGroups(prism, splitGroups, decks) {
  const groupChildDeckIds = new Map();

  for (const deck of decks || []) {
    if (!deck?.splitGroupId) continue;

    if (!groupChildDeckIds.has(deck.splitGroupId)) {
      groupChildDeckIds.set(deck.splitGroupId, []);
    }

    groupChildDeckIds.get(deck.splitGroupId).push(deck.id);
  }

  return uniqueById(splitGroups)
    .map(group => ({
      ...group,
      childDeckIds: (() => {
        const stored = Array.isArray(group.childDeckIds) ? group.childDeckIds : [];
        const derived = groupChildDeckIds.get(group.id) || [];
        const filtered = stored.filter(id => derived.includes(id));
        const filteredSet = new Set(filtered);
        return [...filtered, ...derived.filter(id => !filteredSet.has(id))];
      })(),
      updatedAt: group.updatedAt || prism.updatedAt || prism.createdAt || null
    }))
    .filter(group => group.childDeckIds.length > 0);
}

// When the player last changed it: giving a card its full name (card-names.js,
// #598) dates the deck to reach other devices, but is no edit that beats theirs.
function getEditedAt(entity, fallback) {
  const { renamed } = entity;
  return renamed?.at && renamed.at === entity.updatedAt ? renamed.from : getEntityUpdatedAt(entity, fallback);
}

function pickNewerEntity(localEntity, cloudEntity, localFallback, cloudFallback) {
  const localUpdatedAt = getEntityUpdatedAt(localEntity, localFallback);
  const cloudUpdatedAt = getEntityUpdatedAt(cloudEntity, cloudFallback);

  return getTimestampMs(localUpdatedAt) >= getTimestampMs(cloudUpdatedAt)
    ? localEntity
    : cloudEntity;
}

function mergeEntityCollection({
  localItems = [],
  cloudItems = [],
  baselineUpdatedAts = {},
  deletedLocally = {},
  localFallback = null,
  cloudFallback = null
}) {
  const localMap = new Map(localItems.filter(item => item?.id).map(item => [item.id, item]));
  const cloudMap = new Map(cloudItems.filter(item => item?.id).map(item => [item.id, item]));
  const ids = new Set([...localMap.keys(), ...cloudMap.keys()]);
  const merged = [];

  for (const id of ids) {
    const localItem = localMap.get(id);
    const cloudItem = cloudMap.get(id);

    if (localItem && cloudItem) {
      const baselineUpdatedAt = baselineUpdatedAts[id];
      const localUpdatedAt = getEditedAt(localItem, localFallback);
      // Local was edited since last known-good sync → prefer local.
      // Guards against server-clock-ahead skew where the server trigger stamps
      // updated_at = now() (server time), making cloud.updatedAt > local.updatedAt
      // even though local has newer user changes.
      if (baselineUpdatedAt && getTimestampMs(localUpdatedAt) > getTimestampMs(baselineUpdatedAt)) {
        merged.push(localItem);
      } else {
        merged.push(pickNewerEntity(localItem, cloudItem, localFallback, cloudFallback));
      }
      continue;
    }

    if (localItem) {
      const baselineUpdatedAt = baselineUpdatedAts[id];
      const localUpdatedAt = getEditedAt(localItem, localFallback);

      if (!baselineUpdatedAt || getTimestampMs(localUpdatedAt) > getTimestampMs(baselineUpdatedAt)) {
        merged.push(localItem);
      }

      continue;
    }

    const deletedAt = deletedLocally[id];
    const cloudUpdatedAt = getEntityUpdatedAt(cloudItem, cloudFallback);

    if (!deletedAt || getTimestampMs(cloudUpdatedAt) > getTimestampMs(deletedAt)) {
      merged.push(cloudItem);
    }
  }

  return uniqueById(merged);
}

// The stored PRISM a read handed out. A save from a snapshot older than
// storage (an open build page across a background merge or another tab's
// save, #499) rebases its own changes onto storage rather than deleting what
// it never saw. A Symbol rides the processor's spreads and never reaches JSON.
// The stamp keeps the storage string the read came from: a save compares it
// as is and parses the base only once storage has moved on.
const READ_AS = Symbol('prismReadAs');

function stampRead(prism, raw) {
  if (prism) prism[READ_AS] = { raw, base: () => loadStorage(raw).prisms[prism.id] };
  return prism;
}

// Key order never counts: a merge rebuilds the same objects in another order.
const stable = value => JSON.stringify(value, (key, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
  : v));
const same = (a, b) => stable(a) === stable(b);

// ---- Base lists in a merge (#644, docs/agents/sync.md) ----
// A deck reads right only against the Base list it was built on, and a Base list
// save rewrites every deck in the group. So beside its cards a Base list keeps
//   rewrites: { [deckId]: { from, at } }  the deck's version `at` is a rewrite, by
//     a Base list save or a merge; a player last changed the deck itself `from`
//   first: { cards, updatedAt }  the Base list as made, once it has been edited
// A group that stopped using its Base list keeps all of it as `stoppedBaseList`,
// with `stoppedAt`, so an edit another device made to it still reaches the decks.
const baseRecord = group => group?.baseList || group?.stoppedBaseList;
const firstBase = record => record.first || record;
const laterTime = (a, b) => (getTimestampMs(b) > getTimestampMs(a) ? b : a);

// The rewrite a deck's version is, bar a slot repair or a rename since (all
// within the 148 ms a player's change keeps clear of, stampPlayer).
function rewriteOf(record, deck) {
  const rewrite = record?.rewrites?.[deck.id];
  const since = getTimestampMs(deck.updatedAt) - getTimestampMs(rewrite?.at);
  return rewrite && since >= 0 && since < 148 ? rewrite : undefined;
}

// Before a save: records what it did to a Base list, for the merges to come.
// Rewrites the caller's groups and decks, as recordLocalPrismChanges does.
function noteBaseChanges(previousPrism, nextPrism) {
  const before = previousPrism && renamedAs(previousPrism, nextPrism);
  for (const group of nextPrism.splitGroups || []) {
    const old = before?.splitGroups?.find(g => g.id === group.id);
    if (!old || same([old.baseList], [group.baseList])) continue;
    const was = baseRecord(old);
    const from = old.baseList?.cards;
    const to = group.baseList?.cards;
    if (from && to) {
      group.baseList = {
        ...group.baseList,
        updatedAt: stampAfter(group.baseList.updatedAt, was.updatedAt),
        first: was.first || { cards: was.cards, updatedAt: was.updatedAt },
        rewrites: { ...was.rewrites }
      };
    } else if (to) {
      group.baseList = { ...group.baseList, updatedAt: stampAfter(group.baseList.updatedAt, was?.stoppedAt), rewrites: { ...was?.rewrites } };
      delete group.stoppedBaseList;
    } else {
      group.stoppedBaseList = { ...was, stoppedAt: stampAfter(group.updatedAt, was.updatedAt), rewrites: { ...was.rewrites } };
    }
    // Only a rewrite: the prior deck rebuilt on the new Base list, whatever sleeve
    // a base card is in. Starting or stopping changes no list, and clears the decks' links.
    const content = deck => deckContent(from && to ? { ...deck, cards: ownCards(deck.cards, to) } : { ...deck, sourceUrl: null }) + deck.stripePosition;
    const onlyRewritten = (deck, prior) => (from && to
      ? runsWholeBase(deck.cards, to) && content(deck) === content({ ...prior, cards: fullCards(to, ownCards(prior.cards, from)) })
      : content(deck) === content(prior));
    for (const deck of nextPrism.decks) {
      const prior = deck.splitGroupId === group.id && before.decks.find(d => d.id === deck.id);
      if (!prior || deck.updatedAt === prior.updatedAt || !onlyRewritten(deck, prior)) continue;
      baseRecord(group).rewrites[deck.id] = { from: rewriteOf(was, prior)?.from || getEditedAt(prior, previousPrism.updatedAt), at: deck.updatedAt };
    }
  }
  // A player's change on a clock just behind the rewrite's would read as part of it
  // (rewriteOf). Moved from its own date, so two devices' changes keep their order.
  for (const deck of nextPrism.decks || []) {
    const prior = previousPrism?.decks?.find(d => d.id === deck.id);
    if (!prior || [prior.updatedAt, deck.renamed?.at].includes(deck.updatedAt)) continue;
    const rewrite = rewriteOf(baseRecord(nextPrism.splitGroups?.find(g => g.id === deck.splitGroupId)), deck);
    if (rewrite && rewrite.at !== deck.updatedAt) deck.updatedAt = stampPlayer(deck.updatedAt, deck.updatedAt);
  }
}

// A side's decks with each rewrite dated by the player's last change to that
// deck: an edit or a delete of the Cartridge on the other device then wins over
// it. Not when the other side lacks the group: a Base list edit is an edit of the
// whole group, which brings it back from an earlier Unsplit.
function datedByPlayer(side, other) {
  const shared = new Map((side.splitGroups || []).filter(group => other.splitGroups?.some(g => g.id === group.id))
    .map(group => [group.id, baseRecord(group)]));
  return (side.decks || []).map(deck => {
    const rewrite = rewriteOf(shared.get(deck.splitGroupId), deck);
    return rewrite ? { ...deck, updatedAt: rewrite.from } : deck;
  });
}

/**
 * Merged decks and groups, with every deck on its group's merged Base list: its
 * own cards are read with the Base list it was built on, whichever side's.
 * `cameFrom`: deck id -> the side whose version was merged (default the last).
 */
function mergeBaseLists(decks, splitGroups, sides, cameFrom) {
  for (const { id, name } of splitGroups || []) {
    const held = sides.map(side => side.splitGroups?.find(group => group.id === id));
    const records = held.map(baseRecord);
    if (!records.some(Boolean)) continue;
    // The Base list made last (a group converted again starts over), as last edited.
    const madeAt = record => getTimestampMs(firstBase(record).updatedAt);
    const record = records.filter(Boolean).reduce((a, b) =>
      ((madeAt(b) - madeAt(a) || getTimestampMs(b.updatedAt) - getTimestampMs(a.updatedAt)) > 0 ? b : a));
    // In use or stopped, whichever is later: an edit to the Base list keeps it in use.
    const toggledAt = group => group.baseList?.updatedAt || group.stoppedBaseList.stoppedAt;
    const last = held.filter(baseRecord).reduce((a, b) => (getTimestampMs(toggledAt(b)) > getTimestampMs(toggledAt(a)) ? b : a));

    const editedAt = version => rewriteOf(version.record, version.deck)?.from || getEntityUpdatedAt(version.deck, version.side.updatedAt);
    // Read with its save half uploaded, by a page from before #597: the deck is still on the Base list before.
    // Not one dated as the Base list is: that save wrote both.
    const notUpYet = ({ deck, record: builtBy }) => getTimestampMs(deck.updatedAt) < getTimestampMs(builtBy?.rewrites?.[deck.id]?.at)
      && getTimestampMs(deck.updatedAt) !== getTimestampMs(builtBy.updatedAt);
    const olderThan = builtBy => records.find(r => r && madeAt(r) === madeAt(builtBy) && getTimestampMs(r.updatedAt) < getTimestampMs(builtBy.updatedAt));
    const builtOn = version => {
      const { record: builtBy } = version;
      // From before this Base list was made, which changed no deck, or out of the group since (an Unsplit).
      if (!builtBy || madeAt(builtBy) < madeAt(record)) return likelyBase(version.deck.cards, firstBase(record).cards, record.cards);
      return (notUpYet(version) ? olderThan(builtBy) || firstBase(builtBy) : builtBy).cards;
    };
    const upToDate = version => same(builtOn(version), record.cards);

    const chosen = new Map();
    for (const deck of decks.filter(d => d.splitGroupId === id)) {
      const versions = sides.map((side, i) => {
        const sideDeck = side.decks?.find(d => d.id === deck.id);
        const inGroup = sideDeck?.splitGroupId === id;
        // Overlapping uploads can pair a deck with the other side's Base list: then the one that dated it.
        const wrote = record => sideDeck && getTimestampMs(record?.rewrites?.[sideDeck.id]?.at) === getTimestampMs(sideDeck.updatedAt);
        const builtBy = !inGroup ? undefined : rewriteOf(records[i], sideDeck) ? records[i] : records.find(wrote) || records[i];
        return sideDeck && { side, deck: sideDeck, record: builtBy, inUse: inGroup && !!held[i]?.baseList };
      }).filter(Boolean);
      const winner = versions.find(({ side }) => side === cameFrom.get(deck.id)) || versions.at(-1);
      // The other side can hold the same change, already on the merged Base list.
      const [version] = versions.filter(v => getTimestampMs(editedAt(v)) === getTimestampMs(editedAt(winner)))
        .sort((a, b) => upToDate(b) - upToDate(a) || getTimestampMs(b.deck.updatedAt) - getTimestampMs(a.deck.updatedAt) || (b === winner) - (a === winner));
      const kept = version === winner ? { ...deck, updatedAt: version.deck.updatedAt } : version.deck;
      const rewritten = versions.find(v => v !== version && upToDate(v))?.deck.cards;
      const cards = upToDate(version) ? null : moveToBase(version.deck.cards, builtOn(version), record.cards, rewritten);
      chosen.set(deck.id, { version, versions, kept, cards });
    }

    const short = !!last.baseList && [...chosen.values()].some(({ kept, cards }) => !runsWholeBase(cards || kept.cards, record.cards));
    const inUse = !!last.baseList && !short;
    const rewrites = {};
    decks = decks.map(deck => {
      if (!chosen.has(deck.id)) return deck;
      const { version, versions, kept, cards } = chosen.get(deck.id);
      // A link holds the whole deck, or what it adds to one Base list.
      const linkFits = version.inUse === inUse && (!inUse || madeAt(version.record) === madeAt(record));
      if (!cards && (linkFits || !kept.sourceUrl)) {
        const rewrite = rewriteOf(version.record, version.deck);
        if (rewrite) rewrites[deck.id] = rewrite;
        return kept;
      }
      // The Base list save's own rewrite of this version, whose upload is still to come: the same date.
      const coming = record.rewrites?.[deck.id];
      const arrives = coming && linkFits && version.record && (!notUpYet(version) || olderThan(version.record))
        && getTimestampMs(coming.from) === getTimestampMs(editedAt(version));
      // Else dated from the versions, never the clock, so two devices that both do this agree.
      const at = arrives ? coming.at : stampAfter(null, [...versions.map(v => v.deck.updatedAt), ...records.map(r => r?.rewrites?.[deck.id]?.at)].reduce(laterTime));
      rewrites[deck.id] = { from: editedAt(version), at };
      return {
        ...kept, cards: cards || kept.cards, sourceUrl: linkFits ? kept.sourceUrl : null, updatedAt: at,
        cardsUpdatedAt: versions.map(v => v.deck.cardsUpdatedAt).reduce(laterTime)
      };
    });

    if (short) showToast(`"${name}" no longer uses a Base list: a variant changed on another device lacks some of its cards. No card left a deck.`, 'warning', 'triangle-exclamation');
    splitGroups = splitGroups.map(g => {
      if (g.id !== id) return g;
      const group = { ...g };
      delete group.baseList;
      delete group.stoppedBaseList;
      const merged = { ...record, rewrites };
      delete merged.stoppedAt;
      if (inUse) return { ...group, baseList: merged };
      return { ...group, stoppedBaseList: { ...merged, stoppedAt: short ? stampAfter(null, toggledAt(last)) : last.stoppedBaseList.stoppedAt } };
    });
  }
  return { decks, splitGroups };
}

// A card in both lists, cut from the Base list on one side and from the Cartridge
// on the other: each side's Marks to Clear row, the deck's or the group stripe's,
// counts its own cut, and the merged one must count both.
function countBothCuts(prism, sides) {
  const inBaseGroup = new Set((prism.splitGroups || []).filter(baseRecord).map(group => group.id));
  const removedCards = (prism.removedCards || []).map(row => {
    if (!isRemovedCardRow(row) || row.stillInDeck) return row;
    const decks = (prism.decks || []).filter(d => inBaseGroup.has(d.splitGroupId) && [d.id, d.splitGroupId].includes(row.deckId));
    if (!decks.length) return row;
    const rows = sides.map(side => (side.removedCards || []).find(r => isRemovedCardRow(r) && removalKey(r) === removalKey(row)));
    if (!rows.every(r => r && removalOpenCopies(r) > 0) || rows[0].removedAt === rows[1].removedAt) return row;
    const copies = Math.max(...decks.map(deck => copiesOf(deck.cards, row.cardName)));
    return copies < (row.newQuantity || 0) ? { ...row, newQuantity: copies, removedAt: stampAfter(null, row.removedAt) } : row;
  });
  return { ...prism, removedCards };
}

// Three-way by key: theirs, minus what mine removed since base, with mine's
// edits and adds; edited on both sides, the newer updatedAt wins (ties mine),
// as in mergeEntityCollection. Mine's edit to something theirs removed comes
// back only when editWins (decks, like mergeEntityCollection; not Planned swaps).
function rebaseByKey(base = [], mine = [], theirs = [], keyOf = item => item.id, editWins = true) {
  const baseByKey = new Map(base.map(item => [keyOf(item), item]));
  const mineByKey = new Map(mine.map(item => [keyOf(item), item]));
  const theirKeys = new Set(theirs.map(keyOf));
  const edited = item => !same(item, baseByKey.get(keyOf(item)));
  return [
    ...theirs
      .filter(item => mineByKey.has(keyOf(item)) || !baseByKey.has(keyOf(item)))
      .map(item => {
        const own = mineByKey.get(keyOf(item));
        if (!own || !edited(own)) return item;
        return edited(item) ? pickNewerEntity(own, item) : own;
      }),
    ...mine.filter(item => !theirKeys.has(keyOf(item)) && (!baseByKey.has(keyOf(item)) || (editWins && edited(item)))),
  ];
}

// Without printings (#624): a pick changes no list, so it must not bring back a
// deck another tab deleted. mergePrintings puts them back.
const withoutPrintings = (decks = []) => decks.map(deck => ({
  ...deck, cards: (deck.cards || []).map(card => ({ ...card, printing: undefined }))
}));

function rebasePrism(base, mine, theirs) {
  [base, mine, theirs] = shareFullNames([base, mine, theirs]);
  const next = { ...theirs };
  const cameFrom = new Map();
  // One record: its own timestamp decides, as in mergePrismVersions (newer wins, ties mine).
  const ownTimed = [
    ['useDedicatedCommanderCopies', 'useDedicatedCommanderCopiesUpdatedAt'],
    ['useProxies', 'useProxiesUpdatedAt'],
    ['usePoolMarks', 'usePoolMarksUpdatedAt'],
    ['useProxyMarks', 'useProxyMarksUpdatedAt'],
    ['name', 'nameUpdatedAt'],
  ];
  for (const fields of ownTimed) {
    if (!fields.some(key => !same(mine[key], base[key]))) continue;
    if (!fields.some(key => !same(theirs[key], base[key]))) {
      // Only mine changed: it wins, stamped after storage's so a clock behind still reads newer.
      for (const key of fields) next[key] = mine[key];
      next[fields[1]] = stampAfter(mine[fields[1]], theirs[fields[1]]);
    } else if (getTimestampMs(mine[fields[1]]) >= getTimestampMs(theirs[fields[1]])) {
      for (const key of fields) next[key] = mine[key];
    }
  }
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (ownTimed.flat().includes(key) || same(mine[key], base[key])) continue;
    if (key === 'decks') {
      const theirDecks = withoutPrintings(datedByPlayer(theirs, mine));
      const theirIds = new Set(theirDecks.map(deck => deck.id));
      const baseDates = new Map((base.decks || []).map(deck => [deck.id, getTimestampMs(deck.updatedAt)]));
      // A Cartridge theirs deleted: a Base list save here is no edit that brings it back.
      const myDecks = withoutPrintings(datedByPlayer(mine, theirs).filter((deck, i) => deck === mine.decks[i]
        || theirIds.has(deck.id) || !(getTimestampMs(deck.updatedAt) <= baseDates.get(deck.id))));
      next[key] = rebaseByKey(withoutPrintings(base[key]), myDecks, theirDecks);
      for (const deck of next[key]) if (myDecks.includes(deck)) cameFrom.set(deck.id, mine);
    } else if (key === 'splitGroups' || key === 'plannedSwaps') {
      next[key] = rebaseByKey(base[key], mine[key], theirs[key], undefined, key !== 'plannedSwaps');
    } else if (key === 'markedCards') {
      next[key] = rebaseByKey(base[key], mine[key], theirs[key], cardKey => cardKey);
    } else if (key === 'proxies' || key === 'landPlans') {
      // Per card name, so only the counts (#547) or plans (#625) mine changed replace storage's.
      const entries = prism => Object.entries(prism[key] || {});
      next[key] = Object.fromEntries(rebaseByKey(entries(base), entries(mine), entries(theirs), ([name]) => name));
    } else if (key === 'removedCards') {
      next[key] = mergeRemovedCards(mine[key] || [], theirs[key] || []);
    } else if (key === 'tokenChoices') {
      next[key] = mergeTokenChoices(mine[key] || [], theirs[key] || []);
    } else if (key === 'updatedAt' || key === 'markedCardsUpdatedAt') {
      // A save can land after a later one (stamped, awaited, saved): never go back.
      if (getTimestampMs(mine[key]) >= getTimestampMs(theirs[key])) next[key] = mine[key];
    } else {
      next[key] = mine[key];
    }
  }
  Object.assign(next, mergeBaseLists(next.decks || [], next.splitGroups, [mine, theirs], cameFrom));
  next.decks = mergePrintings(next.decks, [mine.decks || [], theirs.decks || []]);
  next.splitGroups = normalizeSplitGroups(next, next.splitGroups, next.decks);
  // Split edits on the page and in storage can apply in half here too (#504).
  return repairMergedStructure(countBothCuts(next, [mine, theirs]), [mine, theirs]);
}

function recordLocalPrismChanges(storage, previousPrism, nextPrism) {
  const syncState = ensureSyncState(storage);
  delete syncState.deletedPrisms[nextPrism.id];

  const baseline = getPrismBaseline(storage, nextPrism.id);
  baseline.accountId ??= getCurrentUser()?.id;
  const previousDeckIds = new Set((previousPrism?.decks || []).map(deck => deck.id));
  const nextDeckIds = new Set((nextPrism.decks || []).map(deck => deck.id));
  const previousGroupIds = new Set((previousPrism?.splitGroups || []).map(group => group.id));
  const nextGroupIds = new Set((nextPrism.splitGroups || []).map(group => group.id));
  // A local change is stamped after the version it replaces, whichever clock
  // wrote that one, so a device whose clock is behind still reads as
  // "edited since the last sync", or newer than the other device's version,
  // and its change is not reverted
  // (#502, #542). Only a time this save changed is stamped. Rewrites the
  // caller's objects, so its next save starts from them.
  // A time already later stays: it can be a repair's or a rename's.
  const stampChanged = (items, previousItems, keyOf, field, stamp = stampPlayer) => {
    const before = new Map((previousItems || []).map(item => [keyOf(item), item]));
    for (const item of items || []) {
      const old = before.get(keyOf(item));
      if (old && item[field] && item[field] !== old[field] && getTimestampMs(item[field]) <= getTimestampMs(old[field])) {
        item[field] = stamp(item[field], old[field]);
      }
    }
  };
  const byId = item => item.id;
  for (const field of ['updatedAt', 'useDedicatedCommanderCopiesUpdatedAt', 'useProxiesUpdatedAt', 'usePoolMarksUpdatedAt', 'useProxyMarksUpdatedAt', 'nameUpdatedAt']) {
    if (previousPrism && nextPrism[field] && nextPrism[field] !== previousPrism[field]) {
      nextPrism[field] = stampAfter(nextPrism[field], previousPrism[field]);
    }
  }
  const savedAt = new Map((nextPrism.decks || []).map(deck => [deck.id, deck.updatedAt]));
  stampChanged(nextPrism.decks, previousPrism?.decks, byId, 'updatedAt');
  for (const deck of nextPrism.decks || []) {
    const rewrite = baseRecord((nextPrism.splitGroups || []).find(group => group.id === deck.splitGroupId))?.rewrites?.[deck.id];
    if (rewrite && rewrite.at === savedAt.get(deck.id)) rewrite.at = deck.updatedAt;
  }
  stampChanged(nextPrism.splitGroups, previousPrism?.splitGroups, byId, 'updatedAt');
  stampChanged(nextPrism.plannedSwaps, previousPrism?.plannedSwaps, byId, 'updatedAt');
  stampChanged(nextPrism.tokenChoices, previousPrism?.tokenChoices, tokenChoiceKey, 'updatedAt', stampAfter);
  // A restored backup can hold a malformed row; mergeRemovedCards skips it, so skip it here too.
  stampChanged(nextPrism.removedCards?.filter(isRemovedCardRow), previousPrism?.removedCards?.filter(isRemovedCardRow),
    removalKey, 'removedAt', stampAfter);
  const previousDecks = new Map((previousPrism?.decks || []).map(deck => [deck.id, deck]));
  const previousGroups = new Map((previousPrism?.splitGroups || []).map(group => [group.id, group]));
  const deletedAt = nextPrism.updatedAt || new Date().toISOString();
  // Past any slot repair of that version elsewhere, whatever this clock says (#596).
  const stampDelete = item => stampPlayer(deletedAt, item.updatedAt);

  for (const deckId of previousDeckIds) {
    if (!nextDeckIds.has(deckId)) {
      const deck = previousDecks.get(deckId);
      baseline.deletedDecks[deckId] = stampDelete(deck);
      // Only a deck the cloud has had can be repaired by another device's old page.
      if (baseline.deckUpdatedAts[deckId]) baseline.deletedDeckCopies[deckId] = { slot: deck.stripePosition, content: deckContent(deck) };
    }
  }

  for (const deckId of nextDeckIds) {
    delete baseline.deletedDecks[deckId];
    delete baseline.deletedDeckCopies[deckId];
  }

  for (const groupId of previousGroupIds) {
    if (!nextGroupIds.has(groupId)) {
      baseline.deletedSplitGroups[groupId] = stampDelete(previousGroups.get(groupId));
    }
  }

  for (const groupId of nextGroupIds) {
    delete baseline.deletedSplitGroups[groupId];
  }

  // Every key this save marks or un-marks gets the time, which syncs with the
  // PRISM: the merge keeps each key's newest change from any device (#500).
  // A time never goes back, so a copy without them (a backup restored over
  // this PRISM, a stale page's rebase) keeps storage's. Written onto the
  // caller's copy too, so its next save starts from them.
  // A tick a rename moved to the full name is no change (#598); one it dropped is.
  const renamedPrevious = previousPrism && renamedAs(previousPrism, nextPrism);
  const previousMarks = new Set([...(previousPrism?.markedCards || []), ...(renamedPrevious?.markedCards || [])]);
  const nextMarks = new Set(nextPrism.markedCards || []);
  const changed = [
    ...[...nextMarks].filter(key => !previousMarks.has(key)),
    ...[...previousMarks].filter(key => !nextMarks.has(key))
  ];
  const now = new Date().toISOString();
  const withChangeTimes = (times, previousTimes, keys) => {
    const merged = newerTimes(times, previousTimes);
    return { ...merged, ...Object.fromEntries(keys.map(key => [key, stampAfter(now, merged[key])])) };
  };
  nextPrism.markTimes = withChangeTimes(nextPrism.markTimes, previousPrism?.markTimes, changed);
  // Proxy counts the same way, per card name (#547).
  const previousProxies = renamedPrevious?.proxies || {};
  const nextProxies = nextPrism.proxies || {};
  const changedProxies = [...new Set([...Object.keys(previousProxies), ...Object.keys(nextProxies)])]
    .filter(name => previousProxies[name] !== nextProxies[name]);
  nextPrism.proxyTimes = withChangeTimes(nextPrism.proxyTimes, previousPrism?.proxyTimes, changedProxies);
  // And Land plans, per land (#625): going back to the suggested split is a change too.
  const previousPlans = previousPrism?.landPlans || {};
  const nextPlans = nextPrism.landPlans || {};
  const changedPlans = [...new Set([...Object.keys(previousPlans), ...Object.keys(nextPlans)])]
    .filter(name => !same(previousPlans[name], nextPlans[name]));
  nextPrism.landPlanTimes = withChangeTimes(nextPrism.landPlanTimes, previousPrism?.landPlanTimes, changedPlans);

  // A removed or applied Planned swap is tombstoned at the wall clock, not
  // prism.updatedAt: queue edits don't bump it, and an applied swap that came
  // back from a stale copy could be applied twice (#364).
  const nextSwapIds = new Set((nextPrism.plannedSwaps || []).map(s => s.id));
  const removedAt = new Date().toISOString();
  for (const swap of previousPrism?.plannedSwaps || []) {
    if (!nextSwapIds.has(swap.id)) baseline.deletedPlannedSwaps[swap.id] = removedAt;
  }
  for (const swapId of nextSwapIds) {
    delete baseline.deletedPlannedSwaps[swapId];
  }
}

function recordPrismBaseline(storage, prism) {
  const syncState = ensureSyncState(storage);
  delete syncState.deletedPrisms[prism.id];

  const baseline = getPrismBaseline(storage, prism.id);
  baseline.accountId = syncState.accountId;
  delete baseline.uploaded;
  baseline.updatedAt = prism.updatedAt || prism.createdAt || null;
  baseline.deckUpdatedAts = Object.fromEntries(
    (prism.decks || []).map(deck => [deck.id, getEntityUpdatedAt(deck, baseline.updatedAt)])
  );
  baseline.splitGroupUpdatedAts = Object.fromEntries(
    (prism.splitGroups || []).map(group => [group.id, getEntityUpdatedAt(group, baseline.updatedAt)])
  );

  baseline.plannedSwapUpdatedAts = Object.fromEntries(
    (prism.plannedSwaps || []).map(swap => [swap.id, swap.updatedAt])
  );

  // By what storage holds now, not what went up: one deleted here during the
  // upload keeps its tombstone, or the next merge would bring it back (#594).
  const held = storage.prisms[prism.id];
  for (const [tombstones, items] of [
    [baseline.deletedDecks, held?.decks],
    [baseline.deletedSplitGroups, held?.splitGroups],
    [baseline.deletedPlannedSwaps, held?.plannedSwaps]
  ]) {
    for (const { id } of items || []) delete tombstones[id];
  }
  // The cloud no longer has a deck this upload left out, so no page can repair it there.
  const uploaded = new Set((prism.decks || []).map(deck => deck.id));
  for (const id of Object.keys(baseline.deletedDeckCopies)) {
    if (!uploaded.has(id) || !baseline.deletedDecks[id]) delete baseline.deletedDeckCopies[id];
  }
}

// Starts the sync history over: with no baselines, the browser's PRISMs count as
// never synced, so a sync uploads them instead of dropping them.
// `resetAt` tells a sync still running, in any tab, that its history is void.
// `keptPrismIds` are the user's own, so an empty one is not taken for a placeholder.
// A PRISM `isKept` picks keeps the account it is with, whether that account's
// cloud has had it, and what was removed from it here: its account still needs those.
function restartSyncHistory(isKept) {
  const storage = loadStorage();
  const kept = Object.entries(ensureSyncState(storage).prismBaselines).filter(([, baseline]) => isKept(baseline));
  storage.syncState = {
    ...getDefaultStorage().syncState,
    prismBaselines: Object.fromEntries(kept.map(([id, { accountId, uploaded, updatedAt, deletedDecks, deletedSplitGroups, deletedPlannedSwaps }]) =>
      [id, { accountId, uploaded: uploaded || !!updatedAt, deletedDecks, deletedSplitGroups, deletedPlannedSwaps }])),
    resetAt: new Date().toISOString(),
    keptPrismIds: Object.keys(storage.prisms)
  };
  saveStorage(storage);
}

// The signed-in account was deleted: its PRISMs go to the next one to sign in.
export function forgetSyncHistory() {
  const deleted = ensureSyncState(loadStorage()).accountId;
  restartSyncHistory(({ accountId }) => accountId && accountId !== deleted);
}

// Every sync starts here: makes the sync history the signed-in account's.
// Another account's baselines would read as "deleted elsewhere" against this
// account's cloud and drop the PRISMs (#579), so its history starts over first.
// History with no account recorded (older browsers) is taken as this account's,
// and so is a PRISM no account was signed in for.
// Returns the claim, which identifies the history, or null when signed out.
function claimSyncHistory() {
  const accountId = getCurrentUser()?.id;
  if (!accountId) return null;
  const recorded = ensureSyncState(loadStorage()).accountId;
  if (recorded && recorded !== accountId) restartSyncHistory(() => true);
  const storage = loadStorage();
  const syncState = ensureSyncState(storage);
  const unclaimed = Object.keys(storage.prisms).filter(id => !syncState.prismBaselines[id]?.accountId);
  if (syncState.accountId !== accountId || unclaimed.length > 0) {
    syncState.accountId = accountId;
    for (const id of unclaimed) getPrismBaseline(storage, id).accountId = accountId;
    saveStorage(storage);
  }
  return { accountId, resetAt: syncState.resetAt };
}

// Whether storage still holds the history a sync claimed: not once any tab
// reset it or signed in to another account.
function isHistoryClaimed(claim, storage) {
  const { accountId, resetAt } = ensureSyncState(storage);
  return accountId === claim.accountId && resetAt === claim.resetAt;
}

// Whether a sync may go on after an await. If not, it stops: what it read or
// was about to write is the previous account's, and the new one syncs itself.
function isSyncCurrent(claim) {
  return getCurrentUser()?.id === claim.accountId && isHistoryClaimed(claim, loadStorage());
}

// Records what the cloud now holds, into a FRESH read of storage: a sync awaits
// the network, and the user may have saved edits meanwhile. recordPrismBaseline
// only touches syncState, so this write-back cannot clobber their prism data.
// Skipped when the history is no longer the one the sync claimed: another
// account's baseline would make the next sign-in drop the PRISM.
function commitPrismBaseline(prism, claim) {
  const storage = loadStorage();
  if (!isHistoryClaimed(claim, storage)) return;
  recordPrismBaseline(storage, prism);
  saveStorage(storage);
}

function pruneSyncState(storage) {
  const syncState = ensureSyncState(storage);

  for (const prismId of Object.keys(syncState.prismBaselines)) {
    if (!storage.prisms[prismId]) {
      delete syncState.prismBaselines[prismId];
    }
  }
}

// The updated_at of a deck row whose cards are not saved yet.
const EPOCH = new Date(0).toISOString();

// The split_groups a cloud read returned, untouched: a save sends them back as
// what it read (#597). A Symbol, so storage never holds them.
const GROUPS_AS_READ = Symbol('splitGroupsAsRead');

function buildPrismFromRow(prism) {
  return {
    [GROUPS_AS_READ]: prism.split_groups || [],
    id: prism.id,
    name: prism.name,
    createdAt: prism.created_at,
    updatedAt: prism.updated_at,
    markedCards: prism.marked_cards || [],
    markedCardsUpdatedAt: prism.marked_cards_updated_at || null,
    markTimes: prism.mark_times || {},
    useDedicatedCommanderCopies: prism.use_dedicated_commander_copies || false,
    useDedicatedCommanderCopiesUpdatedAt: prism.use_dedicated_commander_copies_updated_at || null,
    useProxies: prism.use_proxies || false,
    useProxiesUpdatedAt: prism.use_proxies_updated_at || null,
    usePoolMarks: prism.use_pool_marks || false,
    usePoolMarksUpdatedAt: prism.use_pool_marks_updated_at || null,
    useProxyMarks: prism.use_proxy_marks || false,
    useProxyMarksUpdatedAt: prism.use_proxy_marks_updated_at || null,
    proxies: prism.proxies || {},
    proxyTimes: prism.proxy_times || {},
    landPlans: cleanLandPlans(prism.land_plans),
    landPlanTimes: prism.land_plan_times || {},
    nameUpdatedAt: prism.name_updated_at || null,
    removedCards: (prism.removed_cards || []).map(removed => (isObject(removed) ? cleanRemovedCard(removed) : removed)),
    plannedSwaps: (prism.planned_swaps || []).map(swap => ({
      id: swap.id,
      incoming: swap.incoming,
      deckId: swap.deck_id,
      copies: swap.copies,
      ...(swap.outgoing ? { outgoing: swap.outgoing } : {}),
      ...(swap.note ? { note: swap.note } : {}),
      createdAt: swap.created_at,
      updatedAt: swap.updated_at
    })).sort(byCreatedAt),
    tokenChoices: (prism.token_choices || []).map(row => ({
      kind: row.kind,
      oracleId: row.oracle_id,
      ...Object.fromEntries(Object.entries(TOKEN_CHOICE_FIELDS[row.kind] || {}).map(([field, column]) => [field, row[column] ?? null])),
      updatedAt: row.updated_at
    })),
    splitGroups: (prism.split_groups || []).map(group => ({
      ...group,
      sideAPosition: validSlot(group.sideAPosition),
      sideAColor: clampHex(group.sideAColor),
      updatedAt: group.updatedAt || prism.updated_at
    })),
    // A row at the epoch has no cards yet: its upload is running or failed (#503).
    // Taken in, it could be stamped as an edit and beat the real deck or its delete.
    decks: (prism.decks || []).filter(deck => Date.parse(deck.updated_at) !== 0).map(deck => ({
      id: deck.id,
      name: deck.name,
      color: clampHex(deck.color),
      bracket: deck.bracket,
      stripePosition: deck.stripe_position,
      splitGroupId: deck.split_group_id || null,
      createdAt: deck.created_at,
      updatedAt: deck.updated_at,
      cardsUpdatedAt: deck.cards_updated_at || null,
      ...(deck.source_url ? { sourceUrl: deck.source_url } : {}),
      cards: (deck.deck_cards || []).map(card => ({
        name: card.card_name,
        quantity: card.quantity,
        isCommander: card.is_commander,
        isBasicLand: card.is_basic_land,
        ...(card.sleeve ? { sleeve: card.sleeve } : {}),
        ...(card.is_sideboard ? { isSideboard: true } : {}),
        ...withPrinting(card.printing)
      }))
    })).sort((a, b) => a.stripePosition - b.stripePosition)
  };
}

const byCreatedAt = (a, b) => getTimestampMs(a.createdAt) - getTimestampMs(b.createdAt);

// Planned swaps (#364) merge per id on their own updatedAt, never via
// basePrism. Unlike decks, removal always beats an edit: an applied swap that
// came back could be applied twice. So a swap tombstoned here never returns,
// and one this device synced before that the cloud no longer holds was removed
// or applied on another device, whatever was edited here since.
function mergePlannedSwaps(localSwaps, cloudSwaps, baseline) {
  const synced = baseline.plannedSwapUpdatedAts || {};
  const deleted = baseline.deletedPlannedSwaps || {};
  const cloudMap = new Map(cloudSwaps.map(swap => [swap.id, swap]));
  const merged = new Map();

  for (const local of localSwaps) {
    const cloud = cloudMap.get(local.id);
    if (cloud) {
      merged.set(local.id, getTimestampMs(local.updatedAt) >= getTimestampMs(cloud.updatedAt) ? local : cloud);
    } else if (!synced[local.id]) {
      merged.set(local.id, local);
    }
  }
  for (const cloud of cloudSwaps) {
    if (!merged.has(cloud.id) && !deleted[cloud.id]) {
      merged.set(cloud.id, cloud);
    }
  }

  return [...merged.values()].sort(byCreatedAt);
}

// Token pack choices (#412) merge per (kind, oracleId, deckId) on their own
// updatedAt, newer wins, ties local. Undoing a choice writes a newer entry
// and none is ever deleted, so a copy that lacks an entry (another device's
// older copy, or a build page holding a stale PRISM, #499) has nothing to
// delete, and the newest choice on any device wins on every device (#500).
function mergeTokenChoices(localChoices, cloudChoices) {
  const merged = new Map();
  for (const choice of [...cloudChoices, ...localChoices]) {
    const key = tokenChoiceKey(choice);
    const held = merged.get(key);
    if (!held || getTimestampMs(choice.updatedAt) >= getTimestampMs(held.updatedAt)) merged.set(key, choice);
  }
  return [...merged.values()];
}

export function mergePrismVersions(localPrism, cloudPrism, prismBaseline) {
  const baseline = prismBaseline || {
    updatedAt: null,
    deckUpdatedAts: {},
    splitGroupUpdatedAts: {},
    deletedDecks: {},
    deletedSplitGroups: {}
  };
  coverOldSlotRepairs(cloudPrism, baseline);
  [localPrism, cloudPrism] = shareFullNames([localPrism, cloudPrism]);
  const localUpdatedAt = localPrism.updatedAt || localPrism.createdAt || null;
  const cloudUpdatedAt = cloudPrism.updatedAt || cloudPrism.createdAt || null;
  const basePrism = getTimestampMs(localUpdatedAt) >= getTimestampMs(cloudUpdatedAt)
    ? localPrism
    : cloudPrism;

  const splitGroups = mergeEntityCollection({
    localItems: localPrism.splitGroups || [],
    cloudItems: cloudPrism.splitGroups || [],
    baselineUpdatedAts: baseline.splitGroupUpdatedAts || {},
    deletedLocally: baseline.deletedSplitGroups || {},
    localFallback: localUpdatedAt,
    cloudFallback: cloudUpdatedAt
  });

  const sides = [localPrism, cloudPrism];
  const localDecks = datedByPlayer(localPrism, cloudPrism);
  const newestDecks = mergeEntityCollection({
    localItems: localDecks,
    cloudItems: datedByPlayer(cloudPrism, localPrism),
    baselineUpdatedAts: baseline.deckUpdatedAts || {},
    deletedLocally: baseline.deletedDecks || {},
    localFallback: localUpdatedAt,
    cloudFallback: cloudUpdatedAt
  });
  coverRewrittenDeletes(cloudPrism, newestDecks, baseline);
  const onBase = mergeBaseLists(rejoinSplitVariants(newestDecks, splitGroups, sides), splitGroups, sides,
    new Map(newestDecks.map(deck => [deck.id, localDecks.includes(deck) ? localPrism : cloudPrism])));
  const mergedDecks = mergePrintings(onBase.decks, sides.map(side => side.decks || [])).sort((a, b) => a.stripePosition - b.stripePosition);

  const mergedSplitGroups = normalizeSplitGroups(basePrism, onBase.splitGroups, mergedDecks);

  const localMCTime = getTimestampMs(localPrism.markedCardsUpdatedAt);
  const cloudMCTime = getTimestampMs(cloudPrism.markedCardsUpdatedAt);

  // PRISM menu toggles merge on their own timestamp, not via basePrism:
  // prism.updatedAt is bumped by mark-toggle (high frequency), so whole-prism
  // LWW would silently revert a toggle made on another device (#145).
  const byOwnTime = (field, timeField) => {
    const side = getTimestampMs(localPrism[timeField]) >= getTimestampMs(cloudPrism[timeField]) ? localPrism : cloudPrism;
    return { [field]: side[field] || false, [timeField]: side[timeField] || null };
  };
  // The name too (#506). Neither side renamed since the field shipped: basePrism's, as before.
  const nameSource = !localPrism.nameUpdatedAt && !cloudPrism.nameUpdatedAt ? basePrism
    : getTimestampMs(localPrism.nameUpdatedAt) >= getTimestampMs(cloudPrism.nameUpdatedAt) ? localPrism : cloudPrism;

  return withStaleProxyMarks(repairMergedStructure(countBothCuts({
    ...basePrism,
    ...mergeMarks(localPrism, cloudPrism),
    ...mergeProxies(localPrism, cloudPrism),
    ...mergeLandPlans(localPrism, cloudPrism),
    markedCardsUpdatedAt: localMCTime >= cloudMCTime
      ? localPrism.markedCardsUpdatedAt
      : cloudPrism.markedCardsUpdatedAt,
    ...byOwnTime('useDedicatedCommanderCopies', 'useDedicatedCommanderCopiesUpdatedAt'),
    ...byOwnTime('useProxies', 'useProxiesUpdatedAt'),
    ...byOwnTime('usePoolMarks', 'usePoolMarksUpdatedAt'),
    ...byOwnTime('useProxyMarks', 'useProxyMarksUpdatedAt'),
    name: nameSource.name,
    nameUpdatedAt: nameSource.nameUpdatedAt || null,
    removedCards: mergeRemovedCards(
      localPrism.removedCards || [],
      cloudPrism.removedCards || []
    ),
    plannedSwaps: mergePlannedSwaps(localPrism.plannedSwaps || [], cloudPrism.plannedSwaps || [], baseline),
    tokenChoices: mergeTokenChoices(localPrism.tokenChoices || [], cloudPrism.tokenChoices || []),
    decks: mergedDecks,
    splitGroups: mergedSplitGroups,
    updatedAt: getTimestampMs(localUpdatedAt) >= getTimestampMs(cloudUpdatedAt)
      ? localUpdatedAt
      : cloudUpdatedAt
  }, sides), sides));
}

// #549: proxy mark ticks from one side and a lowered proxy count from the other
// leave stale marks neither side listed. A no-op once the row is there.
function withStaleProxyMarks(prism) {
  if (!(prism.markedCards || []).some(key => String(key).startsWith('proxy:'))) return prism;
  const next = withOwnRemovalRows(prism); // merged rows can be the sides' own objects
  trackStaleProxyMarks(next);
  return next;
}

// #504: a split on one device and an edit to that deck on the other merge the
// deck standalone beside its group. A deck whose group kept other variants
// rejoins it, at the slot, name and color the other side's variant has.
function rejoinSplitVariants(decks, groups, sides) {
  const groupIds = new Set(groups.map(group => group.id));
  const live = new Set(decks.map(deck => deck.splitGroupId).filter(id => groupIds.has(id)));
  return decks.map(deck => {
    if (deck.splitGroupId) return deck;
    const variant = sides.map(side => side.decks?.find(d => d.id === deck.id)).find(d => live.has(d?.splitGroupId));
    if (!variant) return deck;
    const { name, color, stripePosition, splitGroupId } = variant;
    return { ...deck, name, color, stripePosition, splitGroupId };
  });
}

// A split group as painted before a merge dropped some of its variants: with
// every variant either side still holds, so its Unsplit lists their marks too.
function asPainted(prism, sides, groupId) {
  const kept = new Set(prism.decks.map(deck => deck.id));
  const gone = uniqueById(sides.flatMap(side => side.decks || []).filter(deck => deck.splitGroupId === groupId && !kept.has(deck.id)));
  return {
    ...prism,
    decks: [...prism.decks, ...gone],
    splitGroups: prism.splitGroups.map(group => group.id === groupId
      ? { ...group, childDeckIds: [...group.childDeckIds, ...gone.map(deck => deck.id)] }
      : group)
  };
}

/**
 * Post-merge structure repair (#504). A split group and its variants merge as
 * separate records, so concurrent split edits can apply in half: a group the
 * merge left with one variant is unsplit, as removeSplitChild does, through
 * the Unsplit path, so Marks to Clear lists its stale marks. `sides` are the
 * local and cloud versions the merge read.
 */
function repairMergedStructure(prism, sides) {
  prism = restoreOrphanedGroups(prism, sides);
  let next = prism;
  for (const group of prism.splitGroups) {
    if (group.childDeckIds.length !== 1) continue;
    if (next === prism) next = withOwnRemovalRows(prism);
    // Stamped after the versions it replaces, whichever clock wrote them (#502).
    const ids = new Set([group.id, ...group.childDeckIds]);
    const now = [
      next.updatedAt,
      next.decks.find(deck => deck.id === group.childDeckIds[0])?.updatedAt,
      ...next.removedCards.filter(row => ids.has(row.deckId)).map(row => row.removedAt)
    ].reduce(stampAfter, new Date().toISOString());
    next = unsplitWithRemovals(next, group.id, processCards(asPainted(next, sides, group.id)), now);
  }
  return clearRestoredDeckRemovals(separateSharedSlots(next), sides);
}

// A variant edited on one side after the other side unsplit or deleted its
// group still points at the group. The group comes back as a side last held
// it, with the decks that point at it, so the loop above unsplits it when one
// is left. A group no side holds leaves its decks standalone.
function restoreOrphanedGroups(prism, sides) {
  const live = new Set(prism.splitGroups.map(group => group.id));
  const orphanIds = new Set(prism.decks.filter(deck => deck.splitGroupId && !live.has(deck.splitGroupId)).map(deck => deck.splitGroupId));
  if (!orphanIds.size) return prism;
  const splitGroups = [...prism.splitGroups];
  let decks = prism.decks;
  for (const id of orphanIds) {
    const group = sides.flatMap(side => side.splitGroups || []).find(g => g.id === id);
    if (group) splitGroups.push({ ...group, childDeckIds: decks.filter(deck => deck.splitGroupId === id).map(deck => deck.id) });
    else decks = decks.map(deck => (deck.splitGroupId === id ? { ...deck, splitGroupId: null } : deck));
  }
  return { ...prism, decks, splitGroups };
}

// #507: a deck deleted on one side and edited later on the other comes back.
// Its delete-time Marks to Clear rows are returns, as for a local edit: its
// marks are still on the sleeves and needed again. Only decks a side lacks: an
// open row on a deck both hold can be one clearReturnedRemovals must not close
// (a Sleeve swap's incoming card goes in another sleeve).
function clearRestoredDeckRemovals(prism, sides) {
  const restored = prism.decks.filter(deck => sides.some(side => !side.decks?.some(d => d.id === deck.id)));
  if (!restored.some(deck => prism.removedCards.some(row => row.deckId === deck.id))) return prism;
  const next = withOwnRemovalRows(prism);
  for (const deck of restored) clearReturnedRemovals(next, deck);
  return next;
}

// The merge's rows may be the sides' own objects, and the repairs close rows in place.
function withOwnRemovalRows(prism) {
  return { ...prism, removedCards: prism.removedCards.map(row => ({ ...row })) };
}

// Where the repair below moves a deck or group from a slot another holds.
function repairSlot(prism, item, slot) {
  return item.splitGroupId ? getNextVariantPosition(prism) : getNextStripePosition(prism, slot > 24 ? 'b' : 'a');
}

// What a player can edit on a deck, bar its slot, the same from here or from the cloud.
function deckContent({ name, color, bracket, splitGroupId, sourceUrl, cards = [] }) {
  return stable([name, color, bracket, splitGroupId || null, sourceUrl || null, cards.map(card => stable([
    card.name, card.quantity || 1, !!card.isCommander, !!card.isBasicLand, card.sleeve || null, !!card.isSideboard
  ])).sort()]);
}

// A page open since before #596 stamps a deck its slot repair moves with the clock,
// so it reads as edited after a delete made here. The repair, not a player, moved it
// when the cloud has the deck as deleted here but on the slot the repair picks, and its
// old slot is held by one there since before the move (a player's Move swaps the two).
// The tombstone then covers that stamp, for the merge and the cloud delete alike.
// shortcut: for the rollout only; remove with deletedDeckCopies once no such page can be open.
function coverOldSlotRepairs(cloudPrism, baseline) {
  for (const [id, { slot, content }] of Object.entries(baseline.deletedDeckCopies || {})) {
    const deck = cloudPrism.decks?.find(d => d.id === id);
    const deletedAt = baseline.deletedDecks?.[id]; // such a page in this browser clears it and leaves the copy
    if (!deck || !deletedAt || getTimestampMs(deck.updatedAt) <= getTimestampMs(deletedAt)) continue;
    const others = { ...cloudPrism, decks: cloudPrism.decks.filter(d => d !== deck) };
    const holder = others.decks.find(d => d.stripePosition === slot) || cloudPrism.splitGroups?.find(g => g.sideAPosition === slot);
    if (holder && getTimestampMs(holder.updatedAt) < getTimestampMs(deck.updatedAt)
      && deck.stripePosition === repairSlot(others, deck, slot) && deckContent(deck) === content) {
      baseline.deletedDecks[id] = deck.updatedAt;
    }
  }
}

// A Cartridge deleted here before another device's Base list save rewrote it stays
// deleted, but the cloud's row is dated after the tombstone, and the cloud delete
// goes by that date. So the tombstone covers the rewrite.
function coverRewrittenDeletes(cloudPrism, merged, baseline) {
  for (const { id, updatedAt } of cloudPrism.decks || []) {
    const deletedAt = baseline.deletedDecks?.[id];
    if (deletedAt && !merged.some(deck => deck.id === id)) baseline.deletedDecks[id] = laterTime(deletedAt, updatedAt);
  }
}

// #505: two devices that each took the next free slot offline merge both
// occupants onto it. The one that took it first (a variant took it when its
// group split) keeps it, the other moves to the next free slot on its side.
function separateSharedSlots(prism) {
  const groups = new Map(prism.splitGroups.map(group => [group.id, group]));
  const claimedAt = deck => Math.max(getTimestampMs(deck.createdAt), getTimestampMs(groups.get(deck.splitGroupId)?.createdAt));
  const occupants = [
    ...prism.decks.filter(deck => typeof deck.stripePosition === 'number' && !isDotVariant(deck, prism))
      .map(deck => ({ item: deck, slot: deck.stripePosition, at: claimedAt(deck), isGroup: false })),
    ...prism.splitGroups.map(group => ({ item: group, slot: group.sideAPosition, at: getTimestampMs(group.createdAt), isGroup: true }))
  ].sort((a, b) => a.at - b.at || (a.item.id < b.item.id ? -1 : 1));

  let next = prism;
  const held = new Set();
  for (const { item, slot, isGroup } of occupants) {
    if (!held.has(slot)) { held.add(slot); continue; }
    const to = repairSlot(next, item, slot);
    if (to === null) continue; // all 48 slots taken: nowhere to move it
    const moved = { ...item, updatedAt: slotMoveStamp(getEntityUpdatedAt(item, next.updatedAt), to) };
    next = isGroup
      ? { ...next, splitGroups: next.splitGroups.map(group => group.id === item.id ? { ...moved, sideAPosition: to } : group) }
      : { ...next, decks: next.decks.map(deck => deck.id === item.id ? { ...moved, stripePosition: to } : deck) };
    showToast(`Two devices put a deck on ${formatSlotLabel(slot)}, so "${item.name}" moved to ${formatSlotLabel(to)}. Check any sleeves you marked for it.`, 'warning', 'triangle-exclamation');
  }
  return next;
}

// ============================================
// RPC MIGRATION FALLBACK
// ============================================

// When the Supabase project is missing the `save_prism_decks` RPC (schema
// migration never run), we fall back to separate writes so the app keeps
// syncing. Per-session flags avoid retrying the missing RPC and spamming the
// user with toasts.
let rpcUnavailable = false;
let migrationToastShown = false;

function isFunctionNotFoundError(error) {
  if (!error) return false;
  if (error.code === 'PGRST202') return true;
  const msg = (error.message || '').toLowerCase();
  return msg.includes('could not find the function')
    || msg.includes('function') && msg.includes('does not exist');
}

function notifyMigrationMissing() {
  if (migrationToastShown) return;
  migrationToastShown = true;
  console.warn(
    'save_prism_decks RPC not found in Supabase project. ' +
    'Falling back to separate writes of decks, cards and split groups. ' +
    'Run supabase-schema.sql in the Supabase SQL Editor to restore atomic deck sync.'
  );
  showToast(
    'Sync is using a fallback. Run supabase-schema.sql in your Supabase SQL Editor to enable atomic card sync.',
    'warning',
    'triangle-exclamation'
  );
}

async function replaceDeckCardsFallback(supabase, { row, cards }) {
  const { error: delError } = await supabase
    .from('deck_cards')
    .delete()
    .eq('deck_id', row.id);

  if (delError) return delError;

  if (cards.length === 0) return null;

  const { error: insError } = await supabase
    .from('deck_cards')
    .insert(cards.map(card => ({ ...card, deck_id: row.id, created_at: row.updated_at })));

  return insError || null;
}

// What save_prism_decks does, one write at a time and checked for Membership only:
// a deck or split another device saves meanwhile is written over (#513, #597).
async function saveDecksFallback(supabase, prism, cloudPrism, decks, deletedDecks) {
  const write = async (what, request) => {
    const { error } = await request;
    if (error) console.error(`Error ${what} in Supabase:`, error);
    return !error;
  };

  // As save_prism_decks does: no policy gates replacing cards or deleting a deck.
  const { data: entitled } = await supabase.rpc('is_entitled');
  if (!entitled) return false;

  // A new deck's row goes up at the epoch, and every row gets its real
  // updated_at once its cards are saved: a device pulling in between must not
  // record the new timestamp with the old cards (#503).
  const newRows = decks.filter(deck => deck.expected === EPOCH).map(({ row }) => ({ ...row, updated_at: EPOCH }));
  if (newRows.length > 0 && !(await write('adding decks', supabase.from('decks').upsert(newRows, { onConflict: 'id' })))) return false;

  // One failing deck doesn't leave the ones after it without cards.
  const saved = [];
  for (const deck of decks) {
    const error = await replaceDeckCardsFallback(supabase, deck);
    if (error) console.error('Error replacing cards for deck', deck.row.name, ':', error);
    else saved.push(deck.row);
  }
  if (saved.length > 0 && !(await write('stamping saved decks', supabase.from('decks').upsert(saved, { onConflict: 'id' })))) return false;

  if (!(await write('saving split groups', supabase.from('prisms')
    .update({ split_groups: prism.splitGroups || [] }).eq('id', prism.id)))) return false;

  for (const { id } of cloudPrism?.decks || []) {
    if (deletedDecks[id] && !(await write('deleting a removed deck', supabase.from('decks')
      .delete().eq('id', id).lte('updated_at', deletedDecks[id])))) return false;
  }
  return saved.length === decks.length;
}

// ============================================
// SYNC STATUS EVENTS
// ============================================

let syncStatusListeners = [];

export function onSyncStatusChange(cb) {
  syncStatusListeners.push(cb);
  return () => { syncStatusListeners = syncStatusListeners.filter(l => l !== cb); };
}

function emitSyncStatus(status, detail) {
  syncStatusListeners.forEach(cb => {
    try { cb(status, detail); } catch { /* listener errors must not break sync */ }
  });
}

// ============================================
// SUPABASE SYNC FUNCTIONS
// ============================================

/**
 * Check if we should sync with Supabase
 * @returns {boolean}
 */
function shouldSyncToSupabase() {
  return isConfigured() && getCurrentUser() !== null;
}

// A lapsed Membership pauses cloud WRITES and keeps cloud READS (#212): the
// cloud copy is retained as a dated snapshot the member can still pull on any
// device, and nothing they do afterwards goes up until they join again.
//
// Fails open. This is only ever set by a definite "not entitled" from
// syncWithSupabase, so an entitlement read that errors keeps syncing — the
// precedent isPaymentEnforced() sets. It is refreshed once per page load,
// where auth resolves; a lapse mid-session takes effect on the next load.
let cloudWritesPaused = false;

// The entitlement read that is deciding the flag above, while it is in flight.
// Auth publishes the user before the verdict lands, so without this there is a
// window — short, but exactly as long as one RPC — in which the gate below
// answers "write" for a lapsed member because nobody has asked yet.
let entitlementCheck = null;

async function refreshCloudWritePause() {
  const check = isEntitled();
  entitlementCheck = check;
  try {
    cloudWritesPaused = !(await check);
  } finally {
    // Only the current check may clear the slot; a superseded one must not
    // reopen the gate on behalf of a verdict still being read.
    if (entitlementCheck === check) entitlementCheck = null;
  }
}

/**
 * Whether cloud writes are allowed right now: not while a lapse pauses them,
 * nor after a failed cloud load (#563). Every upload, delete and debounced
 * drain gates on this; the pull paths keep using shouldSyncToSupabase() so
 * reads survive a lapse.
 */
function shouldWriteToSupabase() {
  return shouldSyncToSupabase() && !cloudWritesPaused && !cloudLoadFailed;
}

/**
 * The same gate, for the paths that write immediately instead of through the
 * debounce: wait out a verdict that is already being read, then answer. This
 * closes the window without failing closed — a page that never checks leaves
 * entitlementCheck null, so `await null` passes straight through and the flag's
 * fail-open default still governs.
 */
async function canWriteToSupabase() {
  await entitlementCheck;
  return shouldWriteToSupabase();
}

// PRISMs the server refused, by id: 'cap' (25 cloud PRISMs, #209) or
// 'other-account' (it is another account's, #579). They stay on this
// device and are not retried this page load, except by Sync Now.
const localOnlyPrisms = new Map();

/** Whether this PRISM was refused a cloud copy. Drives the local-only notice. */
export function isPrismLocalOnly(prismId) {
  return localOnlyPrisms.has(prismId);
}

/** Whether it was refused because it belongs to another account. Words the notice. */
export function isOtherAccountPrism(prismId) {
  return localOnlyPrisms.get(prismId) === 'other-account';
}

/** Whether cloud writes are paused by a lapse. Drives the paused notice. */
export function isCloudWritePaused() {
  return cloudWritesPaused;
}

// The last full load (syncWithSupabase: sign-in, session restore) failed
// (#563); a failed per-PRISM read in a save does not set it. This device has
// merged nothing from the cloud, so it writes nothing to it until a load works:
// the edits stay local, and that load merges and uploads them.
let cloudLoadFailed = false;

/** Whether the last full cloud load failed. Drives the failed sync state and its retry. */
export function isCloudLoadFailed() {
  return cloudLoadFailed;
}

/**
 * The date of the cloud copy, as an ISO string, or null if there has never
 * been one. This is the PRISM's own updatedAt as of the last successful cloud
 * write — the sync baseline, which is the only local record of what the cloud
 * holds — so it dates the copy, not the upload. Without a prismId, the newest
 * across every PRISM (the account-level answer the profile page shows).
 * @param {string} [prismId]
 * @returns {string|null}
 */
export function getLastCloudSyncDate(prismId) {
  const syncState = ensureSyncState(loadStorage());
  const baselines = prismId
    ? [syncState.prismBaselines[prismId]]
    : Object.values(syncState.prismBaselines);
  return baselines.reduce(
    (newest, baseline) =>
      baseline?.updatedAt && getTimestampMs(baseline.updatedAt) > getTimestampMs(newest)
        ? baseline.updatedAt
        : newest,
    null
  );
}

/**
 * Save a PRISM's decks, cards and split groups, all or nothing (#597): the
 * server refuses when another device saved the split groups or one of the decks
 * since `cloudPrism` was read. The next sync merges that and writes again.
 */
async function saveDecksToSupabase(supabase, prism, cloudPrism, prismUpdatedAt) {
  const cloudDecks = new Map((cloudPrism?.decks || []).map(deck => [deck.id, deck]));
  const decks = (prism.decks || []).map(deck => {
    const cloudDeck = cloudDecks.get(deck.id);
    const deckUpdatedAt = deck.updatedAt || prismUpdatedAt;
    return {
      // A new column goes here and in save_prism_decks.
      row: {
        id: deck.id,
        prism_id: prism.id,
        name: deck.name,
        color: deck.color,
        bracket: deck.bracket,
        stripe_position: deck.stripePosition,
        sort_order: deck.stripePosition,
        split_group_id: deck.splitGroupId || null,
        created_at: deck.createdAt || cloudDeck?.createdAt || deckUpdatedAt,
        updated_at: deckUpdatedAt,
        cards_updated_at: deck.cardsUpdatedAt || null,
        source_url: deck.sourceUrl || null
      },
      // What the save read. A deck the cloud copy lacks is new, or its cards never arrived.
      expected: cloudDeck ? cloudDeck.updatedAt : EPOCH,
      cards: (deck.cards || []).map(card => ({
        card_name: card.name,
        quantity: card.quantity || 1,
        is_commander: !!card.isCommander,
        is_basic_land: !!card.isBasicLand,
        sleeve: card.sleeve || null,
        is_sideboard: !!card.isSideboard,
        printing: card.printing || null
      }))
    };
  });

  // Delete only decks this device deleted, and has not seen edited since: the
  // merge's rule, compared by the server. A deck merely absent here may have
  // been uploaded by another device after this save's merge (#594).
  const held = new Set(decks.map(({ row }) => row.id));
  const deletedDecks = Object.fromEntries(
    Object.entries(getPrismBaseline(loadStorage(), prism.id).deletedDecks).filter(([id]) => !held.has(id))
  );

  // Never the fallback for a Base list, here or in the cloud (#644): halfway
  // through it a deck sits beside a Base list it was not built on, and another
  // device would take the wrong cards for its own. The save waits for the function.
  const needsRpc = [...(prism.splitGroups || []), ...(cloudPrism?.splitGroups || [])].some(baseRecord);
  if (!rpcUnavailable || needsRpc) {
    const { error } = await supabase.rpc('save_prism_decks', {
      p_prism_id: prism.id,
      p_decks: decks.map(({ row, expected, cards }) => ({ ...row, expected_updated_at: expected, cards })),
      p_split_groups: prism.splitGroups || [],
      p_expected_split_groups: cloudPrism?.[GROUPS_AS_READ] || [],
      p_deleted_decks: deletedDecks
    });
    if (!error) return true;
    const missing = isFunctionNotFoundError(error);
    if (!missing || needsRpc) {
      console.error(missing
        ? 'Nothing saved to Supabase: a PRISM with a Base list needs the save_prism_decks function. Run supabase-schema.sql in the Supabase SQL Editor.'
        : 'Error saving decks to Supabase:', error);
      return false;
    }
    rpcUnavailable = true;
    notifyMigrationMissing();
  }
  return saveDecksFallback(supabase, prism, cloudPrism, decks, deletedDecks);
}

/**
 * Save a PRISM to Supabase
 * @param {Object} prism - The PRISM to save
 * @param {Object|null} cloudPrism - this account's cloud copy that `prism` was
 *   merged with, null when the cloud has none
 */
async function savePrismToSupabase(prism, cloudPrism) {
  const supabase = getSupabase();
  const user = getCurrentUser();
  if (!supabase || !user) return false;

  // Another account's PRISM its cloud never had: the server would take it, so
  // it is refused here (#579). One that was uploaded is the server's to refuse:
  // it can tell when that account has been deleted.
  const { accountId, uploaded } = getPrismBaseline(loadStorage(), prism.id);
  if (!cloudPrism && accountId && accountId !== user.id && !uploaded) {
    localOnlyPrisms.set(prism.id, 'other-account');
    return false;
  }

  try {
    const prismUpdatedAt = prism.updatedAt || new Date().toISOString();

    // Decks first when the cloud has the PRISM: a save they refuse then leaves
    // the other device's marks alone too. A new PRISM's decks need its row.
    if (cloudPrism && !(await saveDecksToSupabase(supabase, prism, cloudPrism, prismUpdatedAt))) return false;

    // Without split_groups, which the decks' save writes.
    const { error: prismError } = await supabase
      .from('prisms')
      .upsert({
        id: prism.id,
        user_id: user.id,
        name: prism.name,
        marked_cards: prism.markedCards || [],
        marked_cards_updated_at: prism.markedCardsUpdatedAt || null,
        mark_times: prism.markTimes || {},
        use_dedicated_commander_copies: prism.useDedicatedCommanderCopies || false,
        use_dedicated_commander_copies_updated_at: prism.useDedicatedCommanderCopiesUpdatedAt || null,
        use_proxies: prism.useProxies || false,
        use_proxies_updated_at: prism.useProxiesUpdatedAt || null,
        use_pool_marks: prism.usePoolMarks || false,
        use_pool_marks_updated_at: prism.usePoolMarksUpdatedAt || null,
        use_proxy_marks: prism.useProxyMarks || false,
        use_proxy_marks_updated_at: prism.useProxyMarksUpdatedAt || null,
        proxies: prism.proxies || {},
        proxy_times: prism.proxyTimes || {},
        land_plans: prism.landPlans || {},
        land_plan_times: prism.landPlanTimes || {},
        name_updated_at: prism.nameUpdatedAt || null,
        removed_cards: prism.removedCards || [],
        created_at: prism.createdAt || prismUpdatedAt,
        updated_at: prismUpdatedAt
      }, { onConflict: 'id' });

    if (prismError) {
      if (prismError.code === '42501') {
        // Postgres names the USING expression when the id's existing row is
        // another account's (#579; tests/prism-cap.sql pins the wording).
        // shortcut: at the cap the INSERT policy refuses first, so that PRISM
        // reads as the cap until a place frees; a server check could tell.
        if (prismError.message?.includes('USING expression')) {
          localOnlyPrisms.set(prism.id, 'other-account');
          return false;
        }
        // For a PRISM the cloud has never held it is the cap: writes only get
        // here entitled and as the owner (#209).
        if (!getLastCloudSyncDate(prism.id)) {
          localOnlyPrisms.set(prism.id, 'cap');
          return false;
        }
      }
      console.error('Error saving prism to Supabase:', prismError);
      return false;
    }
    localOnlyPrisms.delete(prism.id);

    if (!cloudPrism && !(await saveDecksToSupabase(supabase, prism, null, prismUpdatedAt))) return false;

    // Planned swaps (#364) after the decks they reference. A swap whose deck
    // is gone waits for the Swap Queue to drop it; its cloud row went with
    // the deck.
    const deckIds = new Set((prism.decks || []).map(deck => deck.id));
    const plannedSwaps = (prism.plannedSwaps || []).filter(swap => deckIds.has(swap.deckId));
    if (plannedSwaps.length > 0) {
      const { error: swapsUpsertError } = await supabase
        .from('planned_swaps')
        .upsert(plannedSwaps.map(swap => ({
          id: swap.id,
          prism_id: prism.id,
          deck_id: swap.deckId,
          incoming: swap.incoming,
          outgoing: swap.outgoing || null,
          copies: swap.copies || 1,
          note: swap.note || null,
          created_at: swap.createdAt || prismUpdatedAt,
          updated_at: swap.updatedAt || prismUpdatedAt
        })), { onConflict: 'id' });

      if (swapsUpsertError) {
        console.error('Error upserting planned swaps to Supabase:', swapsUpsertError);
        return false;
      }
    }

    // Delete only rows this device has evidence it removed: a tombstone, or a
    // swap it synced before that is no longer queued here. A row merely absent
    // here may have been queued on another device after this save's merge.
    // shortcut: tombstones are never pruned, so this list only grows; prune
    // once a successful delete is recorded in the baseline.
    const baseline = getPrismBaseline(loadStorage(), prism.id);
    const queuedIds = new Set((prism.plannedSwaps || []).map(swap => swap.id));
    const removedSwapIds = [...new Set([
      ...Object.keys(baseline.deletedPlannedSwaps),
      ...Object.keys(baseline.plannedSwapUpdatedAts)
    ])].filter(id => !queuedIds.has(id));
    if (removedSwapIds.length > 0) {
      const { error: deleteSwapsError } = await supabase
        .from('planned_swaps')
        .delete()
        .eq('prism_id', prism.id)
        .in('id', removedSwapIds);
      if (deleteSwapsError) {
        console.error('Error deleting removed planned swaps from Supabase:', deleteSwapsError);
        return false;
      }
    }

    // Token pack choices (#412): upsert only, never delete (mergeTokenChoices).
    const tokenChoices = prism.tokenChoices || [];
    if (tokenChoices.length > 0) {
      const { error: tokenChoicesError } = await supabase
        .from('token_choices')
        .upsert(tokenChoices.map(choice => ({
          prism_id: prism.id,
          kind: choice.kind,
          oracle_id: choice.oracleId,
          // Every row carries every column (one bulk upsert); deck_id '' off 'added'.
          ...TOKEN_CHOICE_EMPTY_ROW,
          ...Object.fromEntries(Object.entries(TOKEN_CHOICE_FIELDS[choice.kind] || {})
            .map(([field, column]) => [column, choice[field] ?? TOKEN_CHOICE_EMPTY_ROW[column]])),
          updated_at: choice.updatedAt || prismUpdatedAt
        })), { onConflict: 'prism_id,kind,oracle_id,deck_id' });
      if (tokenChoicesError) {
        console.error('Error upserting token choices to Supabase:', tokenChoicesError);
        return false;
      }
    }

    debugLog('PRISM saved to Supabase:', prism.name);
    return true;
  } catch (err) {
    console.error('Error syncing to Supabase:', err);
    return false;
  }
}

/**
 * Delete a PRISM from Supabase
 * @param {string} prismId - The PRISM ID to delete
 */
async function deletePrismFromSupabase(prismId) {
  const supabase = getSupabase();
  const user = getCurrentUser();
  if (!supabase || !user) return false;

  try {
    const { error } = await supabase
      .from('prisms')
      .delete()
      .eq('id', prismId)
      .eq('user_id', user.id);

    if (error) {
      console.error('Error deleting prism from Supabase:', error);
      return false;
    }
    return true;
  } catch (err) {
    console.error('Error deleting from Supabase:', err);
    return false;
  }
}

// Throws when the read fails (#563): null means "no cloud copy", and the save
// uploads over that unmerged.
async function loadPrismFromSupabase(prismId) {
  const supabase = getSupabase();
  const user = getCurrentUser();
  if (!supabase || !user) return null;

  const { data: prism, error } = await supabase
    .from('prisms')
    .select(PRISM_SELECT)
    .eq('id', prismId)
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) throw error;
  return prism ? buildPrismFromRow(prism) : null;
}

/**
 * Load all PRISMs from Supabase
 * @returns {Object|null} Map of prism id -> prism object, or null when the read
 *   failed or an empty one can't be confirmed as this account's
 *   (syncWithSupabase reads null as a failed load, #563)
 */
export async function loadPrismsFromSupabase() {
  const supabase = getSupabase();
  const user = getCurrentUser();
  if (!supabase || !user) return null;

  try {
    // Fetch prisms with decks and cards
    const { data: prisms, error: prismsError } = await supabase
      .from('prisms')
      .select(PRISM_SELECT)
      .eq('user_id', user.id)
      .order('updated_at', { ascending: false });

    if (prismsError) {
      console.error('Error loading prisms from Supabase:', prismsError);
      return null;
    }

    // A deleted account's token outlives it and reads an empty cloud, as does
    // the token of an account another tab just signed in to. The merge would
    // take that as "every PRISM was deleted elsewhere".
    if (!prisms?.length && Object.keys(ensureSyncState(loadStorage()).prismBaselines).length > 0) {
      const { data, error } = await supabase.auth.getUser();
      if (error || data.user?.id !== user.id) return null;
    }

    // Transform to app format
    const prismMap = {};
    for (const prism of prisms || []) {
      prismMap[prism.id] = buildPrismFromRow(prism);
    }

    debugLog('Loaded', Object.keys(prismMap).length, 'prisms from Supabase');
    return prismMap;
  } catch (err) {
    console.error('Error loading from Supabase:', err);
    return null;
  }
}

// Per key, the later of two times (ties a).
function newerTimes(a = {}, b = {}) {
  const times = { ...b };
  for (const [key, at] of Object.entries(a)) {
    if (getTimestampMs(at) >= getTimestampMs(times[key])) times[key] = at;
  }
  return times;
}

/**
 * Per key, the side with the newer mark or un-mark (markTimes) wins (#500),
 * so an un-mark beats an older copy that still holds the mark, and a re-mark
 * beats an older un-mark. A key neither side has a time for (marked before
 * #500) stays marked if either side holds it, as the old union did.
 */
function mergeMarks(local, cloud) {
  const localMarked = new Set(local.markedCards || []);
  const cloudMarked = new Set(cloud.markedCards || []);
  const localTimes = local.markTimes || {};
  const cloudTimes = cloud.markTimes || {};
  const markedCards = [...new Set([...localMarked, ...cloudMarked])].filter(key => {
    const localMs = getTimestampMs(localTimes[key]);
    const cloudMs = getTimestampMs(cloudTimes[key]);
    if (localMs === cloudMs) return true;
    return localMs > cloudMs ? localMarked.has(key) : cloudMarked.has(key);
  });
  return { markedCards, markTimes: newerTimes(localTimes, cloudTimes) };
}

/**
 * Proxy counts (#547) merge per card name on proxyTimes, newer wins, ties
 * local, as marks do (#500): two devices editing different cards keep both,
 * and the newer edit to one card wins. A count of 0 is no entry.
 */
function mergeProxies(local, cloud) {
  const localTimes = local.proxyTimes || {};
  const cloudTimes = cloud.proxyTimes || {};
  const proxies = {};
  for (const name of new Set([...Object.keys(local.proxies || {}), ...Object.keys(cloud.proxies || {})])) {
    const side = getTimestampMs(localTimes[name]) >= getTimestampMs(cloudTimes[name]) ? local : cloud;
    if (side.proxies?.[name]) proxies[name] = side.proxies[name];
  }
  return { proxies, proxyTimes: newerTimes(localTimes, cloudTimes) };
}

// Land plans (#625) merge per land on landPlanTimes, newer wins, ties local, as
// proxy counts do. No entry is the suggested split.
function mergeLandPlans(local, cloud) {
  const localTimes = local.landPlanTimes || {};
  const cloudTimes = cloud.landPlanTimes || {};
  const landPlans = {};
  for (const name of new Set([...Object.keys(local.landPlans || {}), ...Object.keys(cloud.landPlans || {})])) {
    const side = getTimestampMs(localTimes[name]) >= getTimestampMs(cloudTimes[name]) ? local : cloud;
    if (side.landPlans?.[name]) landPlans[name] = side.landPlans[name];
  }
  return { landPlans, landPlanTimes: newerTimes(localTimes, cloudTimes) };
}

/**
 * Merge removedCards arrays via union, deduplicated by removalKey (card, deck, mark).
 * When both contain the same entry, keep the one with the later removedAt.
 */
export function mergeRemovedCards(localArr, cloudArr) {
  const map = new Map();

  // Skip malformed entries (missing cardName) instead of throwing — a single
  // bad row from the cloud or an imported backup must not abort the whole
  // prism merge for the session.
  for (const entry of localArr) {
    if (!isRemovedCardRow(entry)) continue;
    const key = removalKey(entry);
    map.set(key, entry);
  }

  for (const entry of cloudArr) {
    if (!isRemovedCardRow(entry)) continue;
    const key = removalKey(entry);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, entry);
    } else {
      // Latest row wins, but previousQuantity keeps the max of both (#151):
      // successive edits (5→4→3) and cross-device edits must not collapse to
      // the last delta and under-report the surplus copies to clear.
      // A row re-tracked after it closed (#501) is a new removal: the higher
      // generation wins whole, so a closed row's clearedQuantity can't close it.
      const generation = (entry.generation || 0) - (existing.generation || 0);
      if (generation !== 0) {
        map.set(key, generation > 0 ? entry : existing);
        continue;
      }
      const newer = new Date(entry.removedAt) > new Date(existing.removedAt) ? entry : existing;
      const older = newer === entry ? existing : entry;
      // A variant's row that counts marks folded in the open copies of one that
      // counted the deck's (#647) when it took over: the older fields are not its own,
      // but a Clear made on the other device since still counts.
      if (countsDeckCopies(older) && !countsDeckCopies(newer)) {
        const cleared = Math.max(newer.clearedQuantity || 0, older.clearedQuantity || 0);
        const gone = mergeGoneMarks(newer, older);
        map.set(key, newer.deckQuantity != null && cleared ? { ...newer, clearedQuantity: cleared, ...(gone && { goneMarks: gone }) } : newer);
        continue;
      }
      const maxPrev = Math.max(entry.previousQuantity || 0, existing.previousQuantity || 0);
      // clearedQuantity (#376) only goes up too, so a Sleeve reuse ticked on
      // one device is never undone by the other's older row.
      const maxCleared = Math.max(entry.clearedQuantity || 0, existing.clearedQuantity || 0);
      // So does sleeveSwappedQuantity (#401).
      const maxSwapped = Math.max(entry.sleeveSwappedQuantity || 0, existing.sleeveSwappedQuantity || 0);
      const goneMarks = mergeGoneMarks(entry, existing); // #649
      map.set(key, {
        ...newer,
        ...(goneMarks && { goneMarks }),
        ...(maxPrev > 0 && { previousQuantity: maxPrev }),
        ...((entry.deckQuantity != null || existing.deckQuantity != null) && { deckQuantity: Math.max(rowDeckCopies(entry), rowDeckCopies(existing)) }),
        ...(maxCleared > 0 && { clearedQuantity: maxCleared }),
        ...(maxSwapped > 0 && { sleeveSwappedQuantity: maxSwapped }),
        ...((entry.reusedQuantity || existing.reusedQuantity) && { reusedQuantity: Math.max(entry.reusedQuantity || 0, existing.reusedQuantity || 0) }), // #647
      });
    }
  }

  return [...map.values()];
}

// Reads the cloud, and again when a baseline changed meanwhile (another tab's
// sync, or a save's here): the upload it stands for may be newer than the read,
// and the merge would take what the read lacks as deleted elsewhere (#579).
async function readCloud(claim, read) {
  const baselines = () => stable(ensureSyncState(loadStorage()).prismBaselines);
  let before;
  let cloud;
  do {
    before = baselines();
    cloud = await read();
  } while (isSyncCurrent(claim) && baselines() !== before);
  return cloud;
}

// ============================================
// DECK HISTORY SYNC (#495)
// ============================================
// After the decks, in requests of its own that no deck sync waits for. A
// failure only logs: local history stays, and the next save or page load tries again.

// The cloud's deck history as this page's load read it, plus what the page wrote
// since: { [prismId]: { [deckId]: entries } }. Null until a read works, and
// nothing is sent before that.
let cloudHistory = null;

const logHistoryFailure = (error) => console.error('Deck history did not sync:', error);

// Page load, once the decks are up: the only read.
async function syncDeckHistory(claim) {
  const { data, error } = await getSupabase()
    .from('prisms')
    .select('id, decks ( id, deck_history ( id, changed_at, kind, changes ) )')
    .eq('user_id', claim.accountId);
  if (error) throw error;
  if (!isSyncCurrent(claim)) return;
  cloudHistory = Object.fromEntries(data.map(({ id, decks }) => [id, Object.fromEntries(decks.map((deck) => [deck.id,
    cleanHistory(deck.deck_history.map(({ changed_at: at, ...entry }) => ({ ...entry, at })))]))]));
  updateDeckHistory(loadStorage().prisms, cloudHistory);
  for (const prismId of Object.keys(cloudHistory)) await uploadDeckHistory(prismId, claim);
}

// A save, once its decks are up.
async function sendDeckHistory(prism, cloudPrism, claim) {
  if (!cloudHistory) return;
  // A deck the cloud did not hold before this save has no history there, even
  // one it held at page load: deleting it elsewhere deleted that too.
  const held = new Set(cloudPrism?.decks.map(({ id }) => id));
  const known = cloudHistory[prism.id];
  cloudHistory[prism.id] = Object.fromEntries(prism.decks.map(({ id }) => [id, (held.has(id) && known?.[id]) || []]));
  await uploadDeckHistory(prism.id, claim);
}

// Adds the entries the cloud lacks and deletes the ones past the limit.
async function uploadDeckHistory(prismId, claim) {
  if (cloudWritesPaused || !isSyncCurrent(claim)) return;
  const supabase = getSupabase();
  const cloudDecks = cloudHistory[prismId];
  const { added, dropped } = historyToSync(prismId, cloudDecks);
  if (added.length > 0) {
    const { error } = await supabase
      .from('deck_history')
      .upsert(added.map(({ deckId, id, at, kind, changes }) => ({ deck_id: deckId, id, changed_at: at, kind, changes })),
        { onConflict: 'deck_id,id', ignoreDuplicates: true });
    if (error) return logHistoryFailure(error);
    for (const { deckId, ...entry } of added) cloudDecks[deckId].push(entry);
  }
  if (dropped.length > 0) {
    const ids = dropped.slice(0, 100); // they go in the URL; the next sync drops the rest
    const { error } = await supabase
      .from('deck_history')
      .delete()
      .in('deck_id', Object.keys(cloudDecks))
      .in('id', ids);
    if (error) return logHistoryFailure(error);
    for (const deckId of Object.keys(cloudDecks)) cloudDecks[deckId] = cloudDecks[deckId].filter(({ id }) => !ids.includes(id));
  }
}

// ============================================
// SURPLUS LIST SYNC (#514)
// ============================================
// Like the deck history: in requests of its own that no deck sync waits for,
// and a failure only logs.

const SURPLUS_BATCH = 1000; // rows per request, the most the API returns for one

// When each card last changed in the account's cloud list, as this page read it
// or wrote it since: { accountId, times }. Nothing is sent before a read works.
let cloudSurplus = null;

const logSurplusFailure = (error) => console.error('Surplus list did not sync:', error);

// Tells a page that shows the list to draw it again.
const surplusChanged = () => window.dispatchEvent?.(new Event('prism:surplus'));

// Reads the account's whole list, merges it into this browser's, and uploads
// what is newer here.
async function syncSurplus(claim) {
  const rows = [];
  let page;
  do {
    const { data, error } = await getSupabase()
      .from('surplus_cards')
      .select('card_key, name, quantity, updated_at')
      .eq('user_id', claim.accountId)
      .gt('card_key', rows.at(-1)?.card_key ?? '')
      .order('card_key')
      .limit(SURPLUS_BATCH);
    if (error) throw error;
    page = data;
    rows.push(...page);
  } while (page.length > 0);
  if (!isSyncCurrent(claim)) return;
  for (const row of rows) row.updatedAt = new Date(row.updated_at).toISOString();
  cloudSurplus = { accountId: claim.accountId, times: new Map(rows.map((row) => [row.card_key, row.updatedAt])) };
  try {
    if (mergeSurplus(claim.accountId, rows.map(({ name, quantity, updatedAt }) => ({ name, quantity, updatedAt })))) surplusChanged();
  } catch (error) {
    logSurplusFailure(error); // storage is full; what this browser holds can still go up
  }
  await uploadSurplus(claim);
}

async function uploadSurplus(claim) {
  const { times } = cloudSurplus;
  const rows = surplusToSync(claim.accountId, times);
  while (rows.length > 0 && !cloudWritesPaused && isSyncCurrent(claim)) {
    const batch = rows.splice(0, SURPLUS_BATCH);
    const { error } = await getSupabase()
      .from('surplus_cards')
      .upsert(batch.map(({ key, name, quantity, updatedAt }) => ({ user_id: claim.accountId, card_key: key, name, quantity, updated_at: updatedAt })),
        { onConflict: 'user_id,card_key' });
    if (error) throw error;
    for (const { key, updatedAt } of batch) times.set(key, updatedAt);
  }
}

async function sendSurplus() {
  if (!(await canWriteToSupabase())) return;
  const claim = claimSyncHistory();
  if (!claim) return;
  if (cloudSurplus?.accountId === claim.accountId) await uploadSurplus(claim);
  else await syncSurplus(claim);
}

/** The surplus list changed: upload it with the next debounced sync. */
export function queueSurplusSync() {
  if (!shouldWriteToSupabase()) return;
  surplusQueued = true;
  queueSync();
}

/**
 * Sync localStorage with Supabase (called on login)
 */
export async function syncWithSupabase() {
  if (!shouldSyncToSupabase()) return;

  // Entitlement decides writes only — the pull below runs either way, so a
  // lapsed member still gets their cloud copy on a new device.
  await refreshCloudWritePause();

  const claim = claimSyncHistory();
  if (!claim) return;
  if (claimSurplus(claim.accountId)) surplusChanged();
  const cloudPrisms = await readCloud(claim, loadPrismsFromSupabase);
  if (!isSyncCurrent(claim)) return;
  cloudLoadFailed = cloudPrisms === null;
  if (cloudLoadFailed) {
    emitSyncStatus('failed');
    return;
  }

  const storage = loadStorage();
  const syncState = ensureSyncState(storage);
  const merged = {};
  const needsCloudWrite = new Set();
  const prismIds = new Set([
    ...Object.keys(storage.prisms),
    ...Object.keys(cloudPrisms)
  ]);

  for (const prismId of prismIds) {
    const localPrism = storage.prisms[prismId];
    const cloudPrism = cloudPrisms[prismId];
    const baseline = syncState.prismBaselines[prismId];

    if (localPrism && cloudPrism) {
      merged[prismId] = mergePrismVersions(localPrism, cloudPrism, baseline);
      needsCloudWrite.add(prismId);
      continue;
    }

    if (localPrism) {
      // Skip auto-created default prisms: no decks, no cards, no prior sync history.
      // These were created as a UI placeholder before the user's cloud data loaded,
      // and should not be uploaded as phantom empty PRISMs.
      const hasContent = (localPrism.decks?.length > 0) ||
                         (localPrism.markedCards?.length > 0) ||
                         (localPrism.removedCards?.length > 0) ||
                         (localPrism.plannedSwaps?.length > 0);
      const hasBaseline = !!(baseline?.updatedAt);
      if (!hasContent && !hasBaseline && !syncState.keptPrismIds?.includes(prismId)) continue;

      if (!baseline?.updatedAt || getTimestampMs(localPrism.updatedAt) > getTimestampMs(baseline.updatedAt)) {
        merged[prismId] = localPrism;
        needsCloudWrite.add(prismId);
      }
      continue;
    }

    const deletedAt = syncState.deletedPrisms[prismId];
    if (!deletedAt || getTimestampMs(cloudPrism.updatedAt || cloudPrism.createdAt) > getTimestampMs(deletedAt)) {
      merged[prismId] = cloudPrism;
      // cloud-only: no local write needed, just record baseline
    }
  }

  storage.prisms = merged;
  pruneSyncState(storage);

  // Pick the best current PRISM after merge:
  // - If no current PRISM is set or it was deleted, pick most recent
  // - If current PRISM is empty (no decks) and cloud has data, switch to cloud PRISM
  const currentPrism = storage.currentPrismId ? storage.prisms[storage.currentPrismId] : null;
  const currentIsEmpty = !currentPrism || !currentPrism.decks || currentPrism.decks.length === 0;
  const cloudHasData = Object.keys(cloudPrisms).length > 0;

  if (!storage.currentPrismId || !storage.prisms[storage.currentPrismId] || (currentIsEmpty && cloudHasData)) {
    const prismEntries = Object.entries(storage.prisms);
    if (prismEntries.length > 0) {
      prismEntries.sort((a, b) =>
        new Date(b[1].updatedAt || b[1].createdAt) - new Date(a[1].updatedAt || a[1].createdAt)
      );
      storage.currentPrismId = prismEntries[0][0];
    }
  }

  saveStorage(storage);
  updateDeckHistory(storage.prisms);

  for (const [prismId, prism] of Object.entries(storage.prisms)) {
    if (needsCloudWrite.has(prismId)) {
      // This prism has local changes — push merged result to cloud. While
      // writes are paused the upload is skipped AND so is the baseline, which
      // must keep describing what the cloud really holds: it is both the merge
      // reference and the date the paused notice shows.
      if (cloudWritesPaused || !isSyncCurrent(claim)) continue;
      const saved = await savePrismToSupabase(prism, cloudPrisms[prismId]);
      if (!saved) continue;
    }
    // Cloud-only prisms get a baseline too, so future debounced syncs have
    // correct reference timestamps.
    commitPrismBaseline(prism, claim);
  }

  // A local delete never reaches the cloud while paused — the cloud copy is
  // the member's retained snapshot and outlives it.
  if (!cloudWritesPaused) {
    for (const prismId of Object.keys(cloudPrisms)) {
      if (!storage.prisms[prismId] && syncState.deletedPrisms[prismId]) {
        await deletePrismFromSupabase(prismId);
      }
    }
  }

  syncDeckHistory(claim).catch(logHistoryFailure);
  syncSurplus(claim).catch(logSurplusFailure);
  debugLog('Synced with Supabase');
}

/**
 * Retry a failed cloud load, in place: only a load that worked reloads the page,
 * to show what it pulled, so a retry during an outage keeps what is typed on it.
 */
export async function retryCloudLoad() {
  await syncWithSupabase().catch(err => console.error('Retry load failed:', err));
  if (!cloudLoadFailed) window.location.reload();
}

async function syncPrismToSupabase(prismId) {
  if (!(await canWriteToSupabase()) || localOnlyPrisms.has(prismId)) return;

  emitSyncStatus('syncing');

  const claim = claimSyncHistory();
  if (!claim || !loadStorage().prisms[prismId]) {
    emitSyncStatus('failed');
    return;
  }

  let cloudPrism;
  try {
    cloudPrism = await readCloud(claim, () => loadPrismFromSupabase(prismId));
  } catch (err) {
    // Nothing goes up: storage keeps the edit and its baseline, so the next sync merges it.
    console.error('Error loading prism from Supabase:', err);
    emitSyncStatus('failed');
    return;
  }

  // Re-read storage after the network await: savePrism() writes synchronously,
  // so the user may have saved edits while the fetch was in flight. Writing
  // back a pre-await snapshot would silently erase those edits.
  const storage = loadStorage();
  const localPrism = storage.prisms[prismId];
  if (!localPrism || !isSyncCurrent(claim)) {
    emitSyncStatus('failed');
    return;
  }

  const baseline = getPrismBaseline(storage, prismId);
  const mergedPrism = cloudPrism
    ? mergePrismVersions(localPrism, cloudPrism, baseline)
    : localPrism;

  storage.prisms[prismId] = mergedPrism;
  saveStorage(storage);
  updateDeckHistory(storage.prisms);

  const saved = await savePrismToSupabase(mergedPrism, cloudPrism);
  if (saved) {
    // An edit saved during the upload survives this and syncs on the next debounce.
    commitPrismBaseline(mergedPrism, claim);
    emitSyncStatus('synced');
    sendDeckHistory(mergedPrism, cloudPrism, claim).catch(logHistoryFailure);
  } else {
    emitSyncStatus(localOnlyPrisms.has(prismId) ? 'local-only' : 'failed');
  }
}

// ============================================
// SYNC DEBOUNCE
// ============================================

let syncTimeout = null;
// All prism IDs with unsynced local saves. A single ID slot would drop prism
// A's cloud sync whenever prism B is saved inside the debounce window.
const queuedPrismIds = new Set();
let surplusQueued = false;

function queueSync() {
  clearTimeout(syncTimeout);
  syncTimeout = setTimeout(() => {
    syncTimeout = null;
    drainQueuedSyncs();
  }, 2000);
}

function drainQueuedSyncs() {
  if (surplusQueued) {
    surplusQueued = false;
    sendSurplus().catch(logSurplusFailure);
  }
  const prismIds = [...queuedPrismIds];
  queuedPrismIds.clear();
  for (const prismId of prismIds) {
    syncPrismToSupabase(prismId).catch(err => {
      console.error('Background sync failed:', err);
    });
  }
}

// Flush a pending debounced sync on page unload so in-flight edits don't get
// stranded in localStorage. Listen to both beforeunload and pagehide — iOS
// Safari fires only pagehide. Fire-and-forget is acceptable because modern
// browsers keep in-flight fetch() POSTs alive through unload briefly.
if (typeof window !== 'undefined') {
  const flushPendingSync = () => {
    if (!syncTimeout) return;
    clearTimeout(syncTimeout);
    syncTimeout = null;
    if (!shouldWriteToSupabase()) return;
    drainQueuedSyncs();
  };
  window.addEventListener('beforeunload', flushPendingSync);
  window.addEventListener('pagehide', flushPendingSync);
}

// ============================================
// PUBLIC API (unchanged interface)
// ============================================

/**
 * Get the current PRISM being edited
 * @returns {Object|null} The current PRISM or null
 */
export function getCurrentPrism() {
  const raw = readRawStorage();
  const storage = loadStorage(raw);
  if (!storage.currentPrismId) return null;
  return stampRead(storage.prisms[storage.currentPrismId] || null, raw);
}

/**
 * Set the current PRISM
 * @param {string} prismId - The PRISM ID to set as current
 */
export function setCurrentPrism(prismId) {
  const storage = loadStorage();
  storage.currentPrismId = prismId;
  saveStorage(storage);
}

/**
 * Save a PRISM (create or update). Decks whose cards it changes get a deck
 * history entry (#495).
 * @param {Object} prism - The PRISM to save
 * @param {'edit'|'import'|'swap'} [kind] - what that entry is labelled
 */
export function savePrism(prism, kind = 'edit') {
  const raw = readRawStorage();
  const storage = loadStorage(raw);
  const previousPrism = storage.prisms[prism.id] || null;
  const readAs = prism[READ_AS];
  const base = previousPrism && readAs && readAs.raw !== raw ? readAs.base() : null;
  const stale = base && !same(base, previousPrism);
  noteBaseChanges(stale ? base : previousPrism, prism);
  const nextPrism = stale ? rebasePrism(base, prism, previousPrism) : prism;
  recordLocalPrismChanges(storage, previousPrism, nextPrism);
  storage.prisms[prism.id] = nextPrism;
  pruneSyncState(storage);
  const written = saveStorage(storage);
  // Against storage, not the caller's snapshot: what the save did to the deck.
  // A deck only the snapshot has was removed elsewhere, and this save brought it back.
  const snapshot = previousPrism ? base : readAs?.base();
  recordDeckHistory(storage.prisms, nextPrism, [...(snapshot?.decks || []), ...(previousPrism?.decks || [])], kind);
  // The caller now holds what it saved; storage may hold more it never saw.
  if (nextPrism === prism) {
    stampRead(prism, written);
  } else {
    const json = JSON.stringify(prism);
    prism[READ_AS] = { raw: null, base: () => JSON.parse(json) };
  }

  // Sync to Supabase if logged in (debounced to avoid race conditions on rapid saves)
  if (shouldWriteToSupabase()) {
    queuedPrismIds.add(prism.id);
    queueSync();
  }
}

/**
 * Force an immediate sync of the current PRISM, bypassing the debounce.
 * Does nothing after a failed cloud load: that is retried by loading again.
 */
export async function forceSyncCurrentPrism() {
  if (!(await canWriteToSupabase())) return;
  const storage = loadStorage();
  const prismId = storage.currentPrismId;
  if (!prismId) return;
  clearTimeout(syncTimeout);
  syncTimeout = null;
  // Sync the current prism plus anything still queued from the debounce so a
  // pending sync for a different prism isn't silently discarded.
  queuedPrismIds.delete(prismId);
  // Sync Now retries a capped PRISM: a cloud PRISM may have been deleted elsewhere.
  localOnlyPrisms.delete(prismId);
  drainQueuedSyncs();
  await syncPrismToSupabase(prismId).catch(err => {
    console.error('Force sync failed:', err);
  });
}

/**
 * Delete a PRISM
 * @param {string} prismId - The PRISM ID to delete
 */
export function deletePrism(prismId) {
  const storage = loadStorage();
  const syncState = ensureSyncState(storage);
  syncState.deletedPrisms[prismId] = new Date().toISOString();
  delete syncState.prismBaselines[prismId];
  delete storage.prisms[prismId];

  // Clear current if it was the deleted one
  if (storage.currentPrismId === prismId) {
    storage.currentPrismId = null;
  }

  pruneSyncState(storage);
  saveStorage(storage);
  updateDeckHistory(storage.prisms);

  // Sync deletion to Supabase if logged in. Paused: the cloud copy is the
  // member's retained snapshot and outlives a local delete. The verdict may
  // still be in flight, so wait for it rather than race it — and if it never
  // lands, the tombstone recorded above retries the delete at the next sync.
  canWriteToSupabase()
    .then(allowed => allowed && deletePrismFromSupabase(prismId))
    .catch(err => {
      console.error('Background delete failed:', err);
    });
}

/**
 * Get all PRISMs
 * @returns {Array} Array of PRISM objects
 */
export function getAllPrisms() {
  const storage = loadStorage();
  return Object.values(storage.prisms).sort((a, b) =>
    new Date(b.updatedAt) - new Date(a.updatedAt)
  );
}

/**
 * Get a specific PRISM by ID
 * @param {string} prismId - The PRISM ID
 * @returns {Object|null} The PRISM or null
 */
export function getPrism(prismId) {
  const raw = readRawStorage();
  return stampRead(loadStorage(raw).prisms[prismId] || null, raw);
}

/**
 * Get user preferences
 * @returns {Object} User preferences
 */
export function getPreferences() {
  const storage = loadStorage();
  const defaults = getDefaultStorage().preferences;
  return { ...defaults, ...storage.preferences };
}

/**
 * Update user preferences
 * @param {Object} updates - Preference updates
 */
export function updatePreferences(updates) {
  const storage = loadStorage();
  storage.preferences = {
    ...storage.preferences,
    ...updates
  };
  saveStorage(storage);
}

// Slider order for the Position Numbers preference (slider values 1..3).
export const STRIPE_NUMBERS_MODES = ['none', 'some', 'all'];

/**
 * Get the stripe position-numbers mode.
 * Falls back to the legacy showStripePositionNumbers boolean for users who
 * set the old toggle before the three-way slider existed.
 * @returns {'none'|'some'|'all'}
 */
export function getStripeNumbersMode() {
  const prefs = getPreferences();
  if (STRIPE_NUMBERS_MODES.includes(prefs.stripeNumbersMode)) return prefs.stripeNumbersMode;
  return prefs.showStripePositionNumbers ? 'some' : 'none';
}

/**
 * Get the color scheme preference
 * @returns {string} 'light', 'dark', or 'auto'
 */
export function getColorScheme() {
  const prefs = getPreferences();
  return prefs.colorScheme || 'auto';
}

/**
 * Set the color scheme preference
 * @param {string} scheme - 'light', 'dark', or 'auto'
 */
export function setColorScheme(scheme) {
  updatePreferences({ colorScheme: scheme });
}

/**
 * Import data from JSON (for restore)
 * @param {string} jsonString - The JSON data to import
 * @returns {boolean} Success status
 */
export function importAllData(jsonString) {
  try {
    const data = JSON.parse(jsonString);
    if (!data.version || !data.prisms) {
      throw new Error('Invalid data format');
    }
    const merged = {
      ...getDefaultStorage(),
      ...data,
      syncState: getDefaultStorage().syncState,
      version: CURRENT_VERSION
    };

    // Untrusted file: colors and slots flow unescaped into render/export HTML,
    // so clamp them (same rules as the deck-import path). Malformed rows are dropped.
    for (const prism of Object.values(merged.prisms || {})) {
      if (prism?.decks) prism.decks = prism.decks.filter(isObject);
      if (prism?.splitGroups) prism.splitGroups = prism.splitGroups.filter(isObject);
      if (prism?.removedCards) prism.removedCards = prism.removedCards.filter(isRemovedCardRow).map(cleanRemovedCard);
      for (const deck of prism?.decks || []) {
        deck.color = clampHex(deck.color);
        deck.stripePosition = validSlot(deck.stripePosition);
        if (Array.isArray(deck.cards)) deck.cards = deck.cards.filter(isObject).map(({ printing, ...card }) => ({ ...card, ...withPrinting(printing) }));
      }
      for (const group of prism?.splitGroups || []) {
        group.sideAColor = clampHex(group.sideAColor);
        group.sideAPosition = validSlot(group.sideAPosition);
        if ('baseList' in group) group.baseList = cleanBaseList(group.baseList);
        delete group.stoppedBaseList;
      }
    }

    saveStorage(merged);

    // Sync imported data to Supabase through the normal per-prism path, which
    // records the baseline only once the upload has actually succeeded. A
    // baseline claims "this is what the cloud holds": writing one up front
    // dates the paused notice off a sync that never happened and makes the
    // next login treat a failed import upload as already-uploaded. The path
    // gates itself, so a logged-out or paused import records none.
    for (const prismId of Object.keys(merged.prisms)) {
      syncPrismToSupabase(prismId).catch(err => {
        console.error('Failed to sync imported prism:', err);
      });
    }

    return true;
  } catch (error) {
    console.error('Error importing data:', error);
    return false;
  }
}
