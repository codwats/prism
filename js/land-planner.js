// Land Planner (#625): which decks share each copy of a basic land, and which
// printing each sleeve holds. A Members-only Extra (ADR 0003); a former Member
// sees their plans read-only and can still use the suggested split. The logic
// is in modules/land-planner.js.

import { initLayout } from './layout.js';
import { initExtraGate } from './modules/membership.js';
import { getCurrentPrism, savePrism } from './modules/storage.js';
import { fetchCard } from './modules/scryfall.js';
import { processCards } from './modules/processor.js';
import { isBasicLand } from './modules/parser.js';
import { useSuggestedSplit, deckQuantities } from './modules/land-plan.js';
import * as N from './modules/land-planner.js';
import { printingLabel } from './modules/printings.js';
import { showPrintingDialog, setupPrintingPicker } from './modules/printing-picker.js';
import { clampHex, escapeHtml as esc, rowImageName } from './core/utils.js';
import { showError, showSuccess } from './core/notifications.js';

const $ = (id) => document.getElementById(id);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Escaped, for innerHTML: a deck list can put markup after " // " in a land's name
const landCount = (n, name) => esc(plural(n, name, name.endsWith('s') ? name : `${name}s`));

let readOnly = true;
let land = new URLSearchParams(location.search).get('land')?.toLowerCase() || '';
let open = null; // id of the group whose editor is open
let nextId = 1;
// Unsaved edits, per land: { stored: the data they started from, draft }
const drafts = new Map();
// The page as last rendered, for the event handlers
let view = null;

initLayout({ activePage: 'land' });
initExtraGate(() => { readOnly = false; render(); }, () => {
  readOnly = true;
  const planned = Object.keys(getCurrentPrism()?.landPlans || {}).length > 0;
  if (planned) render();
  return planned;
});
setupPrintingPicker();
wire();

// --- Data ---

// Groups split or shared from another carry its id: give each its own.
function withIds(groups) {
  const seen = new Set();
  for (const g of groups) {
    if (!g.id || seen.has(g.id)) g.id = nextId++;
    seen.add(g.id);
  }
  return groups;
}

// The draft for a land, started again when the data under it changed (a save,
// a sync, another tab).
function draftFor(prism, name, card) {
  const stored = JSON.stringify([prism.landPlans?.[name] ?? null, card.batches.map((b) => b.key)]);
  if (drafts.get(name)?.stored !== stored) {
    if (drafts.has(name)) $('printing-dialog').removeAttribute('open');
    const draft = N.loadDraft(prism, name);
    withIds(draft.groups);
    drafts.set(name, { stored, draft });
    open = null;
  }
  return drafts.get(name).draft;
}

// --- Art ---

const images = new Map(); // image name -> { url, set: the set's name }
const imageName = (name, key) => rowImageName({ name, printingKey: key });

function art(name, key) {
  const wanted = imageName(name, key);
  const label = key ? `${name}, ${printingLabel(key)}` : name;
  const url = images.get(wanted)?.url;
  return url ? `<img class="lp-img" src="${esc(url)}" alt="${esc(label)}">`
    : `<span class="lp-img" data-art="${esc(wanted)}" data-label="${esc(label)}">${esc(label)}</span>`;
}

function loadArt(root) {
  for (const el of root.querySelectorAll('[data-art]')) {
    const wanted = el.dataset.art;
    fetchCard(wanted).then((card) => {
      if (!card.image_uri) return;
      images.set(wanted, { url: card.image_uri, set: card.set_name });
      for (const name of root.querySelectorAll(`[data-set="${CSS.escape(wanted)}"]`)) name.textContent = card.set_name || '';
      const img = Object.assign(new Image(), { className: 'lp-img', src: card.image_uri, alt: el.dataset.label });
      el.replaceWith(img);
    }).catch((err) => console.warn('Card art did not load:', err.message)); // the name stays
  }
}

// The printings a group's sleeves show, at most three
function arts(name, prints, copies, own) {
  const chosen = prints.reduce((n, p) => n + p.copies, 0);
  const keys = [...prints.map((p) => p.key), ...(chosen < copies || !prints.length ? [own] : [])].slice(0, 3);
  return `<span class="lp-arts" data-n="${keys.length}">${keys.map((key) => art(name, key)).join('')}</span>`;
}

