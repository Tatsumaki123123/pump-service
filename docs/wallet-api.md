# Wallet API

这几个接口用于查询 Axiom 交易钱包、获取执行钱包私钥，以及执行 SOL 转账或指定代币归集。

另外提供批量查询 SOL 余额接口。

默认服务地址：

```text
http://localhost:8899
```

所有接口均使用 `POST`，请求头需要设置：

```http
Content-Type: application/json
```

## 指定代币归集

```http
POST /v1/execute/sweepToken
Content-Type: application/json
```

`line` 为正整数线路 ID，`token` 为 Solana Mint 地址，不是代币符号或 ATA。接口支持两种模式：

**定向归集：只转指定来源钱包的全部代币余额。**

```json
{
  "line": 1,
  "token": "<代币 Mint 地址>",
  "sourceWalletAddresses": ["<来源钱包 A>", "<来源钱包 B>"],
  "targetWalletAddress": "<目标钱包 C>"
}
```

- `sourceWalletAddresses` 和 `targetWalletAddress` 必须同时传入。来源地址列表不能为空、不允许重复或包含目标地址；格式错误或未知字段返回 `400`，不会回退为全量归集。
- 目标必须是该线路当前批次的活动执行钱包（可从 `POST /v1/execute/getWallets` 取 `address`）。来源可选该批次的活动钱包或仍属于该批次的非活动钱包。目标不在当前批次、未激活，或任一来源不在当前批次时返回 `409`，不会先转其他钱包。
- 只查询和归集指定来源，按请求列表顺序执行。不依赖、不修改 `mainWallet` 和 `walletConfig`；原主钱包也可作为来源。`data.targetWalletAddress` 返回本次接收地址。

**全量归集：只传 `line` 和 `token`，行为不变。**

```json
{ "line": 1, "token": "<代币 Mint 地址>" }
```

此模式要求 `walletConfig` 中恰好一项为 `"mainWallet": true`，按当前批次活动钱包的 `wid`、`_id` 排序对应。活动钱包数与配置长度不一致时拒绝转账。扫描当前批次除主钱包外的执行钱包（含非活动钱包）。`data.mainWallet` 返回接收地址。

**两种模式共用的规则：**

- 不处理历史批次、其他线路、`boss`、`firstWallet`、`lineBots` 或外部钱包。零余额钱包不发交易。应用层不校验归集请求的身份，接口会实际转移资产，仅在受信任的内网开放，不要直接暴露到公网。
- 归集指定 Mint 的所有非零代币账户（含非 ATA）；必要时为目标钱包创建该 Mint 的 ATA。交易费和所需建账户租金由来源钱包支付；不自动补 SOL，也不关闭来源账户。
- 支持常规 SPL Token 与可直接转账的 Token-2022。不可转让或带启用转账钩子的 Mint 会被拒绝，冻结账户会报告失败。代币如有链上转账费，目标钱包净到账可能小于来源扣除量。
- `data` 还返回 `destinationTokenAccount`、`decimals`、`totalDebitedRaw` 和逐钱包的 `list`。原始整数金额使用十进制字符串。`success`、`skipped`、`failed`、`partial`、`unconfirmed` 为各状态钱包数量；每个 `accounts` 条目报告单笔金额、签名及状态。`code: 0` 不代表所有转账成功；若有 `unconfirmed`，应先按签名核对再重试。

## 0. 批量查询 SOL 余额

```http
POST /v1/execute/getWalletBalances
```

批量查询指定钱包地址的 SOL 余额。接口每 100 个地址使用一次 RPC 批量请求，超过 100 个地址会自动分批；重复地址只返回一次。

### 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `wallets` | array | 是 | 钱包地址数组，也支持 `{ "address": "..." }` 对象数组 |

### 请求示例

```bash
curl -X POST http://localhost:8899/v1/execute/getWalletBalances \
  -H "Content-Type: application/json" \
  -d '{
    "wallets": [
      "钱包地址1",
      "钱包地址2"
    ]
  }'
```

