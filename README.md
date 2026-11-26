# integer-cent-ledger

> **Deterministic Integer-Cent Commission Ledger for Node.js (`BigInt`, zero dependencies, SHA-256 hash-chained).**
>
> **Core Engineering Principle:** *Financial math must be executed exclusively by deterministic code—LLMs may read, explain, and summarize ledger outputs, but must never compute monetary amounts.*

---

## Why This Exists

Modern AI workflows frequently connect LLMs to billing, affiliate payouts, and sales incentive pipelines. Letting a probabilistic language model—or even IEEE-754 floating-point math—perform commission arithmetic introduces silent drift (`0.1 + 0.2 !== 0.3`), off-by-one-cent rounding discrepancies, un-auditable retroactive adjustments, and catastrophic 53-bit truncation on high-volume aggregations.

`integer-cent-ledger` enforces a strict **read-only LLM boundary**:
1. **LLM reads, never computes** — Deterministic functions own every cent, basis point, tier transition, split remainder, and clawback balance; AI agents consume immutable receipts and balances.
2. **Integer cents via `BigInt` only** — Floating-point `number` inputs are rejected at runtime. Arbitrary precision holds beyond `Number.MAX_SAFE_INTEGER` ($2^{53} - 1$).
3. **Recomputable history** — Policies are frozen version snapshots resolved strictly by transaction date; cross-month recalculations replay order streams deterministically and emit explicit delta postings.
4. **Tamper-evident audit trail** — Every posting appends to an immutable SHA-256 `prevHash`-linked ledger with non-negative payout protection (`CLAWBACK_DEBT` receivables instead of negative paid balances).

---

## Architecture

```mermaid
flowchart LR
    Orders["Orders & Refunds<br/>(BigInt cents + ISO Date)"] --> Policy["PolicyRegistry<br/>(Immutable Date Snapshots)"]
    Policy --> Tiers["Tier Engine<br/>(Marginal / Flat + Configurable Rounding)"]
    Tiers --> Recalc["Cross-Month Recalculator<br/>(Cumulative Carryover + Deltas)"]
    Tiers --> Installments["Installment Splitter<br/>(Exact Cent Conservation)"]
    Recalc --> Ledger["Append-Only CommissionLedger<br/>(Clawback Debt Guard + SHA-256 Chain)"]
    Installments --> Ledger
    Ledger --> Verify["verifyLedger()<br/>(Tamper Detection)"]
    Ledger -. "Read-only JSON / Balances" .-> LLM["LLM / Agent Layer<br/>(Explains & Summarizes Only)"]
```

---

## Comparison: `integer-cent-ledger` vs. Alternatives

| Dimension | IEEE-754 `number` (Float64) | Arbitrary-Precision `Decimal` Libs | `integer-cent-ledger` (`BigInt` Cents) |
|---|---|---|---|
| **Precision Guarantee** | Fails (`0.1 + 0.2 = 0.30000000000000004`); truncates above $2^{53}-1$ | Exact decimal representation | **Exact integer arithmetic**; arbitrary magnitude via native `BigInt` |
| **External Dependencies** | None | Requires third-party runtime packages (`decimal.js`, `big.js`, etc.) | **Zero dependencies** (pure Node.js >=18 ESM + `node:crypto`) |
| **Unit Ambiguity Risk** | High (dollars vs. cents easily mixed) | Moderate (string/scale mismatches) | **Eliminated** (strict `bigint` minor units; explicit `parseMajorToCents`) |
| **Domain Accounting Rules** | DIY | DIY (math primitive only) | **Built-in** (bps rounding, marginal/flat tiers, installment conservation, clawback debt, cross-month deltas) |
| **Auditability** | None | None | **Native SHA-256 hash chain** + deterministic canonical serialization |

---

## Installation & Quick Start

Requires **Node.js >= 18.0.0** (ESM, zero third-party packages).

```bash
git clone https://github.com/qy70/integer-cent-ledger.git
cd integer-cent-ledger
npm test
npm run demo
```

---

## API Examples

### 1. Strict Integer-Cent Primitives & Basis Points

```js
import {
  parseMajorToCents,
  formatCents,
  applyBps,
  RoundingMode,
} from 'integer-cent-ledger';

const volume = parseMajorToCents('90071992547409.93'); // 9007199254740993n (> 2^53)
const fee = applyBps(volume, 125n, RoundingMode.HALF_UP); // 1.25%

console.log(formatCents(fee, { currency: '$', grouping: true }));
// => "$1,125,899,906,842.62"
```

