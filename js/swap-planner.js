// Swap Planner (#296): search one incoming card, list the comparable cards in
// the decks it fits, and what each Swap costs in marks. A Members-only Extra
// (ADR 0003). Prints only a card's image, name, mana cost and type line from
// Scryfall — never color identity or tag names (#278).

import { initLayout } from './layout.js';
import { initExtraGate } from './modules/membership.js';
import { getCurrentPrism, savePrism } from './modules/storage.js';
import { fetchCard, getCardAttributes } from './modules/scryfall.js';
import { withFullNames } from './modules/card-names.js';
import { loadJobIndex } from './modules/oracle-tags.js';
import { rankComparables, mainType } from './modules/comparables.js';
import { applySwap, canSwap, changedBaseLists } from './modules/swap.js';
import { planChangeNote } from './modules/land-plan.js';
import { queueSwap, queueByDeck, applyDeck, removeSwap } from './modules/swap-queue.js';
import { changedCopies } from './modules/deck-export.js';
import { renderDeckExport } from './modules/deck-export-panel.js';
import { processCards, formatSlotLabel } from './modules/processor.js';
import { planSleeveReuse, completeReuse } from './modules/sleeve-reuse.js';
import { wireCardPreview, buildCardWithStripes, createLoadingElement, createErrorElement } from './modules/card-preview.js';
import { wireCardAutocomplete } from './modules/card-autocomplete.js';
import { clampHex, escapeHtml, rowImageName } from './core/utils.js';
import { showError, showSuccess } from './core/notifications.js';

const INTRO_KEY = 'prism_swap_intro_dismissed';
const $ = (id) => document.getElementById(id);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
// A card a deck was saved with one half of ("Ice") reads as the full card here (#598); the next save stores that.
const prismWithFullNames = () => withFullNames(getCurrentPrism());
const commanderNames = (prism) => prism.decks.flatMap((d) => d.cards.filter((c) => c.isCommander).map((c) => c.name));

let jobIndexReady = null;
let cardsByName = new Map(); // the PRISM's processed cards
// The printing the player owns (#624), or the plain name of a card new to the PRISM.
const imageName = (name, cards = cardsByName) => rowImageName(cards.get(name) || { name });
const byName = (prism) => new Map(processCards(prism).map((c) => [c.name, c]));
let searchVersion = 0;
// The last search's incoming card and ranking, for the confirm dialog.
let current = null;

initLayout({ activePage: 'swap' });
initExtraGate(() => {
  renderQueue();
  // Once per page: eligibility needs the commanders' attributes before any
  // search, and the job index can take a few seconds on its first daily load.
  if (jobIndexReady) return;
  jobIndexReady = loadJobIndex();
  const prism = prismWithFullNames();
  // A failure here is ignored: the search asks again and reports it.
  if (prism?.decks?.length) getCardAttributes(commanderNames(prism)).catch(() => {});
});

wireIntro();
wireCardAutocomplete($('swap-search'), $('swap-search-suggest'), search);
wireCardPreview($('swap-results'), (name) => cardsByName.get(name)?.stripes || [], (name) => imageName(name));
wireSwapDialog();
wireQueue();
wireSleeveUp();

function wireIntro() {
  const intro = $('swap-intro');
  try {
    if (localStorage.getItem(INTRO_KEY) === '1') return;
  } catch { /* no storage: show it every time */ }
  intro.hidden = false;
  $('swap-intro-dismiss').addEventListener('click', () => {
    intro.hidden = true;
    try { localStorage.setItem(INTRO_KEY, '1'); } catch { /* shown again next visit */ }
  });
}

function setStatus(text) {
  $('swap-status').textContent = text || '';
  $('swap-status').hidden = !text;
}

// A Scryfall failure stops the search with no partial results: a list ranked
// on missing identities would read as real.
async function search(name) {
  const version = ++searchVersion;
  try {
    await runSearch(name, version);
  } catch (err) {
    console.error('Swap Planner search failed:', err);
    if (version !== searchVersion) return;
    $('swap-incoming').hidden = true;
    $('swap-results').replaceChildren();
    current = null;
    // A 429 blocks every request for 30 s, so an immediate retry would fail too.
    setStatus(/Rate limited/.test(err.message)
      ? 'Scryfall asked PRISM to slow down. Try the search again in 30 seconds.'
      : "Scryfall didn't answer. Try the search again.");
  }
}

// Attributes of the cards `names` gives. Asked twice, the second time from the
// cache: what a half stands for is known once it has been looked up.
async function attributesFor(prism, names) {
  await getCardAttributes([...new Set(names())]);
  withFullNames(prism);
  return getCardAttributes([...new Set(names())]);
}