### 返回示例

```json
{
  "code": 0,
  "data": {
    "total": 2,
    "totalBalanceLamports": 15000000,
    "totalBalance": 0.015,
    "totalSol": 0.015,
    "list": [
      {
        "address": "钱包地址1",
        "exists": true,
        "balanceLamports": 10000000,
        "balance": 0.01,
        "sol": 0.01
      },
      {
        "address": "钱包地址2",
        "exists": false,
        "balanceLamports": 0,
        "balance": 0,
        "sol": 0
      }
    ]
  }
}
```

## 1. 查询 Axiom 交易钱包

```http
POST /v1/execute/getAxiomWallets
```

接口会先按 `ExecuteData.createTime` 查询时间范围内的执行批次，再取这些批次的 `eid` 查询 `ExecuteWallet`，最后检查每个钱包最近 10 笔交易中是否有包含 Axiom program 的成功交易。每个钱包只要找到一笔符合条件的交易就停止判断；接口不会继续分页查询更早的历史交易。

接口会一直等待扫描完成，最后返回 `total/list`。该接口不需要传递 `wait` 参数。

接口固定使用项目 `RPC_URL` 配置的 QuickNode RPC。每个钱包只查询最近 10 笔交易，每个钱包最多发起一次签名查询和一次交易详情查询；RPC 请求默认限制为每秒 10 次，并允许多个钱包并行查询。每个钱包找到第一笔 Axiom 交易后立即停止本钱包的判断；收到限流响应时会自动退避重试。可以通过环境变量调整：

```env
AXIOM_RPC_REQUESTS_PER_SECOND=10
AXIOM_WALLET_CONCURRENCY=10
AXIOM_RPC_RETRY_ATTEMPTS=5
```

QuickNode 的限制是每秒 50 次请求。该接口每个钱包最多两次 RPC 请求；为给项目其他 QuickNode 请求预留空间，默认保持 `AXIOM_RPC_REQUESTS_PER_SECOND=10`，不要直接设置为 50。收到 429 后会暂停全局 RPC 队列至少 2 秒，再继续重试。

Axiom program：

```text
FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9
```

### 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `startTime` | string/number | 是 | 开始时间。支持 ISO 时间、Unix 秒时间戳或毫秒时间戳 |
| `endTime` | string/number | 是 | 结束时间。支持 ISO 时间、Unix 秒时间戳或毫秒时间戳 |
| `eid` | number | 否 | 只查询指定 `eid` 下的钱包 |

ISO 时间示例：

```text
2026-08-01T00:00:00+08:00
```

如果 `endTime` 只传日期，例如 `2026-08-24`，接口会按当天 `23:59:59.999 UTC` 处理。建议调用方明确传入带时区的完整 ISO 时间。

### 请求示例

```bash
curl -X POST http://localhost:8899/v1/execute/getAxiomWallets \
  -H "Content-Type: application/json" \
  -d '{
    "startTime": "2026-08-01T00:00:00+08:00",
    "endTime": "2026-08-24T23:59:59+08:00",
    "eid": 123
  }'
```

### 同步返回示例

接口会等待扫描完成后返回以下结果。

```json
{
  "code": 0,
  "data": {
    "startTime": "2026-07-31T16:00:00.000Z",
    "endTime": "2026-08-24T15:59:59.000Z",
    "total": 1,
    "list": [
      {
        "address": "钱包地址",
        "eid": 123,
        "isActive": true,
        "tradeCount": 1,
        "firstTradeTime": "2026-08-02T03:12:00.000Z",
        "lastTradeTime": "2026-08-20T08:15:00.000Z",
        "lastSignature": "交易签名"
      }
    ]
  }
}
```

时间范围内执行批次对应的钱包，其最近 10 笔交易中只要有一笔满足以下条件，就会计入结果并停止继续判断该钱包：

