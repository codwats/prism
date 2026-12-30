/**
 * Land plan (#625): the player's own choice of which decks share each copy of a
 * basic land. `prism.landPlans` is { normalized land name: groups }, a group
 * being { copies, decks (sorted ids), prints?: [{ key, copies }] }; no entry is
 * the suggested split. savePrism times each changed name in `landPlanTimes`,
 * which merges per name, newer wins. No Membership check here: a stored plan
 * always decides the batches.
 */
import { processCards } from './processor.js';
import { normalizeCardName, markingCards, isBasicLand } from './parser.js';
import { cleanPrinting } from './printings.js';
import { poolMarkKey, isPoolTickOf } from './pool-mark.js';
import { trackStaleProxyMarks } from './swap.js';
import { isCardDone, isObject, MAX_COPIES } from '../core/utils.js';

const placed = (groups, id) => groups.reduce((n, g) => n + (g.decks.includes(id) ? g.copies : 0), 0);

// The first `keep` copies' printings, and the rest.
function splitPrints(prints = [], keep) {
  const kept = [];
  const rest = [];
  for (const { key, copies } of prints) {
    const n = Math.min(copies, keep);
    if (n) kept.push({ key, copies: n });
    if (copies > n) rest.push({ key, copies: copies - n });
    keep -= n;
  }
  return [kept, rest];
}

// Groups with the same decks are one group; an empty one is none.
function tidy(groups) {
  const byDecks = new Map();
  for (const { copies, decks, prints } of groups) {
    const ids = [...new Set(decks)].sort();
    if (!ids.length || !(copies > 0)) continue;
    const group = byDecks.get(ids.join()) || byDecks.set(ids.join(), { copies: 0, decks: ids, prints: [] }).get(ids.join());
    group.copies += copies;
    for (const print of prints || []) {
      const same = group.prints.find((p) => p.key === print.key);
      if (same) same.copies += print.copies;
      else group.prints.push({ key: print.key, copies: print.copies });
    }
  }
  return [...byDecks.values()].map(({ copies, decks, prints }) => {
    const [kept] = splitPrints(prints, copies);
    return { copies, decks, ...(kept.length ? { prints: kept } : {}) };
  });
}

/**
 * `groups` cut to what the decks run (`need`: deck id -> copies). A deck not in
 * `need` leaves its groups. A deck placed on more copies than it runs gives up
 * the copies only it uses, then the shared ones with the fewest other decks,
 * which keep them. Copies it runs on top are left out of the plan.
 */
export function fitPlan(groups, need) {
  const list = tidy(groups.map((g) => ({ ...g, decks: g.decks.filter((id) => need.has(id)) })));
  for (const [id, quantity] of need) {
    let excess = placed(list, id) - quantity;
    while (excess > 0) {
      const from = list.filter((g) => g.copies > 0 && g.decks.includes(id))
        .reduce((best, g) => (!best || g.decks.length <= best.decks.length ? g : best), null);
      const take = Math.min(excess, from.copies);
      const [kept, moved] = splitPrints(from.prints, from.copies - take);
      from.copies -= take;
      from.prints = kept;
      const others = from.decks.filter((d) => d !== id);
      if (others.length) list.push({ copies: take, decks: others, prints: moved });
      excess -= take;
    }
  }
  return tidy(list);
}

/** Deck id -> copies of one card, main and Sideboard (#29). */
export function deckQuantities(prism, name) {
  const need = new Map();
  for (const deck of prism.decks) {
    const card = markingCards(deck.cards).find((c) => normalizeCardName(c.name) === name);
    if (card) need.set(deck.id, card.quantity || 1);
  }
  return need;
}

export const setPlan = (prism, name, groups) => {
  const plans = { ...prism.landPlans };
  if (groups.length) plans[name] = groups;
  else delete plans[name];
  prism.landPlans = plans;
};

/**
 * After a deck change: cuts every plan to what the decks now run. Mutates; the
 * caller saves. Returns the names of the lands whose plan differs from `before`:
 * pass the plans from before the change when more than this cut can alter them.
 */
export function fitLandPlans(prism, before = prism.landPlans) {
  const same = (a = [], b = []) => JSON.stringify(tidy(a)) === JSON.stringify(tidy(b));
  for (const [name, groups] of Object.entries(prism.landPlans || {})) {
    const fitted = fitPlan(groups, deckQuantities(prism, name));
    if (!same(fitted, groups)) setPlan(prism, name, fitted);
  }
  return Object.keys({ ...before, ...prism.landPlans })
    .filter((name) => !same(before?.[name], prism.landPlans?.[name])).map(landTitle);
}

const landTitle = (name) => name.replace(/\b\w/g, (c) => c.toUpperCase());

/** What a save's message says about the plans it changed. */
export const planChangeNote = (names = []) => (names.length
  ? ` Your ${new Intl.ListFormat('en').format([...new Set(names)])} plan${new Set(names).size > 1 ? 's' : ''} changed to match.`
  : '');

