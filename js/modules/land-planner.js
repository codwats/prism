/**
 * The logic behind the Land Planner page (#625). A draft is
 * { planned: deck ids, groups: [{ copies, decks, prints?, painted? }] } for one
 * land; saving it goes through land-plan.js, and the caller calls savePrism.
 */
import { processCards, marksForParticipants } from './processor.js';
import { fitPlan, saveLandPlan, useSuggestedSplit, deckQuantities, paintedBatches, setPlan } from './land-plan.js';
import { POOL_MARK_COLOR } from './pool-mark.js';
import { printingLabel } from './printings.js';
import { isCardDone } from '../core/utils.js';

const sum = (list, of) => list.reduce((n, x) => n + of(x), 0);
const sig = (ids) => [...ids].sort().join();
export const landCard = (prism, name) => processCards(prism).find((c) => c.normalizedName === name);
const suggestedCard = (prism, name, ids) => landCard({
  ...prism,
  decks: ids ? prism.decks.filter((d) => ids.includes(d.id)) : prism.decks,
  landPlans: { ...prism.landPlans, [name]: undefined },
}, name);

export const placedCopies = (groups, id) => sum(groups, (g) => (g.decks.includes(id) ? g.copies : 0));

/** The suggested split (Separate sleeves included) as groups. */
export const suggestedGroups = (prism, name, ids) =>
  (suggestedCard(prism, name, ids)?.batches || []).map((b) => ({ copies: b.copyCount, decks: [...b.participantIds] }));

export const suggestedCopies = (prism, name, ids) => suggestedCard(prism, name, ids)?.totalQuantity || 0;

/** The saved plan, or the suggested split filled in. */
export function loadDraft(prism, name) {
  const need = deckQuantities(prism, name);
  const plan = prism.landPlans?.[name];
  if (!plan) return { stored: false, unknown: 0, planned: [...need.keys()], groups: suggestedGroups(prism, name) };
  const known = new Set(prism.decks.map((d) => d.id));
  const groups = fitPlan(plan, need);
  return {
    stored: true,
    unknown: new Set(plan.flatMap((g) => g.decks).filter((id) => !known.has(id))).size,
    planned: [...need.keys()].filter((id) => groups.some((g) => g.decks.includes(id))),
    groups,
  };
}

/** What each deck in the plan runs and has been given. */
export function deckCounts(prism, name, draft) {
  const need = deckQuantities(prism, name);
  return draft.planned.map((id) => ({ id, need: need.get(id), placed: placedCopies(draft.groups, id) }));
}

export const canSave = (prism, name, draft) =>
  draft.groups.every((g) => g.decks.length && g.copies > 0) && deckCounts(prism, name, draft).every((d) => d.placed === d.need);

/** Copies no plan covers, over every planned land, and the decks they are for. */
export function outsidePlan(prism) {
  let copies = 0;
  const ids = new Set();
  for (const [name, groups] of Object.entries(prism?.landPlans || {})) {
    const card = landCard(prism, name);
    if (!card) continue;
    const need = deckQuantities(prism, name);
    const fitted = fitPlan(groups, need);
    copies += card.totalQuantity - sum(fitted, (g) => g.copies);
    for (const [id, quantity] of need) if (quantity > placedCopies(fitted, id)) ids.add(id);
  }
  return { copies, decks: (prism?.decks || []).filter((d) => ids.has(d.id)).map((d) => d.name) };
}

// --- Editing groups ---

const chosen = (g) => sum(g.prints || [], (p) => p.copies);
const tidyPrints = (prints) => {
  const byKey = new Map();
  for (const { key, copies } of prints) if (copies > 0) byKey.set(key, (byKey.get(key) || 0) + copies);
  return [...byKey].map(([key, copies]) => ({ key, copies }));
};