async function runSearch(name, version) {
  const stale = () => version !== searchVersion;
  $('swap-incoming').hidden = true;
  $('swap-results').replaceChildren();
  current = null;

  const prism = prismWithFullNames();
  if (!prism?.decks?.length) {
    setStatus('This PRISM has no decks yet. Add them on the Build page first.');
    return;
  }
  setStatus(`Looking up ${name}…`);

  const [card, attrsMap] = await Promise.all([
    fetchCard(name).catch(() => null),
    getCardAttributes([name]),
  ]);
  if (stale()) return;
  const attrs = attrsMap.get(name);
  if (!attrs) {
    setStatus(`Scryfall couldn't match ${name}.`);
    return;
  }
  const incoming = { name, ...attrs };
  renderIncoming(incoming, card?.image_uri);

  setStatus('Finding the decks it fits…');
  const jobIndex = await (jobIndexReady ?? loadJobIndex());
  // Commanders first (enough for eligibility), then every card in the decks
  // it fits; both only request what isn't cached.
  const first = rankComparables(prism, incoming, await getCardAttributes(commanderNames(prism)), jobIndex);
  if (stale()) return;
  if (first.reason === 'basic-land') {
    setStatus('A basic land has no Swap to plan. Pick a nonbasic card.');
    return;
  }
  const eligible = new Set(first.eligibleDecks.map((d) => d.deckId));
  if (eligible.size) setStatus('Comparing cards…');
  const attributes = await attributesFor(prism, () => [...commanderNames(prism),
    ...prism.decks.filter((d) => eligible.has(d.id)).flatMap((d) => d.cards.map((c) => c.name))]);
  if (stale()) return;

  const ranked = rankComparables(prism, incoming, attributes, jobIndex);
  cardsByName = byName(prism);
  current = { incoming, ranked };
  setStatus('');
  renderSummary(ranked);
  renderResults(prism, incoming, ranked, attributes, version);
}

function renderIncoming(incoming, imageUri) {
  const img = $('swap-incoming-image');
  img.hidden = !imageUri;
  if (imageUri) {
    img.src = imageUri;
    img.alt = incoming.name;
  }
  $('swap-incoming-name').textContent = incoming.name;
  $('swap-incoming-meta').textContent = metaLine(incoming);
  $('swap-fit').textContent = '';
  $('swap-unmatched').hidden = true;
  $('swap-queue-deck').hidden = true;
  $('swap-incoming').hidden = false;
}

function metaLine({ manaCost, typeLine }) {
  return [manaCost, typeLine].filter(Boolean).join(' · ');
}

function renderSummary(ranked) {
  const decks = ranked.eligibleDecks.length;
  const unknown = ranked.eligibleDecks.filter((d) => d.identityUnknown).length;
  const similar = new Set([...ranked.sameType.noNewMarks, ...ranked.sameType.otherSwaps].map((r) => r.name)).size;
  $('swap-fit').textContent = decks
    ? `Fits ${plural(decks, 'deck')}${unknown ? ` (identity unknown for ${unknown})` : ''}. ${plural(similar, 'card')} of the same type ${similar === 1 ? 'does' : 'do'} a similar job.`
    : 'Fits none of the decks in this PRISM. The decks that could take it already run it, or its colors are outside theirs.';
  $('swap-unmatched').textContent = `${plural(ranked.unmatched, 'card')} couldn't be matched.`;
  $('swap-unmatched').hidden = !ranked.unmatched;

  const picker = $('swap-queue-deck');
  const deckNames = new Map(prismWithFullNames().decks.map((d) => [d.id, d.name]));
  picker.innerHTML = ranked.eligibleDecks
    .map((d) => `<wa-option value="${escapeHtml(d.deckId)}">${escapeHtml(deckNames.get(d.deckId))}</wa-option>`).join('');
  picker.value = '';
  picker.hidden = !decks;
}

function costText({ marksToAdd, staleMarks }) {
  if (!marksToAdd && !staleMarks) return 'No new marks';
  return [
    marksToAdd && `${plural(marksToAdd, 'mark')} to add`,
    staleMarks && `${plural(staleMarks, 'mark')} to clear`,
  ].filter(Boolean).join(' · ');
}

