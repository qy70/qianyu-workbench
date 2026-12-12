/**
 * @module installments
 * Deterministic installment splitting for BigInt cent totals.
 * Every rule guarantees the strict conservation invariant:
 *   sum(parts) === totalCents
 */

import { assertCents, sumCents, toCents } from './money.mjs';
import { mulDivRound, normalizeRoundingMode } from './rounding.mjs';

export const RemainderRule = Object.freeze({
  LARGEST_REMAINDER: 'largest-remainder',
  FIRST: 'first',
  LAST: 'last',
  TAIL_ABSORB: 'tail-absorb',
});

const VALID_REMAINDER_RULES = new Set(Object.values(RemainderRule));

/**
 * Normalize and validate remainder distribution rule.
 * @param {string} [rule='largest-remainder']
 * @returns {'largest-remainder' | 'first' | 'last' | 'tail-absorb'}
 */
export function normalizeRemainderRule(rule = RemainderRule.LARGEST_REMAINDER) {
  if (rule === undefined || rule === null) {
    return RemainderRule.LARGEST_REMAINDER;
  }
  if (typeof rule !== 'string' || !VALID_REMAINDER_RULES.has(rule)) {
    throw new RangeError(
      `Unsupported remainderRule ${JSON.stringify(rule)}. Expected one of: ${Array.from(VALID_REMAINDER_RULES).join(', ')}`
    );
  }
  return rule;
}

/**
 * Allocate an integer-cent total proportionally across non-negative integer weights.
 * Guarantees sum(parts) === totalCents for positive, negative, zero, and >2^53 amounts.
 *
 * @param {bigint} totalCents
 * @param {Array<bigint | number>} weights Non-empty array of weights (>= 0, sum > 0)
 * @param {object} [options]
 * @param {string} [options.remainderRule='largest-remainder']
 * @param {string} [options.roundingMode='half-up'] Applied before the last positive weight in 'tail-absorb'
 * @returns {{
 *   totalCents: bigint,
 *   weights: bigint[],
 *   totalWeight: bigint,
 *   remainderRule: string,
 *   parts: bigint[],
 *   residualCents: bigint
 * }}
 */
export function allocateByWeights(totalCents, weights, options = {}) {
  const total = assertCents(totalCents, 'totalCents');
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new RangeError('weights must be a non-empty array');
  }

  const normalizedWeights = weights.map((w, idx) => {
    const bw = toCents(w, `weights[${idx}]`);
    if (bw < 0n) {
      throw new RangeError(`weights[${idx}] must be non-negative; received ${bw}n`);
    }
    return bw;
  });

  const totalWeight = normalizedWeights.reduce((acc, w) => acc + w, 0n);
  if (totalWeight <= 0n) {
    throw new RangeError('Sum of weights must be strictly positive (> 0n)');
  }

  const rule = normalizeRemainderRule(options.remainderRule);
  const roundingMode = normalizeRoundingMode(options.roundingMode);
  const count = normalizedWeights.length;

  let parts;
  let residualCents;

  if (rule === RemainderRule.TAIL_ABSORB) {
    // Never pay a zero-weight tranche or turn a small payout into a final refund.
    parts = new Array(count).fill(0n);
    let tail = count - 1;
    while (normalizedWeights[tail] === 0n) tail--;
    let remaining = total;
    for (let i = 0; i < tail; i++) {
      const share = mulDivRound(total, normalizedWeights[i], totalWeight, roundingMode);
      const exceedsRemaining = total >= 0n ? share > remaining : share < remaining;
      parts[i] = exceedsRemaining ? remaining : share;
      remaining -= parts[i];
    }
    parts[tail] = remaining;
    residualCents = remaining - mulDivRound(total, normalizedWeights[tail], totalWeight, roundingMode);
  } else {
    // Base integer-truncation toward zero guarantees 0 <= |residual| < count
    const baseParts = new Array(count);
    const absRemainders = new Array(count);
    let baseSum = 0n;

    for (let i = 0; i < count; i++) {
      const exactNum = total * normalizedWeights[i];
      const base = exactNum / totalWeight;
      const rem = exactNum % totalWeight;
      baseParts[i] = base;
      absRemainders[i] = rem < 0n ? -rem : rem;
      baseSum += base;
    }

    residualCents = total - baseSum;
    parts = [...baseParts];

    if (residualCents !== 0n) {
      const unit = residualCents > 0n ? 1n : -1n;
      const steps = Number(residualCents > 0n ? residualCents : -residualCents);

      if (rule === RemainderRule.LARGEST_REMAINDER) {
        const rankedIndices = normalizedWeights
          .map((_, idx) => idx)
          .sort((a, b) => {
            if (absRemainders[b] > absRemainders[a]) return 1;
            if (absRemainders[b] < absRemainders[a]) return -1;
            return a - b; // deterministic index tie-breaker
          });

        for (let k = 0; k < steps; k++) {
          const targetIdx = rankedIndices[k % count];
          parts[targetIdx] += unit;
        }
      } else if (rule === RemainderRule.FIRST) {
        // Skip zero-weight slots if any non-zero slot exists, to avoid giving 1 cent to a 0-weight tranche
        const eligible = normalizedWeights
          .map((w, idx) => ({ w, idx }))
          .filter((item) => item.w > 0n)
          .map((item) => item.idx);
        for (let k = 0; k < steps; k++) {
          const targetIdx = eligible[k % eligible.length];
          parts[targetIdx] += unit;
        }
      } else if (rule === RemainderRule.LAST) {
        const eligible = normalizedWeights
          .map((w, idx) => ({ w, idx }))
          .filter((item) => item.w > 0n)
          .map((item) => item.idx)
          .reverse();
        for (let k = 0; k < steps; k++) {
          const targetIdx = eligible[k % eligible.length];
          parts[targetIdx] += unit;
        }
      }
    }
  }

  // Strict conservation invariant check
  if (sumCents(parts) !== total) {
    throw new Error('Internal conservation invariant violated: installment parts do not sum to total');
  }

  return Object.freeze({
    totalCents: total,
    weights: Object.freeze(normalizedWeights),
    totalWeight,
    remainderRule: rule,
    parts: Object.freeze(parts),
    residualCents,
  });
}

/**
 * Split an integer-cent total evenly into `count` installments.
 * @param {bigint} totalCents
 * @param {number} count
 * @param {object} [options]
 * @returns {ReturnType<typeof allocateByWeights>}
 */
export function splitEqually(totalCents, count, options = {}) {
  if (!Number.isInteger(count) || count <= 0) {
    throw new RangeError(`count must be a positive integer; received ${count}`);
  }
  const weights = new Array(count).fill(1n);
  return allocateByWeights(totalCents, weights, options);
}

/**
 * Split a commission amount into indexed installment schedule records.
 * @param {bigint} commissionCents
 * @param {Array<bigint | number>} scheduleWeights
 * @param {object} [options]
 * @returns {ReadonlyArray<{ installmentNumber: number, weight: bigint, amountCents: bigint }>}
 */
export function splitCommissionInstallments(commissionCents, scheduleWeights, options = {}) {
  const allocation = allocateByWeights(commissionCents, scheduleWeights, options);
  return Object.freeze(
    allocation.parts.map((amountCents, idx) =>
      Object.freeze({
        installmentNumber: idx + 1,
        weight: allocation.weights[idx],
        amountCents,
      })
    )
  );
}
