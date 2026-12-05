// Team ops board (#557): which column a task lands in is worked out when
// reading, never stored. Sample data is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardColumns } from '../js/modules/ops.js';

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