> **Rounding Semantics:**
> - `half-up` *(default)*: Symmetric round-half-away-from-zero (`0.5 -> 1`, `-0.5 -> -1`) so reversals exactly offset original postings.
> - `floor` / `ceil`: Directed rounding toward $-\infty$ or $+\infty$.
> - `half-even` *(aliases: `'bankers'`, `'banker'`)*: Ties round to the nearest even cent to eliminate statistical bias.

### 2. Versioned Policy Snapshots & Tiered Commission

```js
import {
  createPolicyRegistry,
  calculateTieredCommission,
  TierMode,
} from 'integer-cent-ledger';

const registry = createPolicyRegistry([
  {
    version: '2026-Q1',
    effectiveFrom: '2026-01-01',
    mode: TierMode.MARGINAL,
    tiers: [
      { name: 'Starter', upToCents: 100_000n, bps: 300n }, // 3% up to $1,000
      { name: 'Growth', upToCents: 500_000n, bps: 500n },  // 5% up to $5,000
      { name: 'Scale', upToCents: null, bps: 800n },       // 8% above $5,000
    ],
  },
]);

const policy = registry.resolve('2026-02-14');
const result = calculateTieredCommission({
  previousVolumeCents: 50_000n,
  orderAmountCents: 600_000n,
  tiers: policy.tiers,
  mode: policy.mode,
  roundingMode: policy.roundingMode,
});
// result.commissionCents === 33_500n ($335.00 across all 3 marginal brackets)
```

### 3. Deterministic Installment Splitting

```js
import { splitCommissionInstallments, RemainderRule } from 'integer-cent-ledger';

const schedule = splitCommissionInstallments(10_001n, [30n, 30n, 40n], {
  remainderRule: RemainderRule.LARGEST_REMAINDER, // also: 'first', 'last', 'tail-absorb'
});
// Sum of all installment amountCents is strictly invariant: 10_001n
```

### 4. Cross-Month Recalculation, Clawback Debt & Hash-Chained Audit

```js
import {
  CommissionLedger,
  settleMonthlyPeriods,
  recalculateFromMonth,
  verifyLedger,
} from 'integer-cent-ledger';

const ledger = new CommissionLedger({ autoOffsetDebt: true });
const initial = settleMonthlyPeriods({ accountId: 'partner-1', orders, policyRegistry: registry });

// Post earnings & pay out Jan/Feb ...
// Later, a Jan order is refunded: recalculate Jan -> forward months and post delta entries
const recalc = recalculateFromMonth({
  accountId: 'partner-1',
  startPeriod: '2026-01',
  updatedOrders,
  previousSettlement: initial,
  policyRegistry: registry,
  ledger,
  effectiveDate: '2026-03-05',
});

// Paid commission never drops below 0n; excess clawback emits CLAWBACK_DEBT entries
console.log(ledger.getBalance('partner-1'));
console.log(verifyLedger(ledger.getEntries())); // { valid: true, entryCount: ..., headHash: '...' }
```

---

## Module Overview

| File | Responsibility |
|---|---|
| `src/money.mjs` | `BigInt` cent assertions, float/unsafe-integer rejection, lossless decimal parsing & formatting |
| `src/rounding.mjs` | Single-step `mulDivRound`, `applyBps`, and `half-up` / `floor` / `ceil` / `half-even` rounding |
| `src/tiers.mjs` | Cumulative `marginal` and `flat` (incremental or retroactive) tier engine |
| `src/policy.mjs` | Immutable policy snapshot registry resolved by calendar/UTC effective timestamp |
| `src/installments.mjs` | Exact-sum proportional and equal installment splitting with deterministic remainder rules |
| `src/ledger.mjs` | Append-only SHA-256 hash-chained ledger, non-negative payout protection, `CLAWBACK_DEBT`, JSON export/import |
| `src/recalc.mjs` | Continuous/monthly settlement replay and cross-month delta adjustment generator |

---

## Ideal Use Cases

- **AI Agent Tooling & Guardrails**: Deterministic calculation backend invoked by AI assistants that must read/explain payouts without ever performing arithmetic in token space.
- **SaaS Partner, Affiliate & Channel Payouts**: Multi-tier revenue-share pipelines subject to delayed refunds, partial cancellations, and split disbursements.
- **Compliance & Financial Audit Trails**: Tamper-evident append-only ledgers where every adjustment delta and policy version can be cryptographically verified.

---

## License

[MIT](./LICENSE) © 2026 Qianyu
