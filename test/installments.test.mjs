import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  RemainderRule,
  allocateByWeights,
  splitEqually,
  splitCommissionInstallments,
} from '../src/installments.mjs';
import { sumCents } from '../src/money.mjs';
import { RoundingMode } from '../src/rounding.mjs';

describe('deterministic installment splitting', () => {
  it('guarantees sum(parts) === totalCents across all remainder rules for indivisible totals', () => {
    // 100 cents split equally 3 ways -> 33, 33, 33 + 1 residual
    assert.deepEqual(
      splitEqually(100n, 3, { remainderRule: RemainderRule.FIRST }).parts,
      [34n, 33n, 33n]
    );
    assert.deepEqual(
      splitEqually(100n, 3, { remainderRule: RemainderRule.LAST }).parts,
      [33n, 33n, 34n]
    );
    assert.deepEqual(
      splitEqually(100n, 3, { remainderRule: RemainderRule.LARGEST_REMAINDER }).parts,
      [34n, 33n, 33n]
    );

    // Weighted split with distinct remainders: 100n across [1, 2, 3] (sum=6)
    // Exact: 16.666 (rem 4), 33.333 (rem 2), 50.000 (rem 0) -> residual 1 goes to index 0
    const weighted = allocateByWeights(100n, [1n, 2n, 3n], {
      remainderRule: RemainderRule.LARGEST_REMAINDER,
    });
    assert.deepEqual(weighted.parts, [17n, 33n, 50n]);
    assert.equal(sumCents(weighted.parts), 100n);

    // Tail-absorb with half-up on 100n across [1, 1, 2] -> 25n, 25n, 50n; across [1, 1, 1] -> 33n, 33n, 34n
    const tail = allocateByWeights(100n, [1n, 1n, 1n], {
      remainderRule: RemainderRule.TAIL_ABSORB,
      roundingMode: RoundingMode.HALF_UP,
    });
    assert.deepEqual(tail.parts, [33n, 33n, 34n]);
    assert.equal(sumCents(tail.parts), 100n);
  });

  it('handles 0n total and negative refund splits strictly conserving the total', () => {
    const zeroSplit = splitEqually(0n, 4);
    assert.deepEqual(zeroSplit.parts, [0n, 0n, 0n, 0n]);
    assert.equal(sumCents(zeroSplit.parts), 0n);

    // Negative -101n split across [1, 1, 1] -> -34n, -34n, -33n (sum = -101n)
    const negSplit = splitEqually(-101n, 3, {
      remainderRule: RemainderRule.FIRST,
    });
    assert.deepEqual(negSplit.parts, [-34n, -34n, -33n]);
    assert.equal(sumCents(negSplit.parts), -101n);
  });

  it('handles zero-weight tranches and >2^53 totals cleanly', () => {
    const withZero = allocateByWeights(101n, [0n, 1n, 1n], {
      remainderRule: RemainderRule.FIRST,
    });
    assert.deepEqual(withZero.parts, [0n, 51n, 50n]);
    assert.equal(sumCents(withZero.parts), 101n);

    const hugeTotal = 9_007_199_254_740_997n;
    const hugeSplit = allocateByWeights(hugeTotal, [30n, 30n, 40n]);
    assert.equal(sumCents(hugeSplit.parts), hugeTotal);
  });

  it('builds indexed installment schedules and validates weights', () => {
    const schedule = splitCommissionInstallments(1_000n, [25n, 25n, 50n]);
    assert.equal(schedule.length, 3);
    assert.deepEqual(
      schedule.map((s) => [s.installmentNumber, s.amountCents]),
      [
        [1, 250n],
        [2, 250n],
        [3, 500n],
      ]
    );

    assert.throws(() => allocateByWeights(100n, []), RangeError);
    assert.throws(() => allocateByWeights(100n, [0n, 0n]), RangeError);
    assert.throws(() => allocateByWeights(100n, [50n, -10n]), RangeError);
  });
});