// Takes printed copies off the front until at most `max` are chosen.
function trim(prints, max) {
  let over = sum(prints, (p) => p.copies) - max;
  return prints.map((p) => {
    const cut = Math.max(0, Math.min(over, p.copies));
    over -= cut;
    return { key: p.key, copies: p.copies - cut };
  }).filter((p) => p.copies);
}

/**
 * The group now holds `copies`; printings past that are dropped, last first.
 * More copies than before were not all painted, so that claim is cleared.
 */
export function setCopies(g, copies) {
  const next = Math.max(1, Math.floor(copies) || 1);
  if (next > g.copies) g.painted = false;
  g.copies = next;
  g.prints = trim([...(g.prints || [])].reverse(), g.copies).reverse();
}

/**
 * `copies` more of a printing for a group, up to its size. They take free copies
 * first, then those of the earliest other printing.
 */
export function choosePrint(g, key, copies) {
  const n = Math.max(1, Math.min(copies || 1, g.copies));
  const others = (g.prints || []).filter((p) => p.key !== key);
  const had = (g.prints || []).find((p) => p.key === key)?.copies || 0;
  const total = Math.min(had + n, g.copies);
  g.prints = tidyPrints([...trim(others, g.copies - total), { key, copies: total }]);
}

/** Replaces `copies` of the group's printing `i` with `key`. */
export function changePrint(g, i, key, copies) {
  const old = g.prints[i];
  if (old.key === key) return;
  const n = Math.max(1, Math.min(copies || 1, old.copies));
  g.prints = tidyPrints([...g.prints.slice(0, i), { key: old.key, copies: old.copies - n }, { key, copies: n }, ...g.prints.slice(i + 1)]);
}

export function setPrintCopies(g, i, copies) {
  const free = g.copies - chosen(g) + g.prints[i].copies;
  g.prints[i] = { key: g.prints[i].key, copies: Math.max(0, Math.min(Math.floor(copies) || 0, free)) };
  g.prints = tidyPrints(g.prints);
}

/** `groups` with `n` copies of group `i` in a group of their own, after it. */
export function splitGroup(groups, i, n = 1) {
  const from = { ...groups[i], prints: [...(groups[i].prints || [])] };
  const part = { ...from, decks: [...from.decks], copies: n };
  const keep = from.copies - n;
  // The first copies keep the first printings.
  let room = keep;
  const kept = [];
  const moved = [];
  for (const p of from.prints) {
    const take = Math.min(p.copies, room);
    room -= take;
    kept.push({ key: p.key, copies: take });
    moved.push({ key: p.key, copies: p.copies - take });
  }
  from.copies = keep;
  from.prints = tidyPrints(kept);
  part.prints = tidyPrints(moved);
  return [...groups.slice(0, i), from, part, ...groups.slice(i + 1)];
}

/** Marks sharing adds: one per copy shared. */
export const shareCost = (groups, need) => Math.min(need, sum(groups, (g) => g.copies));

/** `groups` with deck `id` (running `need` copies) sharing what is there, and the rest its own. */
export function shareDeck(groups, id, need) {
  let list = [...groups];
  let left = need;
  for (let i = 0; i < list.length && left; i++) {
    if (list[i].copies > left) list = splitGroup(list, i, list[i].copies - left);
    list[i] = { ...list[i], decks: [...list[i].decks, id], painted: false };
    left -= list[i].copies;
  }
  return left ? [...list, { copies: left, decks: [id] }] : list;
}

// --- Done ---

/** Deck ids -> copies of the land painted for exactly those decks. */
export function paintedCopies(prism, name) {
  const card = landCard(prism, name);
  return new Map((card ? paintedBatches(card, prism.markedCards).stripes : []).map((b) => [b.participantIds.join(), b.copyCount]));
}

export const isGroupDone = (painted, groups, g) =>
  !!g.painted || (g.decks.length > 0
    && (painted.get(sig(g.decks)) || 0) >= sum(groups.filter((x) => sig(x.decks) === sig(g.decks)), (x) => x.copies));

// --- The confirm window ---

