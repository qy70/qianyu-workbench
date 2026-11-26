/**
 * @module tiers
 * Cumulative-volume tiered commission engine supporting:
 * - 'marginal': progressive bracket slicing (like marginal income tax brackets)
 * - 'flat': whole-slab rate selected by post-order cumulative volume (incremental or retroactive)
 */

import {
  assertNonNegativeCents,
  maxCents,
  minCents,
  sumCents,
  toCents,
} from './money.mjs';
import { applyBps, normalizeRoundingMode, RoundingMode } from './rounding.mjs';

export const TierMode = Object.freeze({
  MARGINAL: 'marginal',
  FLAT: 'flat',
});

/**
 * Normalize and validate a tier mode string.
 * @param {string} [mode='marginal']
 * @returns {'marginal' | 'flat'}
 */
export function normalizeTierMode(mode = TierMode.MARGINAL) {
  if (mode === undefined || mode === null) {
    return TierMode.MARGINAL;
  }
  if (typeof mode !== 'string') {
    throw new TypeError(`Tier mode must be a string; received ${typeof mode}`);
  }
  const lower = mode.trim().toLowerCase();
  if (lower !== TierMode.MARGINAL && lower !== TierMode.FLAT) {
    throw new RangeError(
      `Unsupported tier mode ${JSON.stringify(mode)}. Expected 'marginal' or 'flat'.`
    );
  }
  return lower;
}

/**
 * Validate and freeze a tier schedule.
 * Tiers must be ordered by strictly ascending `upToCents`, with the final tier
 * setting `upToCents: null` (unbounded ceiling).
 *
 * @param {Array<{ name?: string, upToCents: bigint | number | null, bps: bigint | number }>} tiers
 * @returns {ReadonlyArray<{ name: string, upToCents: bigint | null, bps: bigint }>}
 */
export function validateTiers(tiers) {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new RangeError('tiers must be a non-empty array');
  }

  let prevUpTo = 0n;
  const normalized = tiers.map((tier, idx) => {
    if (!tier || typeof tier !== 'object') {
      throw new TypeError(`tiers[${idx}] must be an object`);
    }

    const bps = toCents(tier.bps, `tiers[${idx}].bps`);
    if (bps < 0n) {
      throw new RangeError(`tiers[${idx}].bps must be non-negative; received ${bps}n`);
    }

    const isLast = idx === tiers.length - 1;
    let upToCents;

    if (tier.upToCents === null || tier.upToCents === undefined) {
      if (!isLast) {
        throw new RangeError(
          `tiers[${idx}].upToCents can only be null on the final tier; found null at index ${idx}`
        );
      }
      upToCents = null;
    } else {
      if (isLast) {
        throw new RangeError(
          `Final tier (tiers[${idx}]) must have upToCents: null to serve as an unbounded cap`
        );
      }
      upToCents = toCents(tier.upToCents, `tiers[${idx}].upToCents`);
      if (upToCents <= prevUpTo) {
        throw new RangeError(
          `tiers[${idx}].upToCents (${upToCents}n) must be strictly greater than previous ceiling (${prevUpTo}n)`
        );
      }
      prevUpTo = upToCents;
    }

    const name =
      typeof tier.name === 'string' && tier.name.trim().length > 0
        ? tier.name.trim()
        : `Tier-${idx + 1}`;

    return Object.freeze({ name, upToCents, bps });
  });

  return Object.freeze(normalized);
}

/**
 * Find the tier index covering a given cumulative volume.
 * Boundaries are inclusive on the upper end: (prevUpTo, upToCents].
 *
 * @param {ReadonlyArray<{ name: string, upToCents: bigint | null, bps: bigint }>} validatedTiers
 * @param {bigint} cumulativeVolumeCents
 * @returns {number}
 */
export function findTierIndexForVolume(validatedTiers, cumulativeVolumeCents) {
  const volume = assertNonNegativeCents(cumulativeVolumeCents, 'cumulativeVolumeCents');
  for (let i = 0; i < validatedTiers.length; i++) {
    const cap = validatedTiers[i].upToCents;
    if (cap === null || volume <= cap) {
      return i;
    }
  }
  return validatedTiers.length - 1;
}