// --- Marks ---

const swatch = (m) => `<span class="stripe-detail-swatch${m.dot ? ' stripe-detail-swatch-dot' : ''}" style="background:${clampHex(m.color)}"></span>`;
const chips = (marks) => marks.map((m) => `<span class="lp-chip">${swatch(m)}${esc(m.name)}</span>`).join(' ');

function ring(marks) {
  if (!marks.length) return '--lp-ring: var(--wa-color-neutral-fill-quiet)';
  const step = 360 / marks.length;
  return `--lp-ring: conic-gradient(${marks.map((m, i) => `${clampHex(m.color)} ${i * step}deg ${(i + 1) * step}deg`).join(', ')})`;
}

// --- Rendering ---

function landsOf(prism) {
  return (prism?.decks?.length ? processCards(prism) : [])
    .filter((c) => isBasicLand(c.normalizedName))
    .sort((a, b) => N.byLandColor(a.normalizedName, b.normalizedName));
}

// Redraws the page, then puts focus back on the control that had it.
function render(focus = document.activeElement?.dataset?.k) {
  const prism = getCurrentPrism();
  const lands = landsOf(prism);
  const note = $('lp-note');
  note.hidden = !!lands.length && !readOnly;
  note.textContent = !lands.length
    ? 'No deck in this PRISM runs a basic land yet. Add decks on the My PRISM page first.'
    : 'Your plans are read-only without a Membership. They still decide how your lands are marked.';
  $('lp-land').hidden = !lands.length;
  if (!lands.length) {
    view = null;
    $('lp-summary').replaceChildren();
    $('lp-view').replaceChildren();
    return;
  }
  if (!lands.some((c) => c.normalizedName === land)) land = lands[0].normalizedName;
  const card = lands.find((c) => c.normalizedName === land);
  renderLands(lands);
  const draft = draftFor(prism, land, card);
  view = { prism, card, draft };
  renderSummary();
  renderTiles();
  loadArt($('lp-view'));
  if (focus) restoreFocus(focus);
}

async function restoreFocus(key) {
  const el = document.querySelector(`[data-k="${CSS.escape(key)}"]:not([disabled])`)
    ?? document.querySelector('[data-k="add"]') ?? document.querySelector('[data-k^="tile-"]');
  if (!el) return;
  await el.updateComplete;
  el.focus();
}

let drawnLands = '';
function renderLands(lands) {
  const group = $('lp-land');
  const html = lands.map((c) => `<wa-radio appearance="button" value="${esc(c.normalizedName)}">${esc(c.name)}</wa-radio>`).join('');
  if (html !== drawnLands) {
    group.innerHTML = html;
    drawnLands = html;
  }
  group.setAttribute('value', land);
  group.value = land;
}

