// Team ops page (#557): commitments, ideas, vendors and creators, for the team
// only. RLS (is_team()) guards every row; the redirect below only spares
// anyone else a blank page. Domain notes: docs/agents/ops.md.

import { initLayout } from './layout.js';
import { ensureAuthReady, getCurrentUser, getIdentities, onAuthChange } from './modules/auth.js';
import { getSupabase, hasStoredSession } from './modules/supabase-client.js';
import { escapeHtml } from './core/utils.js';
import { showToast, showSuccess, showError } from './core/notifications.js';
import {
  boardColumns, weekTiles, weekRange, blockerOf, waitOptions, matchesQuery,
  formatDay, initials, itemIdFromHash
} from './modules/ops.js';

const $ = (id) => document.getElementById(id);
const TOPICS = { merch: 'Merch', cons: 'Cons', other: 'Other' };
const STATUS = { open: 'Open', done: 'Done', dropped: 'Dropped' };
const VIEW = new URLSearchParams(location.search).get('view');
const CONTACT_VIEW = VIEW === 'vendors' ? 'vendor' : VIEW === 'creators' ? 'creator' : null;
const MEMBERSHIP_VIEW = VIEW === 'membership';

const data = { team: [], items: [], comments: [], contacts: [], notes: [], membership: null };
let me = null;
// What the panel shows: { type: 'item' | 'contact', id }.
let panel = null;
// The item form's mode and the item it edits.
let form = { mode: 'add', item: null };
let contactForm = { contact: null };
// The comment being edited in the panel, if any.
let editingComment = null;
// Bumped per load, so an older load finishing last never overwrites a newer one.
let loadSeq = 0;
// Set once the signed-in account changes: nothing renders after that.
let leaving = false;

initLayout({ activePage: '' });
boot();

function away() {
  location.replace('index.html');
}

// Hides and drops every team row before navigating, and stops any load in
// flight from painting them again.
function leave() {
  leaving = true;
  loadSeq++;
  $('ops-app').hidden = true;
  $('ops-panel').removeAttribute('open');
  for (const key of Object.keys(data)) data[key] = [];
  data.membership = null;
  away();
}

async function boot() {
  if (!hasStoredSession()) return away();
  try {
    await ensureAuthReady();
  } catch {
    return away();
  }
  const supabase = getSupabase();
  me = getCurrentUser();
  if (!supabase || !me) return away();
  // Signed out or switched account: clear the screen and leave. Registered
  // before the team check, and rechecked after it, so a change mid-check counts.
  onAuthChange((user) => {
    if (user?.id !== me.id) leave();
  });
  const { data: onTeam, error } = await supabase.rpc('is_team');
  if (error || !onTeam || getCurrentUser()?.id !== me.id) return leave();

  wire();
  try {
    await load();
  } catch (err) {
    console.error('Ops load failed:', err);
    showError('The ops page could not load. Reload to try again.');
    return;
  }
  if (leaving) return;
  $('ops-loading').hidden = true;
  $('ops-app').hidden = false;
  render();
  openFromHash();
  checkDiscord();
}

// shortcut: loads every row on each refresh; fine for a three-person team, page it if the tables grow past a few thousand rows.
async function load() {
  const client = getSupabase();
  const seq = ++loadSeq;
  const results = await Promise.all([
    client.from('team_members').select('user_id, name').order('name'),
    client.from('ops_items').select('*'),
    client.from('ops_comments').select('*').order('created_at'),
    client.from('contacts').select('*').order('name'),
    client.from('contact_notes').select('*').order('created_at'),
    MEMBERSHIP_VIEW ? client.rpc('ops_membership_counts') : { data: null }
  ]);
  const failed = results.find((r) => r.error);
  if (failed) throw failed.error;
  if (seq !== loadSeq || leaving) return;
  [data.team, data.items, data.comments, data.contacts, data.notes, data.membership] = results.map((r) => r.data);
}

async function refresh() {
  try {
    await load();
  } catch (err) {
    console.error('Ops reload failed:', err);
    showError('The page could not refresh. Reload to see the latest.');
  }
  render();
  if (panel) renderPanel();
}

async function checkDiscord() {
  try {
    const identities = await getIdentities();
    $('discord-callout').hidden = identities.some((i) => i.provider === 'discord');
  } catch { /* a failed read shows nothing */ }
}

