/**
 * @module policy
 * Immutable commission policy version snapshots resolved strictly by effective date.
 * Guarantees historical orders always evaluate under the policy active when the order occurred.
 */

import { normalizeRoundingMode, RoundingMode } from './rounding.mjs';
import { normalizeTierMode, TierMode, validateTiers } from './tiers.mjs';

/**
 * Parse a YYYY-MM-DD date or full timezone-qualified ISO timestamp into UTC milliseconds.
 * Rejects invalid calendar dates (e.g. "2026-02-30") and naive local timestamps.
 *
 * @param {string | Date} input
 * @returns {{ timestampMs: number, iso: string }}
 */
export function parseEffectiveTimestamp(input) {
  if (input instanceof Date) {
    const ms = input.getTime();
    if (!Number.isFinite(ms)) {
      throw new RangeError('Invalid Date instance supplied for policy timestamp');
    }
    return { timestampMs: ms, iso: input.toISOString() };
  }

  if (typeof input !== 'string') {
    throw new TypeError(`Effective date must be an ISO string or Date; received ${typeof input}`);
  }

  const trimmed = input.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const ms = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    const check = new Date(ms);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      throw new RangeError(`Invalid calendar date: ${JSON.stringify(input)}`);
    }
    return { timestampMs: ms, iso: check.toISOString() };
  }

  // Require explicit UTC Z or offset (+/-HH:MM) on datetime strings
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    throw new RangeError(
      `Date string ${JSON.stringify(input)} must be YYYY-MM-DD or timezone-qualified ISO-8601`
    );
  }

  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Invalid ISO timestamp: ${JSON.stringify(input)}`);
  }
  return { timestampMs: ms, iso: new Date(ms).toISOString() };
}

/**
 * Deep-freeze and normalize a policy definition into an immutable snapshot.
 * @param {object} policyInput
 */
export function createPolicySnapshot(policyInput) {
  if (!policyInput || typeof policyInput !== 'object') {
    throw new TypeError('Policy definition must be an object');
  }

  const version = typeof policyInput.version === 'string' ? policyInput.version.trim() : '';
  if (!version) {
    throw new RangeError('Policy version must be a non-empty string');
  }

  const { timestampMs, iso } = parseEffectiveTimestamp(policyInput.effectiveFrom);
  const mode = normalizeTierMode(policyInput.mode ?? TierMode.MARGINAL);
  const roundingMode = normalizeRoundingMode(policyInput.roundingMode ?? RoundingMode.HALF_UP);
  const tiers = validateTiers(policyInput.tiers);
  const flatRetroactive = Boolean(policyInput.flatRetroactive);
  const description =
    typeof policyInput.description === 'string' ? policyInput.description.trim() : '';

  return Object.freeze({
    version,
    effectiveFrom: iso,
    effectiveAtMs: timestampMs,
    mode,
    roundingMode,
    flatRetroactive,
    tiers,
    description,
  });
}

/**
 * Versioned registry resolving active policy snapshots by transaction date.
 */
export class PolicyRegistry {
  #snapshots = [];
  #byVersion = new Map();

  /**
   * @param {Array<object>} [initialPolicies=[]]
   */
  constructor(initialPolicies = []) {
    if (!Array.isArray(initialPolicies)) {
      throw new TypeError('initialPolicies must be an array');
    }
    for (const p of initialPolicies) {
      this.register(p);
    }
  }

  /**
   * Register a new immutable policy version snapshot.
   * Rejects duplicate version IDs or colliding effective timestamps.
   * @param {object} policyInput
   */
  register(policyInput) {
    const snapshot = createPolicySnapshot(policyInput);

    if (this.#byVersion.has(snapshot.version)) {
      throw new RangeError(`Policy version ${JSON.stringify(snapshot.version)} is already registered`);
    }

    const collision = this.#snapshots.find((s) => s.effectiveAtMs === snapshot.effectiveAtMs);
    if (collision) {
      throw new RangeError(
        `Effective timestamp ${snapshot.effectiveFrom} collides with existing policy ${JSON.stringify(collision.version)}`
      );
    }

    this.#byVersion.set(snapshot.version, snapshot);
    this.#snapshots.push(snapshot);
    this.#snapshots.sort((a, b) => a.effectiveAtMs - b.effectiveAtMs);

    return snapshot;
  }

  /**
   * Resolve the active policy snapshot in force at `orderDate`.
   * @param {string | Date} orderDate
   */
  resolve(orderDate) {
    const { timestampMs, iso } = parseEffectiveTimestamp(orderDate);
    let active = null;

    // Binary search on ascending effectiveAtMs
    let low = 0;
    let high = this.#snapshots.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const candidate = this.#snapshots[mid];
      if (candidate.effectiveAtMs <= timestampMs) {
        active = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (!active) {
      throw new RangeError(`No active commission policy found for date ${iso}`);
    }
    return active;
  }

  /**
   * Retrieve an exact policy snapshot by version identifier.
   * @param {string} version
   */
  get(version) {
    const snapshot = this.#byVersion.get(version);
    if (!snapshot) {
      throw new RangeError(`Unknown policy version: ${JSON.stringify(version)}`);
    }
    return snapshot;
  }

  /**
   * Return all registered policy snapshots sorted chronologically.
   */
  list() {
    return Object.freeze([...this.#snapshots]);
  }
}

export function createPolicyRegistry(initialPolicies = []) {
  return new PolicyRegistry(initialPolicies);
}
