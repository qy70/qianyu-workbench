/**
 * @module rounding
 * Deterministic integer-ratio and basis-points (bps) arithmetic with configurable rounding.
 * 1 bps = 1 / 10,000 (10,000 bps = 100%).
 *
 * Rounding semantics:
 * - 'half-up' (default): Symmetric round-half-away-from-zero (0.5 -> 1, -0.5 -> -1) so
 *   reversals and positive postings stay mathematically symmetric.
 * - 'floor': Round toward -Infinity (-0.25 -> -1, 0.75 -> 0).
 * - 'ceil': Round toward +Infinity (-0.75 -> 0, 0.25 -> 1).
 * - 'half-even' (aliases: 'bankers', 'banker', 'half_even'): Round ties to nearest even integer.
 */

import { assertCents, toCents } from './money.mjs';

export const BPS_DENOMINATOR = 10_000n;

export const RoundingMode = Object.freeze({
  HALF_UP: 'half-up',
  FLOOR: 'floor',
  CEIL: 'ceil',
  HALF_EVEN: 'half-even',
});

const MODE_ALIASES = new Map([
  ['half-up', RoundingMode.HALF_UP],
  ['half_up', RoundingMode.HALF_UP],
  ['floor', RoundingMode.FLOOR],
  ['ceil', RoundingMode.CEIL],
  ['half-even', RoundingMode.HALF_EVEN],
  ['half_even', RoundingMode.HALF_EVEN],
  ['bankers', RoundingMode.HALF_EVEN],
  ['banker', RoundingMode.HALF_EVEN],
  ["banker's", RoundingMode.HALF_EVEN],
]);

/**
 * Normalize and validate rounding mode names.
 * @param {string} [mode='half-up']
 * @returns {'half-up' | 'floor' | 'ceil' | 'half-even'}
 */
export function normalizeRoundingMode(mode = RoundingMode.HALF_UP) {
  if (mode === undefined || mode === null) {
    return RoundingMode.HALF_UP;
  }
  if (typeof mode !== 'string') {
    throw new TypeError(`Rounding mode must be a string; received ${typeof mode}`);
  }
  const normalized = MODE_ALIASES.get(mode.trim().toLowerCase());
  if (!normalized) {
    throw new RangeError(
      `Unsupported rounding mode ${JSON.stringify(mode)}. Expected one of: half-up, floor, ceil, half-even (bankers).`
    );
  }
  return normalized;
}

/**
 * Exact BigInt division with configurable rounding.
 * @param {bigint} numerator
 * @param {bigint} denominator
 * @param {string} [mode='half-up']
 * @returns {bigint}
 */
export function divRound(numerator, denominator, mode = RoundingMode.HALF_UP) {
  let num = assertCents(numerator, 'numerator');
  let den = assertCents(denominator, 'denominator');
  const rounding = normalizeRoundingMode(mode);

  if (den === 0n) {
    throw new RangeError('Division by zero in divRound');
  }

  if (den < 0n) {
    num = -num;
    den = -den;
  }

  const quotient = num / den; // truncates toward zero
  const remainder = num % den; // carries sign of num

  if (remainder === 0n) {
    return quotient;
  }

  const step = num >= 0n ? 1n : -1n;

  switch (rounding) {
    case RoundingMode.FLOOR:
      return num < 0n ? quotient - 1n : quotient;

    case RoundingMode.CEIL:
      return num > 0n ? quotient + 1n : quotient;

    case RoundingMode.HALF_UP: {
      const absRem = remainder < 0n ? -remainder : remainder;
      return absRem * 2n >= den ? quotient + step : quotient;
    }

    case RoundingMode.HALF_EVEN: {
      const absRem = remainder < 0n ? -remainder : remainder;
      const twiceRem = absRem * 2n;
      if (twiceRem > den) {
        return quotient + step;
      }
      if (twiceRem < den) {
        return quotient;
      }
      // Exact tie (0.5): round to nearest even integer
      return (quotient & 1n) !== 0n ? quotient + step : quotient;
    }
  }
}

/**
 * Compute round((amountCents * numerator) / denominator) using single-step BigInt multiplication
 * prior to division so intermediate fractional precision is never lost.
 * @param {bigint} amountCents
 * @param {bigint | number} numerator
 * @param {bigint | number} denominator
 * @param {string} [mode='half-up']
 * @returns {bigint}
 */
export function mulDivRound(amountCents, numerator, denominator, mode = RoundingMode.HALF_UP) {
  const amount = assertCents(amountCents, 'amountCents');
  const num = toCents(numerator, 'numerator');
  const den = toCents(denominator, 'denominator');
  return divRound(amount * num, den, mode);
}

/**
 * Apply basis points (bps) to an integer-cent amount using deterministic BigInt arithmetic.
 * @param {bigint} amountCents
 * @param {bigint | number} bps Basis points (>= 0n; e.g., 500n = 5.00%, 1250n = 12.50%)
 * @param {string} [mode='half-up']
 * @returns {bigint}
 */
export function applyBps(amountCents, bps, mode = RoundingMode.HALF_UP) {
  const amount = assertCents(amountCents, 'amountCents');
  const bpsBig = toCents(bps, 'bps');
  if (bpsBig < 0n) {
    throw new RangeError(`bps must be non-negative (>= 0n); received ${bpsBig}n`);
  }
  return divRound(amount * bpsBig, BPS_DENOMINATOR, mode);
}