function renderSummary() {
  const { prism, card, draft } = view;
  const total = draft.groups.reduce((n, g) => n + g.copies, 0);
  const diff = total - N.suggestedCopies(prism, land, draft.planned);
  const difference = diff > 0 ? `${diff} more than suggested` : diff < 0 ? `${-diff} fewer than suggested` : 'same as suggested';
  const decks = new Map(prism.decks.map((d) => [d.id, d]));
  const counts = N.deckCounts(prism, land, draft);
  const outside = [...deckQuantities(prism, land).keys()].filter((id) => !draft.planned.includes(id));
  const ready = N.canSave(prism, land, draft);

  const actions = readOnly
    ? (draft.stored ? '<wa-button appearance="outlined" data-act="suggested" data-k="suggested">Use suggested split</wa-button>' : '')
    : `<wa-button appearance="outlined" data-act="suggested" data-k="suggested">Use suggested split</wa-button>
       <wa-button variant="brand" data-act="save" data-k="save" ${ready ? '' : 'disabled'}>Save plan</wa-button>`;

  const unknown = draft.unknown ? `<wa-callout variant="warning">
      <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
      This plan names ${plural(draft.unknown, 'deck')} that ${draft.unknown === 1 ? "isn't" : "aren't"} on this device yet. Saving takes ${draft.unknown === 1 ? 'it' : 'them'} out of the plan.
    </wa-callout>` : '';

  const warnings = readOnly ? '' : outside.map((id) => {
    const deck = decks.get(id);
    const need = card.batches.filter((b) => b.participantIds.includes(id)).reduce((n, b) => n + b.copyCount, 0);
    const cost = N.shareCost(draft.groups, need);
    return `<wa-callout variant="warning">
      <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
      <div class="wa-stack wa-gap-s">
        <span><strong>${esc(deck.name)}</strong> is new. Its ${landCount(need, card.name)} are not in your plan, so PRISM counts them as extra copies.</span>
        <div class="wa-cluster wa-gap-s">
          ${cost ? `<wa-button class="lp-share" size="s" variant="warning" data-act="share" data-deck="${esc(id)}" data-need="${need}" data-k="share-${esc(id)}">Share ${plural(cost, 'copy', 'copies')} (adds a mark to ${plural(cost, 'sleeve')})</wa-button>` : ''}
          <wa-button size="s" appearance="outlined" data-act="hand" data-deck="${esc(id)}" data-k="hand-${esc(id)}">Place by hand</wa-button>
        </div>
      </div>
    </wa-callout>`;
  }).join('');

  // Copies a planned deck gained have no tile yet, but Mark sleeves shows them
  // Mark sleeves follows the saved plan, not this draft
  const loose = !readOnly && N.deckCounts(prism, land, N.loadDraft(prism, land)).some((c) => c.need > c.placed);
  const unplaced = loose ? `<p class="wa-caption-m">Copies still to place are split the suggested way on Mark sleeves until you save them in the plan.</p>` : '';

  $('lp-summary').innerHTML = `
    <div class="wa-split wa-gap-m">
      <p class="wa-heading-l">${landCount(total, card.name)}<span class="wa-body-m wa-color-text-quiet">, ${difference}</span></p>
      <div class="wa-cluster wa-gap-s">${actions}</div>
    </div>
    ${unknown}${warnings}
    <div class="wa-cluster wa-gap-s" role="status">${counts.map(({ id, need, placed }) => {
    const gap = need - placed;
    return `<span class="lp-need wa-cluster wa-gap-xs" ${gap ? 'data-off' : ''}>${swatch(decks.get(id))}${esc(decks.get(id).name)} <strong>${placed} of ${need}</strong>${gap
      ? (gap > 0 ? `${gap} to place` : `${-gap} too many`)
      : '<wa-icon name="check" label="all placed"></wa-icon>'}</span>`;
  }).join('')}</div>
    ${unplaced}`;
}

function renderTiles() {
  const { prism, card, draft } = view;
  const painted = N.paintedCopies(prism, land);
  const tiles = draft.groups.map((g) => {
    const marks = N.marksFor(prism, land, g.decks);
    const done = N.isGroupDone(painted, draft.groups, g);
    const inside = `
      <span class="lp-frame" style="${ring(marks)}">${arts(card.name, g.prints || [], g.copies, card.printingKey)}<wa-badge class="lp-count" variant="neutral" pill><span class="visually-hidden">Copies: </span>&times;${g.copies}</wa-badge></span>
      <span class="lp-names">${marks.map((m) => `<span>${swatch(m)}${esc(m.name)}</span>`).join('') || 'No deck'}</span>
      <span>${done ? '<wa-tag size="s" variant="success">Done</wa-tag>' : '<wa-tag size="s" variant="neutral">To mark</wa-tag>'}</span>`;
    if (readOnly) return `<div class="lp-tile">${inside}</div>`;
    return `<button type="button" class="lp-tile" data-act="open" data-g="${g.id}" data-k="tile-${g.id}" aria-expanded="${open === g.id}">${inside}</button>${open === g.id ? editor(g, done) : ''}`;
  }).join('');
  const add = readOnly ? '' : `<button type="button" class="lp-tile" data-act="add" data-k="add">
    <span class="lp-frame" style="${ring([])}"><span class="lp-arts" data-n="1"><span class="lp-img"><wa-icon name="plus"></wa-icon>Add copies</span></span></span></button>`;
  $('lp-view').innerHTML = `<div class="lp-tiles">${tiles}${add}</div>`;
}

