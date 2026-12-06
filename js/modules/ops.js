// Team ops page (#557): pure helpers for the board, tiles and forms.
// Dates: `due` is a 'YYYY-MM-DD' string; weeks run Monday to Sunday, local time.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const isoDay = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// 'Dec 4' from '2026-12-04' (or a Date).
export function formatDay(day) {
  if (!day) return '';
  if (day instanceof Date) return `${MONTHS[day.getMonth()]} ${day.getDate()}`;
  const [, m, d] = day.slice(0, 10).split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

// This week, Monday to Sunday: { start, end } as 'YYYY-MM-DD', startAt as a Date, and a label.
export function weekRange(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  return { start: isoDay(start), end: isoDay(end), startAt: start, label: `${formatDay(start)} to ${formatDay(end)}` };
}

const isOpen = (item) => item?.status === 'open';

// What an open task waits on: { item } for another open task, { text } for
// something outside the team, or null. A task stops waiting on another once
// that one is no longer open (done, or dropped).
export function blockerOf(item, byId) {
  if (item.waits_on_item) {
    const other = byId.get(item.waits_on_item);
    return isOpen(other) ? { item: other } : null;
  }
  return item.waits_on?.trim() ? { text: item.waits_on.trim() } : null;
}

const byDue = (a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.title.localeCompare(b.title);

export function matchesQuery(item, query) {
  const q = query?.trim().toLowerCase();
  if (!q) return true;
  return [item.title, item.notes, item.waits_on].some((s) => s?.toLowerCase().includes(q));
}

// The Commitments board: Up next (open, not waiting), Waiting on, Done this week.
export function boardColumns(items, { now = new Date(), owner = '', query = '' } = {}) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const weekStart = weekRange(now).startAt;
  const tasks = items.filter((i) => i.kind === 'task' && (!owner || i.owner === owner) && matchesQuery(i, query));
  const open = tasks.filter(isOpen).sort(byDue);
  return {
    upNext: open.filter((i) => !blockerOf(i, byId)),
    waiting: open.filter((i) => blockerOf(i, byId)),
    done: tasks
      .filter((i) => i.status === 'done' && i.done_at && new Date(i.done_at) >= weekStart)
      .sort((a, b) => b.done_at.localeCompare(a.done_at))
  };
}

// The four tiles over the board.
export function weekTiles(items, contacts, notes, now = new Date()) {
  const { start, end, startAt } = weekRange(now);
  const byId = new Map(items.map((i) => [i.id, i]));
  const vendors = new Set(contacts.filter((c) => c.kind === 'vendor').map((c) => c.id));
  const open = items.filter((i) => i.kind === 'task' && isOpen(i));
  return {
    due: open.filter((i) => i.due && i.due >= start && i.due <= end).length,
    waiting: open.filter((i) => blockerOf(i, byId)).length,
    ideas: items.filter((i) => i.kind === 'idea' && isOpen(i) && new Date(i.created_at) >= startAt).length,
    vendorNotes: notes.filter((n) => vendors.has(n.contact) && new Date(n.created_at) >= startAt).length
  };
}

// Open tasks an item may wait on: not itself, and none that already waits on
// it down the chain (the database refuses a cycle too).
export function waitOptions(items, selfId) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const waitsOnSelf = (item) => {
    const seen = new Set();
    for (let cur = item; cur?.waits_on_item && !seen.has(cur.id); cur = byId.get(cur.waits_on_item)) {
      seen.add(cur.id);
      if (cur.waits_on_item === selfId) return true;
    }
    return false;
  };
  return items
    .filter((i) => i.kind === 'task' && isOpen(i) && i.id !== selfId && !(selfId && waitsOnSelf(i)))
    .sort(byDue);
}

export function initials(name) {
  return (name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
}

// ops.html#item-<id> opens that item (#558's digest links).
export function itemIdFromHash(hash) {
  const m = /^#item-([0-9a-f-]{36})$/i.exec(hash || '');
  return m ? m[1] : null;
}

export const OPS_URL = 'https://prismmtg.com/ops.html';
// Text shown literally in Discord markdown: a title can't open a link, bold or a mention.
const md = (s) => String(s).replace(/[\\[\]*_~`|<>]/g, '\\$&');
const itemLink = (i) => `[${md(i.title)}](${OPS_URL}#item-${i.id})`;

// The Monday Discord digest (#558), one post in the team channel: each
// person's past due, due this week and waiting tasks, then the team's ideas
// and contact notes from the last 7 days. Messages of at most 2000 characters
// (Discord's limit); [] when there is nothing to say, so nothing is posted.
export function digestMessages({ members, items, contacts, notes }, now = new Date()) {
  const { start, end, label } = weekRange(now);
  const since = new Date(now.getTime() - 7 * 864e5);
  const byId = new Map(items.map((i) => [i.id, i]));
  const contactNames = new Map(contacts.map((c) => [c.id, c.name]));
  const memberNames = new Map(members.map((m) => [m.user_id, m.name]));
  const dueLine = (i) => `- ${itemLink(i)}, ${formatDay(i.due)}`;
  const waitLine = (i) => {
    const b = blockerOf(i, byId);
    if (b.text) return `- ${itemLink(i)} waits on ${md(b.text)}`;
    // Name the person holding it up, when it is someone else.
    const other = b.item.owner !== i.owner && memberNames.get(b.item.owner);
    return `- ${itemLink(i)} waits on ${itemLink(b.item)}${other ? ` (${md(other)})` : ''}`;
  };
  const blocks = (title, parts) => {
    const lines = parts.flatMap(([sub, list]) => (list.length ? [`**${sub}**`, ...list] : []));
    return lines.length ? ['', `### ${md(title)}`, ...lines] : [];
  };
  const people = members.flatMap((m) => {
    const mine = items.filter((i) => i.kind === 'task' && isOpen(i) && i.owner === m.user_id).sort(byDue);
    return blocks(m.name, [
      ['Past due', mine.filter((i) => i.due && i.due < start).map(dueLine)],
      ['Due this week', mine.filter((i) => i.due >= start && i.due <= end).map(dueLine)],
      ['Waiting on', mine.filter((i) => blockerOf(i, byId)).map(waitLine)]
    ]);
  });
  const ideas = items.filter((i) => i.kind === 'idea' && isOpen(i) && new Date(i.created_at) >= since).map((i) => `- ${itemLink(i)}`);
  const recentNotes = notes.filter((n) => new Date(n.created_at) >= since)
    .map((n) => `- ${md(contactNames.get(n.contact) ?? 'A contact')}: ${md(n.body.split('\n')[0].slice(0, 100))}`);
  const team = [['New ideas', ideas], ['New contact notes', recentNotes]]
    .flatMap(([title, list]) => (list.length ? ['', `### ${title}`, ...list] : []));
  if (!people.length && !team.length) return [];

  const lines = [`PRISM ops week, ${label}`, ...people, ...team];
  const messages = [''];
  for (const line of lines) {
    const last = messages.length - 1;
    if (messages[last] && messages[last].length + 1 + line.length > 2000) messages.push(line);
    else messages[last] = messages[last] ? `${messages[last]}\n${line}` : line;
  }
  return messages;
}