// ---------- lookups ----------

const memberName = (id) => data.team.find((m) => m.user_id === id)?.name || 'Someone';
const itemById = (id) => data.items.find((i) => i.id === id);
const contactById = (id) => data.contacts.find((c) => c.id === id);
const commentsFor = (id) => data.comments.filter((c) => c.item === id);
// Links come from people and Discord: only http(s) becomes an href.
const safeUrl = (url) => (/^https?:\/\//i.test(url || '') ? escapeHtml(url) : null);

function avatar(userId) {
  if (!userId) return '';
  const name = memberName(userId);
  return `<wa-avatar initials="${escapeHtml(initials(name))}" label="${escapeHtml(name)}"></wa-avatar>`;
}

function waitsOnHtml(item) {
  const blocker = blockerOf(item, new Map(data.items.map((i) => [i.id, i])));
  if (!blocker) return '';
  const what = blocker.item ? blocker.item.title : blocker.text;
  return `<div class="ops-waits"><strong>Waits on</strong> <span>${escapeHtml(what)}</span></div>`;
}

// ---------- rendering ----------

function render() {
  if (leaving) return;
  for (const btn of document.querySelectorAll('.ops-nav [data-view]')) {
    const current = (btn.dataset.view === 'overview' && !CONTACT_VIEW && !MEMBERSHIP_VIEW) || btn.dataset.view === VIEW;
    if (current) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  $('view-overview').hidden = !!CONTACT_VIEW || MEMBERSHIP_VIEW;
  $('view-contacts').hidden = !CONTACT_VIEW;
  $('view-membership').hidden = !MEMBERSHIP_VIEW;
  if (CONTACT_VIEW) renderContacts();
  else if (MEMBERSHIP_VIEW) renderMembership();
  else renderOverview();
}

function renderMembership() {
  const counts = data.membership;
  if (!counts) return;
  const { members, attention, backer_seats: seats, backer_emails: emails } = counts;
  for (const [id, value] of [
    ['m-founders-only', members.founders_only],
    ['m-subscription-only', members.subscription_only],
    ['m-both', members.both],
    ['m-year-code-only', members.year_code_only ?? 0],
    ['m-total', members.total],
    ['m-founders-renewing', attention.founders_renewing],
    ['m-stale', attention.stale_periods],
    ['m-seats', `${seats.claimed} of ${seats.total}`],
    ['m-emails', `${emails.claimed} of ${emails.total}`],
  ]) $(id).textContent = value;
  $('m-subscriptions').innerHTML = counts.subscriptions.length
    ? counts.subscriptions.map((s) => `<tr><th scope="row">${escapeHtml(statusLabel(s.status))}</th><td>${s.monthly}</td><td>${s.yearly}</td><td>${s.other}</td></tr>`).join('')
    : '<tr><td colspan="4" class="ops-empty">No subscriptions yet.</td></tr>';
}

// Stripe's status, e.g. past_due, as "Past due".
function statusLabel(status) {
  const words = String(status ?? 'unknown').replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function renderOverview() {
  const now = new Date();
  $('week-range').textContent = weekRange(now).label;

  const tiles = weekTiles(data.items, data.contacts, data.notes, now);
  $('tile-due').textContent = tiles.due;
  $('tile-waiting').textContent = tiles.waiting;
  $('tile-ideas').textContent = tiles.ideas;
  $('tile-notes').textContent = tiles.vendorNotes;

  const filter = $('owner-filter');
  if (filter.childElementCount !== data.team.length + 1) {
    filter.innerHTML = `<wa-radio appearance="button" value="all">Everyone</wa-radio>` +
      data.team.map((m) => `<wa-radio appearance="button" value="${m.user_id}">${escapeHtml(m.name)}</wa-radio>`).join('');
  }
  const owner = filter.value && filter.value !== 'all' ? filter.value : '';
  const query = $('ops-search').value || '';

  const board = boardColumns(data.items, { now, owner, query });
  const column = (id, list, empty) => {
    $(id).innerHTML = list.length ? list.map(taskCard).join('') : `<p class="ops-empty wa-caption-m">${empty}</p>`;
  };
  column('col-upnext', board.upNext, 'Nothing up next. Add one, or pull in an idea.');
  column('col-waiting', board.waiting, 'Nothing waiting. Good week.');
  column('col-done', board.done, 'Done items land here.');
  $('count-upnext').textContent = board.upNext.length;
  $('count-waiting').textContent = board.waiting.length;
  $('count-done').textContent = board.done.length;

  const ideas = data.items
    .filter((i) => i.kind === 'idea' && i.status === 'open' && matchesQuery(i, query))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  $('ideas-grid').innerHTML = ideas.length
    ? ideas.map(ideaCard).join('')
    : '<p class="ops-empty wa-caption-m">No ideas yet. Add one when it comes up.</p>';
}

function taskCard(item) {
  const vendor = contactById(item.contact);
  const tags = [
    item.due && `<wa-tag size="s" variant="neutral" appearance="outlined">${formatDay(item.due)}</wa-tag>`,
    vendor && `<wa-tag size="s" variant="neutral" appearance="outlined">${escapeHtml(vendor.name)}</wa-tag>`,
    item.source === 'discord' && '<wa-tag size="s" variant="brand" appearance="outlined">From Discord</wa-tag>'
  ].filter(Boolean).join('');
  const count = commentsFor(item.id).filter((c) => c.type === 'comment').length;
  return `<article class="ops-card">
    <button type="button" class="ops-card-open" data-open-item="${item.id}">${escapeHtml(item.title)}</button>
    ${item.status === 'open' ? waitsOnHtml(item) : ''}
    ${tags ? `<div class="wa-cluster wa-gap-2xs">${tags}</div>` : ''}
    <div class="ops-card-foot wa-split wa-gap-xs">
      ${avatar(item.owner) || '<span></span>'}
      ${count ? `<span class="wa-caption-s"><wa-icon name="comment" label="Comments"></wa-icon> ${count}</span>` : ''}
    </div>
  </article>`;
}

function ideaCard(item) {
  return `<article class="ops-card">
    <div class="wa-cluster"><wa-tag size="s" variant="neutral" appearance="filled">${TOPICS[item.topic] || 'Other'}</wa-tag></div>
    <button type="button" class="ops-card-open" data-open-item="${item.id}">${escapeHtml(item.title)}</button>
    <span class="wa-caption-s ops-card-foot">Added by ${escapeHtml(memberName(item.created_by))}</span>
    <wa-button size="s" appearance="outlined" data-promote="${item.id}">Make it a commitment</wa-button>
  </article>`;
}

function renderContacts() {
  const vendor = CONTACT_VIEW === 'vendor';
  $('contacts-heading').textContent = vendor ? 'Vendors' : 'Creators';
  $('btn-add-contact-label').textContent = vendor ? 'Add vendor' : 'Add creator';
  const q = ($('contacts-search').value || '').trim().toLowerCase();
  const list = data.contacts.filter((c) => c.kind === CONTACT_VIEW &&
    (!q || [c.name, c.contact_person, c.handle, c.platform].some((s) => s?.toLowerCase().includes(q))));
  $('contacts-grid').innerHTML = list.length ? list.map((c) => {
    const notes = data.notes.filter((n) => n.contact === c.id).length;
    const sub = vendor ? c.contact_person : [c.handle, c.platform].filter(Boolean).join(' on ');
    return `<article class="ops-card">
      <button type="button" class="ops-card-open" data-open-contact="${c.id}">${escapeHtml(c.name)}</button>
      ${sub ? `<span class="wa-caption-m ops-card-foot">${escapeHtml(sub)}</span>` : ''}
      <span class="wa-caption-s ops-card-foot">${notes ? `${notes} ${notes === 1 ? 'note' : 'notes'}` : 'No notes yet'}</span>
    </article>`;
  }).join('') : `<p class="ops-empty wa-caption-m">No ${vendor ? 'vendors' : 'creators'} yet.</p>`;
}

// ---------- detail panel ----------

function openPanel(next) {
  panel = next;
  editingComment = null;
  renderPanel();
  $('ops-panel').setAttribute('open', '');
  if (next.type === 'item') history.replaceState(null, '', `#item-${next.id}`);
}

function closePanel() {
  $('ops-panel').removeAttribute('open');
}

// A redraw keeps what's typed in the panel's boxes, while it shows the same item or contact.
function renderPanel() {
  const body = $('ops-panel-body');
  const key = `${panel.type}:${panel.id}`;
  const boxes = 'form[data-post] wa-textarea, form[data-edit-form] wa-textarea';
  const drafts = body.dataset.key === key
    ? new Map([...body.querySelectorAll(boxes)].map((t) => [t.closest('form').dataset.post || t.closest('form').dataset.editForm, t.value]))
    : new Map();
  body.dataset.key = key;
  if (panel.type === 'item') {
    const item = itemById(panel.id);
    if (!item) return closePanel();
    body.innerHTML = itemPanelHtml(item);
  } else {
    const contact = contactById(panel.id);
    if (!contact) return closePanel();
    body.innerHTML = contactPanelHtml(contact);
  }
  for (const t of body.querySelectorAll(boxes)) {
    const box = t.closest('form').dataset.post || t.closest('form').dataset.editForm;
    if (drafts.has(box)) t.value = drafts.get(box);
  }
}

const fact = (label, value, wide) =>
  `<div${wide ? ' class="ops-fact-wide"' : ''}><dt>${label}</dt><dd>${value || '<span class="wa-caption-m">None</span>'}</dd></div>`;

function panelHead(tag, title) {
  return `<div class="wa-split">
      <wa-tag size="s" variant="neutral" appearance="filled">${tag}</wa-tag>
      <wa-button appearance="plain" size="s" data-panel-close>Close</wa-button>
    </div>
    <h2 class="wa-heading-l">${escapeHtml(title)}</h2>`;
}

function itemPanelHtml(item) {
  const task = item.kind === 'task';
  const blocker = blockerOf(item, new Map(data.items.map((i) => [i.id, i])));
  const facts = task
    ? [
        fact('Owner', item.owner && escapeHtml(memberName(item.owner))),
        fact('Due', item.due && formatDay(item.due)),
        fact('Waits on', blocker && escapeHtml(blocker.item ? blocker.item.title : blocker.text)),
        fact('Vendor', item.contact && escapeHtml(contactById(item.contact)?.name || '')),
        fact('Status', STATUS[item.status])
      ]
    : [
        fact('Added by', escapeHtml(memberName(item.created_by))),
        fact('Status', STATUS[item.status])
      ];
  const notes = item.notes ? `<p class="ops-notes-text">${escapeHtml(item.notes)}</p>` : '';
  const source = safeUrl(item.source_link) ? `<a href="${safeUrl(item.source_link)}" target="_blank" rel="noopener">Open the Discord message</a>` : '';
  const buttons = task
    ? `<wa-button size="s" appearance="outlined" data-edit-item="${item.id}">Edit</wa-button>
       ${item.status === 'open' ? `<wa-button size="s" variant="brand" data-done="${item.id}">Mark done</wa-button>` : ''}`
    : `<wa-button size="s" variant="brand" data-promote="${item.id}">Make it a commitment</wa-button>
       <wa-button size="s" appearance="outlined" data-edit-item="${item.id}">Edit</wa-button>`;
  return `${panelHead(task ? 'Commitment' : TOPICS[item.topic] || 'Idea', item.title)}
    <dl class="ops-facts">${facts.join('')}</dl>
    ${notes}${source}
    <div class="wa-cluster wa-gap-xs">${buttons}</div>
    <wa-divider></wa-divider>
    ${logHtml('Comments and notes', commentsFor(item.id), 'No comments yet.', 'comment')}`;
}

function contactPanelHtml(c) {
  const link = (url) => safeUrl(url) ? `<a href="${safeUrl(url)}" target="_blank" rel="noopener">${escapeHtml(url)}</a>` : escapeHtml(url || '');
  const text = (s) => s && `<span class="ops-notes-text">${escapeHtml(s)}</span>`;
  const money = (n) => (n === null || n === undefined ? '' : `$${Number(n).toFixed(2)}`);
  const shared = [
    fact('Contact person', escapeHtml(c.contact_person || '')),
    fact('Email', c.email && `<a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>`),
    fact('Phone', escapeHtml(c.phone || '')),
    fact('Website', link(c.website))
  ];
  const own = c.kind === 'vendor'
    ? [fact('MOQ', escapeHtml(c.moq || '')), fact('Lead time', escapeHtml(c.lead_time || '')),
       fact('Quote', text(c.quote), true), fact('Payment terms', text(c.payment_terms), true)]
    : [fact('Handle', escapeHtml(c.handle || '')), fact('Platform', escapeHtml(c.platform || '')),
       fact('Affiliate', escapeHtml(c.affiliate || '')), fact('Kit sent', c.kit_sent && formatDay(c.kit_sent)),
       fact('Payout owed', money(c.payout_owed)), fact('Payout paid', money(c.payout_paid)),
       fact('Content links', text(c.content_links), true)];
  return `${panelHead(c.kind === 'vendor' ? 'Vendor' : 'Creator', c.name)}
    <dl class="ops-facts">${[...shared, ...own, fact('Product links', text(c.product_links), true)].join('')}</dl>
    <div class="wa-cluster wa-gap-xs"><wa-button size="s" appearance="outlined" data-edit-contact="${c.id}">Edit</wa-button></div>
    <wa-divider></wa-divider>
    ${logHtml('Notes', data.notes.filter((n) => n.contact === c.id), 'No notes yet.', 'note')}`;
}

// The comments log under an item, or the notes log under a contact.
function logHtml(heading, entries, empty, kind) {
  const rows = entries.map((e) => {
    const when = formatDay(new Date(e.created_at));
    if (e.type === 'event') {
      return `<p class="ops-event">${escapeHtml(memberName(e.author))}, ${when}: ${escapeHtml(e.body)}</p>`;
    }
    const mine = e.author === me.id;
    if (kind === 'comment' && e.id === editingComment) {
      return `<form class="wa-stack wa-gap-xs" data-edit-form="${e.id}">
        <wa-textarea name="body" label="Edit your comment" rows="2" maxlength="4000" value="${escapeHtml(e.body)}"></wa-textarea>
        <div class="wa-cluster wa-gap-xs" style="justify-content: end;">
          <wa-button size="s" appearance="plain" data-cancel-edit>Cancel</wa-button>
          <wa-button size="s" variant="brand" type="submit">Save</wa-button>
        </div>
      </form>`;
    }
    return `<div class="ops-comment wa-flank wa-gap-s wa-align-items-start">
      ${avatar(e.author) || '<span></span>'}
      <div class="wa-stack wa-gap-2xs">
        <div class="wa-cluster wa-gap-xs">
          <strong>${escapeHtml(memberName(e.author))}</strong>
          <span class="wa-caption-s">${when}</span>
          ${e.source === 'discord' ? '<wa-tag size="s" variant="brand" appearance="outlined">From Discord</wa-tag>' : ''}
          ${mine && kind === 'comment' ? `<wa-button size="s" appearance="plain" data-edit-comment="${e.id}">Edit</wa-button>` : ''}
          ${mine ? `<wa-button size="s" appearance="plain" data-delete-${kind}="${e.id}">Delete</wa-button>` : ''}
        </div>
        <div class="ops-comment-body">${escapeHtml(e.body)}</div>
        ${safeUrl(e.link) ? `<a href="${safeUrl(e.link)}" target="_blank" rel="noopener" class="wa-caption-s">Open the message</a>` : ''}
      </div>
    </div>`;
  }).join('');
  return `<section class="wa-stack wa-gap-s">
      <h3 class="wa-heading-s">${heading}</h3>
      ${rows || `<p class="wa-caption-m">${empty}</p>`}
      <form class="wa-stack wa-gap-xs" data-post="${kind}">
        <wa-textarea name="body" label="Add a ${kind}" rows="2" maxlength="4000"></wa-textarea>
        <wa-button size="s" variant="brand" type="submit" style="align-self: end;">Post</wa-button>
      </form>
    </section>`;
}

// ---------- writes ----------

const db = () => getSupabase();

async function post(kind, body) {
  const row = kind === 'comment' ? { item: panel.id, body } : { contact: panel.id, body };
  const { error } = await db().from(kind === 'comment' ? 'ops_comments' : 'contact_notes').insert({ ...row, author: me.id });
  if (error) throw error;
}

async function saveCommentEdit(event, formEl) {
  event.preventDefault();
  const body = (formEl.querySelector('wa-textarea').value || '').trim();
  if (!body) return;
  const id = formEl.dataset.editForm;
  const { error } = await db().rpc('edit_own_ops_comment', { p_id: id, p_body: body });
  if (error) {
    console.error('Comment edit failed:', error);
    return showError("That didn't save. Your text is still in the box.");
  }
  // Only if it's still the open edit: another one may have started meanwhile.
  if (editingComment === id) editingComment = null;
  await refresh();
}

async function removeEntry(table, id) {
  const { error } = await db().from(table).delete().eq('id', id);
  if (error) return showError("That didn't delete. Try again.");
  await refresh();
}

// Throws { code: 'gone' } when no row matched: someone deleted the item meanwhile.
async function updateItem(id, patch) {
  const { data: rows, error } = await db().from('ops_items').update(patch).eq('id', id).select('id');
  if (error) throw error;
  if (!rows?.length) throw { code: 'gone' };
}

// A toast with Undo. Built by hand so the message stays text, never HTML.
function undoToast(message, undo) {
  const toastItem = document.createElement('wa-toast-item');
  toastItem.variant = 'success';
  toastItem.duration = 8000;
  const text = document.createElement('span');
  text.textContent = message;
  const btn = document.createElement('wa-button');
  btn.size = 's';
  btn.appearance = 'plain';
  btn.textContent = 'Undo';
  btn.style.marginInlineStart = 'var(--wa-space-xs)';
  btn.addEventListener('click', async () => {
    toastItem.hide?.();
    try {
      await undo();
      await refresh();
    } catch (err) {
      console.error('Undo failed:', err);
      showError("That didn't undo. Try again.");
    }
  });
  toastItem.append(text, btn);
  $('toast-container').prepend(toastItem);
}

async function markDone(id) {
  const item = itemById(id);
  try {
    await updateItem(id, { status: 'done' });
  } catch (err) {
    console.error('Mark done failed:', err);
    return showError("That didn't save. Try again.");
  }
  await refresh();
  undoToast(`Marked done: ${item.title}`, () => updateItem(id, { status: item.status }));
}

// ---------- item form ----------

function fillSelect(select, options, value) {
  select.innerHTML = options.map(([v, label]) => `<wa-option value="${v}">${escapeHtml(label)}</wa-option>`).join('');
  select.value = value || '';
}

function openItemForm(mode, item = null, kind = 'task') {
  form = { mode, item };
  const dialog = $('item-dialog');
  const promote = mode === 'promote';
  dialog.label = { add: 'Add', edit: item?.kind === 'idea' ? 'Edit idea' : 'Edit commitment', promote: 'Make it a commitment' }[mode];
  $('item-error').hidden = true;
  $('item-kind').hidden = mode !== 'add';
  $('item-kind').value = promote ? 'task' : item?.kind || kind;
  $('promote-note').hidden = !promote;
  $('item-title').value = item?.title || '';
  $('item-topic').value = item?.topic || 'other';
  fillSelect($('item-owner'), data.team.map((m) => [m.user_id, m.name]), item?.owner || (mode === 'edit' ? '' : me.id));
  $('item-due').value = item?.due || '';
  fillSelect($('item-vendor'), data.contacts.filter((c) => c.kind === 'vendor').map((c) => [c.id, c.name]), item?.contact);
  // The current blocker stays listed when it's done or dropped, or the select would read empty and the save would drop the link.
  const blocker = itemById(item?.waits_on_item);
  const options = waitOptions(data.items, item?.id);
  if (blocker && !options.includes(blocker)) options.unshift(blocker);
  fillSelect($('item-waits-item'), options.map((i) => [i.id, i.title]), item?.waits_on_item);
  $('item-waits-text').value = item?.waits_on || '';
  $('item-status').value = item?.status || 'open';
  $('item-notes').value = item?.notes || '';
  $('item-due-reason').value = '';
  syncItemForm();
  dialog.setAttribute('open', '');
}

// Shows the fields that apply to the kind and mode.
function syncItemForm() {
  const task = $('item-kind').value === 'task';
  const edit = form.mode === 'edit';
  for (const el of document.querySelectorAll('#item-form [data-task-only]')) el.hidden = !task;
  for (const el of document.querySelectorAll('#item-form [data-idea-only]')) el.hidden = task;
  for (const el of document.querySelectorAll('#item-form [data-edit-only]')) el.hidden = !edit;
  const moved = edit && task && form.item?.kind === 'task' && ($('item-due').value || null) !== (form.item.due || null);
  $('item-due-reason').hidden = !moved;
}

function readItemForm() {
  const task = $('item-kind').value === 'task';
  const title = $('item-title').value.trim();
  const owner = $('item-owner').value || null;
  const due = $('item-due').value || null;
  if (!title) return { error: 'Add a title.' };
  if (task && (!owner || !due)) return { error: 'A commitment needs an owner and a due date.' };
  const waitsItem = task ? $('item-waits-item').value || null : null;
  const waitsText = task ? $('item-waits-text').value.trim() || null : null;
  if (waitsItem && waitsText) return { error: 'Pick another commitment or something outside the team, not both.' };
  const row = {
    kind: task ? 'task' : 'idea',
    title,
    notes: $('item-notes').value.trim() || null,
    topic: $('item-topic').value || 'other'
  };
  if (task) Object.assign(row, { owner, due, contact: $('item-vendor').value || null, waits_on_item: waitsItem, waits_on: waitsText });
  // Read now, before any await. The ops_items trigger turns a due-date change into its event line.
  if (task && form.mode === 'edit') row.due_reason = $('item-due-reason').hidden ? null : $('item-due-reason').value.trim() || null;
  if (form.mode === 'edit') row.status = $('item-status').value;
  return { row };
}

async function saveItem(event) {
  event.preventDefault();
  const { row, error: invalid } = readItemForm();
  const callout = $('item-error');
  if (invalid) {
    $('item-error-text').textContent = invalid;
    callout.hidden = false;
    return;
  }
  const save = $('item-save');
  save.loading = true;
  callout.hidden = true;
  const { mode, item } = form;
  try {
    if (mode === 'add') {
      const { error } = await db().from('ops_items').insert({ ...row, created_by: me.id });
      if (error) throw error;
    } else {
      await updateItem(item.id, row);
    }
  } catch (err) {
    console.error('Ops save failed:', err);
    $('item-error-text').textContent = err?.code === '23514'
      ? 'That would make two commitments wait on each other. Your changes are still here.'
      : err?.code === 'gone'
        ? 'Someone deleted this item, so there is nothing to save it to. Your changes are still here to copy.'
        : "That didn't save. Your changes are still here, so try again.";
    callout.hidden = false;
    save.loading = false;
    return;
  }
  save.loading = false;
  $('item-dialog').removeAttribute('open');
  await refresh();
  if (mode === 'promote') {
    const back = { kind: 'idea', owner: item.owner, due: item.due, contact: item.contact, waits_on_item: item.waits_on_item, waits_on: item.waits_on };
    undoToast(`Now a commitment: ${row.title}`, () => updateItem(item.id, back));
  } else {
    showSuccess(mode === 'add' ? 'Added' : 'Saved');
  }
}

// ---------- contact form ----------

const CONTACT_FIELDS = {
  'contact-name': 'name', 'contact-person': 'contact_person', 'contact-email': 'email', 'contact-phone': 'phone',
  'contact-website': 'website', 'contact-product-links': 'product_links', 'contact-quote': 'quote',
  'contact-moq': 'moq', 'contact-lead-time': 'lead_time', 'contact-payment-terms': 'payment_terms',
  'contact-handle': 'handle', 'contact-platform': 'platform', 'contact-affiliate': 'affiliate',
  'contact-kit-sent': 'kit_sent', 'contact-content-links': 'content_links',
  'contact-payout-owed': 'payout_owed', 'contact-payout-paid': 'payout_paid'
};

function openContactForm(contact = null) {
  contactForm = { contact };
  const kind = contact?.kind || CONTACT_VIEW;
  $('contact-dialog').label = `${contact ? 'Edit' : 'Add'} ${kind}`;
  $('contact-error').hidden = true;
  for (const [id, col] of Object.entries(CONTACT_FIELDS)) $(id).value = contact?.[col] ?? '';
  for (const el of document.querySelectorAll('#contact-form [data-kind]')) el.hidden = el.dataset.kind !== kind;
  $('contact-dialog').setAttribute('open', '');
}

async function saveContact(event) {
  event.preventDefault();
  const kind = contactForm.contact?.kind || CONTACT_VIEW;
  const row = { kind };
  for (const [id, col] of Object.entries(CONTACT_FIELDS)) {
    const value = String($(id).value ?? '').trim();
    row[col] = value === '' ? null : value;
  }
  const callout = $('contact-error');
  if (!row.name) {
    $('contact-error-text').textContent = 'Add a name.';
    callout.hidden = false;
    return;
  }
  const save = $('contact-save');
  save.loading = true;
  const query = contactForm.contact
    ? db().from('contacts').update(row).eq('id', contactForm.contact.id)
    : db().from('contacts').insert({ ...row, created_by: me.id });
  const { error } = await query;
  save.loading = false;
  if (error) {
    console.error('Contact save failed:', error);
    $('contact-error-text').textContent = "That didn't save. Your changes are still here, so try again.";
    callout.hidden = false;
    return;
  }
  $('contact-dialog').removeAttribute('open');
  await refresh();
  showSuccess(contactForm.contact ? 'Saved' : 'Added');
}

// ---------- deep links ----------

function openFromHash() {
  const id = itemIdFromHash(location.hash);
  if (!location.hash.startsWith('#item-')) return;
  if (id && itemById(id)) return openPanel({ type: 'item', id });
  history.replaceState(null, '', location.pathname + location.search);
  showToast('That item is gone or was moved.');
}

// ---------- wiring ----------

function wire() {
  document.addEventListener('click', (event) => {
    const t = event.target.closest('[data-open-item], [data-open-contact], [data-promote], [data-edit-item], [data-edit-contact], [data-done], [data-panel-close], [data-add-task], [data-delete-comment], [data-delete-note], [data-edit-comment], [data-cancel-edit], [data-dialog="close"]');
    if (!t) return;
    const d = t.dataset;
    if (d.openItem) openPanel({ type: 'item', id: d.openItem });
    else if (d.openContact) openPanel({ type: 'contact', id: d.openContact });
    else if (d.promote) openItemForm('promote', itemById(d.promote));
    else if (d.editItem) openItemForm('edit', itemById(d.editItem));
    else if (d.editContact) openContactForm(contactById(d.editContact));
    else if (d.done) markDone(d.done);
    else if ('panelClose' in d) closePanel();
    else if ('addTask' in d) openItemForm('add', null, 'task');
    else if (d.deleteComment) removeEntry('ops_comments', d.deleteComment);
    else if (d.deleteNote) removeEntry('contact_notes', d.deleteNote);
    else if (d.editComment) { editingComment = d.editComment; renderPanel(); }
    else if ('cancelEdit' in d) { editingComment = null; renderPanel(); }
    else if (d.dialog === 'close') t.closest('wa-dialog')?.removeAttribute('open');
  });

  // Comment and note boxes in the panel.
  $('ops-panel-body').addEventListener('submit', async (event) => {
    const editEl = event.target.closest('form[data-edit-form]');
    if (editEl) return saveCommentEdit(event, editEl);
    const formEl = event.target.closest('form[data-post]');
    if (!formEl) return;
    event.preventDefault();
    const field = formEl.querySelector('wa-textarea');
    const body = (field.value || '').trim();
    if (!body) return;
    const btn = formEl.querySelector('wa-button');
    btn.loading = true;
    try {
      await post(formEl.dataset.post, body);
      field.value = '';
      await refresh();
    } catch (err) {
      console.error('Post failed:', err);
      showError("That didn't post. Your text is still in the box.");
    } finally {
      btn.loading = false;
    }
  });

  $('ops-panel').addEventListener('wa-after-hide', (event) => {
    if (event.target !== $('ops-panel')) return;
    panel = null;
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  });

  $('btn-add').addEventListener('click', () => openItemForm('add', null, 'task'));
  $('btn-add-idea').addEventListener('click', () => openItemForm('add', null, 'idea'));
  $('btn-add-contact').addEventListener('click', () => openContactForm());
  $('item-kind').addEventListener('change', syncItemForm);
  $('item-due').addEventListener('input', syncItemForm);
  $('item-due').addEventListener('change', syncItemForm);
  $('item-form').addEventListener('submit', saveItem);
  $('contact-form').addEventListener('submit', saveContact);
  $('owner-filter').addEventListener('change', renderOverview);
  for (const id of ['ops-search', 'contacts-search']) {
    $(id).addEventListener('input', render);
    $(id).addEventListener('wa-clear', render);
  }
  window.addEventListener('hashchange', openFromHash);
}