function editor(g, done) {
  const { prism, card, draft } = view;
  const prints = g.prints || [];
  const free = g.copies - prints.reduce((n, p) => n + p.copies, 0);
  const decks = draft.planned.map((id) => prism.decks.find((d) => d.id === id));
  const rows = prints.map((p, i) => `<li class="lp-print">
      ${art(card.name, p.key)}
      <span><span data-set="${esc(imageName(card.name, p.key))}">${esc(images.get(imageName(card.name, p.key))?.set || '')}</span><span class="wa-caption-s lp-code">${esc(printingLabel(p.key))}</span></span>
      <wa-number-input class="lp-number lp-print-copies" size="s" min="0" max="${p.copies + free}" value="${p.copies}" data-act="print-copies" data-g="${g.id}" data-i="${i}" data-k="print-${g.id}-${i}" aria-label="Copies of ${esc(printingLabel(p.key))}"></wa-number-input>
      <wa-button class="lp-change" size="s" appearance="outlined" data-act="change-print" data-g="${g.id}" data-i="${i}" data-k="change-${g.id}-${i}"><wa-icon slot="start" name="image"></wa-icon>Change<span class="visually-hidden"> ${esc(printingLabel(p.key))}</span></wa-button>
      <wa-button class="lp-print-x" size="s" appearance="plain" data-act="remove-print" data-g="${g.id}" data-i="${i}"><wa-icon name="xmark" label="Remove ${esc(printingLabel(p.key))}"></wa-icon></wa-button>
    </li>`).join('');

  return `<section class="lp-editor" aria-label="Edit these copies">
    <div class="lp-editor-cols wa-grid">
      <div class="wa-stack wa-gap-m">
        <wa-number-input class="lp-number" label="Copies" min="1" value="${g.copies}" data-act="copies" data-g="${g.id}" data-k="copies-${g.id}"></wa-number-input>
        ${g.copies > 1 ? `<wa-button size="s" appearance="outlined" data-act="split" data-g="${g.id}"><wa-icon slot="start" name="clone"></wa-icon>Move 1 copy to its own tile</wa-button>` : ''}
        <wa-button size="s" appearance="outlined" variant="danger" data-act="remove" data-g="${g.id}">Remove these copies</wa-button>
      </div>
      <div class="wa-stack wa-gap-s">
        <h3 class="wa-heading-s">Shared by</h3>
        ${decks.map((d) => `<wa-checkbox ${g.decks.includes(d.id) ? 'checked' : ''} data-act="deck" data-g="${g.id}" data-deck="${esc(d.id)}" data-k="deck-${g.id}-${esc(d.id)}"><span class="wa-cluster wa-gap-xs">${swatch(d)}${esc(d.name)}</span></wa-checkbox>`).join('')}
      </div>
      <div class="wa-stack wa-gap-s">
        <h3 class="wa-heading-s">Printings</h3>
        ${rows ? `<ul class="lp-prints wa-stack wa-gap-s">${rows}</ul>` : ''}
        ${free > 0 ? `<p class="wa-caption-m">${plural(free, 'copy', 'copies')} using the deck's own printing</p>
          <div><wa-button size="s" appearance="outlined" data-act="choose-print" data-g="${g.id}" data-k="choose-${g.id}"><wa-icon slot="start" name="image"></wa-icon>Choose printing</wa-button></div>` : ''}
        ${done && !g.painted ? '' : `<wa-checkbox ${g.painted ? 'checked' : ''} data-act="painted" data-g="${g.id}" data-k="painted-${g.id}">I've already painted these</wa-checkbox>`}
      </div>
    </div>
  </section>`;
}

// --- Printing picker ---

function pickPrinting(g, i = null) {
  const old = i === null ? null : g.prints[i];
  const chosen = (g.prints || []).reduce((n, p) => n + p.copies, 0);
  const max = old ? old.copies : g.copies;
  const copies = $('printing-copies');
  copies.setAttribute('max', max);
  copies.setAttribute('value', old ? old.copies : (g.copies - chosen) || g.copies);
  copies.value = copies.getAttribute('value');
  const back = old ? `change-${g.id}-${i}` : `choose-${g.id}`;
  showPrintingDialog(view.card.name, {
    current: old?.key,
    onPick: (key) => {
      if (!view?.draft.groups.includes(g)) return; // the data changed under the picker
      if (old) N.changePrint(g, i, key, Number(copies.value));
      else N.choosePrint(g, key, Number(copies.value));
      render(null);
    },
    // Choosing every copy removes the button that opened this
    onClosed: () => {
      const tile = view?.draft.groups.includes(g) ? g : view?.draft.groups[0];
      restoreFocus(document.querySelector(`[data-k="${back}"]`) ? back : `tile-${tile?.id}`);
    },
  });
  if (old) $('printing-dialog').setAttribute('label', `Change ${printingLabel(old.key)}`);
}

// --- Confirm window ---

let saving = null; // 'save' or 'suggested'
let shown = null; // what the confirm window describes

// The window goes stale when its draft is replaced or its rows change
function describes() {
  const rows = N.saveRows(view.prism, land, saving === 'suggested' ? null : view.draft.groups);
  return JSON.stringify([rows, view.draft.unknown]);
}

function saveRow(row) {
  const { card } = view;
  const prints = row.prints.map(printingLabel).join(', ');
  const keys = (row.prints.length ? row.prints : [card.printingKey]).slice(0, 3);
  return `<li class="lp-save-row">
    <span class="lp-frame" style="${ring(row.marks)}"><span class="lp-arts" data-n="${keys.length}">${keys.map((key) => art(card.name, key)).join('')}</span></span>
    <div class="wa-stack wa-gap-2xs">
      <strong>${N.rowTitle(row)}</strong>
      ${row.clear.length ? `<span>Clear ${chips(row.clear)}</span>` : ''}
      ${row.add.length ? `<span>Add ${chips(row.add)}</span>` : ''}
      <span class="wa-caption-m">${row.kind === 'new' ? 'Marks' : 'Marked now'}: ${chips(row.marks)}</span>
      ${prints ? `<span class="wa-caption-m">${esc(prints)}</span>` : ''}
    </div>
  </li>`;
}

function confirmSave(kind) {
  const { prism, card, draft } = view;
  saving = kind;
  const rows = N.saveRows(prism, land, kind === 'suggested' ? null : draft.groups);
  const dialog = $('lp-save-dialog');
  dialog.setAttribute('label', kind === 'suggested' ? `Use the suggested ${card.name} split?` : `Save your ${card.name} plan?`);
  $('lp-confirm').textContent = kind === 'suggested' ? 'Use suggested split' : 'Save plan';
  $('lp-cancel').textContent = readOnly ? 'Cancel' : 'Keep editing';
  const lost = draft.unknown
    ? `<p><strong>This removes ${plural(draft.unknown, 'deck')} that ${draft.unknown === 1 ? "isn't" : "aren't"} on this device from the plan.</strong> To keep ${draft.unknown === 1 ? 'it' : 'them'}, close this and sync first.</p>`
    : '';
  $('lp-save-body').innerHTML = lost + (rows.length
    ? `<p>These sleeves need work to match the plan. They show as not Done until you tick them.</p>
       <ul class="lp-save-list">${rows.map(saveRow).join('')}</ul>
       <p class="wa-caption-m">${rows.some((r) => r.kind === 'repaint') ? 'You can use new sleeves instead of repainting. ' : ''}This list is only shown now, so copy it if you'll paint later.</p>
       <div><wa-button size="s" appearance="outlined" data-act="copy"><wa-icon slot="start" name="copy"></wa-icon>Copy list</wa-button></div>`
    : `<p>${N.doneAfterSave(prism, land, kind === 'suggested' ? null : draft) ? 'Your sleeves already match this plan.' : 'This adds nothing to paint. Sleeves still to mark are on Mark sleeves.'}</p>`);
  dialog.dataset.copy = N.listText(card.name, rows);
  shown = { draft, data: describes() };
  loadArt($('lp-save-body'));
  dialog.setAttribute('open', '');
}

function commit() {
  const prism = getCurrentPrism();
  const { card, draft } = view;
  // Membership can end while the window is open
  if (readOnly && saving !== 'suggested') return $('lp-save-dialog').removeAttribute('open');
  try {
    if (saving === 'suggested') useSuggestedSplit(prism, land);
    else N.saveDraft(prism, land, draft);
    savePrism(prism);
  } catch (err) {
    showError(err.message);
    return;
  }
  drafts.delete(land);
  $('lp-save-dialog').removeAttribute('open');
  showSuccess(prism.landPlans?.[land] ? `${card.name} plan saved.` : `${card.name} uses the suggested split.`);
  render(null);
}

// --- Events ---

const groupOf = (el) => view.draft.groups.find((g) => g.id === Number(el.dataset.g));

const clicks = {
  open(el) {
    const id = Number(el.dataset.g);
    open = open === id ? null : id;
  },
  add() {
    const [g] = withIds([{ copies: 1, decks: [] }]);
    view.draft.groups.push(g);
    open = g.id;
  },
  remove(el) {
    view.draft.groups = view.draft.groups.filter((g) => g !== groupOf(el));
    open = null;
  },
  split(el) {
    const i = view.draft.groups.indexOf(groupOf(el));
    view.draft.groups = withIds(N.splitGroup(view.draft.groups, i));
    open = view.draft.groups[i + 1].id;
  },
  share(el) {
    const { deck, need } = el.dataset;
    view.draft.planned.push(deck);
    view.draft.groups = withIds(N.shareDeck(view.draft.groups, deck, Number(need)));
    open = null;
  },
  hand(el) {
    view.draft.planned.push(el.dataset.deck);
  },
  'remove-print'(el) {
    groupOf(el).prints.splice(Number(el.dataset.i), 1);
  },
  'choose-print'(el) {
    pickPrinting(groupOf(el));
  },
  'change-print'(el) {
    pickPrinting(groupOf(el), Number(el.dataset.i));
  },
  suggested() {
    if (readOnly) return confirmSave('suggested');
    const { prism, draft } = view;
    draft.planned = [...deckQuantities(prism, land).keys()];
    draft.groups = withIds(N.suggestedGroups(prism, land));
    open = null;
  },
  save() {
    confirmSave('save');
  },
};

const changes = {
  copies(el) {
    N.setCopies(groupOf(el), Number(el.value));
  },
  deck(el) {
    const g = groupOf(el);
    g.decks = el.checked ? [...g.decks, el.dataset.deck] : g.decks.filter((id) => id !== el.dataset.deck);
    g.painted = false;
  },
  painted(el) {
    groupOf(el).painted = el.checked;
  },
  'print-copies'(el) {
    N.setPrintCopies(groupOf(el), Number(el.dataset.i), Number(el.value));
  },
};

function wire() {
  const main = document.querySelector('[data-extra-tool]');
  main.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled || !clicks[el.dataset.act] || !view) return;
    const act = el.dataset.act;
    clicks[act](el);
    // A new tile takes focus. A control that goes leaves it in the editor, or on Add copies.
    const key = act === 'split' || act === 'add' ? `tile-${open}`
      : el.dataset.k ?? (open ? `copies-${open}` : 'add');
    // The picker and the confirm window keep the page as it is
    if (!['choose-print', 'change-print', 'save'].includes(act) && !(readOnly && act === 'suggested')) render(key);
  });
  main.addEventListener('change', (e) => {
    if (e.target === $('lp-land')) {
      land = $('lp-land').value;
      open = null;
      render(null);
      return;
    }
    const el = e.target.closest('[data-act]');
    if (!el || !changes[el.dataset.act] || !view) return;
    changes[el.dataset.act](el);
    render(el.dataset.k);
  });
  $('lp-confirm').addEventListener('click', commit);
  $('lp-save-body').addEventListener('click', async (e) => {
    if (!e.target.closest('[data-act="copy"]')) return;
    try {
      await navigator.clipboard.writeText($('lp-save-dialog').dataset.copy);
      showSuccess('List copied.');
    } catch {
      showError("The list couldn't be copied. Select the text instead.");
    }
  });
  // A sync in this tab, or a save in another: a draft made from older data must not be saved over it
  const refresh = () => {
    if (!main.hidden) render();
    // Saves that leave the confirm window true (the card cache, a preference) keep it open
    const dialog = $('lp-save-dialog');
    if (!dialog.hasAttribute('open') || (view?.draft === shown.draft && describes() === shown.data)) return;
    // The control that opened it has been redrawn
    dialog.addEventListener('wa-after-hide', () => restoreFocus(saving), { once: true });
    dialog.removeAttribute('open');
  };
  window.addEventListener('prism:saved', refresh);
  window.addEventListener('storage', refresh);
}
