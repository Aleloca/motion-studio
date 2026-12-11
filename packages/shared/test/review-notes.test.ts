/**
 * Final review B-I1 and A-M2/B-I2 (server phase 5): the shared order of a round's notes (the client page and the Cliente tab
 * number them the same way) and the rule for which rounds take the team's replies.
 */
import { describe, expect, it } from 'vitest';
import { orderReviewNotes, reviewRoundTakesReplies } from '../src/index.ts';

const n = (id: string, file: string, t: number | null, at: number) => ({ id, file, t, at });

describe('orderReviewNotes', () => {
  it('orders by the round\'s file order, then whole-file notes first, then by time, then by creation', () => {
    const notes = [
      n('b-late', 'b', 3, 1), n('a-t5', 'a', 5, 2), n('a-whole2', 'a', null, 9), n('a-t1-second', 'a', 1, 8),
      n('a-whole1', 'a', null, 3), n('a-t1-first', 'a', 1, 4), n('b-whole', 'b', null, 5), n('x-unknown', 'x', 0, 0),
    ];
    const order = orderReviewNotes(notes, [{ key: 'a' }, { key: 'b' }]).map((x) => x.id);
    expect(order).toEqual(['a-whole1', 'a-whole2', 'a-t1-first', 'a-t1-second', 'a-t5', 'b-whole', 'b-late', 'x-unknown']);
    // The input is not changed.
    expect(notes[0]!.id).toBe('b-late');
  });

  it('without files: whole-file first, then time, then creation', () => {
    expect(orderReviewNotes([n('t2', 'a', 2, 1), n('w', 'a', null, 5), n('t0', 'a', 0, 9)]).map((x) => x.id)).toEqual(['w', 't0', 't2']);
  });
});

describe('reviewRoundTakesReplies', () => {
  it('a sent or imported round takes replies; an open one only when it is no longer the newest', () => {
    expect(reviewRoundTakesReplies({ id: 'r2', status: 'sent' }, 'r2')).toBe(true);
    expect(reviewRoundTakesReplies({ id: 'r1', status: 'imported' }, 'r2')).toBe(true);
    expect(reviewRoundTakesReplies({ id: 'r1', status: 'open' }, 'r2')).toBe(true);
    expect(reviewRoundTakesReplies({ id: 'r2', status: 'open' }, 'r2')).toBe(false);
  });
});