- 交易成功；
- 钱包地址是交易 signer；
- 顶层指令或内部指令调用了 Axiom program。

如果 `AppData.receiveAddress` 已配置，最近 10 笔交易中只要发现该 wallet 向 `receiveAddress` 转账，就会直接跳过该 wallet，不返回到结果中。

## 2. 查询可领取 Pump Cashback 的钱包

```http
POST /v1/execute/getPumpWallets
```

接口会先按 `ExecuteData.createTime` 查询时间范围内的执行批次，再通过 `eid` 查询 `ExecuteWallet`。每个钱包只检查最近 10 笔成功交易：如果发现 Pump AMM 的 `claim_cashback`，或发现钱包向 `AppData.receiveAddress` 转账，则跳过该钱包；其余钱包返回到结果中。

该接口会同步等待扫描完成，不需要传递 `wait` 参数。最近 10 笔交易只用于排除已领取 cashback 或已归集的钱包，不再向更早历史分页查询。接口使用项目 `RPC_URL` 配置的 QuickNode RPC，并复用 Axiom 扫描的并发、限流和重试配置。

### 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `startTime` | string/number | 是 | `ExecuteData.createTime` 开始时间，支持 ISO、Unix 秒或毫秒时间戳 |
| `endTime` | string/number | 是 | `ExecuteData.createTime` 结束时间，支持 ISO、Unix 秒或毫秒时间戳 |
| `eid` | number | 否 | 只查询指定 `eid` 下的钱包 |

### 请求示例

```bash
curl -X POST http://localhost:8899/v1/execute/getPumpWallets \
  -H "Content-Type: application/json" \
  -d '{
    "startTime": "2026-08-01T00:00:00+08:00",
    "endTime": "2026-08-24T23:59:59+08:00"
  }'
```

### 返回示例

```json
{
  "code": 0,
  "data": {
    "startTime": "2026-07-31T16:00:00.000Z",
    "endTime": "2026-08-24T15:59:59.000Z",
    "total": 1,
    "list": [
      {
        "address": "钱包地址",
        "eid": 123,
        "isActive": true
      }
    ]
  }
}
```

## 3. 获取钱包私钥

```http
POST /v1/execute/getWalletPrivateKey
```

根据地址查询 `ExecuteWallet` 表中的钱包私钥。地址必须已经存在于 `ExecuteWallet` 表中。

### 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `address` | string | 是 | 执行钱包地址 |
| `key` | string | 是 | 访问密钥，默认值为 `basketball` |

访问密钥保存在 `AppData.key` 字段中。修改密钥示例：

```js
db.appdatas.updateOne(
  {},
  { $set: { key: "新的访问密钥" } }
)
```

### 请求示例

```bash
curl -X POST http://localhost:8899/v1/execute/getWalletPrivateKey \
  -H "Content-Type: application/json" \
  -d '{
    "address": "钱包地址",
    "key": "basketball"
  }'
```

### 返回示例

```json
{
  "code": 0,
  "data": {
    "address": "钱包地址",
    "privateKey": "Base58 编码的私钥"
  }
}
```

私钥接口属于高敏感接口。不要把响应写入日志、前端页面、聊天记录或公开监控系统；生产环境应立即将默认密钥修改为随机高强度密钥，并限制接口访问来源。

## 4. 导出当前线路激活钱包私钥

```http
POST /v1/execute/getWalletPrivateKeys
```

输入线路和访问密钥后，返回当前线路活动批次中 `isActive=true` 钱包的 Base58 私钥，每行一个私钥。请求支持 `key` 或 `password` 字段。

```bash
curl -X POST http://localhost:8899/v1/execute/getWalletPrivateKeys \
  -H "Content-Type: application/json" \
  -d '{"line":1,"password":"basketball"}'
```

返回示例：

```json
{
  "code": 0,
  "data": "私钥1\n私钥2\n私钥3"
}
```

## 5. 归集钱包 SOL 余额

```http
POST /v1/execute/transferWalletBalance
```

