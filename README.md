<h1 align="center">Qianyu Workbench (<code>v1.5.0</code>)</h1>

<p align="center">
  <strong>Human-in-the-Loop Operations Desktop Workbench &amp; Deterministic BigInt Ledger Engine</strong><br>
  Semantic AI Drafting · Strict Operator Sign-Off · Integer-Cent Commissions &amp; Clawbacks
</p>

<p align="center">
  English &nbsp;·&nbsp; <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://ssrqy.cn/en/projects/operations/"><img src="https://img.shields.io/badge/Interactive_Sandbox-ssrqy.cn%2Fen%2Fprojects%2Foperations-2f6fed?style=flat-square" alt="Interactive Sandbox"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/OSS_Ledger_Engine-MIT_License-27272a?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Runtime-Zero_Dependency_ES_BigInt-27272a?style=flat-square" alt="BigInt">
</p>

> **Product & Open-Source Boundary:** **Qianyu Workbench (`v1.5.0`)** is an internal Electron operations desktop system uniting customer workflows, channel accounting, knowledge bases, and role-scoped AI assistants — explore the interactive 18-view browser sandbox at [**ssrqy.cn/en/projects/operations/**](https://ssrqy.cn/en/projects/operations/). This repository publishes its **MIT-licensed zero-dependency deterministic ledger engine** (`src/`: ES `BigInt` integer-cent math, versioned commission policies, cross-month refund recalculation, clawbacks, and SHA-256 hash-chained audit logs) plus full system architecture specs; the Electron desktop shell and private business connectors stay private.

---

## Run the ledger locally

From this repository, run `node examples/demo.mjs` with Node.js 18 or later. No dependencies, credentials or model calls are needed. The synthetic example splits $100.01 into $30.00, $30.00 and $40.01, then recalculates three months after a refund. Retrying that refund leaves the $6.00 debt unchanged and creates no entries.

[Read the example](examples/demo.mjs) · [Inspect the retry tests](test/replay.test.mjs)

## Sanitized Desktop UI Preview

<table>
  <tr>
    <td align="center" width="33%">
      <img src="assets/screenshots/wb-wecom.webp" alt="Qianyu Workbench Customer Desk & Operator-Gated Drafts" width="100%"><br>
      <sub><strong>Customer Desk &amp; Human Review</strong><br>AI generates drafts; operator confirms every reply</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/wb-channels.webp" alt="Qianyu Workbench Channel Ledger & Receipts" width="100%"><br>
      <sub><strong>Deterministic Channel Ledger</strong><br>SQLite WAL + ES <code>BigInt</code> integer-cent settlements</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/wb-xiaoyu.webp" alt="Qianyu Workbench Scoped AI Assistant" width="100%"><br>
      <sub><strong>Role &amp; Project Scoped Assistant</strong><br>Isolated memory &amp; persona calibration per desk</sub>
    </td>
  </tr>
</table>

---

## Design Philosophy: LLMs Never Touch Money, IDs, or External Writes

| Subsystem | What the LLM Owns | What Deterministic Code Owns |
| --- | --- | --- |
| **Customer Reception** | Reads thread context + approved KB to compose reply drafts & Moments variants | Weak-identity image/OCR match (`reconcilePendingCaptures` SHA-256 dedup), operator preview, and manual confirmation gate |
| **Channel & Commissions** | Never parses payouts or performs arithmetic | `SQLite` `BEGIN IMMEDIATE` + ES `BigInt` integer-cent ledger, immutable policy snapshots, cross-month deltas & negative-balance clawback tracking |
| **Knowledge Sync** | Summarizes feedback into reviewable tuning proposals | 50-block 3-way Lark diff reconciliation preserving manual edits & preventing silent overwrites |
| **Multi-Role Isolation** | Separate tone & working conventions across Customer Desk, Moments & Assistant | Strict `(project_id, role_id)` memory/provider configuration scoping (zero cross-tenant or cross-project bleed) |

Try the live 18-module interactive browser simulation (including live net-receipt & commission recalculation): [**ssrqy.cn/en/projects/operations/**](https://ssrqy.cn/en/projects/operations/)

---

## Open-Source Core Engine (`src/`, Zero Dependencies, MIT)

| Module | Engineering Responsibility | Highlights |
| --- | --- | --- |
| [`src/money.mjs`](src/money.mjs) | Exact integer-cent currency arithmetic | Rejects IEEE-754 floats & unsafe integers; lossless beyond `Number.MAX_SAFE_INTEGER` |
| [`src/rounding.mjs`](src/rounding.mjs) | Configurable deterministic basis-points rounding | Supports `half-up`, `floor`, `ceil`, and `half-even` (banker's rounding) symmetrically |
| [`src/tiers.mjs`](src/tiers.mjs) | Progressive marginal & flat tier calculators | Rounds each marginal slice separately before adding the results |
| [`src/policy.mjs`](src/policy.mjs) | Temporal versioned commission policy registry | Immutable effective-date snapshots preventing retroactive policy drift |
| [`src/installments.mjs`](src/installments.mjs) | Penny-conserving multi-tranche splits | Ensures `sum(parts) === totalCents` for positive payouts & negative refunds alike |
| [`src/recalc.mjs`](src/recalc.mjs) | Cross-month cumulative recalculation | Propagates late refunds across historical billing periods into exact monthly deltas |
| [`src/ledger.mjs`](src/ledger.mjs) | Hash-chained append-only audit & clawback ledger | Links entries via SHA-256 `prevHash`, auto-offsets `CLAWBACK_DEBT` before payouts |

### Posting a refund safely

**Upgrading an existing ledger.** Back up the original JSON and reconcile the latest committed settlement before the first write. Older ledgers have no event receipts. Replaying an already applied refund with a pre-refund snapshot at migration can charge it again. Keep the original request for each retry. Once a new receipt is written, older readers cannot open that JSON. Restore the pre-upgrade backup for a rollback and reconcile later postings separately.

- Supply one row per trimmed `orderId` per account. Duplicate rows are rejected. Supply the complete replacement order set for the affected months. An omitted order is treated as removed.
- Use a stable `eventId` for each upstream change. Retrying the same request against the same ledger returns `replayed: true`, `postedDeltaCents: 0n` and no new entries. `totalDeltaCents` describes the calculation. Reusing an ID with a changed request is rejected. If omitted, a hash of the transition is used. Give separate events distinct IDs even if their amounts match.
- The first posting trusts your starting snapshot. Persist the ledger and returned `fullPeriods` together. New events must use the latest committed snapshot. Never overwrite it with the result of an old replay. Each new posting includes a zero-value `RECALCULATION` receipt which survives ledger JSON export and import.
- Batch updates are atomic inside a single in-memory ledger. Multiple processes still need a durable transaction, a unique account/event constraint and a snapshot version check in their shared store. No external payment is made here.
- Marginal commission rounds each tier separately. This can differ by a cent from rounding the combined amount. The optional `tail-absorb` split caps earlier shares at the remaining amount and gives the balance to the last positive weight.

### Run Verification Suite Locally (`Node >= 18`, Zero `npm install` Needed)

```bash
git clone https://github.com/qy70/qianyu-workbench.git
cd qianyu-workbench
node --test test/*.test.mjs
node examples/demo.mjs
```

---

## License

- The deterministic ledger modules (`src/`, `test/`, `examples/`) are licensed under the **[MIT License](LICENSE)**.
- The internal Electron desktop shell (`v1.5.0`) and private connector adapters are proprietary software and not distributed in this repository.