function renderResults(prism, incoming, ranked, attributes, version) {
  const results = $('swap-results');
  if (!ranked.eligibleDecks.length) return;
  const decks = new Map(prism.decks.map((d) => [d.id, d]));

  // One button per deck opens the confirm dialog. An "Other swaps" button
  // gets a cost slot that fillCosts prices after render.
  const chip = (name, deckId, withCost) => {
    const deck = decks.get(deckId);
    const cost = withCost
      ? `<span data-cost-out="${escapeHtml(name)}" data-cost-deck="${escapeHtml(deckId)}">· …</span>`
      : '';
    return `<span class="wa-cluster wa-gap-3xs"><wa-button size="s" appearance="outlined" variant="neutral" data-swap-deck="${escapeHtml(deckId)}"><span slot="start" class="stripe-detail-swatch" style="background:${escapeHtml(deck.color)}"></span>${escapeHtml(deck.name)}${cost}</wa-button><wa-button size="s" appearance="plain" variant="neutral" data-queue-deck="${escapeHtml(deckId)}"><wa-icon name="list-check" label="Add to queue for ${escapeHtml(deck.name)}"></wa-icon></wa-button></span>`;
  };
  const row = (r, withCost) => `<li class="swap-row wa-stack wa-gap-2xs" data-swap-out="${escapeHtml(r.name)}"${withCost ? '' : ` data-sleeve="${escapeHtml(r.deckIds.join(','))}"`}>
      <span class="card-name-cell" data-card-name="${escapeHtml(r.name)}">${escapeHtml(r.name)}</span>
      <span class="wa-caption-s wa-color-text-quiet">${escapeHtml(metaLine(attributes.get(r.name) || r))}</span>
      <span class="wa-cluster wa-gap-2xs">${r.deckIds.map((id) => chip(r.name, id, withCost)).join('')}</span>${withCost ? '' : `
      <span class="wa-caption-s wa-color-text-quiet">No new marks · buy ${copiesText(r.copyCount)}</span>`}
    </li>`;
  const sectionsHtml = ({ noNewMarks, otherSwaps }) => [
    noNewMarks.length && `<section class="wa-stack wa-gap-s"><h3 class="wa-heading-l">No new marks</h3><ul class="swap-rows">${noNewMarks.map((r) => row(r, false)).join('')}</ul></section>`,
    otherSwaps.length && `<section class="wa-stack wa-gap-s"><h3 class="wa-heading-l">Other swaps</h3><ul class="swap-rows">${otherSwaps.map((r) => row(r, true)).join('')}</ul></section>`,
  ].filter(Boolean).join('');
  const count = (s) => new Set([...s.noNewMarks, ...s.otherSwaps].map((r) => r.name)).size;

  const sameType = sectionsHtml(ranked.sameType);
  const differentJob = count(ranked.differentJob);
  const type = mainType(incoming.typeLine);
  results.innerHTML = [
    sameType || '<p class="wa-color-text-quiet">No card of the same type in these decks does a similar job.</p>',
    differentJob && `<wa-details summary="${plural(differentJob, 'more card')} of the same type, doing a different job"><div class="wa-stack wa-gap-l">${sectionsHtml(ranked.differentJob)}</div></wa-details>`,
    ranked.lookBeyond && `<div><wa-button id="swap-look-beyond" variant="${sameType ? 'neutral' : 'brand'}" appearance="${sameType ? 'outlined' : 'accent'}">Look beyond ${escapeHtml(type ? type.toLowerCase() : 'this type')}</wa-button></div>`,
  ].filter(Boolean).join('');
  fillCosts(prism, incoming, version);

  $('swap-look-beyond')?.addEventListener('click', (e) => {
    const holder = e.currentTarget.parentElement;
    const beyond = sectionsHtml(ranked.lookBeyond);
    holder.outerHTML = `<div class="wa-stack wa-gap-l"><p class="wa-color-text-quiet">${beyond
      ? `Cards of other types that do every job ${escapeHtml(incoming.name)} does.`
      : 'No card of another type does every job this card does.'}</p>${beyond}</div>`;
    fillCosts(prism, incoming, version);
  });
}

// A plain Swap is priced per deck: one copy out of that deck alone. Each
// applySwap runs processCards twice (~50 ms on a 14-deck PRISM), so costs
// fill in after the rows render, in page order, yielding between rows.
// Two runs never price the same slot twice: each takes its slots up front.
async function fillCosts(prism, incoming, version) {
  const slots = [...$('swap-results').querySelectorAll('[data-cost-out]:not([data-cost-taken])')];
  slots.forEach((el) => el.setAttribute('data-cost-taken', ''));
  for (const el of slots) {
    await new Promise((resolve) => setTimeout(resolve));
    if (version !== searchVersion) return;
    const { summary } = applySwap(prism, {
      outgoing: el.dataset.costOut, incoming: incoming.name, deckIds: [el.dataset.costDeck], copies: 1,
    });
    el.textContent = `· ${costText(summary)}`;
  }
}

// ============================================================================
// Confirm dialog (#297)
// ============================================================================

const listFormat = new Intl.ListFormat('en', { type: 'conjunction' });
// What a Swap that changes a Base list (#644) says about the group's other decks.
const baseListNote = (baseLists) => baseLists.map(({ name, decks, doubled, short, over }) => [
  ` This changes the Base list of ${name}, so all ${decks} of its decks change.`,
  doubled.length && `${listFormat.format(doubled)} already ran the new card and will have more than one copy.`,
  short.length && `${listFormat.format(short)} already had the new card as commander and will be one card short.`,
  over.length && `${listFormat.format(over)} had the old card as commander, so will keep it and be one card over.`,
].filter(Boolean).join(' ')).join('');
const copiesText = (n) => `${n} ${n === 1 ? 'copy' : 'copies'}`;
let dialogState = null;

