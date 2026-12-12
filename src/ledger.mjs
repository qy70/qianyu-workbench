/**
 * @module ledger
 * Append-only, SHA-256 hash-chained commission ledger with tamper verification
 * and non-negative payout protection via clawback debt entries.
 */

import { createHash } from 'node:crypto';
import {
  assertCents,
  assertNonNegativeCents,
  assertPositiveCents,
  minCents,
} from './money.mjs';

export const GENESIS_HASH = '0'.repeat(64);

export const EntryType = Object.freeze({
  COMMISSION_EARNED: 'COMMISSION_EARNED',
  COMMISSION_PAYOUT: 'COMMISSION_PAYOUT',
  ADJUSTMENT_DELTA: 'ADJUSTMENT_DELTA',
  CLAWBACK_OFFSET: 'CLAWBACK_OFFSET',
  CLAWBACK_DEBT: 'CLAWBACK_DEBT',
  DEBT_OFFSET: 'DEBT_OFFSET',
  DEBT_REPAYMENT: 'DEBT_REPAYMENT',
  RECALCULATION: 'RECALCULATION',
});

const VALID_ENTRY_TYPES = new Set(Object.values(EntryType));

/**
 * Deterministic, collision-free canonical serialization supporting BigInt.
 * Keys are sorted lexicographically and types are explicitly tagged so
 * e.g. 100n and "100" never hash identically.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalSerialize(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';

  switch (typeof value) {
    case 'boolean':
      return value ? 'B:true' : 'B:false';
    case 'bigint':
      return `BI:${value.toString(10)}`;
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`Cannot canonically serialize non-finite number: ${value}`);
      }
      return `N:${Object.is(value, -0) ? '0' : String(value)}`;
    case 'string':
      return `S:${JSON.stringify(value)}`;
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalSerialize(item)).join(',')}]`;
      }
      const keys = Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort();
      const props = keys.map((k) => `${JSON.stringify(k)}:${canonicalSerialize(value[k])}`);
      return `{${props.join(',')}}`;
    }
    default:
      throw new TypeError(`Unsupported type in canonicalSerialize: ${typeof value}`);
  }
}

/**
 * Compute SHA-256 hex digest of an entry payload (excluding `hash`).
 * @param {object} payload
 * @returns {string}
 */