const POOL = { id: 'pool', name: 'Pool mark', color: POOL_MARK_COLOR, dot: true };
const toMarks = (stripes) => stripes.filter((s) => s.markType !== 'membership')
  .map((s) => ({ id: `${s.side}|${s.position}|${s.color}`, name: s.deckName, color: s.color, dot: s.markType === 'dot' }));

/** The marks a sleeve for those decks carries. */
export function marksFor(prism, name, ids) {
  const groups = new Map((prism.splitGroups || []).map((g) => [g.id, g]));
  return toMarks(marksForParticipants(prism.decks, groups, new Set(ids), deckQuantities(prism, name)));
}

const minus = (a, b) => a.filter((m) => !b.some((x) => x.id === m.id));

/** True when saving `groups` is going back to the suggested split: the same groups, no printing. */
function isSuggested(prism, name, groups) {
  const text = (list) => {
    const bySig = new Map();
    for (const g of list) bySig.set(sig(g.decks), (bySig.get(sig(g.decks)) || 0) + g.copies);
    return [...bySig].sort().join(';');
  };
  return !groups.some((g) => g.prints?.length) && text(groups) === text(suggestedGroups(prism, name));
}

/**
 * The sleeves that need work to go from what is painted now to `groups` (null:
 * the suggested split). Rows: { kind: 'repaint'|'new'|'spare', count, marks
 * (on the sleeve now; for a new one, what to paint), clear, add, prints }.
 */