// Scope choices for an outgoing card, from every row it has in the ranking:
// a Sleeve swap per "No new marks" row, then one deck at a time. Rows only
// ever hold decks where the card isn't the commander, so a commander deck
// never appears.
function scopesFor(name) {
  const { ranked } = current;
  const rows = [ranked.sameType, ranked.differentJob, ranked.lookBeyond]
    .filter(Boolean)
    .flatMap((s) => [...s.noNewMarks.map((r) => ({ ...r, sleeve: true })), ...s.otherSwaps])
    .filter((r) => r.name === name);
  const sleeves = rows.filter((r) => r.sleeve).map((r) => ({
    value: `sleeve:${r.deckIds.join(',')}`, deckIds: r.deckIds, copies: r.copyCount, sleeve: true,
  }));
  const deckIds = [...new Set(rows.flatMap((r) => r.deckIds))];
  return [...sleeves, ...deckIds.map((id) => ({ value: `deck:${id}`, deckIds: [id], copies: 1 }))];
}

function wireSwapDialog() {
  const dialog = $('swap-dialog');
  const scope = $('swap-scope');

  $('swap-results').addEventListener('click', (e) => {
    // On mobile a tap on the name opens the card preview instead.
    if (e.target.closest('.card-name-cell') && window.matchMedia('(max-width: 768px)').matches) return;
    const row = e.target.closest('[data-swap-out]');
    if (!row || !current) return;
    const queueDeck = e.target.closest('[data-queue-deck]')?.dataset.queueDeck;
    if (queueDeck) {
      addToQueue({ deckId: queueDeck, outgoing: row.dataset.swapOut });
      return;
    }
    const deckId = e.target.closest('[data-swap-deck]')?.dataset.swapDeck;
    const first = row.dataset.sleeve ? `sleeve:${row.dataset.sleeve}` : `deck:${deckId || row.querySelector('[data-swap-deck]').dataset.swapDeck}`;
    openSwapDialog(row.dataset.swapOut, first);
  });

  scope.addEventListener('change', () => renderSwapPreview(scope.value || scope.getAttribute('value')));
  $('swap-confirm').addEventListener('click', confirmSwap);
  dialog.addEventListener('wa-after-hide', (e) => {
    if (e.target === dialog) dialogState = null;
  });
}

// One deck, or every deck on its Base list when the copy comes from there.
function scopeLabel(prism, outgoing, { deckIds, copies }) {
  const { name } = prism.decks.find((d) => d.id === deckIds[0]);
  const [base] = changedBaseLists(prism, { outgoing, incoming: current.incoming.name, deckIds, copies });
  return base ? `${name} and every deck on its Base list (${base.decks} decks)` : `Only ${name}`;
}

function openSwapDialog(outgoing, firstScope) {
  const prism = prismWithFullNames();
  // Another tab can have changed a deck since the search.
  const scopes = scopesFor(outgoing).filter((s) => canSwap(prism, { outgoing, incoming: current.incoming.name, ...s }));
  if (!scopes.some((s) => s.value === firstScope)) {
    showError(`${outgoing} can't be swapped there any more: your decks changed since this search. Search again.`);
    return;
  }
  const decks = new Map(prism.decks.map((d) => [d.id, d]));
  dialogState = { outgoing, incoming: current.incoming.name, scopes, decks };

  const dialog = $('swap-dialog');
  dialog.setAttribute('label', `Swap ${outgoing} for ${current.incoming.name}`);
  $('swap-out-caption').textContent = `${outgoing}, marked now`;
  $('swap-in-caption').textContent = `${current.incoming.name}, after the Swap`;
  showCard($('swap-out-card'), imageName(outgoing), cardsByName.get(outgoing)?.stripes || []);

  const scope = $('swap-scope');
  scope.innerHTML = scopes.map((s) => {
    const label = s.sleeve
      ? `Sleeve swap (${s.deckIds.map((id) => decks.get(id).name).join(', ')})`
      : scopeLabel(prism, outgoing, s);
    return `<wa-radio value="${escapeHtml(s.value)}">${escapeHtml(label)}</wa-radio>`;
  }).join('');
  scope.value = firstScope;
  scope.setAttribute('value', firstScope);
  renderSwapPreview(firstScope);
  dialog.setAttribute('open', '');
}

// The same applySwap call prices the preview and performs the Swap.
function swapFor(prism, value) {
  const s = dialogState.scopes.find((x) => x.value === value);
  return {
    scope: s,
    result: applySwap(prism, { outgoing: dialogState.outgoing, incoming: dialogState.incoming, deckIds: s.deckIds, copies: s.copies, sleeve: !!s.sleeve }),
  };
}

