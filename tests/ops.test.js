// Team ops board (#557): which column a task lands in is worked out when
// reading, never stored. Sample data is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardColumns, digestMessages } from '../js/modules/ops.js';

const NOW = new Date(2026, 11, 9, 12); // Wednesday, Dec 9 2026
const task = (id, extra = {}) => ({ id, kind: 'task', title: `Task ${id}`, status: 'open', ...extra });
const ids = (list) => list.map((i) => i.id);

test('a task leaves Waiting on when the task it waits on is marked done', () => {
  const items = [task('a', { waits_on_item: 'b' }), task('b')];
  assert.deepEqual(ids(boardColumns(items, { now: NOW }).waiting), ['a']);

  items[1] = task('b', { status: 'done', done_at: '2026-12-09T10:00:00Z' });
  const board = boardColumns(items, { now: NOW });
  assert.deepEqual(ids(board.waiting), []);
  assert.deepEqual(ids(board.upNext), ['a']);
  assert.deepEqual(ids(board.done), ['b']);
});

const ME = 'me';
const MONDAY = new Date(2026, 11, 7, 8); // Monday, Dec 7 2026, digest time
const link = (id) => `https://prismmtg.com/ops.html#item-${id}`;

test('the Monday digest lists my past due, due this week and waiting tasks, and the team\'s new ideas and notes', () => {
  const items = [
    task('late', { owner: ME, due: '2026-12-04', title: 'Send the [draft] *quote*' }),
    task('soon', { owner: ME, due: '2026-12-09', waits_on_item: 'other' }),
    task('other', { owner: 'you', due: '2026-12-08' }),
    task('ext', { owner: ME, due: '2026-12-20', waits_on: 'the printer' }),
    task('later', { owner: ME, due: '2026-12-14' }),
    task('blocked', { owner: 'you', due: '2026-12-10', waits_on_item: 'later' }),
    task('closed', { owner: ME, due: '2026-12-08', status: 'done', done_at: '2026-12-06T10:00:00Z' }),
    { id: 'idea1', kind: 'idea', title: 'Playmat bundle', status: 'open', created_at: '2026-12-03T10:00:00Z' },
    { id: 'idea0', kind: 'idea', title: 'Old idea', status: 'open', created_at: '2026-11-20T10:00:00Z' }
  ];
  const contacts = [{ id: 'c1', kind: 'vendor', name: 'Sample Print Co' }];
  const notes = [
    { contact: 'c1', body: 'Quote came back\nmore detail', created_at: '2026-12-02T10:00:00Z' },
    { contact: 'c1', body: 'Old note', created_at: '2026-11-01T10:00:00Z' }
  ];
  assert.deepEqual(digestMessages(ME, { items, contacts, notes }, MONDAY), [[
    'Your PRISM ops week, Dec 7 to Dec 13',
    '',
    '**Past due**',
    `- [Send the \\[draft\\] \\*quote\\*](${link('late')}), Dec 4`,
    '',
    '**Due this week**',
    `- [Task soon](${link('soon')}), Dec 9`,
    '',
    '**Waiting on**',
    `- [Task soon](${link('soon')}) waits on [Task other](${link('other')})`,
    `- [Task ext](${link('ext')}) waits on the printer`,
    `- [Task blocked](${link('blocked')}) waits on your [Task later](${link('later')})`,
    '',
    '**New ideas**',
    `- [Playmat bundle](${link('idea1')})`,
    '',
    '**New contact notes**',
    '- Sample Print Co: Quote came back'
  ].join('\n')]);
});

test('the digest sends nothing when there is nothing to say, and splits a long one under 2000 characters', () => {
  assert.deepEqual(digestMessages(ME, { items: [task('x', { owner: 'you', due: '2026-12-08' })], contacts: [], notes: [] }, MONDAY), []);

  const many = Array.from({ length: 40 }, (_, i) => task(`t${i}`, { owner: ME, due: '2026-12-01', title: 'x'.repeat(100) }));
  const messages = digestMessages(ME, { items: many, contacts: [], notes: [] }, MONDAY);
  assert.ok(messages.length > 1);
  assert.ok(messages.every((m) => m.length <= 2000));
  assert.equal(messages.join('\n').match(/^- /gm).length, 40);
});
