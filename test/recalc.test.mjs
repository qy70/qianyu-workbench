import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicyRegistry } from '../src/policy.mjs';
import { TierMode } from '../src/tiers.mjs';
import { RoundingMode } from '../src/rounding.mjs';
import { CommissionLedger, EntryType } from '../src/ledger.mjs';
import { settleMonthlyPeriods, recalculateFromMonth, CumulativeScope } from '../src/recalc.mjs';

function buildStandardRegistry() {
  return createPolicyRegistry([
    {
      version: 'v1-2026',
      effectiveFrom: '2026-01-01',
      mode: TierMode.MARGINAL,
      roundingMode: RoundingMode.HALF_UP,
      tiers: [
        { name: 'Base', upToCents: 100_000n, bps: 300n },   // 3% up to $1,000
        { name: 'Growth', upToCents: 300_000n, bps: 500n }, // 5% up to $3,000
        { name: 'Scale', upToCents: null, bps: 800n },      // 8% above $3,000
      ],
    },
  ]);
}

describe('cross-month settlement & recalculation engine', () => {
  it('computes continuous cumulative monthly settlements across multiple months', () => {
    const registry = buildStandardRegistry();
    const orders = [
      { orderId: 'o1', accountId: 'p1', orderDate: '2026-01-10', amountCents: 100_000n },
      { orderId: 'o2', accountId: 'p1', orderDate: '2026-02-12', amountCents: 200_000n },
      { orderId: 'o3', accountId: 'p1', orderDate: '2026-03-05', amountCents: 100_000n },
    ];

    const settled = settleMonthlyPeriods({
      accountId: 'p1',
      orders,
      policyRegistry: registry,
      cumulativeScope: CumulativeScope.CONTINUOUS,
    });

    assert.equal(settled.periods.length, 3);
    // Jan: 100,000 @ 3% = 3,000
    assert.equal(settled.periods[0].commissionCents, 3_000n);
    // Feb: 100k -> 300k @ 5% = 10,000
    assert.equal(settled.periods[1].commissionCents, 10_000n);
    // Mar: 300k -> 400k @ 8% = 8,000
    assert.equal(settled.periods[2].commissionCents, 8_000n);
    assert.equal(settled.totalCommissionCents, 21_000n);
  });

  it('propagates partial refund in month 1 across months 2 and 3 and computes exact deltas', () => {
    const registry = buildStandardRegistry();
    const initialOrders = [
      { orderId: 'o1', accountId: 'p1', orderDate: '2026-01-10', grossAmountCents: 100_000n },
      { orderId: 'o2', accountId: 'p1', orderDate: '2026-02-12', grossAmountCents: 200_000n },
      { orderId: 'o3', accountId: 'p1', orderDate: '2026-03-05', grossAmountCents: 100_000n },
    ];
    const initial = settleMonthlyPeriods({
      accountId: 'p1',
      orders: initialOrders,
      policyRegistry: registry,
    });

    // Partial refund in Jan: o1 refunded 50,000n -> net 50,000n
    const updatedOrders = [
      {
        orderId: 'o1',
        accountId: 'p1',
        orderDate: '2026-01-10',
        grossAmountCents: 100_000n,
        refundedAmountCents: 50_000n,
      },
      { orderId: 'o2', accountId: 'p1', orderDate: '2026-02-12', grossAmountCents: 200_000n },
      { orderId: 'o3', accountId: 'p1', orderDate: '2026-03-05', grossAmountCents: 100_000n },
    ];

    const recalc = recalculateFromMonth({
      accountId: 'p1',
      startPeriod: '2026-01',
      updatedOrders,
      previousSettlement: initial,
      policyRegistry: registry,
    });

    // Recalculated:
    // Jan: 0 -> 50k @ 3% = 1,500 (prev 3,000 -> delta -1,500)
    // Feb: 50k -> 250k: 50k @ 3% (1,500) + 150k @ 5% (7,500) = 9,000 (prev 10,000 -> delta -1,000)
    // Mar: 250k -> 350k: 50k @ 5% (2,500) + 50k @ 8% (4,000) = 6,500 (prev 8,000 -> delta -1,500)
    assert.deepEqual(
      recalc.deltas.map((d) => [d.period, d.deltaCents]),
      [
        ['2026-01', -1_500n],
        ['2026-02', -1_000n],
        ['2026-03', -1_500n],
      ]
    );
    assert.equal(recalc.totalDeltaCents, -4_000n);
  });

  it('posts cross-month negative deltas into ledger and emits CLAWBACK_DEBT when already paid out', () => {
    const registry = buildStandardRegistry();
    const initialOrders = [
      { orderId: 'o1', accountId: 'p1', orderDate: '2026-01-10', amountCents: 100_000n },
      { orderId: 'o2', accountId: 'p1', orderDate: '2026-02-12', amountCents: 200_000n },
    ];
    const initial = settleMonthlyPeriods({
      accountId: 'p1',
      orders: initialOrders,
      policyRegistry: registry,
    });

    const ledger = new CommissionLedger();
    for (const p of initial.periods) {
      ledger.recordCommission({
        accountId: 'p1',
        period: p.period,
        effectiveDate: `${p.period}-28`,
        amountCents: p.commissionCents,
      });
    }
    // Pay out all of Jan (3,000) + most of Feb (9,500) -> paid = 12,500, payable = 500
    ledger.recordPayout({
      accountId: 'p1',
      period: '2026-02',
      effectiveDate: '2026-02-28',
      amountCents: 12_500n,
    });

    // Jan order is fully refunded!
    const updatedOrders = [
      {
        orderId: 'o1',
        accountId: 'p1',
        orderDate: '2026-01-10',
        grossAmountCents: 100_000n,
        refundedAmountCents: 100_000n,
      },
      { orderId: 'o2', accountId: 'p1', orderDate: '2026-02-12', amountCents: 200_000n },
    ];

    const recalc = recalculateFromMonth({
      accountId: 'p1',
      startPeriod: '2026-01',
      updatedOrders,
      previousSettlement: initial,
      policyRegistry: registry,
      ledger,
      effectiveDate: '2026-03-02',
    });

    // Jan becomes 0 (delta -3,000); Feb becomes 0->200k = 100k*3%+100k*5% = 8,000 (delta -2,000)
    // Total delta = -5,000. Only 500 payable was left -> 500 negative adjustment, 4,500 CLAWBACK_DEBT
    assert.equal(recalc.totalDeltaCents, -5_000n);
    const bal = ledger.getBalance('p1');
    assert.equal(bal.payableCents, 0n);
    assert.equal(bal.paidCents, 12_500n);
    assert.equal(bal.clawbackDebtCents, 4_500n);
    assert.ok(
      recalc.ledgerEntriesCreated.some((e) => e.type === EntryType.CLAWBACK_DEBT)
    );
    assert.equal(ledger.verify().valid, true);
  });

  it('preserves historical policy snapshots per order date during cross-month recalculation', () => {
    const registry = createPolicyRegistry([
      {
        version: 'v1-jan',
        effectiveFrom: '2026-01-01',
        mode: TierMode.MARGINAL,
        tiers: [
          { upToCents: 100_000n, bps: 200n }, // 2%
          { upToCents: null, bps: 400n },     // 4%
        ],
      },
      {
        version: 'v2-feb',
        effectiveFrom: '2026-02-01',
        mode: TierMode.MARGINAL,
        tiers: [
          { upToCents: 100_000n, bps: 500n }, // 5%
          { upToCents: null, bps: 1000n },    // 10%
        ],
      },
    ]);

    const initialOrders = [
      { orderId: 'jan-1', accountId: 'p1', orderDate: '2026-01-15', amountCents: 100_000n },
      { orderId: 'feb-1', accountId: 'p1', orderDate: '2026-02-10', amountCents: 100_000n },
    ];
    const initial = settleMonthlyPeriods({
      accountId: 'p1',
      orders: initialOrders,
      policyRegistry: registry,
    });
    // Jan uses v1 (2% of 100k = 2,000); Feb uses v2 (10% of 100k = 10,000)
    assert.equal(initial.periods[0].orders[0].policyVersion, 'v1-jan');
    assert.equal(initial.periods[1].orders[0].policyVersion, 'v2-feb');
    assert.equal(initial.periods[0].commissionCents, 2_000n);
    assert.equal(initial.periods[1].commissionCents, 10_000n);

    // Modify Jan order down to 40,000n
    const updatedOrders = [
      { orderId: 'jan-1', accountId: 'p1', orderDate: '2026-01-15', amountCents: 40_000n },
      { orderId: 'feb-1', accountId: 'p1', orderDate: '2026-02-10', amountCents: 100_000n },
    ];

    const recalc = recalculateFromMonth({
      accountId: 'p1',
      startPeriod: '2026-01',
      updatedOrders,
      previousSettlement: initial,
      policyRegistry: registry,
    });

    // Jan remains on v1-jan: 40k @ 2% = 800 (delta -1,200)
    // Feb remains on v2-feb: 40k->100k (60k @ 5% = 3,000) + 100k->140k (40k @ 10% = 4,000) = 7,000 (delta -3,000)
    assert.equal(recalc.recalculatedPeriods[0].orders[0].policyVersion, 'v1-jan');
    assert.equal(recalc.recalculatedPeriods[1].orders[0].policyVersion, 'v2-feb');
    assert.equal(recalc.deltas[0].deltaCents, -1_200n);
    assert.equal(recalc.deltas[1].deltaCents, -3_000n);
  });

  it('handles full period wipeout and positive retroactive order insertion deltas', () => {
    const registry = buildStandardRegistry();
    const initialOrders = [
      { orderId: 'o1', accountId: 'p1', orderDate: '2026-01-10', amountCents: 80_000n },
      { orderId: 'o2', accountId: 'p1', orderDate: '2026-02-10', amountCents: 50_000n },
    ];
    const initial = settleMonthlyPeriods({
      accountId: 'p1',
      orders: initialOrders,
      policyRegistry: registry,
    });
    // Jan: 80k @ 3% = 2,400; Feb: 20k @ 3% (600) + 30k @ 5% (1,500) = 2,100

    // Case A: Feb order deleted/removed completely -> Feb drops to 0n (delta -2,100)
    const wipedFeb = recalculateFromMonth({
      accountId: 'p1',
      startPeriod: '2026-02',
      updatedOrders: [initialOrders[0]],
      previousSettlement: initial,
      policyRegistry: registry,
    });
    assert.equal(wipedFeb.deltas[0].period, '2026-02');
    assert.equal(wipedFeb.deltas[0].newCommissionCents, 0n);
    assert.equal(wipedFeb.deltas[0].deltaCents, -2_100n);

    // Case B: Late order added in Jan (+20,000n) pushes all of Feb into 5% bracket!
    const ledger = new CommissionLedger();
    ledger.recordCommission({
      accountId: 'p1',
      period: '2026-01',
      effectiveDate: '2026-01-31',
      amountCents: 2_400n,
    });
    ledger.recordCommission({
      accountId: 'p1',
      period: '2026-02',
      effectiveDate: '2026-02-28',
      amountCents: 2_100n,
    });

    const addedJan = recalculateFromMonth({
      accountId: 'p1',
      startPeriod: '2026-01',
      updatedOrders: [
        ...initialOrders,
        { orderId: 'o1b', accountId: 'p1', orderDate: '2026-01-20', amountCents: 20_000n },
      ],
      previousSettlement: initial,
      policyRegistry: registry,
      ledger,
    });
    // Jan: 100k @ 3% = 3,000 (delta +600)
    // Feb: 100k->150k @ 5% = 2,500 (delta +400)
    assert.equal(addedJan.deltas[0].deltaCents, 600n);
    assert.equal(addedJan.deltas[1].deltaCents, 400n);
    assert.equal(ledger.getBalance('p1').payableCents, 5_500n);
    assert.equal(ledger.verify().valid, true);
  });
});
