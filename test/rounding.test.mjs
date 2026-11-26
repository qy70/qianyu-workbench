import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  RoundingMode,
  normalizeRoundingMode,
  divRound,
  mulDivRound,
  applyBps,
} from '../src/rounding.mjs';

describe('rounding & basis-points arithmetic', () => {
  it('distinguishes half-up, floor, ceil, and half-even (bankers) on positive ties', () => {
    // 1 / 2 = 0.5
    assert.equal(divRound(1n, 2n, RoundingMode.HALF_UP), 1n);
    assert.equal(divRound(1n, 2n, RoundingMode.FLOOR), 0n);
    assert.equal(divRound(1n, 2n, RoundingMode.CEIL), 1n);
    assert.equal(divRound(1n, 2n, 'bankers'), 0n); // nearest even is 0

    // 3 / 2 = 1.5
    assert.equal(divRound(3n, 2n, RoundingMode.HALF_UP), 2n);
    assert.equal(divRound(3n, 2n, RoundingMode.FLOOR), 1n);
    assert.equal(divRound(3n, 2n, RoundingMode.CEIL), 2n);
    assert.equal(divRound(3n, 2n, RoundingMode.HALF_EVEN), 2n); // nearest even is 2

    // 5 / 2 = 2.5
    assert.equal(divRound(5n, 2n, RoundingMode.HALF_UP), 3n);
    assert.equal(divRound(5n, 2n, 'half-even'), 2n); // nearest even is 2
  });

  it('handles negative numbers symmetrically for half-up and properly for floor/ceil/half-even', () => {
    // -1 / 2 = -0.5: half-up is symmetric away from zero (-1n) so reversals cancel out cleanly
    assert.equal(divRound(-1n, 2n, RoundingMode.HALF_UP), -1n);
    assert.equal(divRound(-1n, 2n, RoundingMode.FLOOR), -1n);
    assert.equal(divRound(-1n, 2n, RoundingMode.CEIL), 0n);
    assert.equal(divRound(-1n, 2n, RoundingMode.HALF_EVEN), 0n);

    // -3 / 2 = -1.5
    assert.equal(divRound(-3n, 2n, RoundingMode.HALF_EVEN), -2n);
    // -5 / 2 = -2.5
    assert.equal(divRound(-5n, 2n, RoundingMode.HALF_EVEN), -2n);

    // -1 / 4 = -0.25
    assert.equal(divRound(-1n, 4n, RoundingMode.FLOOR), -1n);
    assert.equal(divRound(-1n, 4n, RoundingMode.CEIL), 0n);
    assert.equal(divRound(-1n, 4n, RoundingMode.HALF_UP), 0n);
  });

  it('computes applyBps accurately for 0n, >2^53 amounts, and rejects invalid arguments', () => {
    assert.equal(applyBps(0n, 1500n), 0n);
    assert.equal(applyBps(10_000n, 0n), 0n);

    // 9,007,199,254,740,993 cents * 125 bps (1.25%)
    // Exact numerator = 1125899906842624125n -> / 10000n = 112589990684262.4125 -> 112589990684262n
    const largeAmount = 9_007_199_254_740_993n;
    assert.equal(applyBps(largeAmount, 125n, RoundingMode.HALF_UP), 112_589_990_684_262n);
    assert.equal(applyBps(largeAmount, 125n, RoundingMode.CEIL), 112_589_990_684_263n);

    // Half-cent tie: 1n * 5000n / 10000n = 0.5 cents
    assert.equal(applyBps(1n, 5000n), 1n); // default half-up
    assert.equal(applyBps(1n, 5000n, RoundingMode.FLOOR), 0n);

    assert.throws(() => applyBps(100n, -1n), RangeError);
    assert.throws(() => divRound(100n, 0n), RangeError);
    assert.throws(() => normalizeRoundingMode('unknown-mode'), RangeError);
  });

  it('handles negative denominators and multi-step ratio rounding in mulDivRound', () => {
    assert.equal(mulDivRound(100n, 1n, -3n, RoundingMode.FLOOR), -34n);
    assert.equal(mulDivRound(100n, 1n, -3n, RoundingMode.CEIL), -33n);
    assert.equal(mulDivRound(333n, 2n, 3n, RoundingMode.HALF_UP), 222n);
  });
});
