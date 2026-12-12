<h1 align="center">千羽私域工作台（Qianyu Workbench · <code>v1.5.0</code>）</h1>

<p align="center">
  <strong>人机分工与人工终审确认的内部运营工作台 &amp; 确定性 BigInt 整数分账引擎</strong><br>
  AI 负责语义理解与拟稿 · 确定性代码掌控客户身份、资金账本与三方同步写操作
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp;·&nbsp; 简体中文
</p>

<p align="center">
  <a href="https://ssrqy.cn/projects/operations/"><img src="https://img.shields.io/badge/在线交互沙盒-ssrqy.cn%2Fprojects%2Foperations-2f6fed?style=flat-square" alt="在线交互沙盒"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/开源账本引擎-MIT_协议-27272a?style=flat-square" alt="MIT 协议"></a>
  <img src="https://img.shields.io/badge/运行依赖-零依赖_ES_BigInt-27272a?style=flat-square" alt="零依赖">
</p>

> **产品与开源边界说明：** **千羽私域工作台（`v1.5.0`）** 是将客户接待、渠道结算、分层知识库与专属助理整合进一体的桌面业务系统——可在浏览器免安装体验全部 18 页交互演练：[**ssrqy.cn/projects/operations/**](https://ssrqy.cn/projects/operations/)。本仓库遵循 MIT 协议公开其**零依赖确定性资金账本核心**（`src/`：`BigInt` 整数分金额、版本化政策快照、跨月退款重算、佣金追回与 SHA-256 哈希链审计账本）及架构说明；完整内部 Electron 壳与业务接口适配器不在此仓公开分发。

---

## 商业脱敏实机界面

<table>
  <tr>
    <td align="center" width="33%">
      <img src="assets/screenshots/wb-wecom.webp" alt="企微工作台与人工确认拟稿" width="100%"><br>
      <sub><strong>企微接待与人工审稿台</strong><br>AI 生成候选回复，外发前必须由人点确认</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/wb-channels.webp" alt="渠道成交与分佣结算台账" width="100%"><br>
      <sub><strong>确定性渠道账本与结算</strong><br>SQLite <code>BEGIN IMMEDIATE</code> + <code>BigInt</code> 整数分账</sub>
    </td>
    <td align="center" width="33%">
      <img src="assets/screenshots/wb-xiaoyu.webp" alt="按项目与角色隔离的专属助理" width="100%"><br>
      <sub><strong>按项目/角色隔离的 AI 助理</strong><br>客服 / 朋友圈 / 小羽独立人设与记忆域</sub>
    </td>
  </tr>
</table>

---

## 核心工程取舍：让确定性代码守住每一分钱与每次外发

| 业务模块 | 大模型负责边界 | 确定性程序负责边界 |
| --- | --- | --- |
| **客户接待与跟进** | 结合历史对话与已审核知识库起草候选回复、朋友圈文案 | 弱身份视觉截屏补证（SHA-256 帧去重防重复入账）、本地档案绑定与人工确认放行门禁 |
| **渠道回款与追回** | **严禁触碰任何金额计算或状态写入** | `SQLite WAL`（`BEGIN IMMEDIATE`）+ ES `BigInt` 整数分计算，冻结下单日政策快照、支持跨月退款差额与追回欠款（`CLAWBACK_DEBT`） |
| **多方文档协同** | 总结运营反馈为可执行调整提案 | 按 50 块哈希实施三方 Diff 对账，保留人工手工编辑，拒绝静默覆盖 |
| **多角色记忆隔离** | 在各自风格下产出更贴合业务场景的文本 | 按 <code>(项目 × 角色)</code> 强制隔离风格记忆与模型供应商参数，防止串库串项目 |

在线直接体验完整 18 页业务演示（支持动态登记回款/退款重算）：[**ssrqy.cn/projects/operations/**](https://ssrqy.cn/projects/operations/)

---

## 开源确定性账本内核（`src/`，零第三方依赖 · MIT）

| 模块文件 | 核心职责 | 工程特性 |
| --- | --- | --- |
| [`src/money.mjs`](src/money.mjs) | `BigInt` 整数分货币原语 | 严格拒绝 IEEE-754 浮点数与非安全整数，彻底消除精度漂移 |
| [`src/rounding.mjs`](src/rounding.mjs) | 万分比基点可配舍入引擎 | 对称支持 `half-up`、`floor`、`ceil` 与银行家舍入 `half-even` |
| [`src/tiers.mjs`](src/tiers.mjs) | 边际递进与全额跃迁阶梯分佣 | 逐档舍入后求和，与合计后舍入可能相差一分或更多 |
| [`src/policy.mjs`](src/policy.mjs) | 生效日版本化政策快照容器 | 防止后期修改返佣档位回溯污染历史订单 |
| [`src/installments.mjs`](src/installments.mjs) | 分期付款与退款保总拆分 | 正向打款与负向退款均严格满足 `sum(parts) === totalCents` |
| [`src/recalc.mjs`](src/recalc.mjs) | 跨月累计重算引擎 | 自动将延后发生的退款传播至历史月份，算出精确当期净差额 |
| [`src/ledger.mjs`](src/ledger.mjs) | SHA-256 防篡改追加式审计账本 | 1 分钱改动或调序即破坏校验链；新入账优先自动冲抵 `CLAWBACK_DEBT` |

### 如何验证重复退款

在仓库根目录执行 `node examples/demo.mjs`。示例使用虚构订单，将 100.01 美元拆成 30、30、40.01 美元。跨月退款后还需追回 6 美元，重试同一事件新增分录为 0，待追回金额保持 6 美元。[查看回归测试](test/replay.test.mjs)

**旧账本升级。** 先备份原 JSON，核对最新已入账的结算快照，再进行首次写入。旧账本没有事件回执，若用退款前的快照重放已处理的退款，仍可能重复追款。应保留每次事件的原始请求用于重试。新版写入回执后，旧读写器无法打开新版 JSON。回退时需要恢复升级前备份并单独核对后续入账。

- 同一账户下的 `orderId` 去掉前后空格后必须唯一。重算须传入受影响月份的完整订单，遗漏的订单视为移除。
- 每个上游事件传入稳定的 `eventId`。相同请求重试返回 `replayed: true`、`postedDeltaCents: 0n` 和空分录。原计算差额仍会保留在 `totalDeltaCents`。同一事件编号用于不同请求会报错。省略编号时按快照变化等信息生成摘要，相同变化若确属两次事件，需分别指定编号。
- 首次写入信任调用方的初始快照。成功后将账本和 `fullPeriods` 一起保存，新事件须使用最新快照。不要用旧事件的重放结果回写快照。零金额的 `RECALCULATION` 回执随账本 JSON 导出和恢复。
- 批量写入只保证同一内存账本内原子提交。多进程接入须在共享数据库中使用事务、账户与事件联合唯一约束、快照版本校验。示例不产生外部付款。
- 可选的 `tail-absorb` 模式会限制每期金额的绝对值不超过剩余可分金额，最后一个正权重分期吸收尾差。

### 本地运行单元测试与演练（`Node >= 18`，免 `npm install`）

```bash
git clone https://github.com/qy70/qianyu-workbench.git
cd qianyu-workbench
node --test test/*.test.mjs
node examples/demo.mjs
```

---

## 许可边界说明

- 本仓库公开的 `src/`、`test/` 与 `examples/` 确定性账本核心采用 **[MIT License](LICENSE)** 开源。
- 完整的千羽私域工作台（`v1.5.0`）Electron 桌面外壳与内部系统适配器属于专有软件，不随本开源引擎仓库分发。