export function saveRows(prism, name, groups) {
  const before = landCard(prism, name);
  const next = { ...prism };
  setPlan(next, name, groups && !isSuggested(prism, name, groups) ? groups : []);
  const after = landCard(next, name);
  if (!before || !after) return [];

  const painted = paintedBatches(before, prism.markedCards);
  const done = new Set(painted.stripes.map((b) => b.key));
  const pooled = new Set(painted.pool.map((b) => b.key));
  const own = (card) => (card.printingKey ? [card.printingKey] : []);
  const tally = new Map(); // the marks' ids -> counts
  const entry = (batch) => {
    const marks = toMarks(batch.stripes);
    const key = marks.map((m) => m.id).join(' ');
    return tally.get(key) || tally.set(key, { marks, isPool: batch.isPool, was: 0, waiting: 0, now: 0, said: 0, pooled: 0, oldPrints: [], prints: [] }).get(key);
  };
  let loosePool = 0; // Pool mark painted, stripes not ticked
  for (const b of before.batches) {
    const e = entry(b);
    const prints = b.prints?.map((p) => p.key) || own(before);
    if (done.has(b.key)) {
      e.was += b.copyCount;
      if (pooled.has(b.key)) e.pooled += b.copyCount;
    } else if (pooled.has(b.key)) {
      loosePool += b.copyCount;
    }
    e.oldPrints.push(...prints);
  }
  for (const b of after.batches) {
    const e = entry(b);
    e.now += b.copyCount;
    e.prints.push(...(b.prints?.map((p) => p.key) || own(after)));
  }
  const forDecks = (ids) => tally.get(marksFor(prism, name, ids).map((m) => m.id).join(' '));
  // The sleeves the plan (or the suggestion) already asks for. Copies outside it have none yet.
  for (const g of loadDraft(prism, name).groups) {
    const e = forDecks(g.decks);
    if (e) e.waiting += g.copies;
  }
  for (const g of (groups || []).filter((x) => x.painted)) {
    const e = forDecks(g.decks);
    if (e) e.said += g.copies;
  }

  const old = [];
  const gaps = [];
  for (const e of tally.values()) {
    const spare = e.was - e.now;
    if (spare > 0) {
      const pool = Math.min(spare, e.pooled);
      for (const [n, hasPool] of [[pool, true], [spare - pool, false]]) {
        if (n) old.push({ ...e, n, hasPool });
      }
    }
    // A claim can cover sleeves already ticked: count it as saveLandPlan does
    const n = e.now - e.was;
    if (n > 0) gaps.push({ ...e, n, done: Math.min(n, Math.max(0, e.said - e.was)) });
  }

  const rows = [];
  const row = (kind, count, marks, prints, clear = [], add = []) => {
    if (count > 0) rows.push({ kind, count, marks, clear, add, prints: [...new Set(prints)] });
  };
  const cost = (o, g) => minus(o.marks, g.marks).length + minus(g.marks, o.marks).length + (o.hasPool && !g.isPool ? 1 : 0);
  for (const o of old) {
    const marks = o.hasPool ? [...o.marks, POOL] : o.marks;
    while (o.n > 0) {
      const fit = gaps.filter((g) => g.n > 0).sort((a, b) => cost(o, a) - cost(o, b))[0];
      if (!fit) { row('spare', o.n, marks, o.oldPrints); break; }
      const n = Math.min(o.n, fit.n);
      const did = Math.min(n, fit.done); // the player has painted these already
      const clear = [...minus(o.marks, fit.marks), ...(o.hasPool && !fit.isPool ? [POOL] : [])];
      row('repaint', n - did, marks, o.oldPrints, clear, minus(fit.marks, o.marks));
      o.n -= n;
      fit.n -= n;
      fit.done -= did;
    }
  }
  // What is left needs a sleeve with no marks. One asked for before and never painted is already waiting.
  for (const g of gaps) row('new', g.n - g.done - Math.max(0, g.waiting - g.was), g.marks, g.prints);

  const poolSleeves = sum(after.batches.filter((b) => b.isPool), (b) => b.copyCount) - sum(painted.pool.filter((b) => done.has(b.key)), (b) => b.copyCount);
  row('repaint', loosePool - Math.max(0, poolSleeves), [POOL], own(before), [POOL]);
  return rows;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function rowTitle({ kind, count }) {
  const sleeves = plural(count, 'sleeve');
  if (kind === 'new') return `Mark ${plural(count, 'new sleeve')}`;
  return kind === 'spare' ? `${sleeves} left over` : `Repaint ${sleeves}`;
}

/** The confirm window's rows as text, for Copy list. */
export function listText(land, rows) {
  const names = (marks) => marks.map((m) => m.name).join(', ');
  return [`${land} plan`, ...rows.map((r) => {
    const from = [names(r.marks), r.prints.map(printingLabel).join(', ')].filter(Boolean).join('; ');
    if (r.kind === 'new') return `- ${rowTitle(r)}: ${from}`;
    if (r.kind === 'spare') return `- ${rowTitle(r)} (marked now: ${from})`;
    const work = [r.clear.length && `clear ${names(r.clear)}`, r.add.length && `add ${names(r.add)}`].filter(Boolean).join('; ');
    return `- ${rowTitle(r)}: ${work} (marked now: ${from})`;
  })].join('\n');
}

// --- Saving ---

/** Saves a draft onto `prism`; the caller calls savePrism. Throws as saveLandPlan does. */
export function saveDraft(prism, name, draft) {
  const suggested = isSuggested(prism, name, draft.groups);
  saveLandPlan(prism, name, draft.groups);
  // The same split as suggested is no plan. Going through the plan first keeps "already painted".
  if (suggested) useSuggestedSplit(prism, name);
}

/** Whether every sleeve of the land reads Done once `draft` (null: the suggested split) is saved. */
export function doneAfterSave(prism, name, draft) {
  const next = structuredClone(prism);
  if (draft) saveDraft(next, name, draft);
  else useSuggestedSplit(next, name);
  return isCardDone(landCard(next, name), new Set(next.markedCards));
}

// WUBRG, each Snow-Covered land after its plain one, then Wastes
const LAND_COLORS = ['plains', 'island', 'swamp', 'mountain', 'forest', 'wastes'];
const landRank = (name) => LAND_COLORS.indexOf(name.split(' ').pop()) * 2 + name.startsWith('snow');
export const byLandColor = (a, b) => landRank(a) - landRank(b);
