/**
 * Deck history dialog (#495), opened from a deck's own menu. Read-only and
 * free for everyone.
 */
import { state } from '../core/state.js';
import { escapeHtml } from '../core/utils.js';
import { prismHistory, HISTORY_LIMIT } from '../modules/deck-history.js';

const LABELS = { added: 'Deck added', edit: 'Edit', import: 'Import', swap: 'Swap' };

function lineHtml(line) {
  const [, sign, copies, sideboard, name] = line.match(/^([+-])(\d+) (SB: )?(.*)$/s);
  return `<li>${sign === '-' ? '−' : '+'}${copies} ${escapeHtml(name)}${sideboard ? ' (Sideboard)' : ''}</li>`;
}

export function deckHistoryHtml(entries) {
  if (!entries.length) return '<p>No changes yet. Card changes to this deck are listed here from now on.</p>';
  return `<ol class="wa-list-plain wa-stack wa-gap-l">${entries.map(({ at, kind, changes }) => `
      <li class="wa-stack wa-gap-2xs">
        <div class="wa-cluster wa-gap-xs">
          <strong>${LABELS[kind]}</strong>
          <time class="wa-caption-m" datetime="${at}">${new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}</time>
        </div>
        ${changes.length ? `<ul class="wa-list-plain">${changes.map(lineHtml).join('')}</ul>` : ''}
      </li>`).join('')}
    </ol>
    ${entries.length === HISTORY_LIMIT ? `<p class="wa-caption-m">Only the latest ${HISTORY_LIMIT} changes are kept.</p>` : ''}`;
}

let dialog = null;

/** Open the history of one of the current PRISM's decks in a dialog, created on first use. */
export function openDeckHistoryDialog(deck) {
  if (!dialog) {
    dialog = document.createElement('wa-dialog');
    dialog.innerHTML = `<div class="deck-history-body"></div>
      <wa-button slot="footer" variant="neutral" appearance="outlined" data-dialog="close">Done</wa-button>`;
    document.body.append(dialog);
  }
  dialog.setAttribute('label', `History of ${deck.name}`);
  dialog.querySelector('.deck-history-body').innerHTML = deckHistoryHtml(prismHistory(state.currentPrism.id)[deck.id] || []);
  dialog.setAttribute('open', '');
}
