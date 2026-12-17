import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreQuery, classify, kappa, bootstrapDiff } from './metrics.mjs';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('a perfect ranking scores 1 and an empty one scores 0', () => {
  const best = scoreQuery(['a', 'b'], { a: 2, b: 1 });
  near(best.recall5, 1); near(best.mrr10, 1); near(best.ndcg10, 1);
  assert.deepEqual(scoreQuery([], { a: 2 }), { recall5: 0, mrr10: 0, ndcg10: 0, empty: 1 });
});

test('rank and grade both matter', () => {
  const r = scoreQuery(['x', 'a'], { a: 2 });
  near(r.mrr10, 0.5); near(r.ndcg10, 1 / Math.log2(3));
  assert.ok(scoreQuery(['b', 'a'], { a: 2, b: 1 }).ndcg10 < 1);
});

test('classification and kappa match hand-worked values', () => {
  const r = classify(['x', 'x', 'y', 'y'], ['x', 'y', 'y', 'y'], ['x', 'y']);
  near(r.accuracy, 0.75); near(r.perLabel.x.f1, 2 / 3); near(r.perLabel.y.f1, 0.8);
  near(kappa(['x', 'x', 'y', 'y'], ['x', 'y', 'y', 'y']), 0.5);
});

test('bootstrap is repeatable and brackets the difference', () => {
  const r = bootstrapDiff([0, 0, 1, 0], [1, 0, 1, 1]);
  assert.deepEqual(r, bootstrapDiff([0, 0, 1, 0], [1, 0, 1, 1]));
  near(r.diff, 0.5); assert.ok(r.low <= 0.5 && r.high >= 0.5);
});