function renderSwapPreview(value) {
  if (!dialogState) return;
  const { outgoing, incoming, decks } = dialogState;
  const prism = prismWithFullNames();
  let preview;
  try {
    preview = swapFor(prism, value);
  } catch (err) {
    showError(err.message);
    return;
  }
  const { scope, result: { prism: after, summary } } = preview;
  // The sleeve the incoming copy goes into, not every sleeve of the card.
  const incomingAfter = processCards(after).find((c) => c.name === incoming);
  const sleeveBatch = incomingAfter?.batches.find((b) => scope.deckIds.every((id) => b.participantIds.includes(id)));
  showCard($('swap-in-card'), rowImageName(incomingAfter || { name: incoming }), sleeveBatch?.stripes || incomingAfter?.stripes || []);

  $('swap-cost').textContent = costText(summary);
  $('swap-copies').textContent = summary.copiesToBuy ? `Buy ${copiesText(summary.copiesToBuy)} of ${incoming}.` : 'No copy to buy.';
  const alreadyHere = prism.decks.some((d) => d.cards.some((c) => c.name === incoming));
  $('swap-sleeve').textContent = summary.sleeveSwap
    ? `${incoming} goes into the ${outgoing} sleeve, which already carries these decks' marks.${alreadyHere ? ` Your other ${incoming} sleeve stays as it is.` : ''}`
    : alreadyHere
      ? `The ${incoming} sleeve you already have takes the new marks.`
      : `${incoming} gets its own sleeve.${summary.staleMarks ? ` The ${outgoing} sleeve's old marks show under Marks to Clear on the Mark sleeves tab.` : ''}`;

  const scopeDecks = scope.deckIds.map((id) => decks.get(id));
  const commanders = [...new Set(scopeDecks.flatMap((d) => d.cards.filter((c) => c.isCommander).map((c) => c.name)))];
  const em = (t) => `<em>${escapeHtml(t)}</em>`;
  $('swap-base-list').textContent = baseListNote(summary.baseLists).trim();
  $('swap-questions').innerHTML = [
    `Does ${em(incoming)} do the same job as ${em(outgoing)}?`,
    'Is it better at that job?',
    'What does the deck lose?',
    `Does it work with ${commanders.length ? em(listFormat.format(commanders)) : 'your commander'}?`,
  ].map((q) => `<li>${q}</li>`).join('');
}

let cardToken = 0;
async function showCard(holder, name, stripes) {
  const token = String(++cardToken);
  holder.dataset.token = token;
  holder.replaceChildren(createLoadingElement());
  let el;
  try {
    el = await buildCardWithStripes(name, stripes);
  } catch {
    el = createErrorElement();
  }
  // A later preview for this holder may have landed first.
  if (holder.dataset.token !== token) return;
  holder.replaceChildren(el);
}

function confirmSwap() {
  if (!dialogState) return;
  const scope = $('swap-scope');
  const prism = prismWithFullNames();
  let swap;
  try {
    swap = swapFor(prism, scope.value || scope.getAttribute('value'));
  } catch (err) {
    showError(err.message);
    return;
  }
  const { result } = swap;
  savePrism(result.prism, 'swap');

  const { outgoing, incoming, decks } = dialogState;
  const deckNames = listFormat.format(result.summary.deckIds.map((id) => decks.get(id).name));
  $('swap-dialog').removeAttribute('open');
  showSuccess(`Swapped ${outgoing} for ${incoming} in ${deckNames}. Update the ${result.summary.baseLists.length ? 'Base list' : 'deck'} on Moxfield or Archidekt too; PRISM only changes its own decklist.${planChangeNote(result.summary.changedPlans)}`);
  search(incoming);
  renderQueue();
}

// ============================================================================
// Swap Queue (#364)
// ============================================================================

// Ticks live for the page only. A flagged swap starts unticked.
const ticks = new Map();
const isTicked = (swap) => ticks.get(swap.id) ?? !swap.flag;
const FLAG_TEXT = {
  'in-deck': 'Already in this deck. Untick it, or remove it.',
  'duplicate-cut': 'Another Planned swap for this deck cuts the same card.',
};

function addToQueue({ deckId, outgoing }) {
  const prism = prismWithFullNames();
  savePrism(queueSwap(prism, { incoming: current.incoming.name, deckId, outgoing }));
  const deck = prism.decks.find((d) => d.id === deckId);
  showSuccess(`Queued ${current.incoming.name} for ${deck.name}.`);
  renderQueue();
}

// Each Planned swap's single-swap cost on the PRISM as it is now.
function estimateText(prism, swap) {
  if (!swap.outgoing) return 'No cut chosen yet.';
  try {
    const { summary } = applySwap(prism, { outgoing: swap.outgoing, incoming: swap.incoming, deckIds: [swap.deckId], copies: swap.copies });
    return `Estimate: ${costText(summary).toLowerCase()}${summary.baseLists.length ? `.${baseListNote(summary.baseLists)}` : ''}`;
  } catch (err) {
    return err.message;
  }
}

let queueVersion = 0;