把 `wallets` 中每个执行钱包的可用 SOL 余额转入 `AppData.receiveAddress` 配置的收款地址。接口会从 `ExecuteWallet` 表读取对应私钥，并按顺序逐个执行转账。交易确认通过 QuickNode HTTP RPC 轮询，不依赖 WebSocket 签名订阅；单笔交易最多等待 30 秒。

配置收款地址示例：

```js
db.appdatas.updateOne(
  {},
  { $set: { receiveAddress: "收款地址" } },
  { upsert: true }
)
```

接口会根据当前交易计算实际手续费，转账金额为：

```text
钱包当前余额 - 当前交易手续费
```

### 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `wallets` | array | 是 | 钱包地址数组，不能是空数组 |

`wallets` 支持两种格式：

```json
[
  "钱包地址1",
  "钱包地址2"
]
```

或：

```json
[
  { "address": "钱包地址1" },
  { "address": "钱包地址2" }
]
```

### 请求示例

```bash
curl -X POST http://localhost:8899/v1/execute/transferWalletBalance \
  -H "Content-Type: application/json" \
  -d '{
    "wallets": [
      "钱包地址1",
      "钱包地址2"
    ]
  }'
```

### 返回示例

```json
{
  "code": 0,
  "data": {
    "receiveAddress": "收款地址",
    "total": 2,
    "success": 1,
    "skipped": 1,
    "failed": 0,
    "list": [
      {
        "address": "钱包地址1",
        "status": "success",
        "balanceLamports": 10000000,
        "feeLamports": 5000,
        "transferLamports": 9995000,
        "signature": "交易签名"
      },
      {
        "address": "钱包地址2",
        "status": "skipped",
        "balanceLamports": 1000,
        "feeLamports": 5000,
        "transferLamports": 0,
        "message": "Balance is not enough to cover the transaction fee"
      }
    ]
  }
}
```

单个钱包状态说明：

| 状态 | 说明 |
| --- | --- |
| `success` | 转账成功，返回 `signature` |
| `skipped` | 余额不足以支付手续费，或源钱包就是收款地址 |
| `failed` | 读取私钥、RPC、发送或确认交易失败 |
| `not_found` | 地址不在 `ExecuteWallet` 表中 |

该接口会实际转移链上资产，调用前请确认 `AppData.receiveAddress` 和钱包数组无误。按当前接口设计，余额归集接口不额外校验 `key`。

## 6. 从提取地址转入 SOL

```http
POST /v1/execute/transferFromReceiveAddress
```

从 `AppData.receiveAddress` 配置的钱包向传入的目标地址转入 SOL。源钱包私钥从 `AppData.receivePrivateKey` 读取，必须是 Base58 编码，并且必须与 `receiveAddress` 匹配。交易发送后通过 QuickNode HTTP RPC 轮询确认，不依赖 WebSocket 签名订阅；最多等待 30 秒。该接口不返回私钥。

配置源钱包示例：

```js
db.appdatas.updateOne(
  {},
  {
    $set: {
      receiveAddress: "源钱包地址",
      receivePrivateKey: "源钱包对应的 Base58 私钥"
    }
  },
  { upsert: true }
)
```

### 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `address` | string/array | 是 | 目标收款地址，也支持使用 `targetAddress`；传数组时批量转账 |
| `targetAddress` | string/array | 否 | 目标收款地址；与 `address` 同时传入时优先使用该字段 |
| `amount` | number | 否 | 转账 SOL 数量，默认 `0.01` |

### 请求示例

不传 `amount` 时默认转入 `0.01 SOL`：

```bash
curl -X POST http://localhost:8899/v1/execute/transferFromReceiveAddress \
  -H "Content-Type: application/json" \
  -d '{
    "address": "目标地址"
  }'
```

指定转账数量：

```json
{
  "address": "目标地址",
  "amount": 0.01
}
```

