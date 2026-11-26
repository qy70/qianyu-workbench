import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ZERO_CENTS,
  assertCents,
  assertNonNegativeCents,
  assertPositiveCents,
  toCents,
  parseMajorToCents,
  formatCents,
  addCents,
  subCents,
  sumCents,
} from '../src/money.mjs';

describe('money (BigInt integer cents)', () => {
  it('handles 0n boundary and basic integer-cent arithmetic', () => {
    assert.equal(ZERO_CENTS, 0n);
    assert.equal(assertNonNegativeCents(0n), 0n);
    assert.throws(() => assertPositiveCents(0n), RangeError);
    assert.equal(addCents(0n, 150n), 150n);
    assert.equal(subCents(150n, 200n), -50n);
    assert.equal(sumCents([0n, 100n, -25n, 25n]), 100n);
  });

  it('strictly rejects IEEE-754 floats and unsafe integers', () => {
    assert.throws(() => assertCents(19.99), TypeError);
    assert.throws(() => assertCents(100), TypeError);
    assert.throws(() => toCents(19.99), TypeError);
    assert.throws(() => toCents(Number.NaN), TypeError);
    assert.throws(() => toCents(Number.POSITIVE_INFINITY), TypeError);
    // 2^53 is outside Number.isSafeInteger
    assert.throws(() => toCents(9007199254740992), RangeError);
    assert.throws(() => toCents('12.34'), TypeError);
  });

  it('preserves exact precision well beyond 2^53 without rounding drift', () => {
    // 90,071,992,547,409.93 in major units -> 9,007,199,254,740,993 cents (> MAX_SAFE_INTEGER)
    const parsed = parseMajorToCents('9007199254740993.07');
    assert.equal(parsed, 900719925474099307n);

    // Extremely large BigInt: 10^22 cents + 1 cent
    const huge = 10_000_000_000_000_000_000_001n;
    assert.equal(
      formatCents(huge, { currency: '$', grouping: true }),
      '$100,000,000,000,000,000,000.01'
    );
    const roundTripped = parseMajorToCents('100000000000000000000.01');
    assert.equal(roundTripped, huge);
  });

  it('parses and formats negative major-unit strings and validates scale limits', () => {
    assert.equal(parseMajorToCents('-0.05'), -5n);
    assert.equal(parseMajorToCents('+42'), 4200n);
    assert.equal(formatCents(-5n, { currency: '$' }), '-$0.05');
    assert.equal(formatCents(1250n, { currency: '$', showPlus: true }), '+$12.50');
    assert.throws(() => parseMajorToCents('1.234'), RangeError);
    assert.throws(() => parseMajorToCents('abc'), SyntaxError);
  });
});
