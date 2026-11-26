/**
 * @module money
 * Deterministic integer-cent primitives backed exclusively by JavaScript BigInt.
 * IEEE-754 floating-point numbers are strictly rejected to eliminate rounding drift
 * and 53-bit precision loss.
 */

export const ZERO_CENTS = 0n;

/**
 * Assert that a value is strictly a BigInt integer representing cents.
 * @param {unknown} value
 * @param {string} [label='amountCents']
 * @returns {bigint}
 */
export function assertCents(value, label = 'amountCents') {
  if (typeof value !== 'bigint') {
    throw new TypeError(
      `${label} must be a bigint representing integer cents; received ${typeof value}`
    );
  }
  return value;
}

/**
 * Assert that a value is a non-negative BigInt cent amount (>= 0n).
 * @param {unknown} value
 * @param {string} [label='amountCents']
 * @returns {bigint}
 */
export function assertNonNegativeCents(value, label = 'amountCents') {
  const cents = assertCents(value, label);
  if (cents < 0n) {
    throw new RangeError(`${label} must be non-negative (>= 0n); received ${cents}n`);
  }
  return cents;
}

/**
 * Assert that a value is a strictly positive BigInt cent amount (> 0n).
 * @param {unknown} value
 * @param {string} [label='amountCents']
 * @returns {bigint}
 */
export function assertPositiveCents(value, label = 'amountCents') {
  const cents = assertCents(value, label);
  if (cents <= 0n) {
    throw new RangeError(`${label} must be strictly positive (> 0n); received ${cents}n`);
  }
  return cents;
}

/**
 * Coerce a bigint, safe integer number, or integer string (in cents) to BigInt.
 * Rejects floats, unsafe integers (> 2^53 - 1 as number), and decimal strings so
 * major-unit vs minor-unit ambiguity can never occur silently.
 * @param {bigint | number | string} input
 * @param {string} [label='amountCents']
 * @returns {bigint}
 */
export function toCents(input, label = 'amountCents') {
  if (typeof input === 'bigint') {
    return input;
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || !Number.isInteger(input)) {
      throw new TypeError(
        `${label} as a number must be an integer (cents); received ${input}. Pass a bigint or use parseMajorToCents() for decimal currency strings.`
      );
    }
    if (!Number.isSafeInteger(input)) {
      throw new RangeError(
        `${label} exceeds Number.MAX_SAFE_INTEGER (${input}); pass a bigint literal or integer string to avoid 53-bit precision loss.`
      );
    }
    return BigInt(input);
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new TypeError(
        `${label} string must be a base-10 integer cent string; received ${JSON.stringify(input)}. Use parseMajorToCents() for decimal amounts.`
      );
    }
    return BigInt(trimmed);
  }
  throw new TypeError(`${label} cannot be coerced to bigint cents from ${typeof input}`);
}

/**
 * Parse a decimal currency string in major units (e.g. "123.45", "-0.09") directly
 * into BigInt minor units without touching IEEE-754 floats.
 * Supports arbitrary precision well beyond 2^53.
 * @param {string} decimalStr
 * @param {number} [decimals=2]
 * @returns {bigint}
 */
export function parseMajorToCents(decimalStr, decimals = 2) {
  if (typeof decimalStr !== 'string') {
    throw new TypeError(`decimalStr must be a string; received ${typeof decimalStr}`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals must be an integer between 0 and 18; received ${decimals}`);
  }

  const trimmed = decimalStr.trim();
  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    throw new SyntaxError(`Invalid decimal currency string: ${JSON.stringify(decimalStr)}`);
  }

  const sign = match[1] === '-' ? -1n : 1n;
  const wholePart = match[2];
  const fracPart = match[3] ?? '';

  if (fracPart.length > decimals) {
    throw new RangeError(
      `Decimal string ${JSON.stringify(decimalStr)} has ${fracPart.length} fractional digits, exceeding scale ${decimals}`
    );
  }

  const paddedFrac = fracPart.padEnd(decimals, '0');
  const scaleFactor = 10n ** BigInt(decimals);
  const wholeCents = BigInt(wholePart) * scaleFactor;
  const fracCents = paddedFrac.length > 0 ? BigInt(paddedFrac) : 0n;

  return sign * (wholeCents + fracCents);
}

/**
 * Format BigInt cents into a fixed-point major-unit currency string using pure BigInt math.
 * @param {bigint} amountCents
 * @param {object} [options]
 * @param {string} [options.currency=''] Prefix symbol such as '$' or 'CNY '
 * @param {boolean} [options.showPlus=false]
 * @param {number} [options.decimals=2]
 * @param {boolean} [options.grouping=false] Insert thousands separators in whole part
 * @returns {string}
 */
export function formatCents(amountCents, options = {}) {
  const cents = assertCents(amountCents, 'amountCents');
  const {
    currency = '',
    showPlus = false,
    decimals = 2,
    grouping = false,
  } = options;

  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals must be an integer between 0 and 18; received ${decimals}`);
  }

  const isNegative = cents < 0n;
  const abs = isNegative ? -cents : cents;
  const scaleFactor = 10n ** BigInt(decimals);
  const whole = abs / scaleFactor;
  const frac = abs % scaleFactor;

  let wholeStr = whole.toString();
  if (grouping) {
    wholeStr = wholeStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  const signPrefix = isNegative ? '-' : showPlus && cents > 0n ? '+' : '';
  if (decimals === 0) {
    return `${signPrefix}${currency}${wholeStr}`;
  }
  const fracStr = frac.toString().padStart(decimals, '0');
  return `${signPrefix}${currency}${wholeStr}.${fracStr}`;
}

export function addCents(a, b) {
  return assertCents(a, 'a') + assertCents(b, 'b');
}

export function subCents(a, b) {
  return assertCents(a, 'a') - assertCents(b, 'b');
}

export function sumCents(values) {
  let total = 0n;
  for (const val of values) {
    total += assertCents(val, 'item');
  }
  return total;
}

export function absCents(a) {
  const cents = assertCents(a, 'a');
  return cents < 0n ? -cents : cents;
}

export function minCents(a, b) {
  const ca = assertCents(a, 'a');
  const cb = assertCents(b, 'b');
  return ca <= cb ? ca : cb;
}

export function maxCents(a, b) {
  const ca = assertCents(a, 'a');
  const cb = assertCents(b, 'b');
  return ca >= cb ? ca : cb;
}

export function cmpCents(a, b) {
  const ca = assertCents(a, 'a');
  const cb = assertCents(b, 'b');
  if (ca < cb) return -1;
  if (ca > cb) return 1;
  return 0;
}