function renderQueue() {
  // Every deck change re-renders the queue, and Sleeve up reads the same decks.
  renderSleeveUp();
  const stored = prismWithFullNames();
  if (!stored) return;
  const { prism, groups } = queueByDeck(stored);
  // Planned swaps for a deleted deck are removed for good, with a tombstone.
  if (prism !== stored) savePrism(prism);
  const version = ++queueVersion;

  $('swap-queue').hidden = !groups.length;
  $('swap-queue-decks').innerHTML = groups.map(({ deck, swaps }) => {
    const blocked = swaps.some((s) => isTicked(s) && !s.outgoing);
    const none = !swaps.some(isTicked);
    return `<section class="wa-stack wa-gap-s" data-queue-group="${escapeHtml(deck.id)}">
      <h3 class="wa-heading-m wa-cluster wa-gap-xs"><span class="stripe-detail-swatch" style="background:${escapeHtml(deck.color)}"></span>${escapeHtml(deck.name)}</h3>
      <ul class="swap-rows">${swaps.map((s) => `<li class="queue-swap wa-stack wa-gap-xs" data-planned="${escapeHtml(s.id)}">
        <wa-checkbox data-tick ${isTicked(s) ? 'checked' : ''}><span class="card-name-cell" data-card-name="${escapeHtml(s.incoming)}">${escapeHtml(s.incoming)}</span>${s.outgoing ? ` for <span class="card-name-cell" data-card-name="${escapeHtml(s.outgoing)}">${escapeHtml(s.outgoing)}</span>` : ''}</wa-checkbox>
        ${s.flag ? `<wa-callout size="small" variant="warning">${FLAG_TEXT[s.flag]}</wa-callout>` : ''}
        <span class="wa-caption-s wa-color-text-quiet">${escapeHtml(estimateText(prism, s))}</span>
        <div class="queue-swap-fields wa-cluster wa-gap-s wa-align-items-end">
          <wa-select data-cut size="s" label="Cut" placeholder="Choose a cut">${s.outgoing ? `<wa-option value="0">${escapeHtml(s.outgoing)}</wa-option>` : ''}</wa-select>
          <wa-input data-copies type="number" min="1" size="s" label="Copies" value="${s.copies}"></wa-input>
          <wa-input data-note size="s" label="Note" value="${escapeHtml(s.note || '')}"></wa-input>
          <wa-button data-remove size="s" appearance="plain" variant="danger"><wa-icon slot="start" name="trash"></wa-icon>Remove</wa-button>
        </div>
      </li>`).join('')}</ul>
      <div class="wa-cluster wa-gap-s wa-align-items-center">
        <wa-button data-apply-deck="${escapeHtml(deck.id)}" variant="brand" size="s" ${blocked || none ? 'disabled' : ''}>Apply this deck</wa-button>
        ${blocked ? '<span class="wa-caption-s wa-color-text-quiet">Choose a cut for every ticked idea first.</span>' : ''}
      </div>
    </section>`;
  }).join('');

  for (const group of groups) {
    for (const swap of group.swaps) {
      const select = $('swap-queue-decks').querySelector(`[data-planned="${CSS.escape(swap.id)}"] [data-cut]`);
      select.value = swap.outgoing ? '0' : '';
      fillCutOptions(prism, swap, select, version);
    }
  }
}

// The cut picker lists the comparable ranking for this deck. It needs Scryfall
// attributes (cached), so it fills in after render; if Scryfall fails it
// falls back to the deck's other cards.
const cutChoices = new WeakMap();
async function fillCutOptions(prism, swap, select, version) {
  const deck = prism.decks.find((d) => d.id === swap.deckId);
  let names;
  try {
    const attributes = await attributesFor(prism, () => [swap.incoming, ...commanderNames(prism), ...deck.cards.map((c) => c.name)]);
    const incoming = attributes.get(swap.incoming);
    if (!incoming) throw new Error(`Scryfall couldn't match ${swap.incoming}.`);
    const ranked = rankComparables(prism, { name: swap.incoming, ...incoming }, attributes, await (jobIndexReady ?? loadJobIndex()));
    names = [ranked.sameType, ranked.differentJob, ranked.lookBeyond].filter(Boolean)
      .flatMap((s) => [...s.noNewMarks, ...s.otherSwaps])
      .filter((r) => r.deckIds.includes(swap.deckId))
      .map((r) => r.name);
  } catch (err) {
    console.warn('Swap Queue: ranking the cut picker failed:', err);
    names = deck.cards.filter((c) => !c.isCommander && !c.isBasicLand).map((c) => c.name);
  }
  if (version !== queueVersion) return;
  names = [...new Set([...(swap.outgoing ? [swap.outgoing] : []), ...names])];
  cutChoices.set(select, names);
  select.innerHTML = names.map((n, i) => `<wa-option value="${i}">${escapeHtml(n)}</wa-option>`).join('');
  select.value = swap.outgoing ? '0' : '';
}

function plannedSwapFor(el) {
  const id = el.closest('[data-planned]')?.dataset.planned;
  return prismWithFullNames().plannedSwaps?.find((s) => s.id === id);
}

function updatePlanned(swap, changes) {
  savePrism(queueSwap(prismWithFullNames(), { incoming: swap.incoming, deckId: swap.deckId, ...changes }));
  renderQueue();
}

