# integer-cent-ledger（中文简版）

> **零依赖、基于 `BigInt` 整数分的确定性阶梯佣金账本（Node.js ESM）**
>
> **核心工程原则：金额计算必须由确定性代码完成，大模型只读不算账。**

---

## 核心特性

1. **全量 `BigInt` 整数分**：严格拒绝 IEEE-754 浮点数与超过 $2^{53}-1$ 的不安全 `number`，无精度丢失或浮点漂移，支持任意超大交易额。
2. **阶梯佣金与可配置舍入**：支持按累计成交额分档的 `marginal`（边际累进）与 `flat`（整档/可选全期溯及）两种模式；统一采用 `BigInt` 基点（bps）运算，默认对称 `half-up`（四舍五入），可选 `floor`、`ceil`、`half-even`（银行家舍入）。
3. **政策版本快照**：按订单生效日期匹配不可变政策快照，历史订单回算严格沿用下单当时生效的版本，不受后续政策变动污染。
4. **跨月回算与差额分录**：当某月订单被修改或退款时，自动重算该月及后续所有受累计基数影响的月份，输出精确的月度差额分录（`ADJUSTMENT_DELTA`）。
5. **确定性分期拆分**：按权重或均分拆分金额，严格保证各分期之和恒等于总额（支持 `largest-remainder`、`first`、`last`、`tail-absorb` 四种余数规则）。
6. **防负已付保护与待追回债务**：发生退款追回（Clawback）时，优先抵扣待发放余额；若会触及已付佣金导致负数，绝不使已付为负，而是生成 `CLAWBACK_DEBT` 待追回债务分录，并支持后续新佣金自动抵扣或外部还款。
7. **Append-Only SHA-256 Hash 链**：每条分录基于类型安全的规范化序列化绑定 `prevHash`，任何 1 分钱或字段篡改均可由 `verifyLedger()` 精准定位。

---

## 快速运行

环境要求：**Node.js >= 18.0.0**（零外部依赖）。

```bash
# 运行全部单元测试（node:test）
node --test

# 运行端到端示例
node examples/demo.mjs
```

---

## 目录结构

```text
src/
  ├── index.mjs         # 统一导出入口
  ├── money.mjs         # BigInt 分校验、防浮点守卫、字符串解析与格式化
  ├── rounding.mjs      # 基点 bps 计算与 half-up / floor / ceil / half-even 舍入
  ├── tiers.mjs         # 边际累进 (marginal) 与整档 (flat) 阶梯引擎
  ├── policy.mjs        # 不可变政策版本快照注册表
  ├── installments.mjs  # 总额守恒的分期拆分引擎
  ├── ledger.mjs        # Append-only 账本、SHA-256 哈希链与 Clawback 债务机制
  └── recalc.mjs        # 月度结算与跨月回算差额生成器
examples/
  └── demo.mjs          # 完整端到端演示脚本
test/                   # node:test 边界与集成测试套件
```

---

## 开源协议

[MIT License](./LICENSE) © 2026 Qianyu
