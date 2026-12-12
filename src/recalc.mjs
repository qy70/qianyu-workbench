/**
 * @module recalc
 * Deterministic monthly commission settlement and cross-month recalculation engine.
 * Replays modified/refunded orders from the earliest affected period onward, carrying forward
 * updated cumulative volumes and producing net delta adjustment entries.
 */

import { hashEntryPayload } from './ledger.mjs';
import { assertNonNegativeCents } from './money.mjs';
import { calculateTieredCommission } from './tiers.mjs';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const CumulativeScope = Object.freeze({
  CONTINUOUS: 'continuous',
  MONTHLY: 'monthly',
});

export function validatePeriod(period) {
  if (typeof period !== 'string' || !PERIOD_RE.test(period.trim())) {
    throw new RangeError(`Period must follow YYYY-MM format; received ${JSON.stringify(period)}`);
  }
  return period.trim();
}

export function extractPeriod(orderDate) {
  if (typeof orderDate !== 'string' || orderDate.trim().length < 7) {
    throw new RangeError(`Cannot extract YYYY-MM period from orderDate: ${JSON.stringify(orderDate)}`);
  }
  return validatePeriod(orderDate.trim().slice(0, 7));
}

function normalizeScope(scope = CumulativeScope.CONTINUOUS) {
  if (scope !== CumulativeScope.CONTINUOUS && scope !== CumulativeScope.MONTHLY) {
    throw new RangeError(
      `Unsupported cumulativeScope ${JSON.stringify(scope)}. Expected 'continuous' or 'monthly'.`
    );
  }
  return scope;
}

function resolveNetOrderAmountCents(order) {
  if (order.grossAmountCents !== undefined) {
    const gross = assertNonNegativeCents(order.grossAmountCents, `order(${order.orderId}).grossAmountCents`);
    const refunded =
      order.refundedAmountCents !== undefined
        ? assertNonNegativeCents(order.refundedAmountCents, `order(${order.orderId}).refundedAmountCents`)
        : 0n;
    const net = gross > refunded ? gross - refunded : 0n;
    return {
      amountCents: net,
      grossAmountCents: gross,
      refundedAmountCents: refunded,
      overRefundedCents: refunded > gross ? refunded - gross : 0n,
    };
  }
  const amount = assertNonNegativeCents(order.amountCents, `order(${order.orderId}).amountCents`);
  return {
    amountCents: amount,
    grossAmountCents: amount,
    refundedAmountCents: 0n,
    overRefundedCents: 0n,
  };
}

function normalizeAndSortOrders(orders, accountId) {
  if (!Array.isArray(orders)) {
    throw new TypeError('orders must be an array');
  }
  if (accountId !== accountId.trim()) throw new RangeError('Remove whitespace around accountId');
  const seen = new Set();
  const filtered = orders
    .filter((o) => o && o.accountId === accountId)
    .map((o) => {
      if (typeof o.orderId !== 'string' || o.orderId.trim().length === 0) {
        throw new RangeError('Each order must have a non-empty orderId');
      }
      const orderId = o.orderId.trim();
      if (seen.has(orderId)) throw new RangeError(`Duplicate orderId for account: ${orderId}`);
      seen.add(orderId);
      const period = o.period ? validatePeriod(o.period) : extractPeriod(o.orderDate);
      const amounts = resolveNetOrderAmountCents(o);
      return {
        orderId,
        accountId: o.accountId,
        orderDate: o.orderDate,
        period,
        sequence: Number.isInteger(o.sequence) ? o.sequence : 0,
        ...amounts,
      };
    });

  filtered.sort((a, b) => {
    if (a.period !== b.period) return a.period < b.period ? -1 : 1;
    if (a.orderDate !== b.orderDate) return a.orderDate < b.orderDate ? -1 : 1;
    if (a.sequence !== b.sequence) return a.sequence - b.sequence;
    if (a.orderId !== b.orderId) return a.orderId < b.orderId ? -1 : 1;
    return 0;
  });

  return filtered;
}