/**
 * Plans from a file or the cloud: basic lands and whole numbers only, and known
 * decks only when `deckIds` is given. A cloud read gives none: a plan uploads
 * before its new decks do, and dropping one here would send the plan back
 * without it. fitPlan ignores a deck that isn't there.
 */
export function cleanLandPlans(value, deckIds, mapId = (id) => id) {
  const isCount = (n) => Number.isInteger(n) && n > 0 && n <= MAX_COPIES;
  const list = (v) => (Array.isArray(v) ? v : []);
  const plans = {};
  for (const [name, groups] of Object.entries(isObject(value) ? value : {})) {
    if (!isBasicLand(name) || name !== normalizeCardName(name)) continue;
    const clean = tidy(list(groups).filter((g) => isObject(g) && isCount(g.copies)).map((g) => ({
      copies: g.copies,
      decks: list(g.decks).filter((id) => typeof id === 'string').map(mapId).filter((id) => !deckIds || deckIds.has(id)),
      prints: list(g.prints).filter((p) => isCount(p?.copies) && cleanPrinting({ key: p.key })),
    })));
    if (clean.length) plans[name] = clean;
  }
  return plans;
}

/**
 * Save a land's plan. `groups` are { copies, decks, prints?, painted? }; every
 * deck in them gets exactly the copies it runs. `painted`: the player has
 * painted that group's copies already. Mutates; the caller saves.
 */
export function saveLandPlan(prism, landName, groups) {
  const name = normalizeCardName(landName);
  if (!isBasicLand(name)) throw new Error(`${landName} is not a basic land.`);
  const need = deckQuantities(prism, name);
  for (const g of groups) {
    if (!Number.isInteger(g.copies) || g.copies < 1 || !g.decks.length) throw new Error('Each group needs copies and a deck.');
    if (g.decks.some((id) => !need.has(id))) throw new Error(`A deck in this plan doesn't run ${landName}.`);
  }
  for (const deck of prism.decks) {
    const given = placed(groups, deck.id);
    if (given && given !== need.get(deck.id)) throw new Error(`${deck.name} runs ${need.get(deck.id)} ${landName}; the plan gives it ${given}.`);
  }
  const painted = new Map(); // deck ids -> copies the player says are painted
  for (const g of groups.filter((x) => x.painted)) {
    const ids = [...g.decks].sort().join();
    painted.set(ids, (painted.get(ids) || 0) + g.copies);
  }
  replacePlan(prism, name, tidy(groups), painted);
}

/** Back to the suggested split, with the same tick rules. Mutates; the caller saves. */
export function useSuggestedSplit(prism, landName) {
  replacePlan(prism, normalizeCardName(landName), [], new Map());
}

/**
 * A processed card's painted batches: `stripes`, those with their marks
 * painted, and `pool`, those with a painted Pool mark.
 */
export function paintedBatches(card, markedCards) {
  const marked = new Set(markedCards || []);
  const allDone = isCardDone(card, marked);
  return {
    stripes: card.batches.filter((b) => allDone || (card.batches.length > 1 && marked.has(b.key))),
    pool: card.batches.filter((b) => b.isPool && marked.has(poolMarkKey(card, b))),
  };
}

// Sets the plan and re-ticks the land from scratch: a batch is Done only when at
// least as many copies were painted for the same decks, so no older tick can
// make a new group read Done (#619). Pool mark ticks (#548) the same way.
function replacePlan(prism, name, groups, said) {
  const find = () => processCards(prism).find((c) => c.normalizedName === name);
  const before = find();
  if (!before) throw new Error('No deck runs that land.');
  const done = paintedBatches(before, prism.markedCards);
  const painted = new Map(said);
  const pooled = new Map();
  const add = (map, ids, copies) => map.set(ids, Math.max(copies, map.get(ids) || 0));
  for (const b of done.stripes) add(painted, b.participantIds.join(), b.copyCount);
  for (const b of done.pool) add(pooled, b.participantIds.join(), b.copyCount);

  setPlan(prism, name, groups);
  const after = find();
  const ticks = [];
  for (const b of after.batches) {
    const ids = b.participantIds.join();
    if ((painted.get(ids) || 0) >= b.copyCount) ticks.push(b.key, ...(after.batches.length === 1 ? [after.name] : []));
    if (b.isPool && (pooled.get(ids) || 0) >= b.copyCount) ticks.push(poolMarkKey(after, b));
  }
  const stale = (k) => k === before.name || k.startsWith(`${before.name}|`) || isPoolTickOf(k, before.name);
  prism.markedCards = [...(prism.markedCards || []).filter((k) => !stale(k)), ...ticks];
  const now = new Date().toISOString();
  prism.markedCardsUpdatedAt = now;
  prism.updatedAt = now;
  trackStaleProxyMarks(prism, now); // fewer copies can strand a proxy mark (#549)
}
