import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicyRegistry, parseEffectiveTimestamp } from '../src/policy.mjs';
import { TierMode } from '../src/tiers.mjs';
import { RoundingMode } from '../src/rounding.mjs';

describe('versioned policy snapshots', () => {
  it('resolves active policy strictly by order effective date regardless of registration order', () => {
    const registry = createPolicyRegistry([
      {
        version: 'v2-2026-04',
        effectiveFrom: '2026-04-01',
        mode: TierMode.FLAT,
        roundingMode: RoundingMode.HALF_EVEN,
        tiers: [
          { name: 'Standard', upToCents: 200_000n, bps: 400n },
          { name: 'Pro', upToCents: null, bps: 700n },
        ],
      },
    ]);

    // Register an earlier historical policy later
    registry.register({
      version: 'v1-2026-01',
      effectiveFrom: '2026-01-01',
      mode: TierMode.MARGINAL,
      roundingMode: RoundingMode.HALF_UP,
      tiers: [
        { name: 'Base', upToCents: 100_000n, bps: 300n },
        { name: 'Scale', upToCents: null, bps: 600n },
      ],
    });

    // Historical order in February still uses v1-2026-01
    const febPolicy = registry.resolve('2026-02-15');
    assert.equal(febPolicy.version, 'v1-2026-01');
    assert.equal(febPolicy.mode, TierMode.MARGINAL);

    // Order right before April cutoff stays on v1
    const mar31Policy = registry.resolve('2026-03-31T23:59:59Z');
    assert.equal(mar31Policy.version, 'v1-2026-01');

    // Order exactly on April 1 switches to v2
    const apr1Policy = registry.resolve('2026-04-01');
    assert.equal(apr1Policy.version, 'v2-2026-04');
    assert.equal(apr1Policy.mode, TierMode.FLAT);
  });

  it('rejects invalid calendar dates, naive timestamps, and out-of-range dates', () => {
    const registry = createPolicyRegistry([
      {
        version: 'v1',
        effectiveFrom: '2026-01-01',
        tiers: [{ upToCents: null, bps: 500n }],
      },
    ]);

    assert.throws(() => registry.resolve('2025-12-31'), RangeError);
    assert.throws(() => parseEffectiveTimestamp('2026-02-30'), RangeError);
    assert.throws(() => parseEffectiveTimestamp('2026-01-01T10:00:00'), RangeError);
  });

  it('freezes policy snapshots and blocks duplicate versions or effective dates', () => {
    const registry = createPolicyRegistry();
    const snap = registry.register({
      version: 'v1',
      effectiveFrom: '2026-01-01',
      tiers: [{ upToCents: null, bps: 500n }],
    });

    assert.equal(Object.isFrozen(snap), true);
    assert.equal(Object.isFrozen(snap.tiers), true);
    assert.equal(Object.isFrozen(snap.tiers[0]), true);

    assert.throws(
      () =>
        registry.register({
          version: 'v1',
          effectiveFrom: '2026-02-01',
          tiers: [{ upToCents: null, bps: 500n }],
        }),
      RangeError
    );

    assert.throws(
      () =>
        registry.register({
          version: 'v1-dup-time',
          effectiveFrom: '2026-01-01T00:00:00Z',
          tiers: [{ upToCents: null, bps: 500n }],
        }),
      RangeError
    );
  });
});