function evaluateSinglePeriod({
  period,
  periodOrders,
  startingVolumeCents,
  startingAccruedCents = 0n,
  policyRegistry,
}) {
  let runningVolume = startingVolumeCents;
  let runningAccrued = startingAccruedCents;
  let periodVolumeCents = 0n;
  let periodCommissionCents = 0n;
  const orderResults = [];

  for (const order of periodOrders) {
    const policy = policyRegistry.resolve(order.orderDate);
    const calc = calculateTieredCommission({
      previousVolumeCents: runningVolume,
      orderAmountCents: order.amountCents,
      tiers: policy.tiers,
      mode: policy.mode,
      roundingMode: policy.roundingMode,
      flatRetroactive: policy.flatRetroactive,
      previousAccruedCents: runningAccrued,
    });

    runningVolume = calc.newVolumeCents;
    runningAccrued += calc.commissionCents;
    periodVolumeCents += order.amountCents;
    periodCommissionCents += calc.commissionCents;

    orderResults.push(
      Object.freeze({
        orderId: order.orderId,
        orderDate: order.orderDate,
        period,
        amountCents: order.amountCents,
        overRefundedCents: order.overRefundedCents,
        policyVersion: policy.version,
        mode: policy.mode,
        roundingMode: policy.roundingMode,
        previousVolumeCents: calc.previousVolumeCents,
        newVolumeCents: calc.newVolumeCents,
        commissionCents: calc.commissionCents,
        breakdown: calc.breakdown,
      })
    );
  }

  return Object.freeze({
    period,
    startingVolumeCents,
    periodVolumeCents,
    endingVolumeCents: runningVolume,
    commissionCents: periodCommissionCents,
    endingAccruedCents: runningAccrued,
    orderCount: orderResults.length,
    orders: Object.freeze(orderResults),
  });
}

/**
 * Compute deterministic monthly commission settlements for a given account.
 *
 * @param {object} params
 * @param {string} params.accountId
 * @param {Array<object>} params.orders
 * @param {import('./policy.mjs').PolicyRegistry} params.policyRegistry
 * @param {'continuous' | 'monthly'} [params.cumulativeScope='continuous']
 */
export function settleMonthlyPeriods({
  accountId,
  orders,
  policyRegistry,
  cumulativeScope = CumulativeScope.CONTINUOUS,
}) {
  if (typeof accountId !== 'string' || accountId.trim().length === 0) {
    throw new RangeError('accountId must be a non-empty string');
  }
  const scope = normalizeScope(cumulativeScope);
  const sorted = normalizeAndSortOrders(orders, accountId);

  const byPeriod = new Map();
  for (const order of sorted) {
    if (!byPeriod.has(order.period)) {
      byPeriod.set(order.period, []);
    }
    byPeriod.get(order.period).push(order);
  }

  const periods = [];
  let runningVolume = 0n;
  let runningAccrued = 0n;
  let totalVolumeCents = 0n;
  let totalCommissionCents = 0n;

  for (const [period, periodOrders] of byPeriod.entries()) {
    const startVol = scope === CumulativeScope.CONTINUOUS ? runningVolume : 0n;
    const startAccrued = scope === CumulativeScope.CONTINUOUS ? runningAccrued : 0n;

    const evaluated = evaluateSinglePeriod({
      period,
      periodOrders,
      startingVolumeCents: startVol,
      startingAccruedCents: startAccrued,
      policyRegistry,
    });

    periods.push(evaluated);
    runningVolume = evaluated.endingVolumeCents;
    runningAccrued = evaluated.endingAccruedCents;
    totalVolumeCents += evaluated.periodVolumeCents;
    totalCommissionCents += evaluated.commissionCents;
  }

  return Object.freeze({
    accountId,
    cumulativeScope: scope,
    periods: Object.freeze(periods),
    totalVolumeCents,
    totalCommissionCents,
  });
}