export function hashEntryPayload(payload) {
  const canonical = canonicalSerialize(payload);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function deepFreezeValue(val) {
  if (val === null || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return Object.freeze(val.map((item) => deepFreezeValue(item)));
  }
  const clone = {};
  for (const key of Object.keys(val)) {
    clone[key] = deepFreezeValue(val[key]);
  }
  return Object.freeze(clone);
}

function createEmptyBalance(accountId) {
  return {
    accountId,
    grossEarnedCents: 0n,
    netAdjustmentCents: 0n,
    payableCents: 0n,
    paidCents: 0n,
    clawbackDebtCents: 0n,
    totalClawbackOffsetCents: 0n,
    totalDebtRepaidCents: 0n,
  };
}

function applyEntryToBalances(balancesMap, entry) {
  let bal = balancesMap.get(entry.accountId);
  if (!bal) {
    bal = createEmptyBalance(entry.accountId);
    balancesMap.set(entry.accountId, bal);
  }

  const amt = assertCents(entry.amountCents, 'entry.amountCents');

  switch (entry.type) {
    case EntryType.RECALCULATION:
      if (amt !== 0n) return 'RECALCULATION receipts must have zero value';
      break;

    case EntryType.COMMISSION_EARNED:
      if (amt < 0n) {
        return `COMMISSION_EARNED cannot be negative (${amt}n)`;
      }
      bal.grossEarnedCents += amt;
      bal.payableCents += amt;
      break;

    case EntryType.COMMISSION_PAYOUT:
      if (amt <= 0n) {
        return `COMMISSION_PAYOUT must be positive (${amt}n)`;
      }
      if (amt > bal.payableCents) {
        return `COMMISSION_PAYOUT (${amt}n) exceeds payableCents (${bal.payableCents}n)`;
      }
      bal.payableCents -= amt;
      bal.paidCents += amt;
      break;

    case EntryType.ADJUSTMENT_DELTA:
      if (amt < 0n && -amt > bal.payableCents) {
        return `Negative ADJUSTMENT_DELTA (${amt}n) would drive payableCents (${bal.payableCents}n) below zero`;
      }
      bal.netAdjustmentCents += amt;
      bal.payableCents += amt;
      break;

    case EntryType.CLAWBACK_OFFSET:
      if (amt <= 0n) {
        return `CLAWBACK_OFFSET must be positive (${amt}n)`;
      }
      if (amt > bal.payableCents) {
        return `CLAWBACK_OFFSET (${amt}n) exceeds payableCents (${bal.payableCents}n)`;
      }
      bal.payableCents -= amt;
      bal.totalClawbackOffsetCents += amt;
      break;

    case EntryType.CLAWBACK_DEBT:
      if (amt <= 0n) {
        return `CLAWBACK_DEBT must be positive (${amt}n)`;
      }
      bal.clawbackDebtCents += amt;
      break;

    case EntryType.DEBT_OFFSET:
      if (amt <= 0n) {
        return `DEBT_OFFSET must be positive (${amt}n)`;
      }
      if (amt > bal.payableCents) {
        return `DEBT_OFFSET (${amt}n) exceeds payableCents (${bal.payableCents}n)`;
      }
      if (amt > bal.clawbackDebtCents) {
        return `DEBT_OFFSET (${amt}n) exceeds clawbackDebtCents (${bal.clawbackDebtCents}n)`;
      }
      bal.payableCents -= amt;
      bal.clawbackDebtCents -= amt;
      bal.totalDebtRepaidCents += amt;
      break;

    case EntryType.DEBT_REPAYMENT:
      if (amt <= 0n) {
        return `DEBT_REPAYMENT must be positive (${amt}n)`;
      }
      if (amt > bal.clawbackDebtCents) {
        return `DEBT_REPAYMENT (${amt}n) exceeds clawbackDebtCents (${bal.clawbackDebtCents}n)`;
      }
      bal.clawbackDebtCents -= amt;
      bal.totalDebtRepaidCents += amt;
      break;

    default:
      return `Unknown entry type: ${String(entry.type)}`;
  }

  if (bal.paidCents < 0n || bal.payableCents < 0n || bal.clawbackDebtCents < 0n) {
    return `Negative balance invariant violated for account ${entry.accountId}`;
  }

  return null;
}

/**
 * Verify an array of ledger entries for sequence integrity, prevHash linkage,
 * SHA-256 payload hashes, duplicate entryIds, and accounting non-negativity invariants.
 *
 * @param {ReadonlyArray<object>} entries
 * @returns {{
 *   valid: boolean,
 *   entryCount: number,
 *   headHash: string,
 *   brokenAtSeq?: number,
 *   reason?: string,
 *   expectedHash?: string,
 *   actualHash?: string
 * }}
 */
export function verifyLedger(entries) {
  if (!Array.isArray(entries)) {
    return {
      valid: false,
      entryCount: 0,
      headHash: GENESIS_HASH,
      brokenAtSeq: 0,
      reason: 'Entries must be an array',
    };
  }

  let expectedPrevHash = GENESIS_HASH;
  const seenIds = new Set();
  const balances = new Map();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const expectedSeq = i + 1;

    if (!entry || typeof entry !== 'object') {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: 'Entry is not an object',
      };
    }

    if (entry.seq !== expectedSeq) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: `Sequence mismatch: expected ${expectedSeq}, got ${entry.seq}`,
      };
    }

    if (typeof entry.entryId !== 'string' || entry.entryId.length === 0) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: 'Missing or invalid entryId',
      };
    }

    if (seenIds.has(entry.entryId)) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: `Duplicate entryId: ${entry.entryId}`,
      };
    }
    seenIds.add(entry.entryId);

    if (!VALID_ENTRY_TYPES.has(entry.type)) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: `Invalid entry type: ${String(entry.type)}`,
      };
    }

    if (typeof entry.amountCents !== 'bigint') {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: `amountCents must be bigint, got ${typeof entry.amountCents}`,
      };
    }

    if (entry.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: 'prevHash chain link mismatch',
        expectedHash: expectedPrevHash,
        actualHash: entry.prevHash,
      };
    }

    const { hash: actualHash, ...payloadWithoutHash } = entry;
    const recomputedHash = hashEntryPayload(payloadWithoutHash);
    if (actualHash !== recomputedHash) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: 'Payload hash mismatch (entry tampered)',
        expectedHash: recomputedHash,
        actualHash,
      };
    }

    const invariantErr = applyEntryToBalances(balances, entry);
    if (invariantErr) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: expectedPrevHash,
        brokenAtSeq: expectedSeq,
        reason: invariantErr,
      };
    }

    expectedPrevHash = actualHash;
  }

  return {
    valid: true,
    entryCount: entries.length,
    headHash: expectedPrevHash,
  };
}

