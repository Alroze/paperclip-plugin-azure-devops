import test from 'node:test';
import assert from 'node:assert/strict';
import { currentStatusState } from '../src/ado/model.ts';

test('review status from an older iteration is never treated as current', () => {
  const rows = [{ id: 21, state: 'succeeded', context: { genre: 'paperclip', name: 'review' }, iterationId: 3 }];
  assert.equal(currentStatusState(rows, 'paperclip', 'review', 4), 'none');
});

test('unscoped legacy status is accepted only when no exact-iteration status exists', () => {
  const rows = [
    { id: 21, state: 'succeeded', context: { genre: 'paperclip', name: 'review' }, iterationId: 3 },
    { id: 22, state: 'pending', context: { genre: 'paperclip', name: 'review' } },
  ];
  assert.equal(currentStatusState(rows, 'paperclip', 'review', 4), 'pending');
});