批量转账时，数组中的每个地址都会单独发送一笔交易，接口按顺序执行并返回每个地址的结果：

```json
{
  "address": ["目标地址1", "目标地址2"],
  "amount": 0.01
}
```

批量请求返回 `total`、`success`、`failed` 和 `list` 字段；单个地址失败不会阻断其他地址。

### 返回示例

```json
{
  "code": 0,
  "data": {
    "sourceAddress": "源钱包地址",
    "targetAddress": "目标地址",
    "amount": 0.01,
    "amountLamports": 10000000,
    "feeLamports": 5000,
    "signature": "交易签名"
  }
}
```

调用前请确认源钱包余额至少包含转账金额和交易手续费，并确认 `AppData.receiveAddress` 与 `AppData.receivePrivateKey` 属于同一个钱包。该接口会实际转移链上资产。

## 7. 领取 Pump AMM Cashback

```http
POST /v1/execute/claimCashback
```

对 `wallets` 中的执行钱包逐个调用 Pump AMM 的 `claim_cashback` 指令，领取钱包在 Pump AMM 交易中累计的 cashback。接口从 `ExecuteWallet` 表读取私钥，并等待每笔交易确认后再返回。若钱包链上 SOL 余额为 `0`，会先从 `AppData.receiveAddress` 转入 `0.01 SOL`，确认到账后再执行领取。

接口先读取 `user_volume_accumulator` 的 WSOL ATA。该账户是 Pump AMM `claim_cashback` 的资金来源，只有存在且余额大于 0 才发送领取交易；不存在或余额为 0 时返回 `skipped`，不会补款、创建账户或消耗手续费。若需要领取但用户 WSOL ATA 不存在，接口会在同一笔交易中创建用户 WSOL ATA、调用 `claim_cashback`，然后关闭该 ATA，将 WSOL 转回原生 SOL；已有的用户 WSOL ATA 不会被关闭。

### 请求参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `wallets` | array | 是 | 钱包地址数组，也支持 `{ "address": "..." }` 对象数组 |

余额为 `0` 且确认有可领取 cashback 的钱包，会先触发自动补款；返回项会额外包含 `funding`，其中包含补款交易信息。

### 请求示例

```bash
curl -X POST http://localhost:8899/v1/execute/claimCashback \
  -H "Content-Type: application/json" \
  -d '{
    "wallets": [
      "钱包地址1",
      "钱包地址2"
    ]
  }'
```

### 返回示例

```json
{
  "code": 0,
  "data": {
    "total": 2,
    "success": 1,
    "skipped": 1,
    "failed": 0,
    "list": [
      {
        "address": "钱包地址1",
        "status": "success",
        "signature": "交易签名",
        "createdWsolAccount": true,
        "closedWsolAccount": true,
        "claimableLamports": "203399650",
        "claimableSol": "0.20339965"
      },
      {
        "address": "钱包地址2",
        "status": "skipped",
        "message": "No Pump AMM cashback available"
      }
    ]
  }
}
```

单个钱包状态说明：

| 状态 | 说明 |
| --- | --- |
| `success` | cashback 领取交易已确认 |
| `skipped` | PDA 的 WSOL 资金账户不存在或可领取余额为 0，未发送交易 |
| `failed` | 读取私钥、RPC、发送或确认交易失败 |
| `not_found` | 地址不在 `ExecuteWallet` 表中 |

## 错误返回

参数或业务校验失败时，接口通常返回：

```json
{
  "status": 200,
  "message": "Invalid key"
}
```

常见错误包括：

- `startTime is required` / `endTime is required`；
- `startTime is invalid` / `endTime is invalid`；
- `Invalid key`；
- `Wallet not found`；
- `AppData.receiveAddress is not configured`；
- `AppData.receivePrivateKey is not configured`；
- `AppData.receiveAddress` 与私钥不匹配；
- `amount must be a positive number`；
- `Transaction sent but confirmation timed out: 交易签名`；
- `wallets must be a non-empty array`。
