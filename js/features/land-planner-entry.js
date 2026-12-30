/**
 * Mark sleeves' Land Planner button (#625). Shown to a Member whose PRISM runs a
 * basic land, and to anyone with a plan (a former Member can still read it).
 * While a plan has copies outside it, it warns and says how many.
 */
import { state } from '../core/state.js';
import { getCurrentUser } from '../modules/auth.js';
import { isEntitled } from '../modules/billing.js';
import { isBasicLand } from '../modules/parser.js';
import { outsidePlan } from '../modules/land-planner.js';

export async function syncLandPlannerButton() {
  const entry = document.getElementById('land-planner-entry');
  const button = entry?.querySelector('wa-button');
  if (!button) return;
  const prism = state.currentPrism;
  const hasLand = !!state.processedCards?.some((c) => isBasicLand(c.normalizedName));
  const planned = Object.keys(prism?.landPlans || {}).length > 0;
  const member = hasLand && !planned && !!getCurrentUser() && await isEntitled();
  if (prism !== state.currentPrism) return;
  entry.hidden = !hasLand || !(planned || member);

  const { copies, decks } = planned ? outsidePlan(prism) : { copies: 0, decks: [] };
  const text = copies
    ? `${copies} ${copies === 1 ? 'land' : 'lands'} not in your plan yet (${decks.join(', ')})`
    : '';
  button.setAttribute('variant', copies ? 'warning' : 'neutral');
  button.setAttribute('appearance', copies ? 'filled-outlined' : 'outlined');
  button.querySelector('wa-icon').setAttribute('name', copies ? 'triangle-exclamation' : 'mountain');
  const badge = button.querySelector('wa-badge');
  badge.hidden = !copies;
  badge.textContent = copies || '';
  button.querySelector('.visually-hidden').textContent = text ? `, ${text}` : '';
  entry.querySelector('[data-note]').textContent = text;
}
