import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TierMode,
  validateTiers,
  calculateTieredCommission,
} from '../src/tiers.mjs';
import { sumCents } from '../src/money.mjs';
import { RoundingMode } from '../src/rounding.mjs';

const STANDARD_TIERS = [
  { name: 'Base', upToCents: 100_000n, bps: 300n },      // 0 - $1,000.00 -> 3.00%
  { name: 'Growth', upToCents: 500_000n, bps: 500n },    // $1,000.01 - $5,000.00 -> 5.00%
  { name: 'Enterprise', upToCents: null, bps: 800n },    // > $5,000.00 -> 8.00%
];

describe('tiered commission engine (marginal & flat)', () => {
  it('returns 0n commission for 0n order amount without changing cumulative volume', () => {
    const resMarginal = calculateTieredCommission({
      previousVolumeCents: 100_000n,
      orderAmountCents: 0n,
      tiers: STANDARD_TIERS,
      mode: TierMode.MARGINAL,
    });
    assert.equal(resMarginal.commissionCents, 0n);
    assert.equal(resMarginal.newVolumeCents, 100_000n);
    assert.equal(resMarginal.breakdown.length, 0);

    const resFlat = calculateTieredCommission({
      previousVolumeCents: 100_000n,
      orderAmountCents: 0n,
      tiers: STANDARD_TIERS,
      mode: TierMode.FLAT,
    });
    assert.equal(resFlat.commissionCents, 0n);
  });

  it('handles exact tier boundaries consistently (inclusive upper bound)', () => {
    // Exactly at $1,000.00 boundary -> stays in Base (300 bps = 3%)
    const atBoundary = calculateTieredCommission({
      previousVolumeCents: 0n,
      orderAmountCents: 100_000n,
      tiers: STANDARD_TIERS,
      mode: TierMode.MARGINAL,
    });
    assert.equal(atBoundary.commissionCents, 3_000n);
    assert.equal(atBoundary.breakdown.length, 1);
    assert.equal(atBoundary.breakdown[0].tierName, 'Base');

    // +1 cent crosses into Growth (500 bps = 5%) -> 1n * 500 / 10000 = 0.05 -> 0n half-up
    const oneCentOver = calculateTieredCommission({
      previousVolumeCents: 100_000n,
      orderAmountCents: 1n,
      tiers: STANDARD_TIERS,
      mode: TierMode.MARGINAL,
      roundingMode: RoundingMode.HALF_UP,
    });
    assert.equal(oneCentOver.breakdown[0].tierName, 'Growth');
    assert.equal(oneCentOver.commissionCents, 0n);

    // Same 1 cent with ceil rounds up to 1n
    const oneCentCeil = calculateTieredCommission({
      previousVolumeCents: 100_000n,
      orderAmountCents: 1n,
      tiers: STANDARD_TIERS,
      mode: TierMode.MARGINAL,
      roundingMode: RoundingMode.CEIL,
    });
    assert.equal(oneCentCeil.commissionCents, 1n);

    // Flat mode exactly at $5,000.00 boundary stays in Growth (5%), +1 cent jumps to Enterprise (8%)
    const flatAtCap = calculateTieredCommission({
      previousVolumeCents: 400_000n,
      orderAmountCents: 100_000n,
      tiers: STANDARD_TIERS,
      mode: TierMode.FLAT,
    });
    assert.equal(flatAtCap.breakdown[0].tierName, 'Growth');
    assert.equal(flatAtCap.commissionCents, 5_000n);

    const flatJustOver = calculateTieredCommission({
      previousVolumeCents: 500_000n,
      orderAmountCents: 100_000n,
      tiers: STANDARD_TIERS,
      mode: TierMode.FLAT,
    });
    assert.equal(flatJustOver.breakdown[0].tierName, 'Enterprise');
    assert.equal(flatJustOver.commissionCents, 8_000n);
  });

  it('splits marginal orders spanning all three brackets and preserves slice sum', () => {
    // Previous volume: $500.00 (50,000n). Order: $6,000.00 (600,000n). New total: $6,500.00 (650,000n).
    // Slices:
    // - Base (50,000 -> 100,000): 50,000n @ 3% = 1,500n
    // - Growth (100,000 -> 500,000): 400,000n @ 5% = 20,000n
    // - Enterprise (500,000 -> 650,000): 150,000n @ 8% = 12,000n
    const res = calculateTieredCommission({
      previousVolumeCents: 50_000n,
      orderAmountCents: 600_000n,
      tiers: STANDARD_TIERS,
      mode: TierMode.MARGINAL,
    });
    assert.equal(res.breakdown.length, 3);
    assert.equal(sumCents(res.breakdown.map((b) => b.sliceAmountCents)), 600_000n);
    assert.equal(res.commissionCents, 33_500n);
    assert.equal(sumCents(res.breakdown.map((b) => b.commissionCents)), res.commissionCents);
  });

  it('supports retroactive flat tier recalculation across cumulative volume', () => {
    // Order 1: 80,000n @ 3% = 2,400n
    const first = calculateTieredCommission({
      previousVolumeCents: 0n,
      orderAmountCents: 80_000n,
      tiers: STANDARD_TIERS,
      mode: TierMode.FLAT,
      flatRetroactive: true,
      previousAccruedCents: 0n,
    });
    assert.equal(first.commissionCents, 2_400n);

    // Order 2: 40,000n pushes cumulative to 120,000n (Growth 5%).
    // Target cumulative = 120,000n * 5% = 6,000n; delta = 6,000n - 2,400n = 3,600n
    const second = calculateTieredCommission({
      previousVolumeCents: 80_000n,
      orderAmountCents: 40_000n,
      tiers: STANDARD_TIERS,
      mode: TierMode.FLAT,
      flatRetroactive: true,
      previousAccruedCents: first.commissionCents,
    });
    assert.equal(second.commissionCents, 3_600n);
    assert.equal(first.commissionCents + second.commissionCents, 6_000n);
  });

  it('handles >2^53 volumes and rejects malformed tier schedules', () => {
    const huge = 10_000_000_000_000_000_000n;
    const res = calculateTieredCommission({
      previousVolumeCents: 0n,
      orderAmountCents: huge,
      tiers: STANDARD_TIERS,
      mode: TierMode.MARGINAL,
    });
    // 100,000 * 3% + 400,000 * 5% + (huge - 500,000) * 8%
    const expected =
      3_000n + 20_000n + ((huge - 500_000n) * 800n) / 10_000n;
    assert.equal(res.commissionCents, expected);

    assert.throws(
      () => validateTiers([{ upToCents: 100n, bps: 300n }]),
      RangeError
    );
    assert.throws(
      () =>
        validateTiers([
          { upToCents: 200n, bps: 300n },
          { upToCents: 100n, bps: 500n },
          { upToCents: null, bps: 800n },
        ]),
      RangeError
    );
  });
});