function wireQueue() {
  const list = $('swap-queue-decks');
  wireCardPreview(list, (name) => byName(prismWithFullNames()).get(name)?.stripes || [],
    (name) => imageName(name, byName(prismWithFullNames())));

  $('swap-queue-deck').addEventListener('change', (e) => {
    const deckId = e.target.value;
    if (!deckId || !current) return;
    addToQueue({ deckId });
    e.target.value = '';
  });

  list.addEventListener('change', (e) => {
    const swap = plannedSwapFor(e.target);
    if (!swap) return;
    if (e.target.matches('[data-tick]')) {
      ticks.set(swap.id, e.target.checked);
      renderQueue();
    } else if (e.target.matches('[data-cut]')) {
      const outgoing = cutChoices.get(e.target)?.[Number(e.target.value)];
      if (outgoing && outgoing !== swap.outgoing) updatePlanned(swap, { outgoing });
    } else if (e.target.matches('[data-copies]')) {
      const copies = Math.max(1, Math.floor(Number(e.target.value)) || 1);
      if (copies !== swap.copies) updatePlanned(swap, { copies });
    } else if (e.target.matches('[data-note]')) {
      const note = e.target.value.trim();
      if (note !== (swap.note || '')) updatePlanned(swap, { note });
    }
  });

  list.addEventListener('click', (e) => {
    const remove = e.target.closest('[data-remove]');
    if (remove) {
      savePrism(removeSwap(prismWithFullNames(), plannedSwapFor(remove).id));
      renderQueue();
      return;
    }
    const apply = e.target.closest('[data-apply-deck]');
    if (apply && !apply.disabled) openQueueDialog(apply.dataset.applyDeck);
  });

  $('queue-steps').addEventListener('change', (e) => {
    if (!e.target.matches('[data-sleeve]') || !queueState) return;
    queueState.sleeves.set(e.target.dataset.sleeve, e.target.checked);
    renderQueuePreview();
  });
  $('queue-confirm').addEventListener('click', confirmQueue);
  $('queue-dialog').addEventListener('wa-after-hide', (e) => {
    if (e.target === $('queue-dialog')) queueState = null;
  });
}

// { deckId, sleeves: Map(id → wants a Sleeve swap; default yes when offered) }
let queueState = null;

function tickedFor(deckId) {
  const group = queueByDeck(prismWithFullNames()).groups.find((g) => g.deck.id === deckId);
  return (group?.swaps || []).filter(isTicked)
    .map((s) => ({ id: s.id, sleeve: queueState.sleeves.get(s.id) ?? true }));
}

function openQueueDialog(deckId) {
  const deck = prismWithFullNames().decks.find((d) => d.id === deckId);
  queueState = { deckId, sleeves: new Map() };
  const dialog = $('queue-dialog');
  dialog.setAttribute('label', `Apply ${deck.name}`);
  $('queue-preview').hidden = false;
  $('queue-result').hidden = true;
  $('queue-confirm').hidden = false;
  $('queue-cancel').textContent = 'Cancel';
  if (renderQueuePreview()) dialog.setAttribute('open', '');
}