/**
 * Calculate tiered commission for an incremental order against prior cumulative volume.
 *
 * @param {object} params
 * @param {bigint} [params.previousVolumeCents=0n]
 * @param {bigint} params.orderAmountCents
 * @param {Array} params.tiers
 * @param {string} [params.mode='marginal']
 * @param {string} [params.roundingMode='half-up']
 * @param {boolean} [params.flatRetroactive=false] When mode='flat', apply reached tier bps across entire cumulative volume and subtract previousAccruedCents
 * @param {bigint} [params.previousAccruedCents=0n]
 */
export function calculateTieredCommission({
  previousVolumeCents = 0n,
  orderAmountCents,
  tiers,
  mode = TierMode.MARGINAL,
  roundingMode = RoundingMode.HALF_UP,
  flatRetroactive = false,
  previousAccruedCents = 0n,
}) {
  const prevVol = assertNonNegativeCents(previousVolumeCents, 'previousVolumeCents');
  const orderAmt = assertNonNegativeCents(orderAmountCents, 'orderAmountCents');
  const prevAccrued = assertNonNegativeCents(previousAccruedCents, 'previousAccruedCents');
  const validatedTiers = validateTiers(tiers);
  const tierMode = normalizeTierMode(mode);
  const rounding = normalizeRoundingMode(roundingMode);
  const newVolumeCents = prevVol + orderAmt;

  if (orderAmt === 0n) {
    return Object.freeze({
      mode: tierMode,
      roundingMode: rounding,
      previousVolumeCents: prevVol,
      orderAmountCents: 0n,
      newVolumeCents,
      commissionCents: 0n,
      breakdown: Object.freeze([]),
    });
  }

  if (tierMode === TierMode.MARGINAL) {
    const breakdown = [];
    let tierStart = 0n;

    for (let i = 0; i < validatedTiers.length; i++) {
      const tier = validatedTiers[i];
      const tierEnd = tier.upToCents ?? newVolumeCents;
      const sliceStart = maxCents(prevVol, tierStart);
      const sliceEnd = minCents(newVolumeCents, tierEnd);

      if (sliceEnd > sliceStart) {
        const sliceAmountCents = sliceEnd - sliceStart;
        const commissionCents = applyBps(sliceAmountCents, tier.bps, rounding);
        breakdown.push(
          Object.freeze({
            tierIndex: i,
            tierName: tier.name,
            bps: tier.bps,
            rangeStartCents: tierStart,
            rangeEndCents: tier.upToCents,
            sliceAmountCents,
            commissionCents,
          })
        );
      }

      if (tier.upToCents === null || newVolumeCents <= tier.upToCents) {
        break;
      }
      tierStart = tier.upToCents;
    }

    const commissionCents = sumCents(breakdown.map((item) => item.commissionCents));

    return Object.freeze({
      mode: tierMode,
      roundingMode: rounding,
      previousVolumeCents: prevVol,
      orderAmountCents: orderAmt,
      newVolumeCents,
      commissionCents,
      breakdown: Object.freeze(breakdown),
    });
  }

  // Flat mode: single tier bps determined by post-order cumulative volume
  const matchedIdx = findTierIndexForVolume(validatedTiers, newVolumeCents);
  const matchedTier = validatedTiers[matchedIdx];
  const rangeStartCents = matchedIdx === 0 ? 0n : validatedTiers[matchedIdx - 1].upToCents;

  let commissionCents;
  if (flatRetroactive) {
    const targetCumulativeCommission = applyBps(newVolumeCents, matchedTier.bps, rounding);
    commissionCents = targetCumulativeCommission - prevAccrued;
  } else {
    commissionCents = applyBps(orderAmt, matchedTier.bps, rounding);
  }

  const breakdown = Object.freeze([
    Object.freeze({
      tierIndex: matchedIdx,
      tierName: matchedTier.name,
      bps: matchedTier.bps,
      rangeStartCents,
      rangeEndCents: matchedTier.upToCents,
      sliceAmountCents: orderAmt,
      commissionCents,
      flatRetroactive: Boolean(flatRetroactive),
    }),
  ]);

  return Object.freeze({
    mode: tierMode,
    roundingMode: rounding,
    previousVolumeCents: prevVol,
    orderAmountCents: orderAmt,
    newVolumeCents,
    commissionCents,
    breakdown,
  });
}
