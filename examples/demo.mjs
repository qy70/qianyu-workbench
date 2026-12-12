/**
 * End-to-end demonstration of integer-cent-ledger:
 * 1. Versioned commission policies resolved strictly by order date
 * 2. Tiered marginal & >2^53 BigInt precision
 * 3. Deterministic installment splitting with exact cent conservation
 * 4. Cross-month recalculation after a historical refund + clawback debt generation
 * 5. SHA-256 hash-chained audit verification and tamper detection
 */

import {
  parseMajorToCents,
  formatCents,
  RoundingMode,
  TierMode,
  applyBps,
  createPolicyRegistry,
  splitCommissionInstallments,
  RemainderRule,
  CommissionLedger,
  verifyLedger,
  settleMonthlyPeriods,
  recalculateFromMonth,
} from '../src/index.mjs';

const usd = (cents) => formatCents(cents, { currency: '$', grouping: true });

console.log('=== Deterministic Integer-Cent Commission Ledger Demo ===\n');

// 1. Versioned policies (historical orders stay locked to the policy active at order time)
const registry = createPolicyRegistry([
  {
    version: '2026-Q1-marginal',
    effectiveFrom: '2026-01-01',
    mode: TierMode.MARGINAL,
    roundingMode: RoundingMode.HALF_UP,
    description: 'Q1 marginal partner schedule',
    tiers: [
      { name: 'Starter', upToCents: 100_000n, bps: 300n },  // 3.00% up to $1,000
      { name: 'Growth', upToCents: 300_000n, bps: 500n },   // 5.00% ($1,000, $3,000]
      { name: 'Scale', upToCents: null, bps: 800n },        // 8.00% above $3,000
    ],
  },
  {
    version: '2026-Q2-incentive',
    effectiveFrom: '2026-04-01',
    mode: TierMode.MARGINAL,
    roundingMode: RoundingMode.HALF_EVEN,
    description: 'Q2 boosted rate schedule with bankers rounding',
    tiers: [
      { name: 'Starter', upToCents: 100_000n, bps: 400n },
      { name: 'Growth', upToCents: 300_000n, bps: 600n },
      { name: 'Scale', upToCents: null, bps: 1000n },
    ],
  },
]);

// 2. Precision beyond IEEE-754 Number.MAX_SAFE_INTEGER (2^53 - 1)
const enterpriseVolume = parseMajorToCents('90071992547409.93'); // 9,007,199,254,740,993 cents
const enterpriseFee = applyBps(enterpriseVolume, 125n, RoundingMode.HALF_UP);
console.log('[1] Arbitrary-precision >2^53 BigInt check:');
console.log(`    Gross Volume : ${usd(enterpriseVolume)} (${enterpriseVolume}n cents)`);
console.log(`    1.25% Fee    : ${usd(enterpriseFee)} (${enterpriseFee}n cents)\n`);

// 3. Installment splitting (30% / 30% / 40% on an indivisible amount)
const sampleCommission = 10_001n; // $100.01
const tranches = splitCommissionInstallments(sampleCommission, [30n, 30n, 40n], {
  remainderRule: RemainderRule.LARGEST_REMAINDER,
});
const trancheSum = tranches.reduce((acc, t) => acc + t.amountCents, 0n);
console.log('[2] Deterministic Installment Split ($100.01 across 30/30/40):');
for (const t of tranches) {
  console.log(`    Tranche #${t.installmentNumber} (weight ${t.weight}): ${usd(t.amountCents)}`);
}
console.log(`    Conserved Sum: ${usd(trancheSum)} === ${usd(sampleCommission)}\n`);

// 4. Monthly settlements (Jan -> Apr 2026) and ledger posting
const accountId = 'partner-acme-cloud';
const initialOrders = [
  { orderId: 'ord-01', accountId, orderDate: '2026-01-12', grossAmountCents: 120_000n }, // $1,200
  { orderId: 'ord-02', accountId, orderDate: '2026-02-18', grossAmountCents: 200_000n }, // $2,000
  { orderId: 'ord-03', accountId, orderDate: '2026-04-05', grossAmountCents: 100_000n }, // $1,000 (Q2 policy)
];