// The same applyDeck call prices the preview and performs the apply.
function renderQueuePreview() {
  let result;
  try {
    result = applyDeck(prismWithFullNames(), tickedFor(queueState.deckId));
  } catch (err) {
    showError(err.message);
    return false;
  }
  const { summary, steps } = result;
  $('queue-cost').textContent = costText(summary);
  $('queue-copies').textContent = summary.copiesToBuy ? `Buy ${copiesText(summary.copiesToBuy)} in all.` : 'No copy to buy.';
  $('queue-steps').innerHTML = steps.map(({ swap, sleeve, sleeveSwap, baseLists }) => `<li class="wa-stack wa-gap-2xs">
      <span><strong>${escapeHtml(swap.incoming)}</strong> for ${escapeHtml(swap.outgoing)}${swap.copies > 1 ? ` (${copiesText(swap.copies)})` : ''}</span>
      ${sleeve === 'available' ? `<wa-checkbox data-sleeve="${escapeHtml(swap.id)}" ${sleeveSwap ? 'checked' : ''} hint="${escapeHtml(swap.incoming)} goes into the ${escapeHtml(swap.outgoing)} sleeve, which already carries this deck's marks.">Sleeve swap</wa-checkbox>` : ''}
      ${sleeve === 'other-decks' ? `<span class="wa-caption-s wa-color-text-quiet">The ${escapeHtml(swap.outgoing)} sleeve also carries other decks' marks, so this is a plain Swap.</span>` : ''}
      ${baseLists.length ? `<span class="wa-caption-s">${escapeHtml(baseListNote(baseLists).trim())}</span>` : ''}
    </li>`).join('');
  return true;
}

function confirmQueue() {
  if (!queueState) return;
  const prism = prismWithFullNames();
  let result;
  try {
    result = applyDeck(prism, tickedFor(queueState.deckId));
  } catch (err) {
    showError(err.message);
    return;
  }
  savePrism(result.prism, 'swap');

  const deck = result.prism.decks.find((d) => d.id === queueState.deckId);
  $('queue-result-summary').textContent = `Applied ${plural(result.steps.length, 'Planned swap')} to ${deck.name}. PRISM only changes its own decklist, so copy the changes to Moxfield or Archidekt too.${planChangeNote(result.summary.changedPlans)}`;
  $('queue-export').replaceChildren(...changedCopies(prism, result.prism, deck.id).map((list) => {
    const section = document.createElement('div');
    section.className = 'wa-stack wa-gap-xs';
    // A Base list or a cartridge has a link of its own (#644): say which one this is for.
    section.innerHTML = `${list === deck ? '' : `<h3 class="wa-heading-m">${escapeHtml(list.name)}</h3>`}<div></div>`;
    renderDeckExport(section.lastElementChild, list);
    return section;
  }));
  $('queue-pull').innerHTML = result.pullList.map((n) => `<li>${escapeHtml(n)}</li>`).join('');
  $('queue-pull-empty').hidden = result.pullList.length > 0;
  $('queue-preview').hidden = true;
  $('queue-result').hidden = false;
  $('queue-confirm').hidden = true;
  $('queue-cancel').textContent = 'Done';

  renderQueue();
  if (current) search(current.incoming.name);
}

// ============================================================================
// Sleeve up (#378): from the PRISM's own state only, no Scryfall fetch
// ============================================================================

function markText(m) {
  const dot = m.markType === 'dot' ? ' stripe-detail-swatch-dot' : '';
  return `<span class="wa-cluster wa-gap-2xs wa-align-items-center"><span class="stripe-detail-swatch${dot}" style="background:${clampHex(m.color)}"></span>${escapeHtml(m.deckName)} (${formatSlotLabel(m.position, m.side)}${m.markType === 'dot' ? ', dot' : ''})</span>`;
}

const marksLine = (label, marks) => (marks.length
  ? `<span class="wa-cluster wa-gap-xs wa-align-items-center wa-caption-s">${label}: ${marks.map(markText).join('')}</span>`
  : '');

// "the Kodama's Reach sleeve", "the A-only sleeve of Sol Ring"
const sleeveText = (s) => (s.label
  ? `${escapeHtml(s.label)} of ${escapeHtml(s.cardName)}`
  : `the ${escapeHtml(s.cardName)} sleeve${s.copies > 1 ? 's' : ''}`);

function renderSleeveUp() {
  const prism = prismWithFullNames();
  $('sleeve-up').hidden = !prism?.decks?.length;
  if ($('sleeve-up').hidden) return;
  const { matches, needsFreshSleeve, prep } = planSleeveReuse(prism);

  const pens = prep.pens.length
    ? `<span class="wa-cluster wa-gap-s">${prep.pens.map((p) => `<span class="wa-cluster wa-gap-2xs wa-align-items-center"><span class="stripe-detail-swatch" style="background:${escapeHtml(p.color)}"></span>${escapeHtml(p.name)} × ${p.count}</span>`).join('')}</span>`
    : 'None';
  const pull = prep.pullList.length
    ? `<ul class="queue-pull">${prep.pullList.map((p) => `<li>${escapeHtml(p.cardName)}${p.copies > 1 ? ` × ${p.copies}` : ''}</li>`).join('')}</ul>`
    : 'Nothing leaves the PRISM.';
  $('sleeve-prep').innerHTML = `
    <dt>Sleeves to gather</dt><dd>${prep.sleevesToGather}</dd>
    <dt>Pens to grab</dt><dd>${pens}</dd>
    <dt>Marks to clear</dt><dd>${prep.marksToClear}</dd>
    <dt>Pull list</dt><dd>${pull}</dd>`;

  $('sleeve-reuse-empty').hidden = matches.length > 0;
  $('sleeve-reuse').innerHTML = matches.map(({ id, freedSleeves, incomingBatch, copies, marksToClear, marksToAdd }) => `<li class="queue-swap wa-stack wa-gap-xs">
      <wa-checkbox data-reuse="${escapeHtml(id)}">Move <strong>${escapeHtml(incomingBatch.cardName)}</strong> into ${freedSleeves.map(sleeveText).join(' and ')}${copies > 1 ? ` (${copiesText(copies)})` : ''}</wa-checkbox>
      ${marksToClear.length ? '' : '<wa-badge variant="success" appearance="outlined">Straight swap</wa-badge>'}
      ${marksLine('Clear', marksToClear)}
      ${marksLine('Add', marksToAdd)}
    </li>`).join('');

  $('sleeve-fresh-section').hidden = !needsFreshSleeve.length;
  $('sleeve-fresh').innerHTML = needsFreshSleeve.map((n) => `<li class="queue-swap wa-stack wa-gap-xs">
      <span><strong>${escapeHtml(n.cardName)}</strong>${n.copyCount > 1 ? ` (${copiesText(n.copyCount)})` : ''}</span>
      ${marksLine('Add', n.marks)}
    </li>`).join('');
}

// One tick is one physical step; undo is unticking Done in Results.
function wireSleeveUp() {
  $('sleeve-reuse').addEventListener('change', (e) => {
    const id = e.target.dataset?.reuse;
    if (!id) return;
    const prism = prismWithFullNames();
    try {
      const { prism: next } = completeReuse(prism, id);
      savePrism(next);
      showSuccess('Sleeve reused. Untick it in Results to undo.');
    } catch (err) {
      showError(err.message);
    }
    renderSleeveUp();
  });
}
