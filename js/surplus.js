// Surplus list (#514): the cards a player owns outside their decks, and a
// search over them and every deck. Free, signed out too.

import { initLayout } from './layout.js';
import { getAllPrisms, queueSurplusSync } from './modules/storage.js';
import { parseSurplus, surplusCards, setSurplus, addSurplus, replaceSurplus, otherSurplus, takeOtherSurplus, surplusOwner, surplusText } from './modules/surplus.js';
import { ownedCards, searchOwned, surplusFor } from './modules/owned-cards.js';
import { cardDetails, loadCardDetails } from './modules/card-details.js';
import { wireCardPreview } from './modules/card-preview.js';
import { downloadFile } from './modules/export.js';
import { debounce } from './core/utils.js';
import { showError, showSuccess } from './core/notifications.js';

const ROWS = 100; // drawn at a time
const NO_CARDS = 'No cards found. Start each line with how many you have, like 2 Sol Ring.';
const $ = (id) => document.getElementById(id);
const count = (n) => `${n.toLocaleString()} ${n === 1 ? 'card' : 'cards'}`;
const colorBoxes = () => [...$('surplus-colors').querySelectorAll('wa-checkbox')];
const cardOf = (el) => owned.find((card) => card.key === el.closest('li').dataset.key);
const copiesOf = (cards) => cards.reduce((sum, card) => sum + card.quantity, 0);

let lists = [[], []]; // the surplus list and the PRISMs, as last read
let owned = [];
let replacing = ''; // whose list the open Replace question is about
let limit = ROWS;
let loading = false;
let failed = false;

initLayout({ activePage: 'surplus' });
wireCardPreview($('surplus-rows'), () => []);

$('surplus-add-btn').addEventListener('click', onAdd);
$('surplus-file-btn').addEventListener('click', () => $('surplus-file').click());
$('surplus-file').addEventListener('change', onFile);
$('surplus-replace-btn').addEventListener('click', onReplace);
$('surplus-replace-confirm').addEventListener('click', onReplaceConfirm);
$('surplus-download').addEventListener('click', () => downloadFile(surplusText(), 'prism_surplus_list.txt', 'text/plain'));
$('surplus-other-take').addEventListener('click', () => {
  const cards = otherSurplus();
  if (edit(takeOtherSurplus)) showSuccess(`Added ${count(copiesOf(cards))} to your surplus list.`);
});

for (const id of ['surplus-name', 'surplus-rules', 'surplus-from', 'surplus-to']) $(id).addEventListener('input', debounce(search));
$('surplus-colors').addEventListener('change', search);
$('surplus-reset').addEventListener('click', () => {
  for (const id of ['surplus-name', 'surplus-rules', 'surplus-from', 'surplus-to']) $(id).value = '';
  for (const box of colorBoxes()) box.checked = false;
  search();
});
$('surplus-more-btn').addEventListener('click', () => { limit += ROWS; render(); });
$('surplus-retry').addEventListener('click', loadDetails);

$('surplus-rows').addEventListener('change', (e) => {
  const input = e.target.closest('[data-copies]');
  if (!input) return;
  const copies = Math.round(Number(input.value));
  if (copies >= 1) edit(() => setSurplus(surplusFor(cardOf(input), copies)));
  input.value = String(cardOf(input)?.surplus); // what was stored, whatever was typed
});
$('surplus-rows').addEventListener('click', (e) => {
  const button = e.target.closest('[data-remove]');
  if (!button || !edit(() => setSurplus(surplusFor(cardOf(button), 0)))) return;
  if (!button.isConnected || button.closest('[hidden]')) $('surplus-summary').focus();
});

// This account's cloud list or PRISMs arrived, or another tab changed either.
window.addEventListener('prism:surplus', refresh);
window.addEventListener('prism:saved', debounce(refresh)); // once per PRISM during a sync
window.addEventListener('storage', (e) => { if (['prism_surplus', 'prism_data', null].includes(e.key)) refresh(); });

$('surplus-add').open = surplusCards().length === 0;
refresh();

function edit(change) {
  try {
    change();
    queueSurplusSync();
    return true;
  } catch (err) {
    showError(err.message);
    return false;
  } finally {
    refresh();
  }
}

