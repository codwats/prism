/**
 * Choose printing (#624): every paper printing of one card, newest first. A
 * pick applies to every deck with the card and saves at once.
 */
import { state } from '../core/state.js';
import { showSuccess } from '../core/notifications.js';
import { escapeHtml, foldText } from '../core/utils.js';
import { searchPrintings } from '../modules/scryfall.js';
import { FINISHES, importedPrinting, setPrinting } from '../modules/printings.js';
import { savePrism } from '../modules/storage.js';
import { renderResults } from './results.js';

const $ = (id) => document.getElementById(id);
// The card the dialog is open for; null stops the pages still loading.
let open = null;

export const isPrintingPickerOpen = () => open !== null;

const keyOf = (printing, finish) => importedPrinting(printing.set, printing.number, finish).printing?.key;

function itemHtml(printing) {
  const code = `${printing.set.toUpperCase()} ${printing.number}`;
  // Scryfall's finishes are nonfoil, foil and etched.
  const buttons = printing.finishes.map((finish) => {
    const key = keyOf(printing, finish);
    if (!key) return '';
    const label = FINISHES[finish] || FINISHES[''];
    const current = key === open.current;
    return `<wa-button size="s" appearance="${current ? 'filled' : 'outlined'}" variant="${current ? 'brand' : 'neutral'}" data-key="${escapeHtml(key)}">
      ${label}<span class="wa-visually-hidden">, ${escapeHtml(`${printing.setName}, ${code}`)}${current ? ', current printing' : ''}</span>
    </wa-button>`;
  }).join('');
  if (!buttons) return '';
  return `<li>
    ${printing.image ? `<img src="${escapeHtml(printing.image)}" alt="" loading="lazy" width="146" height="204">` : '<span class="printing-no-image">No image</span>'}
    <span class="printing-set">${escapeHtml(printing.setName)}</span>
    <span class="wa-caption-s">${escapeHtml(code)}, ${escapeHtml(printing.year)}</span>
    <span class="wa-cluster wa-gap-2xs">${buttons}</span>
  </li>`;
}

function matching(printings) {
  const query = foldText($('printing-filter').value || '').trim();
  return printings.filter((p) => foldText(p.setName).includes(query) || p.set.includes(query));
}

function showStatus() {
  const { printings, phase } = open;
  const shown = matching(printings).length;
  const count = `${shown} ${shown === 1 ? 'printing' : 'printings'}`;
  $('printing-status').textContent = phase === 'loading' ? (printings.length ? `${count}, loading more…` : 'Loading printings…')
    : phase === 'failed' ? `Scryfall did not answer${printings.length ? `, so only ${count} loaded` : ''}. Close this and try again in a minute.`
      : printings.length && !shown ? 'No printing is from a set with that name.'
        : printings.length ? count : 'Scryfall has no paper printing of this card.';
}

async function load(session) {
  try {
    for await (const page of searchPrintings(session.name)) {
      if (session !== open) return;
      session.printings.push(...page);
      $('printing-list').insertAdjacentHTML('beforeend', matching(page).map(itemHtml).join(''));
      showStatus();
    }
    session.phase = 'done';
  } catch (err) {
    console.warn(`Printings of "${session.name}" did not load:`, err.message);
    session.phase = 'failed';
  }
  if (session === open) showStatus();
}

/**
 * @param {string} name - card name
 * @param {{ onPick?: (key: string) => void, onClosed?: () => void }} [options]
 */
export function openPrintingPicker(name, { onPick, onClosed } = {}) {
  const current = state.processedCards?.find((c) => c.name === name)?.printing;
  open = { name, current, onPick, onClosed, printings: [], phase: 'loading' };
  $('printing-dialog').setAttribute('label', `Choose printing: ${name}`);
  $('printing-filter').value = '';
  $('printing-list').innerHTML = '';
  showStatus();
  $('printing-dialog').setAttribute('open', '');
  load(open);
}

function pick(key) {
  const { name, onPick } = open;
  setPrinting(state.currentPrism, name, key);
  savePrism(state.currentPrism);
  renderResults({ preserveRows: true });
  onPick?.(key);
  $('printing-dialog').removeAttribute('open');
  showSuccess(`Printing of ${name} saved.`);
}

export function setupPrintingPicker() {
  const dialog = $('printing-dialog');
  if (!dialog) return;
  $('printing-filter').addEventListener('input', () => {
    if (!open) return;
    $('printing-list').innerHTML = matching(open.printings).map(itemHtml).join('');
    showStatus();
  });
  $('printing-list').addEventListener('click', (e) => {
    const key = e.target.closest('[data-key]')?.dataset.key;
    if (key && open) pick(key);
  });
  dialog.addEventListener('wa-after-hide', (e) => {
    if (e.target !== dialog) return;
    const closed = open;
    open = null;
    closed?.onClosed?.();
  });
}