const initialSettlement = settleMonthlyPeriods({
  accountId,
  orders: initialOrders,
  policyRegistry: registry,
});

const ledger = new CommissionLedger();
for (const p of initialSettlement.periods) {
  ledger.recordCommission({
    accountId,
    period: p.period,
    effectiveDate: `${p.period}-28`,
    policyVersion: p.orders[0]?.policyVersion ?? null,
    amountCents: p.commissionCents,
    metadata: { volumeCents: p.periodVolumeCents },
  });
}

// Pay out Jan + Feb commissions (14,600 cents = $146.00)
const janFebPayable =
  initialSettlement.periods[0].commissionCents + initialSettlement.periods[1].commissionCents;
ledger.recordPayout({
  accountId,
  period: '2026-02',
  effectiveDate: '2026-03-01',
  amountCents: janFebPayable,
});

console.log('[3] Initial Monthly Settlements & Ledger Balance:');
for (const p of initialSettlement.periods) {
  console.log(
    `    ${p.period} | vol=${usd(p.periodVolumeCents)} | comm=${usd(p.commissionCents)} | policy=${p.orders[0].policyVersion}`
  );
}
const balBefore = ledger.getBalance(accountId);
console.log(
  `    Ledger -> paid=${usd(balBefore.paidCents)}, payable=${usd(balBefore.payableCents)}, debt=${usd(balBefore.clawbackDebtCents)}\n`
);

// 5. Historical refund in Jan triggers cross-month recalculation (Jan -> Apr) + clawback debt
const updatedOrders = [
  {
    orderId: 'ord-01',
    accountId,
    orderDate: '2026-01-12',
    grossAmountCents: 120_000n,
    refundedAmountCents: 120_000n, // Full refund of Jan order
  },
  { orderId: 'ord-02', accountId, orderDate: '2026-02-18', grossAmountCents: 200_000n },
  { orderId: 'ord-03', accountId, orderDate: '2026-04-05', grossAmountCents: 100_000n },
];

const refundEvent = {
  eventId: 'refund-ord-01-full',
  accountId,
  startPeriod: '2026-01',
  updatedOrders,
  previousSettlement: initialSettlement,
  policyRegistry: registry,
  ledger,
  effectiveDate: '2026-04-10',
};
const recalc = recalculateFromMonth(refundEvent);

console.log('[4] Cross-Month Recalculation after Jan Full Refund:');
for (const d of recalc.deltas) {
  console.log(
    `    ${d.period} | prev=${usd(d.previousCommissionCents)} -> new=${usd(d.newCommissionCents)} | delta=${formatCents(d.deltaCents, { currency: '$', showPlus: true })}`
  );
}
const balAfter = ledger.getBalance(accountId);
console.log(
  `    Ledger -> paid=${usd(balAfter.paidCents)} (non-negative!), payable=${usd(balAfter.payableCents)}, clawbackDebt=${usd(balAfter.clawbackDebtCents)}\n`
);

const retry = recalculateFromMonth(refundEvent);
console.log('[5] Same refund event, same old settlement:');
console.log(`    replayed=${retry.replayed}, new entries=${retry.ledgerEntriesCreated.length}, posted=${usd(retry.postedDeltaCents)}, debt=${usd(ledger.getBalance(accountId).clawbackDebtCents)}\n`);

// 6. SHA-256 hash-chain verification and tamper detection
const validCheck = ledger.verify();
console.log('[6] Hash-Chained Audit Verification:');
console.log(
  `    Authentic ledger : valid=${validCheck.valid}, entries=${validCheck.entryCount}, headHash=${validCheck.headHash.slice(0, 16)}...`
);

// Simulate malicious 1-cent alteration on entry #1
const tamperedEntries = ledger
  .getEntries()
  .map((e, idx) => (idx === 0 ? { ...e, amountCents: e.amountCents + 1n } : { ...e }));
const tamperCheck = verifyLedger(tamperedEntries);
console.log(
  `    Tampered (+1c)   : valid=${tamperCheck.valid}, brokenAtSeq=${tamperCheck.brokenAtSeq}, reason="${tamperCheck.reason}"`
);
