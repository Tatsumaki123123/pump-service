# buyStages 配置说明

## 1. 旧配置还能用吗？

能。`firstBuy`、`multiBuy`、`secondBuy`、`thirdBuy` 仍受支持，既有线路无需迁移。它们对应阶段编号如下：

| 旧类型 | 新阶段编号 | 请求 type |
|---|---:|---|
| `firstBuy` | 1 | `first` 或 `stage1` |
| `multiBuy` | 2 | `multi` 或 `stage2` |
| `secondBuy` | 3 | `second` 或 `stage3` |
| `thirdBuy` | 4 | `third` 或 `stage4` |

旧配置可继续用布尔标记，也可用带 `enable` 和阶段选项的对象。例如：

```json
{
  "transferAmount": 0.1,
  "buyAmount": [0.01, 0.02],
  "firstBuy": {
    "enable": true,
    "isAxiom": true,
    "buyAmount": 0.01
  },
  "secondBuy": false
}
```

布尔写法（如 `firstBuy: true`）也仍兼容。旧格式中 `enable` 的含义照旧；新格式 `buyStages` 不使用 `enable`。

## 2. 新格式：使用 `buyStages`

当需要配置第 5 至第 10 阶段，或希望统一管理新配置时，可以使用 `buyStages`：

```json
{
  "transferAmount": 0.1,
  "buyStages": [
    { "stage": 1, "isAxiom": true, "buyAmount": 0.01 },
    { "stage": 10, "buyTimes": 2, "buyAmount": 0.01 }
  ]
}
```

这里表示该钱包参加阶段 1 和阶段 10；阶段 10 按每笔 `0.01 SOL` 下单两次。

### 字段规则

- `stage`：必填整数，范围 1–10。同一个钱包内不能重复；允许跳号。
- `buyAmount`：每个阶段必填，必须是正数或非空的正数数组，单位 SOL。不会回退到钱包级 `buyAmount`。数组表示从候选值中随机选一个金额，并非要分别买入多个金额。
- `buyTimes`：可选整数，范围 1–100，默认 1。设为 n 会为这个阶段生成 n 笔订单，每笔使用该阶段选出的金额。
- `isAxiom`、`isJup`、`isTrogan`、`isPadre` 等路由选项可按阶段配置。一般先取钱包级默认设置，再用阶段级值覆盖；线路级 `slippage` 优先于钱包或阶段滑点。
- 新格式不接受 `enable`。阶段条目存在即参与；移除条目即可停用，`"buyStages": []` 表示该钱包不参与买入。
- `buyStages` 最多 10 项，每项 stage 唯一。配置更新时会在保存前验证。

## 3. 新旧配置不能在同一个钱包项混用

新旧格式可以在**不同钱包**间并存。例如钱包 1 使用 `buyStages`，钱包 2 继续使用 `firstBuy`。

但同一个 `walletConfig` 对象中不能同时出现 `buyStages` 与任何一个旧买入字段（`firstBuy`、`multiBuy`、`secondBuy`、`thirdBuy`），即使旧字段值为 `false` 也会被视为混用并拒绝保存。

如果要把某一个钱包改成新格式，应先把该对象中的旧字段移除，再配置 `buyStages`。其余钱包可以保持原样，不需要整条线路一次性迁移。

## 4. 买入接口如何选择阶段

接口：`POST /v1/execute/buyToken`

必传 `tid` 和 `type`，可选 `walletAddress`。

### 执行一个阶段

```json
{ "tid": "任务编号", "type": "stage10" }
```

只执行阶段 10。附带活动钱包地址时，只处理指定钱包：

```json
{ "tid": "任务编号", "type": "stage10", "walletAddress": "活动钱包地址" }
```

### 按指定顺序执行多个阶段

```json
{ "tid": "任务编号", "type": ["stage10", "stage1"] }
```

按数组顺序先阶段 10，再阶段 1。可选 `walletAddress` 同样适用于数组请求。数组中不允许重复阶段；旧别名也会按同一编号判重，所以 `first` 与 `stage1` 不能同时出现。`all` 不能与其他阶段混在同一数组中。

### 执行全部已配置阶段

```json
{ "tid": "任务编号", "type": "all" }
```

新版阶段按编号升序执行，并跳过未配置阶段。纯旧格式线路仍保留既有 AMM 处理路径；只指定一个旧配置钱包时，`all` 保留原来首个匹配阶段单笔执行的行为。

## 5. firstWallet 与自动买入

`firstWallet` 是线路中的独立钱包设置，不是 `walletConfig` 中的普通活动钱包。其 `type` 可使用 `stage1` 至 `stage10` 或旧阶段名（包括 `firstBuy` 等旧别名）。批量执行 `all` 时，根据阶段和 `position` 插入该钱包；`position: "after"` 放在对应阶段的普通钱包之后。`isBundle: false` 时继续使用独立发送流程。

`autoSwap` 当前仍请求 `first`，即第 1 阶段；不会自动遍历十个阶段。卖出配置和卖出请求不因这次买入扩展而改变。

## 6. 余额展示与预算理解

新版钱包余额接口的 `buyAmountArr` 展示各阶段配置的金额候选，`buyAmount` 显示最大单笔候选金额；若 `buyStages` 为空，则 `buyAmount` 为 0、候选数组为空。它不是整轮买入总预算，也不包含手续费估算。旧配置的展示继续遵循既有规则。

## 7. 执行边界与常见错误

- 阶段之间不是原子操作：如果 `all` 的后续阶段失败，之前已提交的交易不会回滚。
- `buyTimes` 让同阶段拆成多笔订单；若 RPC 返回结果未知，应先核对链上原交易，避免盲目重发整组。
- 常见配置错误包括：stage 不在 1–10、同钱包阶段重复、缺少正数 `buyAmount`、空金额数组、`buyTimes` 非整数或超出 1–100、加入 `enable`，以及同一钱包新旧格式混用。
- 新旧配置都按钱包配置项顺序对应活动钱包；调整 `walletConfig` 顺序时，先确认每一项仍对应预期钱包。

## 8. 推荐迁移方式

不必迁移现有配置。若希望某个钱包启用新阶段，可先在测试线路上选一个钱包，将该钱包的旧阶段配置改为 `buyStages`，确认请求阶段、买入金额与余额展示符合预期后，再逐个调整其他钱包。迁移时仅移除该钱包对象中的旧买入字段；保留 `transferAmount`、`limit`、`price`、`fee` 等其他钱包配置。