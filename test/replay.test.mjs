import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CommissionLedger, EntryType, allocateByWeights, createPolicyRegistry,
  recalculateFromMonth, settleMonthlyPeriods,
} from '../src/index.mjs';

const policyRegistry = createPolicyRegistry([{
  version: 'fixed', effectiveFrom: '2026-01-01', mode: 'marginal',
  tiers: [{ upToCents: null, bps: 1000n }],
}]);

function fixture(accountId = 'demo', ledger = new CommissionLedger()) {
  const order = { accountId, orderId: 'one', orderDate: '2026-01-01', grossAmountCents: 10000n };
  const previousSettlement = settleMonthlyPeriods({ accountId, orders: [order], policyRegistry });
  ledger.recordCommission({
    accountId, period: '2026-01', effectiveDate: '2026-01-28',
    amountCents: previousSettlement.totalCommissionCents,
  });
  const request = {
    accountId, previousSettlement, policyRegistry, ledger, startPeriod: '2026-01',
    updatedOrders: [{ ...order, refundedAmountCents: 10000n }], effectiveDate: '2026-02-04',
  };
  return { order, request, ledger };
}

describe('settlement identity and ledger retries', () => {
  it('rejects duplicate order IDs after trimming, scoped to one account', () => {
    const { order, request } = fixture();
    const settle = (rows) => settleMonthlyPeriods({ accountId: order.accountId, orders: rows, policyRegistry });
    const duplicates = [order, { ...order, orderId: ' one ', orderDate: '2026-02-01' }];
    assert.throws(() => settle(duplicates), /Duplicate orderId/);
    assert.throws(() => recalculateFromMonth({ ...request, updatedOrders: duplicates }), /Duplicate orderId/);
    assert.throws(() => recalculateFromMonth({
      ...request, startPeriod: '2026-02', updatedOrders: [duplicates[1]],
    }), /Duplicate orderId in retained/);
    assert.equal(settle([order, { ...order, accountId: 'someone-else' }]).totalCommissionCents, 1000n);
  });

  for (const eventId of [null, 'refund-42']) {
    it(`does not post a second adjustment after retry or JSON restore, eventId=${eventId}`, () => {
      const { request, ledger } = fixture();
      const first = recalculateFromMonth({ ...request, eventId });
      assert.equal(first.postedDeltaCents, -1000n);
      assert.equal(first.replayed, false);
      assert.equal(first.ledgerEntriesCreated.at(-1).type, EntryType.RECALCULATION);
      const saved = ledger.exportJSON();
      for (const current of [ledger, CommissionLedger.fromJSON(saved)]) {
        const retry = recalculateFromMonth({ ...request, eventId, ledger: current });
        assert.equal(retry.replayed, true);
        assert.equal(retry.postedDeltaCents, 0n);
        assert.deepEqual(retry.ledgerEntriesCreated, []);
        assert.equal(current.exportJSON(), saved);
        assert.equal(current.getBalance('demo').clawbackDebtCents, 0n);
        assert.equal(current.verify().valid, true);
      }
    });
  }

  it('rejects conflicting event reuse, missing IDs and stale snapshots without side effects', () => {
    const { request, ledger } = fixture();
    const first = recalculateFromMonth({ ...request, eventId: 'refund-42' });
    const saved = ledger.exportJSON();
    assert.throws(() => recalculateFromMonth({ ...request, eventId: ' ' }), /eventId/);
    assert.throws(() => recalculateFromMonth({
      ...request, eventId: 'refund-42', updatedOrders: [],
    }), /different request/);
    assert.throws(() => recalculateFromMonth({ ...request, eventId: 'new' }), /Stale/);
    assert.equal(ledger.exportJSON(), saved);
    const fresh = recalculateFromMonth({ ...request, previousSettlement: first.fullPeriods });
    assert.equal(fresh.totalDeltaCents, 0n);
    assert.equal(ledger.exportJSON(), saved);
  });

  it('rejects mismatched snapshots and duplicate snapshot periods', () => {
    const { request } = fixture();
    const { previousSettlement: prev } = request;
    assert.throws(() => recalculateFromMonth({ ...request, accountId: 'another' }), /another account/);
    assert.throws(() => recalculateFromMonth({ ...request, cumulativeScope: 'monthly' }), /scope/);
    assert.throws(() => recalculateFromMonth({
      ...request, previousSettlement: [...prev.periods, ...prev.periods],
    }), /Duplicate previous period/);
  });

  it('keeps identical upstream IDs isolated by account and accepts a fresh reversal', () => {
    const { request, ledger, order } = fixture();
    const first = recalculateFromMonth({ ...request, eventId: 'refund' });
    const other = fixture('other', ledger);
    recalculateFromMonth({ ...other.request, eventId: 'refund' });
    const restored = recalculateFromMonth({
      ...request, eventId: 'reversal', previousSettlement: first, updatedOrders: [order],
    });
    assert.equal(restored.postedDeltaCents, 1000n);
    assert.equal(ledger.getBalance('demo').payableCents, 1000n);
    assert.equal(ledger.getBalance('other').payableCents, 0n);
    assert.equal(recalculateFromMonth({ ...request, eventId: 'refund' }).replayed, true);
    assert.equal(ledger.getBalance('demo').payableCents, 1000n);
    assert.equal(recalculateFromMonth({
      ...request, eventId: 'refund-again', previousSettlement: restored,
    }).postedDeltaCents, -1000n);
  });

  it('commits nothing if a later period cannot be calculated', () => {
    const { request, ledger, order } = fixture();
    const saved = ledger.exportJSON();
    const second = { ...order, orderId: 'two', orderDate: '2026-02-01' };
    const failLater = { resolve(date) {
      if (date === second.orderDate) throw new Error('missing February policy');
      return policyRegistry.resolve(date);
    } };
    assert.throws(() => recalculateFromMonth({
      ...request, updatedOrders: [...request.updatedOrders, second], policyRegistry: failLater,
    }), /February/);
    assert.equal(ledger.exportJSON(), saved);
  });
});

describe('tail-absorb sign and weight invariants', () => {
  it('caps early rounded shares at the remaining amount', () => {
    const options = { remainderRule: 'tail-absorb' };
    assert.deepEqual(allocateByWeights(2n, [1, 1, 1, 1], options).parts, [1n, 1n, 0n, 0n]);
    assert.deepEqual(allocateByWeights(-2n, [1, 1, 1, 1], options).parts, [-1n, -1n, 0n, 0n]);
  });

  it('preserves totals, signs and zero weights for every rounding mode', () => {
    for (const weights of [[1, 1, 1, 1], [0, 1, 3, 0], [5, 4, 3, 2, 1, 0]]) {
      for (const roundingMode of ['half-up', 'half-even', 'floor', 'ceil']) {
        for (let total = -50n; total <= 50n; total++) {
          const { parts } = allocateByWeights(total, weights, { remainderRule: 'tail-absorb', roundingMode });
          assert.equal(parts.reduce((a, b) => a + b, 0n), total);
          parts.forEach((part, i) => {
            assert.ok(part * total >= 0n);
            if (weights[i] === 0) assert.equal(part, 0n);
          });
        }
      }
    }
  });
});