/**
 * Recalculate monthly settlements starting from `startPeriod` after order modifications
 * or refunds, propagating updated cumulative volumes into subsequent months and generating
 * per-period delta entries (optionally posting them directly into a CommissionLedger).
 *
 * @param {object} params
 * @param {string} params.accountId
 * @param {string} params.startPeriod YYYY-MM of earliest modified/refunded order
 * @param {Array<object>} params.updatedOrders
 * @param {object | Array<object>} params.previousSettlement Result of settleMonthlyPeriods() or array of period snapshots
 * @param {import('./policy.mjs').PolicyRegistry} params.policyRegistry
 * @param {'continuous' | 'monthly'} [params.cumulativeScope='continuous']
 * @param {import('./ledger.mjs').CommissionLedger | null} [params.ledger=null]
 * @param {string | null} [params.effectiveDate=null]
 * @param {string | null} [params.eventId=null] Stable upstream event ID scoped to this account.
 *   Without one, identical snapshot transitions share a derived replay key.
 */
export function recalculateFromMonth({
  accountId,
  startPeriod,
  updatedOrders,
  previousSettlement,
  policyRegistry,
  cumulativeScope = CumulativeScope.CONTINUOUS,
  ledger = null,
  effectiveDate = null,
  eventId = null,
}) {
  if (typeof accountId !== 'string' || accountId.trim().length === 0) {
    throw new RangeError('accountId must be a non-empty string');
  }
  const targetStartPeriod = validatePeriod(startPeriod);
  const scope = normalizeScope(cumulativeScope);

  if (previousSettlement?.accountId != null && previousSettlement.accountId !== accountId) {
    throw new RangeError('Previous settlement belongs to another account');
  }
  if (previousSettlement?.cumulativeScope != null && previousSettlement.cumulativeScope !== scope) {
    throw new RangeError('Previous settlement has a different cumulative scope');
  }
  if (eventId !== null && (typeof eventId !== 'string' || !eventId.trim())) {
    throw new RangeError('eventId must be a non-empty string');
  }

  const prevPeriodsList = Array.isArray(previousSettlement)
    ? previousSettlement
    : previousSettlement?.fullPeriods ?? previousSettlement?.periods;
  if (!Array.isArray(prevPeriodsList)) throw new TypeError('Previous settlement periods required');
  const prevMap = new Map();
  for (const p of prevPeriodsList) {
    const period = validatePeriod(p.period);
    if (prevMap.has(period)) throw new RangeError(`Duplicate previous period: ${period}`);
    prevMap.set(period, p);
  }

  const sortedUpdated = normalizeAndSortOrders(updatedOrders, accountId);
  const retainedIds = new Set();
  for (const [period, snapshot] of prevMap) {
    if (period >= targetStartPeriod) continue;
    for (const row of snapshot.orders ?? []) retainedIds.add(row.orderId);
  }
  const ordersByPeriod = new Map();
  for (const o of sortedUpdated) {
    if (o.period >= targetStartPeriod && retainedIds.has(o.orderId)) {
      throw new RangeError(`Duplicate orderId in retained periods: ${o.orderId}`);
    }
    if (!ordersByPeriod.has(o.period)) {
      ordersByPeriod.set(o.period, []);
    }
    ordersByPeriod.get(o.period).push(o);
  }

  // Establish locked baseline volume & accrued right before `targetStartPeriod`
  let baseVolumeCents = 0n;
  let baseAccruedCents = 0n;
  if (scope === CumulativeScope.CONTINUOUS) {
    const priorPrevPeriods = Array.from(prevMap.keys())
      .filter((p) => p < targetStartPeriod)
      .sort();

    if (priorPrevPeriods.length > 0) {
      const latestPrior = prevMap.get(priorPrevPeriods[priorPrevPeriods.length - 1]);
      baseVolumeCents = latestPrior.endingVolumeCents;
      baseAccruedCents = latestPrior.endingAccruedCents ?? 0n;
    } else {
      // Fallback: derive from updatedOrders strictly earlier than targetStartPeriod
      const priorPeriodsFromOrders = Array.from(ordersByPeriod.keys())
        .filter((p) => p < targetStartPeriod)
        .sort();
      for (const p of priorPeriodsFromOrders) {
        const res = evaluateSinglePeriod({
          period: p,
          periodOrders: ordersByPeriod.get(p),
          startingVolumeCents: baseVolumeCents,
          startingAccruedCents: baseAccruedCents,
          policyRegistry,
        });
        baseVolumeCents = res.endingVolumeCents;
        baseAccruedCents = res.endingAccruedCents;
      }
    }
  }

  // Gather all affected periods >= targetStartPeriod from either old or updated records
  const affectedPeriodSet = new Set();
  for (const p of prevMap.keys()) {
    if (p >= targetStartPeriod) affectedPeriodSet.add(p);
  }
  for (const p of ordersByPeriod.keys()) {
    if (p >= targetStartPeriod) affectedPeriodSet.add(p);
  }
  const affectedPeriods = Array.from(affectedPeriodSet).sort();

  let runningVolume = baseVolumeCents;
  let runningAccrued = baseAccruedCents;
  const recalculatedPeriods = [];
  const deltas = [];
  let totalDeltaCents = 0n;

  for (const period of affectedPeriods) {
    const startVol = scope === CumulativeScope.CONTINUOUS ? runningVolume : 0n;
    const startAccrued = scope === CumulativeScope.CONTINUOUS ? runningAccrued : 0n;
    const periodOrders = ordersByPeriod.get(period) ?? [];

    const evaluated = evaluateSinglePeriod({
      period,
      periodOrders,
      startingVolumeCents: startVol,
      startingAccruedCents: startAccrued,
      policyRegistry,
    });

    recalculatedPeriods.push(evaluated);
    runningVolume = evaluated.endingVolumeCents;
    runningAccrued = evaluated.endingAccruedCents;

    const prevSnapshot = prevMap.get(period);
    const previousCommissionCents = prevSnapshot ? prevSnapshot.commissionCents : 0n;
    const previousVolumeCents = prevSnapshot ? prevSnapshot.periodVolumeCents : 0n;
    const deltaCents = evaluated.commissionCents - previousCommissionCents;

    totalDeltaCents += deltaCents;

    const deltaRecord = Object.freeze({
      period,
      previousVolumeCents,
      newVolumeCents: evaluated.periodVolumeCents,
      previousCommissionCents,
      newCommissionCents: evaluated.commissionCents,
      deltaCents,
    });
    deltas.push(deltaRecord);
  }

  // Reassemble full updated settlement timeline (preserving unaffected prior periods)
  const fullPeriods = [];
  for (const p of Array.from(prevMap.keys()).filter((k) => k < targetStartPeriod).sort()) {
    fullPeriods.push(prevMap.get(p));
  }
  fullPeriods.push(...recalculatedPeriods);

  // Compute all periods before touching the ledger. A bad later policy must not
  // leave a partial adjustment in an earlier period.
  const previousPeriods = [...prevMap.keys()].sort().map((p) => prevMap.get(p));
  const snapshotHash = (periods) => hashEntryPayload({ accountId, scope, periods });
  const posting = ledger?.postRecalculation({
    accountId,
    startPeriod: targetStartPeriod,
    effectiveDate,
    eventId: eventId?.trim() ?? null,
    previousHash: snapshotHash(previousPeriods),
    nextHash: snapshotHash(fullPeriods),
    deltas,
  });

  return Object.freeze({
    accountId,
    startPeriod: targetStartPeriod,
    cumulativeScope: scope,
    baseVolumeCents,
    affectedPeriods: Object.freeze(affectedPeriods),
    deltas: Object.freeze(deltas),
    totalDeltaCents,
    recalculatedPeriods: Object.freeze(recalculatedPeriods),
    fullPeriods: Object.freeze(fullPeriods),
    replayed: posting?.replayed ?? false,
    postedDeltaCents: posting && !posting.replayed ? totalDeltaCents : 0n,
    ledgerEntriesCreated: posting?.entriesCreated ?? Object.freeze([]),
  });
}