function refresh() {
  lists = [surplusCards(), getAllPrisms()];
  const others = otherSurplus();
  $('surplus-other').hidden = others.length === 0;
  $('surplus-other-count').textContent = count(copiesOf(others));
  gather();
  loadDetails();
}

// Again whenever card data lands: it tells which rows are one card (#598).
function gather() {
  owned = ownedCards(...lists, cardDetails);
  render();
}

// ---------------------------------------------------------------------------
// Adding cards
// ---------------------------------------------------------------------------

function onFile() {
  const file = $('surplus-file').files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (event) => {
    $('surplus-text').value = event.target.result;
    showUnread([]);
    showSuccess(`Loaded ${file.name}. Check it, then add it to your list.`);
  };
  reader.onerror = () => showError('Failed to read file. Please try again.');
  reader.readAsText(file);
  $('surplus-file').value = ''; // so the same file can be chosen again
}

// Lines that gave no card stay in the box, to be fixed and added.
function showUnread(lines) {
  $('surplus-unread').hidden = lines.length === 0;
  $('surplus-unread-text').textContent = `${lines.length === 1 ? '1 line was not added and is' : `${lines.length.toLocaleString()} lines were not added and are`} still in the box. `
    + 'Start each with how many you have, and leave out Maybeboard headings.';
}

function onAdd() {
  const { cards, unread } = parseSurplus($('surplus-text').value || '');
  if (cards.length === 0) return showError(NO_CARDS);
  if (!edit(() => addSurplus(cards))) return;
  $('surplus-text').value = unread.join('\n');
  showUnread(unread);
  showSuccess(`Added ${count(copiesOf(cards))} to your surplus list.`);
}

function onReplace() {
  const { cards, unread } = parseSurplus($('surplus-text').value || '');
  if (cards.length === 0) return showError(NO_CARDS);
  $('surplus-replace-text').textContent = `The ${count(copiesOf(surplusCards()))} on your surplus list will be replaced by the ${count(copiesOf(cards))} in the box.`
    + (unread.length ? ` ${unread.length === 1 ? '1 line' : `${unread.length.toLocaleString()} lines`} could not be read and will be left out.` : '')
    + ' Your decks do not change.';
  replacing = surplusOwner();
  $('surplus-replace').setAttribute('open', '');
}

