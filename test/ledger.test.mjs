import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENESIS_HASH,
  EntryType,
  CommissionLedger,
  verifyLedger,
  canonicalSerialize,
} from '../src/ledger.mjs';

describe('append-only hash-chained ledger & clawback protection', () => {
  it('links entries with SHA-256 prevHash starting from GENESIS_HASH and verifies cleanly', () => {
    const ledger = new CommissionLedger();
    ledger.recordCommission({
      accountId: 'partner-alpha',
      orderId: 'ord-001',
      period: '2026-01',
      effectiveDate: '2026-01-10',
      policyVersion: 'v1',
      amountCents: 10_000n,
    });
    ledger.recordPayout({
      accountId: 'partner-alpha',
      period: '2026-01',
      effectiveDate: '2026-01-31',
      amountCents: 6_000n,
    });

    const entries = ledger.getEntries();
    assert.equal(entries.length, 2);
    assert.equal(entries[0].prevHash, GENESIS_HASH);
    assert.equal(entries[1].prevHash, entries[0].hash);
    assert.equal(ledger.verify().valid, true);
    assert.equal(ledger.verify().headHash, entries[1].hash);

    // Canonical serialization must distinguish BigInt from string
    assert.notEqual(canonicalSerialize({ v: 100n }), canonicalSerialize({ v: '100' }));
  });

  it('detects tampering: 1-cent modification, metadata alteration, deletion, and reordering', () => {
    const ledger = new CommissionLedger();
    ledger.recordCommission({
      accountId: 'partner-alpha',
      orderId: 'ord-1',
      period: '2026-01',
      effectiveDate: '2026-01-05',
      amountCents: 5_000n,
      metadata: { tier: 'Base' },
    });
    ledger.recordCommission({
      accountId: 'partner-alpha',
      orderId: 'ord-2',
      period: '2026-01',
      effectiveDate: '2026-01-12',
      amountCents: 8_000n,
      metadata: { tier: 'Growth' },
    });
    ledger.recordPayout({
      accountId: 'partner-alpha',
      period: '2026-01',
      effectiveDate: '2026-01-31',
      amountCents: 10_000n,
    });

    const original = ledger.getEntries().map((e) => ({ ...e, metadata: { ...e.metadata } }));
    assert.equal(verifyLedger(original).valid, true);

    // (a) Tamper 1 cent on entry #1
    const centTampered = original.map((e, idx) =>
      idx === 0 ? { ...e, amountCents: e.amountCents + 1n } : { ...e }
    );
    const resCent = verifyLedger(centTampered);
    assert.equal(resCent.valid, false);
    assert.equal(resCent.brokenAtSeq, 1);

    // (b) Tamper metadata on entry #2
    const metaTampered = original.map((e, idx) =>
      idx === 1 ? { ...e, metadata: { tier: 'Enterprise' } } : { ...e }
    );
    const resMeta = verifyLedger(metaTampered);
    assert.equal(resMeta.valid, false);
    assert.equal(resMeta.brokenAtSeq, 2);

    // (c) Delete middle entry
    const deleted = [original[0], original[2]];
    const resDel = verifyLedger(deleted);
    assert.equal(resDel.valid, false);
    assert.equal(resDel.brokenAtSeq, 2);

    // (d) Swap entry order
    const swapped = [original[1], original[0], original[2]];
    const resSwap = verifyLedger(swapped);
    assert.equal(resSwap.valid, false);
    assert.equal(resSwap.brokenAtSeq, 1);
  });

  it('offsets unpaid payable commission before generating any clawback debt', () => {
    const ledger = new CommissionLedger();
    ledger.recordCommission({
      accountId: 'partner-beta',
      orderId: 'ord-10',
      period: '2026-02',
      effectiveDate: '2026-02-10',
      amountCents: 10_000n,
    });

    // Clawback 4,000n while 10,000n is still unpaid -> pure offset, zero debt
    const res = ledger.recordClawback({
      accountId: 'partner-beta',
      orderId: 'ord-10',
      period: '2026-02',
      effectiveDate: '2026-02-18',
      amountCents: 4_000n,
    });

    assert.equal(res.offsetCents, 4_000n);
    assert.equal(res.debtCents, 0n);
    assert.equal(res.balanceAfter.payableCents, 6_000n);
    assert.equal(res.balanceAfter.clawbackDebtCents, 0n);
    assert.equal(res.entriesCreated[0].type, EntryType.CLAWBACK_OFFSET);
  });

  it('never drives paidCents negative; generates CLAWBACK_DEBT when clawback exceeds payableCents', () => {
    const ledger = new CommissionLedger();
    ledger.recordCommission({
      accountId: 'partner-gamma',
      orderId: 'ord-20',
      period: '2026-01',
      effectiveDate: '2026-01-10',
      amountCents: 10_000n,
    });
    // Pay out 8,000n, leaving 2,000n payable
    ledger.recordPayout({
      accountId: 'partner-gamma',
      period: '2026-01',
      effectiveDate: '2026-01-31',
      amountCents: 8_000n,
    });

    // Full order refund requires 10,000n clawback
    const res = ledger.recordClawback({
      accountId: 'partner-gamma',
      orderId: 'ord-20',
      period: '2026-02',
      effectiveDate: '2026-02-05',
      amountCents: 10_000n,
    });

    assert.equal(res.offsetCents, 2_000n);
    assert.equal(res.debtCents, 8_000n);
    assert.equal(res.overHistoricalEarned, false);
    assert.equal(res.balanceAfter.payableCents, 0n);
    assert.equal(res.balanceAfter.paidCents, 8_000n); // preserved >= 0n, never negative
    assert.equal(res.balanceAfter.clawbackDebtCents, 8_000n);
    assert.deepEqual(
      res.entriesCreated.map((e) => e.type),
      [EntryType.CLAWBACK_OFFSET, EntryType.CLAWBACK_DEBT]
    );
    assert.equal(ledger.verify().valid, true);
  });

  it('handles excess/over-refund clawback safely while flagging overHistoricalEarned', () => {
    const ledger = new CommissionLedger();
    ledger.recordCommission({
      accountId: 'partner-delta',
      orderId: 'ord-30',
      period: '2026-01',
      effectiveDate: '2026-01-10',
      amountCents: 5_000n,
    });
    ledger.recordPayout({
      accountId: 'partner-delta',
      period: '2026-01',
      effectiveDate: '2026-01-31',
      amountCents: 5_000n,
    });

    // Excessive clawback of 8,000n against 5,000n historical earned/paid
    const res = ledger.recordClawback({
      accountId: 'partner-delta',
      orderId: 'ord-30',
      period: '2026-02',
      effectiveDate: '2026-02-12',
      amountCents: 8_000n,
    });

    assert.equal(res.overHistoricalEarned, true);
    assert.equal(res.offsetCents, 0n);
    assert.equal(res.debtCents, 8_000n);
    assert.equal(res.balanceAfter.paidCents, 5_000n);
    assert.equal(res.balanceAfter.payableCents, 0n);
    assert.equal(res.balanceAfter.clawbackDebtCents, 8_000n);
  });

  it('auto-offsets pending clawback debt on subsequent earnings and supports direct repayment', () => {
    const ledger = new CommissionLedger({ autoOffsetDebt: true });
    ledger.recordCommission({
      accountId: 'partner-eps',
      orderId: 'ord-40',
      period: '2026-01',
      effectiveDate: '2026-01-05',
      amountCents: 5_000n,
    });
    ledger.recordPayout({
      accountId: 'partner-eps',
      period: '2026-01',
      effectiveDate: '2026-01-31',
      amountCents: 5_000n,
    });
    ledger.recordClawback({
      accountId: 'partner-eps',
      orderId: 'ord-40',
      period: '2026-02',
      effectiveDate: '2026-02-02',
      amountCents: 5_000n,
    });

    // New commission of 3,000n reduces debt from 5,000n -> 2,000n, payable remains 0n
    const earn1 = ledger.recordCommission({
      accountId: 'partner-eps',
      orderId: 'ord-41',
      period: '2026-02',
      effectiveDate: '2026-02-15',
      amountCents: 3_000n,
    });
    assert.equal(earn1.entriesCreated.length, 2);
    assert.equal(earn1.entriesCreated[1].type, EntryType.DEBT_OFFSET);
    assert.equal(earn1.balanceAfter.clawbackDebtCents, 2_000n);
    assert.equal(earn1.balanceAfter.payableCents, 0n);

    // Direct external repayment clears remaining 2,000n
    const repaid = ledger.repayDebt({
      accountId: 'partner-eps',
      period: '2026-02',
      effectiveDate: '2026-02-20',
      amountCents: 2_000n,
    });
    assert.equal(repaid.balanceAfter.clawbackDebtCents, 0n);
    assert.equal(repaid.balanceAfter.totalDebtRepaidCents, 5_000n);
    assert.equal(ledger.verify().valid, true);
  });

  it('rejects payout overdrafts and enforces hash verification on JSON import', () => {
    const ledger = new CommissionLedger();
    ledger.recordCommission({
      accountId: 'partner-zeta',
      orderId: 'ord-50',
      period: '2026-01',
      effectiveDate: '2026-01-10',
      amountCents: 1_000n,
    });
    assert.throws(
      () =>
        ledger.recordPayout({
          accountId: 'partner-zeta',
          period: '2026-01',
          effectiveDate: '2026-01-20',
          amountCents: 1_001n,
        }),
      RangeError
    );

    const exported = ledger.exportJSON();
    const restored = CommissionLedger.fromJSON(exported);
    assert.equal(restored.verify().valid, true);
    assert.equal(restored.getBalance('partner-zeta').payableCents, 1_000n);

    // Tamper the serialized JSON payload (1000 -> 9000)
    const tamperedJson = exported.replace('"1000"', '"9000"');
    assert.throws(() => CommissionLedger.fromJSON(tamperedJson), /verification failed/);
  });
});