/**
 * Append-only hash-chained commission ledger.
 */
export class CommissionLedger {
  #entries = [];
  #entryIds = new Set();
  #balances = new Map();
  #autoOffsetDebt;

  /**
   * @param {object} [options]
   * @param {boolean} [options.autoOffsetDebt=true] Automatically apply newly earned commissions against pending clawback debt
   */
  constructor(options = {}) {
    this.#autoOffsetDebt = options.autoOffsetDebt ?? true;
  }

  get size() {
    return this.#entries.length;
  }

  get headHash() {
    return this.#entries.length === 0
      ? GENESIS_HASH
      : this.#entries[this.#entries.length - 1].hash;
  }

  #nextEntryId(preferred, prefix = 'entry') {
    const seq = this.#entries.length + 1;
    const id =
      typeof preferred === 'string' && preferred.trim().length > 0
        ? preferred.trim()
        : `${prefix}-${String(seq).padStart(6, '0')}`;
    if (this.#entryIds.has(id)) {
      throw new RangeError(`Duplicate ledger entryId: ${JSON.stringify(id)}`);
    }
    return id;
  }

  #append({
    type,
    accountId,
    orderId = null,
    period = null,
    effectiveDate,
    policyVersion = null,
    amountCents,
    entryId,
    entryIdPrefix = 'entry',
    metadata = {},
  }) {
    if (typeof accountId !== 'string' || accountId.trim().length === 0) {
      throw new RangeError('accountId must be a non-empty string');
    }
    if (typeof effectiveDate !== 'string' || effectiveDate.trim().length === 0) {
      throw new RangeError('effectiveDate must be a non-empty string');
    }

    const id = this.#nextEntryId(entryId, entryIdPrefix);
    const seq = this.#entries.length + 1;
    const prevHash = this.headHash;

    const payload = {
      seq,
      entryId: id,
      type,
      accountId: accountId.trim(),
      orderId: orderId ?? null,
      period: period ?? null,
      effectiveDate: effectiveDate.trim(),
      policyVersion: policyVersion ?? null,
      amountCents: assertCents(amountCents, 'amountCents'),
      metadata: deepFreezeValue(metadata ?? {}),
      prevHash,
    };

    const hash = hashEntryPayload(payload);
    const frozenEntry = Object.freeze({ ...payload, hash });

    // Validate balance transitions on a temporary copy before mutating state
    const candidateBalances = new Map();
    for (const [k, v] of this.#balances.entries()) {
      candidateBalances.set(k, { ...v });
    }
    const invariantErr = applyEntryToBalances(candidateBalances, frozenEntry);
    if (invariantErr) {
      throw new RangeError(invariantErr);
    }

    this.#balances = candidateBalances;
    this.#entryIds.add(id);
    this.#entries.push(frozenEntry);
    return frozenEntry;
  }

  #maybeAutoOffsetDebt({ accountId, orderId, period, effectiveDate, policyVersion, entryIdPrefix }) {
    if (!this.#autoOffsetDebt) {
      return null;
    }
    const bal = this.getBalance(accountId);
    const offset = minCents(bal.payableCents, bal.clawbackDebtCents);
    if (offset <= 0n) {
      return null;
    }
    return this.#append({
      type: EntryType.DEBT_OFFSET,
      accountId,
      orderId,
      period,
      effectiveDate,
      policyVersion,
      amountCents: offset,
      entryIdPrefix: entryIdPrefix ? `${entryIdPrefix}-debt-offset` : 'debt-offset',
      metadata: { reason: 'auto-offset-against-pending-clawback-debt' },
    });
  }

  /**
   * Record earned commission for an order (non-negative BigInt cents).
   */
  recordCommission({
    accountId,
    orderId = null,
    period = null,
    effectiveDate,
    policyVersion = null,
    amountCents,
    entryId,
    metadata = {},
  }) {
    const amt = assertNonNegativeCents(amountCents, 'amountCents');
    const created = [];
    const earnedEntry = this.#append({
      type: EntryType.COMMISSION_EARNED,
      accountId,
      orderId,
      period,
      effectiveDate,
      policyVersion,
      amountCents: amt,
      entryId,
      entryIdPrefix: 'earned',
      metadata,
    });
    created.push(earnedEntry);

    if (amt > 0n) {
      const debtOffsetEntry = this.#maybeAutoOffsetDebt({
        accountId,
        orderId,
        period,
        effectiveDate,
        policyVersion,
        entryIdPrefix: entryId,
      });
      if (debtOffsetEntry) {
        created.push(debtOffsetEntry);
      }
    }

    return Object.freeze({
      entriesCreated: Object.freeze(created),
      balanceAfter: this.getBalance(accountId),
    });
  }

  /**
   * Disburse payout against available payable commission.
   * Rejects payouts exceeding payableCents.
   */
  recordPayout({
    accountId,
    period = null,
    effectiveDate,
    amountCents,
    entryId,
    metadata = {},
  }) {
    const amt = assertPositiveCents(amountCents, 'amountCents');
    const entry = this.#append({
      type: EntryType.COMMISSION_PAYOUT,
      accountId,
      period,
      effectiveDate,
      amountCents: amt,
      entryId,
      entryIdPrefix: 'payout',
      metadata,
    });
    return Object.freeze({
      entry,
      balanceAfter: this.getBalance(accountId),
    });
  }

  /**
   * Record a refund clawback.
   * Deducts from unpaid payableCents first. Any remaining clawback that cannot be absorbed
   * without driving paidCents or payableCents negative is recorded as a CLAWBACK_DEBT entry.
   */
  recordClawback({
    accountId,
    orderId = null,
    period = null,
    effectiveDate,
    policyVersion = null,
    amountCents,
    entryIdPrefix,
    metadata = {},
  }) {
    const clawbackAmt = assertNonNegativeCents(amountCents, 'amountCents');
    if (clawbackAmt === 0n) {
      return Object.freeze({
        offsetCents: 0n,
        debtCents: 0n,
        overHistoricalEarned: false,
        entriesCreated: Object.freeze([]),
        balanceAfter: this.getBalance(accountId),
      });
    }

    const balBefore = this.getBalance(accountId);
    const offsetCents = minCents(clawbackAmt, balBefore.payableCents);
    const debtCents = clawbackAmt - offsetCents;
    const netHistoricalBasis =
      balBefore.grossEarnedCents +
      balBefore.netAdjustmentCents -
      balBefore.totalClawbackOffsetCents -
      balBefore.clawbackDebtCents;
    const overHistoricalEarned = clawbackAmt > netHistoricalBasis;

    const created = [];
    if (offsetCents > 0n) {
      created.push(
        this.#append({
          type: EntryType.CLAWBACK_OFFSET,
          accountId,
          orderId,
          period,
          effectiveDate,
          policyVersion,
          amountCents: offsetCents,
          entryId: entryIdPrefix ? `${entryIdPrefix}-offset` : undefined,
          entryIdPrefix: 'clawback-offset',
          metadata: {
            ...metadata,
            requestedClawbackCents: clawbackAmt,
            overHistoricalEarned,
          },
        })
      );
    }

    if (debtCents > 0n) {
      created.push(
        this.#append({
          type: EntryType.CLAWBACK_DEBT,
          accountId,
          orderId,
          period,
          effectiveDate,
          policyVersion,
          amountCents: debtCents,
          entryId: entryIdPrefix ? `${entryIdPrefix}-debt` : undefined,
          entryIdPrefix: 'clawback-debt',
          metadata: {
            ...metadata,
            requestedClawbackCents: clawbackAmt,
            offsetFromPayableCents: offsetCents,
            paidCommissionPreservedCents: balBefore.paidCents,
            overHistoricalEarned,
          },
        })
      );
    }

    return Object.freeze({
      offsetCents,
      debtCents,
      overHistoricalEarned,
      entriesCreated: Object.freeze(created),
      balanceAfter: this.getBalance(accountId),
    });
  }

  /**
   * Apply a period recalculation delta (positive or negative) safely.
   * Negative deltas offset payableCents first and spill any excess into CLAWBACK_DEBT.
   */
  applyAdjustmentDelta({
    accountId,
    orderId = null,
    period,
    effectiveDate,
    policyVersion = null,
    deltaCents,
    entryIdPrefix,
    metadata = {},
  }) {
    const delta = assertCents(deltaCents, 'deltaCents');
    if (delta === 0n) {
      return Object.freeze({
        deltaCents: 0n,
        offsetCents: 0n,
        debtCents: 0n,
        entriesCreated: Object.freeze([]),
        balanceAfter: this.getBalance(accountId),
      });
    }

    const created = [];
    if (delta > 0n) {
      created.push(
        this.#append({
          type: EntryType.ADJUSTMENT_DELTA,
          accountId,
          orderId,
          period,
          effectiveDate,
          policyVersion,
          amountCents: delta,
          entryId: entryIdPrefix ? `${entryIdPrefix}-delta` : undefined,
          entryIdPrefix: 'adj-pos',
          metadata,
        })
      );
      const debtOffset = this.#maybeAutoOffsetDebt({
        accountId,
        orderId,
        period,
        effectiveDate,
        policyVersion,
        entryIdPrefix,
      });
      if (debtOffset) {
        created.push(debtOffset);
      }
      return Object.freeze({
        deltaCents: delta,
        offsetCents: 0n,
        debtCents: 0n,
        entriesCreated: Object.freeze(created),
        balanceAfter: this.getBalance(accountId),
      });
    }

    const absDelta = -delta;
    const balBefore = this.getBalance(accountId);
    const offsetCents = minCents(absDelta, balBefore.payableCents);
    const debtCents = absDelta - offsetCents;

    if (offsetCents > 0n) {
      created.push(
        this.#append({
          type: EntryType.ADJUSTMENT_DELTA,
          accountId,
          orderId,
          period,
          effectiveDate,
          policyVersion,
          amountCents: -offsetCents,
          entryId: entryIdPrefix ? `${entryIdPrefix}-delta` : undefined,
          entryIdPrefix: 'adj-neg',
          metadata: { ...metadata, fullDeltaCents: delta },
        })
      );
    }

    if (debtCents > 0n) {
      created.push(
        this.#append({
          type: EntryType.CLAWBACK_DEBT,
          accountId,
          orderId,
          period,
          effectiveDate,
          policyVersion,
          amountCents: debtCents,
          entryId: entryIdPrefix ? `${entryIdPrefix}-debt` : undefined,
          entryIdPrefix: 'adj-debt',
          metadata: {
            ...metadata,
            fullDeltaCents: delta,
            offsetFromPayableCents: offsetCents,
            reason: 'recalculation-reduction-exceeded-payable',
          },
        })
      );
    }

    return Object.freeze({
      deltaCents: delta,
      offsetCents,
      debtCents,
      entriesCreated: Object.freeze(created),
      balanceAfter: this.getBalance(accountId),
    });
  }

  /**
   * Commit one complete recalculation as a synchronous in-memory batch.
   * A zero-value receipt keeps replay identity and the latest snapshot in
   * the existing hash chain, including after exportJSON / fromJSON.
   */
  postRecalculation({ accountId, startPeriod, effectiveDate, eventId, previousHash, nextHash, deltas }) {
    const requestHash = hashEntryPayload({ accountId, startPeriod, effectiveDate, previousHash, nextHash, deltas });
    const key = hashEntryPayload({ accountId, event: eventId ?? requestHash, derived: eventId === null });
    const receiptId = `recalc-${key}`;
    if (this.#entryIds.has(receiptId)) {
      const receipt = this.#entries.find((e) => e.entryId === receiptId);
      if (receipt.type !== EntryType.RECALCULATION || receipt.metadata.requestHash !== requestHash) {
        throw new RangeError('Recalculation event ID already used with a different request');
      }
      return { replayed: true, entriesCreated: Object.freeze([]) };
    }

    for (let i = this.#entries.length - 1; i >= 0; i--) {
      const entry = this.#entries[i];
      if (entry.type !== EntryType.RECALCULATION || entry.accountId !== accountId) continue;
      if (entry.metadata.nextHash !== previousHash) {
        throw new RangeError('Stale settlement snapshot: use the latest committed fullPeriods');
      }
      break;
    }
    if (eventId === null && previousHash === nextHash) {
      return { replayed: false, entriesCreated: Object.freeze([]) };
    }

    // Entries are frozen and #append copies balances before changing them.
    // Publish the draft only once all period postings and the receipt succeed.
    const draft = new CommissionLedger({ autoOffsetDebt: this.#autoOffsetDebt });
    draft.#entries = this.#entries.slice();
    draft.#entryIds = new Set(this.#entryIds);
    draft.#balances = this.#balances;
    for (const { period, deltaCents, previousCommissionCents, newCommissionCents } of deltas) {
      if (deltaCents === 0n) continue;
      draft.applyAdjustmentDelta({
        accountId, period, deltaCents,
        effectiveDate: effectiveDate ?? `${period}-28`,
        entryIdPrefix: `${receiptId}-${period}`,
        metadata: {
          reason: 'cross-month-recalculation',
          recalcStartPeriod: startPeriod,
          previousCommissionCents,
          newCommissionCents,
        },
      });
    }
    draft.#append({
      type: EntryType.RECALCULATION,
      accountId, period: startPeriod,
      effectiveDate: effectiveDate ?? `${startPeriod}-28`,
      amountCents: 0n,
      entryId: receiptId,
      metadata: { eventId, requestHash, previousHash, nextHash },
    });
    const entriesCreated = Object.freeze(draft.#entries.slice(this.size));
    this.#entries = draft.#entries;
    this.#entryIds = draft.#entryIds;
    this.#balances = draft.#balances;
    return { replayed: false, entriesCreated };
  }

  /**
   * Record direct external repayment toward pending clawback debt.
   */
  repayDebt({
    accountId,
    period = null,
    effectiveDate,
    amountCents,
    entryId,
    metadata = {},
  }) {
    const amt = assertPositiveCents(amountCents, 'amountCents');
    const entry = this.#append({
      type: EntryType.DEBT_REPAYMENT,
      accountId,
      period,
      effectiveDate,
      amountCents: amt,
      entryId,
      entryIdPrefix: 'repay',
      metadata,
    });
    return Object.freeze({
      entry,
      balanceAfter: this.getBalance(accountId),
    });
  }

  getBalance(accountId) {
    const bal = this.#balances.get(accountId) ?? createEmptyBalance(accountId);
    return Object.freeze({ ...bal });
  }

  getAllBalances() {
    const out = {};
    for (const [k, v] of this.#balances.entries()) {
      out[k] = Object.freeze({ ...v });
    }
    return Object.freeze(out);
  }

  /**
   * Return a shallow-frozen array of deep-frozen entry snapshots so external mutation
   * cannot corrupt internal ledger state.
   */
  getEntries() {
    return Object.freeze(this.#entries.map((entry) => deepFreezeValue(entry)));
  }

  verify() {
    return verifyLedger(this.#entries);
  }

  /**
   * Export ledger entries as JSON with lossless BigInt wrapper objects.
   */
  exportJSON(pretty = false) {
    const replacer = (_, v) =>
      typeof v === 'bigint' ? { __bigint: v.toString(10) } : v;
    return JSON.stringify(this.#entries, replacer, pretty ? 2 : 0);
  }

  /**
   * Rehydrate and strictly verify an exported JSON ledger.
   * Rejects tampered payloads immediately.
   */
  static fromJSON(jsonString, options = {}) {
    const parsed = JSON.parse(jsonString, (_, val) => {
      if (
        val !== null &&
        typeof val === 'object' &&
        !Array.isArray(val) &&
        Object.keys(val).length === 1 &&
        typeof val.__bigint === 'string' &&
        /^-?\d+$/.test(val.__bigint)
      ) {
        return BigInt(val.__bigint);
      }
      return val;
    });

    const verification = verifyLedger(parsed);
    if (!verification.valid) {
      throw new Error(
        `Ledger integrity verification failed at seq ${verification.brokenAtSeq}: ${verification.reason}`
      );
    }

    const ledger = new CommissionLedger(options);
    for (const entry of parsed) {
      const frozen = deepFreezeValue(entry);
      ledger.#entries.push(frozen);
      ledger.#entryIds.add(frozen.entryId);
      applyEntryToBalances(ledger.#balances, frozen);
    }
    return ledger;
  }
}