function onReplaceConfirm() {
  $('surplus-replace').removeAttribute('open');
  // Another tab can switch accounts, and so lists, while the question is open.
  if (surplusOwner() !== replacing) return showError('The signed-in account changed, so nothing was replaced. Check the list, then try again.');
  const { cards, unread } = parseSurplus($('surplus-text').value || '');
  if (!edit(() => replaceSurplus(cards))) return;
  $('surplus-text').value = unread.join('\n');
  showUnread(unread);
  showSuccess(`Your surplus list now has ${count(copiesOf(cards))}.`);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function search() {
  limit = ROWS;
  render();
}

function filters() {
  const number = (id) => ($(id).value === '' || $(id).value == null ? null : Number($(id).value));
  return {
    name: ($('surplus-name').value || '').trim(),
    text: ($('surplus-rules').value || '').trim(),
    colors: colorBoxes().filter((box) => box.checked).map((box) => box.value),
    from: number('surplus-from'),
    to: number('surplus-to'),
  };
}

function render() {
  const active = filters();
  const searching = Object.values(active).some((value) => (Array.isArray(value) ? value.length > 0 : value !== '' && value !== null));
  const cards = searching ? searchOwned(owned, active, cardDetails) : owned.filter((card) => card.surplus > 0);
  const copies = cards.reduce((sum, card) => sum + card.surplus, 0);

  const summary = searching ? `${count(cards.length)} found` : `${count(copies)} on your surplus list`;
  if ($('surplus-summary').textContent !== summary) $('surplus-summary').textContent = summary;
  $('surplus-download').hidden = surplusCards().length === 0;
  $('surplus-empty').hidden = cards.length > 0;
  $('surplus-empty').textContent = searching
    ? 'No card on your surplus list or in your decks matches this search.'
    : 'Add cards above, or search the cards in your decks.';
  $('surplus-more').hidden = cards.length <= limit;
  renderRows(cards.slice(0, limit));
  renderLoading();
}

// Keeps the rows already there, so a redraw while card data loads takes
// neither the focus nor a number being typed.
function renderRows(cards) {
  const list = $('surplus-rows');
  const rows = new Map([...list.children].map((li) => [li.dataset.key, li]));
  const shown = new Set(cards.map((card) => card.key));
  for (const [key, li] of rows) if (!shown.has(key)) li.remove();
  let at = list.firstElementChild;
  for (const card of cards) {
    if (at?.dataset.key === card.key) {
      fillRow(at, card);
      at = at.nextElementSibling;
    } else {
      list.insertBefore(fillRow(rows.get(card.key) || newRow(card.key), card), at);
    }
  }
}

function newRow(key) {
  const li = document.createElement('li');
  li.className = 'queue-swap';
  li.dataset.key = key;
  li.innerHTML = `<div class="wa-flank:end wa-gap-m wa-align-items-center">
    <div class="wa-stack wa-gap-2xs">
      <div><span class="card-name-cell"></span></div>
      <span data-meta class="wa-caption-s wa-color-text-quiet"></span>
      <span data-where class="wa-caption-s"></span>
    </div>
    <div data-edit>
      <div class="wa-cluster wa-gap-xs wa-align-items-center">
        <wa-number-input data-copies class="surplus-copies" size="s" min="1" max="9999"></wa-number-input>
        <wa-button data-remove size="s" appearance="plain"><wa-icon name="trash"></wa-icon></wa-button>
      </div>
    </div>
  </div>`;
  return li;
}

function fillRow(li, card) {
  const details = cardDetails(card.key);
  const name = details?.name || card.name;
  const cell = li.querySelector('.card-name-cell');
  cell.textContent = name;
  cell.dataset.cardName = name;
  li.querySelector('[data-meta]').textContent = details === null
    ? 'Not on Scryfall. Check the spelling.'
    : [details?.manaCost, details?.typeLine].filter(Boolean).join(' · ');
  li.querySelector('[data-where]').textContent = where(card);

  li.querySelector('[data-edit]').hidden = card.surplus === 0;
  const input = li.querySelector('[data-copies]');
  if (li.dataset.surplus !== String(card.surplus)) {
    li.dataset.surplus = card.surplus;
    input.setAttribute('value', card.surplus);
    input.value = String(card.surplus);
  }
  input.setAttribute('label', `Surplus copies of ${name}`);
  li.querySelector('[data-remove] wa-icon').setAttribute('label', `Remove ${name} from the surplus list`);
  return li;
}

// "Surplus list · Commander decks: Krenko, Mob Boss; Talrand ×2 · Cube: Izzet"
function where({ surplus, decks }) {
  const byPrism = new Map();
  for (const { prism, deck, quantity } of decks) {
    byPrism.set(prism, [...(byPrism.get(prism) || []), quantity > 1 ? `${deck} ×${quantity}` : deck]);
  }
  return [...(surplus > 0 ? ['Surplus list'] : []), ...[...byPrism].map(([prism, names]) => `${prism}: ${names.join('; ')}`)].join(' · ');
}

// ---------------------------------------------------------------------------
// Card data
// ---------------------------------------------------------------------------

async function loadDetails() {
  if (loading) return; // the running load asks for new cards itself
  loading = true;
  failed = false;
  try {
    await loadCardDetails(() => owned.map((card) => card.key), gather);
  } catch (err) {
    console.warn('Card data did not load:', err);
    failed = true;
  } finally {
    loading = false;
    renderLoading();
  }
}

function renderLoading() {
  const loaded = owned.filter((card) => cardDetails(card.key) !== undefined).length;
  const progress = `${loaded.toLocaleString()} of ${count(owned.length)}`;
  $('surplus-loading').hidden = !loading || loaded === owned.length;
  $('surplus-progress').value = owned.length ? Math.floor((loaded / owned.length) * 100) : 100;
  $('surplus-loading-text').textContent = `Card data for ${progress} loaded. Until the rest arrives, rules text, color and mana value search only those. Name searches them all.`;
  $('surplus-failed').hidden = !failed;
  $('surplus-failed-text').textContent = `Scryfall stopped answering with card data for ${progress} loaded. Rules text, color and mana value search only those. Wait half a minute, then load the rest.`;
}
