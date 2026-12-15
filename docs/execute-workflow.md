# executeData / executeLine / executeToken / executeWallet 工作流程

本文基于当前代码整理这四个模型以及 `executeSwap`、`executeToken`、`autoSwap` 服务之间的调用关系，重点说明一次线路执行从启动、建钱包、检查代币、买卖到回收的完整链路。

Pump AMM 买卖需要代币与 WSOL 的报价池。若链上有 Pump AMM 池但没有 WSOL 报价池，未配置专用路由的普通钱包会改用 Jupiter 进行 SOL 买入或代币卖出，默认滑点为 1%（线路显式设置滑点时以线路配置为准）。配置了 Axiom、Padre、Ave、代理、OKX 等专用路由的钱包仍使用原路由；这些路由当前依赖 WSOL Pump AMM 池，缺少该池时会明确报错，不会静默改走 Jupiter。Jupiter 请求未设置平台手续费，但仍需支付所选交易池的费用、链上手续费以及现有批量发送配置的 tip。

`wallet.isJup=true` 选择 Jupiter 换币路由，买入仍通过现有 Bundle 平台发送。买入按实际批次并行获取 Jupiter 指令，再获取新的 blockhash；Jupiter 买入及非 WSOL 池的 Jupiter 卖出在生产环境也执行模拟，失败时返回程序错误和 logs。Jupiter 买入交易超长时可拆出 tip，但不会删除计算预算指令。包含 Jupiter 的买入批次构建或模拟失败时不会发送已构建的部分交易。

`Bundle accepted but not landed` 表示观察超时；买入超时补充 token、发送平台和区块高度，需按原 signature 对账，不能据此认定交易失败后重新买入。单笔模拟无法保证批量内前序交易造成价格变化后，后序交易仍满足滑点。

Jupiter 和 DFlow 的公共 `/quote` 入口默认发送 `excludeDexes=Manifest`，覆盖使用这两个 SDK 的买入、卖出及回退路径，不局限于非 WSOL 池。分别通过 `JUPITER_EXCLUDE_DEXES`、`DFLOW_EXCLUDE_DEXES` 覆盖排除列表，多个 DEX 用英文逗号分隔；显式设置空字符串则不传排除参数。排除后没有可用路径会返回报价错误，不会自动移除排除条件重试。DFlow 的排除条件会计入报价缓存键；修改环境变量需重启服务。

DFlow 参数参考：[Get Quote](https://pond.dflow.net/resources/trading-api/imperative/quote)。DEX 名称需使用各服务支持的准确标签，可分别查看 Jupiter 的 `/swap/v1/program-id-to-label` 与 DFlow 的 `/venues`。

## 1. 一句话概览

`ExecuteLine` 定义“怎么执行”，`ExecuteData` 定义“当前哪一批执行实例”，`ExecuteWallet` 保存该批次实际使用的钱包，`ExecuteToken` 保存该批次处理过的代币任务。

```text
ExecuteLine(lineId)
       |
       | 1:N，通过 ExecuteData.line
       v
ExecuteData(eid, active, bossAddress, line)
       |
       | 1:N，通过 ExecuteWallet.eid / ExecuteToken.eid
       +--------------------+
       v                    v
ExecuteWallet          ExecuteToken
       |                    |
       | 钱包私钥、余额       | 代币、池子、AMM、买卖状态
       +----------+---------+
                  |
          executeSwap 负责编排
```

其中：

- `line` 是线路配置的业务编号，对应 `ExecuteLine.lineId`。
- `eid` 是一次执行批次的编号，也是钱包和代币的批次隔离键。
- 一条线路通常只有一个 `ExecuteData.active=true` 的当前批次；历史批次保留在库中用于查询和审计。

## 2. 四张模型分别负责什么

| 模型 | 关键字段 | 职责 | 主要被谁读写 |
| --- | --- | --- | --- |
| `ExecuteLine` | `lineId`、`walletConfig`、`slippage`、`firstWallet`、`needFirstWallet`、`sourceWeb`、`groupSort`、`withdrawAddress`、`autoSwap` | 线路级配置：钱包数量和每个钱包的充值/买入/卖出策略、统一滑点、代币来源、机器人地址、提现地址 | `executeSwap`、`executeToken`、`autoSwap`、控制器线路配置接口 |
| `ExecuteData` | `eid`、`line`、`active`、`bossAddress`、`privateKey`、`walletsExist`、`createTime` | 一次执行批次的 boss 钱包和生命周期状态 | `executeSwap` 创建/切换/查询；`axiomWallet` 按时间或 `eid` 反查批次 |
| `ExecuteWallet` | `address`、`privateKey`、`eid`、`isActive`、`createTime` | 批次下的执行钱包；`eid` 将钱包绑定到一个批次 | `executeSwap` 生成/替换/查询；`walletAdmin` 读取私钥和归集资金 |
| `ExecuteToken` | `tid`、`token`、`pool`、`amm`、`eid`、`line`、`status`、`buyStatus`、`buyStartTime` | 批次内的代币任务和买卖状态 | `executeSwap.checkToken/buyToken/sellToken`、代币列表接口、自动交易 |

模型定义位置：

- [`app/model/executeLine.js`](../app/model/executeLine.js)
- [`app/model/executeData.js`](../app/model/executeData.js)
- [`app/model/executeWallet.js`](../app/model/executeWallet.js)
- [`app/model/executeToken.js`](../app/model/executeToken.js)

## 3. 主流程：从线路到一轮交易

### 3.1 线路配置是起点

线路数据保存在 `ExecuteLine`。其中最重要的是：

- `walletConfig`：与按 `wid`、`_id` 排序的活动执行钱包按下标对应。`transferAmount` 用于补款；买入只使用 `buyStages`。
- `tradeConfig`：线路顶层交易配置。`limit`、`price`、`fee` 统一给普通执行钱包使用；`slippage`、`batchPlatform` 可选。
- `firstWallet` / `needFirstWallet`：可选的额外首个钱包。`position` 决定放在普通执行钱包之前还是之后，`buyStages` 决定它参与的买入阶段。它仍使用自己的 `limit`、`price`、`fee` 配置和默认值，但会应用线路滑点。
- `sourceWeb` 和 `groupSort`：决定代币列表从 Debot 还是 Ave 获取，以及筛选条件。
- `minFollowStates`：`checkToken` 时的最小关注地址数门槛。
- `lineBots`：检查某代币在线路机器人钱包中的持仓。
- `withdrawAddress`：`withdraw(line, amount)` 的提现目标。

线路可以通过 `POST /v1/execute/updateLineData` 更新。带 `data` 时，控制器把字符串 JSON 合并到原线路；不带 `data` 时返回脱敏后的线路配置（会去掉 `firstWallet.privateKey`）。

`tradeConfig` 与 `walletConfig` 同级，例如：

```json
{
  "tradeConfig": { "limit": 200000, "price": 0, "fee": 0.00001, "slippage": 0.5, "batchPlatform": "quickNode" },
  "walletConfig": [
    { "mainWallet": true, "transferAmount": 2, "buyStages": { "stage": 1, "amount": 0.01 } },
    { "transferAmount": 0.2, "buyStages": { "stage": 1, "amount": 0.01 } }
  ]
}
```

- `limit`（计算单元上限）、`price`（每计算单元微 lamports）和 `fee`（SOL，需对应整 lamport）必填。显式 `price: 0` 会保留；具体路由是否使用这些字段仍由原交易逻辑决定。
- `slippage` 是 `0–1` 的小数比例，`0.5` 即 **50%**。配置后同时覆盖普通钱包、买卖阶段和 `firstWallet` 的滑点；省略则保留钱包自己的设置或路由默认值。
- `batchPlatform` 保持原买入发送逻辑：`nozomi` 显式走 Nozomi，其余值沿用环境的 `BUNDLE_PROVIDER`（缺省为 QuickNode）；不改变卖出发送路由。
- 迁移时先核对各钱包、阶段的旧费用是否一致，然后从完整 `walletConfig` 数组移除旧 `limit`、`price`、`fee`，保持钱包原有顺序及其他字段，把新 `tradeConfig` 和清理后的 `walletConfig` 放进同一次 `data` 提交。存量线路未迁移前仍按旧配置运行；不同钱包使用不同费用时，不会自动选择其中一组。
- 旧顶层 `slippage`、`batchPlatform` 在首次迁移且未填写对应新字段时会自动带入，迁移后不再存于顶层。更新 `tradeConfig` 会替换整个对象，不是逐键合并；后续更新请同时提交要保留的可选字段。只改交易配置且钱包里已经没有旧字段时，无需再传 `walletConfig`。

### 3.2 启动或切换 `ExecuteData`

入口：`POST /v1/execute/start`，参数 `{ "line": lineId }`。

调用链：

```text
controller.executeSwap.start
  -> service.executeSwap.start(line)
      -> getExecuteData(line)
      -> generateNewBoss(...) 或 generateBoss(...)
```

`getExecuteData(line)` 只查 `active=true` 且 `line` 相同的记录。

#### 首次启动：没有当前批次

`generateNewBoss(line)`：

1. 检查活动和待切换记录的唯一索引。支持 MongoDB 4.4 standalone，不需要副本集或多文档事务。
2. 创建一个待充值的 Solana boss 和 `ExecuteData`：
   - `eid` 从 MongoDB `ExecuteSequence` 全局原子序列分配；
   - 保存 boss 公钥和 Base58 私钥；
   - `active=false`、`bossStatus=awaiting_funds`、`createTime=当前时间`、`line=line`；
   - `walletsExist` 使用模型默认值 `false`。
3. 密钥存入 MongoDB 并继续写出 `keypair.json`。接口返回待充值错误，包含新地址；可通过 `/v1/execute/getBoss` 查询 `active=false` 的待充值记录，响应不包含私钥。
4. 向该地址充值后，后台对账任务确认 finalized 余额达到门槛后激活，也可再次调用 `start` 恢复。默认激活门槛为 10000 lamports（0.00001 SOL），可用 `BOSS_ACTIVATION_MIN_LAMPORTS` 配置为正整数；实际首次充值还须满足链上账户租金等要求。

`eid` 是跨线路唯一的批次编号，不再由 `line` 计算。MongoDB 中以 BSON Int64（Extended JSON 显示为 `$numberLong`）保存，分配前会用现有最大 `eid` 对齐序列，之后通过 MongoDB 原子 `$inc` 递增，因此首次部署不需要手工回填序列值。Mongoose getter 保持业务对象和 JSON 接口中的 `eid` 为安全范围内的数字。

#### 后续启动：已有当前批次

`start(line)` 首先恢复待确认 boss；没有待确认记录时读取当前批次活动 `ExecuteWallet`，检查这些钱包的 finalized SOL 余额：

- 只要有一个钱包余额大于 0，直接抛出 `Wallet has balance`，防止未回收资金时换批次。
- 所有钱包余额为 0 时进入统一的 `bossLifecycle` 创建流程。

`start`、`generateBoss`、`generateNewBoss` 共用的处理顺序：

1. 获取线路资金锁，检查活动记录和待切换记录的唯一索引。
2. 若存在 pending/awaiting_funds boss，先恢复它；未确认时不新建目标地址，不重复签署另一笔转账。
3. 旧 boss 余额必须足够支付转账手续费，并使目标余额达到激活门槛；否则报错，不激活空钱包。
4. 保存新 boss：新 `eid`、`active=false`、`bossStatus=pending`。广播前持久化已签名交易、signature、blockhash、有效高度，进程中断后仍能重播同一笔交易。
5. 转账等待 finalized，单次等待 20 秒。转账异常后立即对账，仍未确认时保留 pending。`app/schedule/bossRecovery.js` 在进程启动后及每 10 秒调度恢复，下一次请求也可继续恢复。
6. 交易 finalized 后，从不早于交易 slot 的 finalized 状态读取目标余额；低于门槛不激活。
7. 使用单文档条件更新先退役旧 boss，再激活已到账的新 boss。新目标保留 `bossPending=true` 直到激活，唯一索引防止创建第二个待切换目标。每步检查资金锁；中间宕机允许暂时无活动记录，重试从 pending 恢复。
8. 返回成功前，再确认活动记录是目标 boss，且 finalized 余额仍达到门槛。保存激活余额、slot 和时间供排查。

同一线路的 boss 切换、钱包充值、回收、提现和换钱包共用 MongoDB 资金锁，锁会续期。存在 pending 时需先调用 `start` 对账。数据库分别限制每条线路最多一条 `active=true` 和一条 `bossPending=true`。关键记录使用 `w:1, j:true`，日志持久化后才继续。支持 MongoDB 4.4 standalone；存量重复活动记录或待切换标记会导致索引失败，应先人工核对处理。

已 finalized 的失败交易或确认过期且目标 finalized 余额为 0 的交易可标为 `failed`，保留密钥和签名后重新尝试。交易历史查不到或查询失败时，读取不早于本次 finalized 链头的目标余额：达到门槛即可激活保存的目标，兼容缺少过期高度的旧记录；余额大于 0 但不足门槛时保留 pending。不能因为历史缺失和余额为 0 就提前丢弃尚未过期的交易。

后台任务先在锁外探测 pending 目标的 finalized 余额，余额不足时直接跳过；达到门槛后尝试获取相同线路资金锁，锁被占用时跳过本轮。持锁后重新读取 pending 目标，检查仍是刚探测的同一条记录，再次校验余额并激活。后台不创建 boss、不签署或重播转账，只修复已有余额的保存目标。没有签名的 pending 和 awaiting_funds 目标也可在 finalized 余额达标后自动激活。未提交、待确认或过期的转账需要显式调用 `start` 查询/重播同一交易或处理失败状态。某条线路恢复失败会记录 `Boss reconciliation failed: line=...` 并继续处理其他线路；激活日志 `Boss activated` 包含线路、地址、余额和 slot。10 秒是调度间隔，实际恢复时间仍取决于链上、RPC、数据库和资金锁。

资金锁优化：交互请求默认最多等待 30 秒获取锁，每隔约 200～400ms 重试一次；只重试获取锁，不重试业务操作或重新转账。后台恢复使用 `waitMs=0`，不会排队。锁记录增加 `owner`（后台为 `bossRecovery`，接口为请求路径）、`pid`、`acquiredAt`，等待超时返回这些信息及 `heldMs/expiresAt`。锁有效期仍为 2 分钟，每 30 秒续期；已过期的锁不能被原持有者续活，缺少 `expiresAt` 的旧锁允许回收。

Boss 生命周期的余额、状态、链头查询及其转账 RPC 调用增加单次 5 秒等待上限；超时保留待恢复状态并退出当前调用，后台不会因一次 RPC 卡住持续持锁。底层超时请求可能仍完成，因此超时不代表转账失败，保存的原签名仍用于恢复。不能对整个资金业务简单超时解锁，否则后台继续执行的业务可能与新持锁者并发。此处不对钱包批量充值、回收等其他业务设置整体截止时间；持续锁冲突仍需结合持有者信息排查。数据库不可用或存量旧进程继续运行时，不保证 30 秒内完成请求。部署需同时更新并重启所有实例。

`getBoss` 响应增加 `active`、`bossStatus`、`ready`、`minimumBalanceLamports` 和 `pending`（地址、eid、状态、签名），可观察当前活动记录和待恢复目标。

余额读取的 `minContextSlot` 容错：激活、恢复、修复和后台对账读取 finalized 余额时仍传入不早于交易 slot 或链头的 `minContextSlot`。QuickNode 等负载均衡端点会把相邻两次请求分发到 slot 视角不同的节点，节点用 `Minimum context slot has not been reached` 拒绝请求（web3.js 包装为 `failed to get balance for <地址>: ...`），这是路由抖动而非账户数据过期。`bossLifecycle.readBalance` 收到该错误时按 120/300/600ms 重试同一受约束查询；仍失败则改为不带 `minContextSlot` 的读取，并在本地比较 `context.slot` 是否达到要求，达到即等价（激活、恢复、修复均照常决策）。本地比较未达到、且必须保证新鲜度时抛出可重试的 `BOSS_RPC_SLOT_LAG`（保留 pending 状态，提示稍后重试）；`verifyActive` 按非严格模式接受略旧的 finalized 读取，避免已提交的激活被报成失败。后台对账遇到 `BOSS_RPC_SLOT_LAG` 静默跳过，等下一轮处理。超时、限流等其他 RPC 错误不重试，直接抛出。

部署期间先停止旧版本的资金任务再更新所有实例。上线前需在 MongoDB 4.4 standalone 和测试链环境验证：余额不足、首次充值、转账后和退役后宕机、RPC 超时、历史缺失、并发切换及同一签名重播。本次改动不执行真实转账或数据库迁移。

这个流程保证成功响应前完成资金和活动记录检查；后续业务充值/提现或外部持钥人的操作仍可能消耗余额。已确认链上转账与 MongoDB 不能组成分布式原子事务，中间故障通过保存的状态恢复。

因此，`line` 表示批次归属线路，`eid` 表示全局唯一批次；线路切批次后，后续钱包和代币应绑定新 `eid`。

#### 手动修复已到账但未激活的 Boss

接口：`POST /v1/execute/repairBoss`

请求：

```json
{ "line": 1 }
```

`line` 为正整数，可传数字或数字字符串。修复接口不获取、不等待 `boss-funds` 资金锁，即使旧资金任务仍占锁也可调用；不删除资金锁，不中止正在执行的转账。按 `eid` 倒序（`_id` 倒序兜底）选择该线路最新的 `ExecuteData`，不会选择更早的有余额记录。校验已保存私钥与地址匹配，目标 finalized SOL 余额达到 `BOSS_ACTIVATION_MIN_LAMPORTS`（默认 10000 lamports，即 0.00001 SOL）后，修复 `pending`、`awaiting_funds`、缺失状态或 `active=false/bossStatus=active` 的不一致记录。写入前及完成校验时重新检查最新地址与状态；最新记录发生变化或进入 failed/retired 时停止修复。

修复关闭原活动记录（`active=false,bossStatus=retired`），将最新记录设为 `active=true,bossStatus=active,bossPending=false`，并核对余额与活动记录。无需查询原转账签名，不创建钱包、不广播或重播交易。已正确激活且余额达标时返回 `repaired=false`，重复调用不会轮换 Boss。

响应示例（地址为占位符）：

```json
{
  "code": 0,
  "data": {
    "repaired": true,
    "line": 1,
    "eid": 101,
    "address": "NEW_BOSS_ADDRESS",
    "active": true,
    "bossStatus": "active",
    "balanceLamports": 10000000,
    "balance": 0.01,
    "minimumBalanceLamports": 10000,
    "slot": 123456789,
    "previousAddress": "OLD_BOSS_ADDRESS"
  }
}
```

记录不存在、目标余额不足、状态为 `failed/retired`、密钥不匹配、源记录不匹配、其他 pending 记录冲突或唯一索引冲突时拒绝修复。修复接口不会因为资金锁被占用返回 `boss-funds is already running`，其他资金接口仍使用资金锁。目标无余额时保留原 active 状态；RPC 查询失败不会跳过余额校验。MongoDB 4.4 standalone 使用带日志持久化的单文档条件更新和 active 唯一索引，旧记录退役和新记录激活不是一个原子事务，中间宕机后可再次调用本接口恢复。并发修改可能返回状态变化错误，需要重新查询或重试修复；本接口不能保证与正在执行的资金任务完全互斥。响应不返回私钥。

### 3.3 生成或补充 `ExecuteWallet`

入口：`POST /v1/execute/generateWallets`，例如 `{ "line": 1, "walletSource": "lineHistory" }`。`line` 是接收钱包的目标线路。`walletSource` 可选 `new`（默认）、`addressPool`（公共预生成地址池）或 `lineHistory`（不限来源线路的历史钱包）。旧字段 `isOld`、`reuseLineWallets` 不再接受。

调用 `executeSwap.generateWallets(line, walletSource, reuseOptions)`：

1. 读取当前活动 `ExecuteData`，用其 boss 私钥加载 boss keypair。
2. 读取 `ExecuteLine.walletConfig`，每个配置的 `transferAmount` 是该钱包本轮需要从 boss 获得的 SOL 数量。
3. 根据 `ExecuteData.walletsExist` 分两条路径：

**首次生成：**

- `new`：按 `walletConfig` 生成并写入同样数量的 `ExecuteWallet`，现有 `keypair.json` 导出行为不变。
- `addressPool`：从公共预生成地址池领取足量的 `unused` 地址。
- `lineHistory`：直接从 `ExecuteWallet` 按旧批次优先跨线路选择，不要求存在 `ExecuteWalletHistory`。钱包须明确停用、未复用过，有最后一次已核验的成功买卖时间和签名，还要校验密钥、链上余额和关联地址池归属。存在 `recycledAt` 时，它必须是有效且不晚于当前的时间，最后买卖不得晚于它；旧记录没有该字段时，仅允许来源批次已退役（`active=false`，非待启用，`bossStatus=retired` 或旧记录没有该字段）。缺少 `wid` 不挡复用，分配时按目标批次重新编号。
- 默认按 `lastTradeAt` 要求最后成功买卖已满 5 天，回收本身不用等 5 天。`reuseBeforeDays` 按天数计算（含边界），带时区的 `reuseBeforeTime` 要求交易严格早于指定时刻，`reuseBeforeEid` 用独占的 `eid` 上界替代等待期；三选一。缺交易证据不能用回收时间或单独的 `hasTransaction` 代替。地址不足直接报错，不切换来源。
- 领取时条件更新主表和关联地址池的归属，并记录 `reusedFromEid` 和 `reuseCount=1`；已复用过的地址不再参与历史分配。转账结果不明时保留分配，先对账再重试。已有历史记录保留，批次查询也可从主表 `reusedFromEid` 找回原批次。
- 从 boss 向本批次选定的钱包转入对应的 `transferAmount`。

**批次已有钱包：**

- 读取当前 `eid` 下 `isActive=true` 的钱包。
- 仅给 SOL 不超过 5,000 lamports、SPL Token 和 Token-2022 余额均为零的钱包补款，按活动钱包排序的下标取 `walletConfig[index].transferAmount`。
- `walletSource` 不改变已有批次的补款行为。没有活动钱包或所有活动钱包都未通过余额检查时返回 `409`，分别记录 `[wallet-refill]` 的 `no_active_wallets` / `no_empty_wallets`，不发转账、不改分配；`[wallet-generate]` 记录实际批次和补款分支。

转账完成后，更新当前 `ExecuteData.walletsExist=true`。后续 `getWallets(line)` 默认只返回当前 `eid` 且 `isActive=true` 的钱包，结束回收时使用该查询；`getWallets(line, true)` 可查询当前批次的全部钱包。

回收并确认余额符合要求后，将 `isActive=false`、`recycledAt`、`walletAddressId` 和能取得的最新已核验买卖证据写到主表，不新增历史行。RPC 超时、结果缺失或最新买卖尚未最终确认时，仍记录回收，但不沿用可能已过期的证据，钱包暂不可复用。

- `node scripts/backfill-execute-wallets.js --config prod --diagnose-reuse --line 10001`：按默认 5 天规则只读统计；`--line` 选报，用于排除目标活动批次及其 boss，不限制来源线路。`targetAction` 区分首次分配 (`allocate`)、已有批次补款 (`refill`) 和已存在钱包但须先对账 (`reconcile`)；`targetWallets` 统计目标批次已分配、活动和复用钱包数。`wallet.walletMatched` 是主表预筛结果，`wallet.metadataEligible` 是再通过来源批次、回收标记及地址池归属后的数量；不读取私钥、不查链、不拨款，不能当作接口实际 `found`。
- `node scripts/backfill-execute-wallets.js --config prod --history-only`：只读审计旧历史集合，不是复用前置步骤。按主记录 `_id` 倒序、只查最近 10 天，也可加 `--limit`。`noWindowSignatures`、`onlyFailedSignatures` 和 `noRecognizedSwap` 分别表示交易窗口内未返回签名、只有失败签名、存在成功链上交易却没有识别到该钱包的买卖。此模式不能与 `--apply` 同用。
- `node scripts/backfill-execute-wallets.js --config prod --limit 100`：按主记录 `_id` 抽样试跑，仅补缺失的创建和交易字段及已关联旧历史的缺失字段；不加 `--apply` 不写库，也不补建历史。旧地址池另用 `--audit-legacy-pool` 查数据库关联。

### 3.4 获取待选代币：`executeToken.getTokenList`

入口：`POST /v1/executetoken/tokenList`，参数 `{ "line": lineId }`。

默认列表路径是：

1. 读取线路的当前活动 `ExecuteData` 和 `ExecuteLine`。
2. 根据 `sourceWeb` 调用：
   - `debot` -> `ctx.service.debot.getList(lineData.groupSort)`；
   - `ave` -> `ctx.service.ave.getList(lineData.groupSort)`。
3. 查询该 `eid` 下已经处于 `buy` 或 `sell` 的 `ExecuteToken`。
4. 查询该线路被标记为 `ReserveToken.type=bad` 的代币。
5. 从来源列表中排除上述两类代币，返回可选列表。

AVE 普通列表会在每个代币条目中返回交易对另一侧的 `token1_address`、`token1_symbol` 和 `token1_logo_url`。这些字段保留 AVE 原始值（图标可为相对路径）；目标代币位于交易对的 token1 侧时，字段取 token0 侧。其他来源未提供交易对元数据时不返回这些字段。

`POST /v1/executetoken/tokenList` 传入非 `default` 的 `listType` 时，会直接查询 `ReserveToken`，不会走上述来源网站列表逻辑。

当前 `executeToken.initTokenList(line)` 方法为空，因此 `POST /v1/executetoken/initTokenList` 目前没有实际初始化动作。

### 3.5 检查代币并创建 `ExecuteToken`

入口：`POST /v1/execute/checkToken`，请求体需要 `tokenData` 和 `eid`。自动交易也会直接调用同一个 service 方法。

`checkToken(tokenData, eid, forceCheck)` 的处理顺序：

1. 校验 token 是否为合法 Solana 地址。
2. 如果同一 `eid`、同一 token 已经是 `sell`，先把它改回 `buy`，允许重新执行。
3. 通过 `eid` 找到 `ExecuteData`，再通过 `ExecuteData.line` 找到线路配置。
4. 非 `forceCheck` 时检查当前线路机器人钱包合计持仓是否超过 1000。
5. 补齐代币元数据，优先级为：
   - 调用方提供的 `symbol` / `pool` / `amm`；
   - Ave 的 `getTokenInfo`（detail 接口使用 `mint-solana`）；
   - 现有 `ExecuteToken` 中的池子和 AMM；
   - Pump AMM 池扫描；
   - Raydium CPMM 池查询；
   - Pump.fun 池查询。
6. 找不到池子/AMM 或 symbol 时失败。
7. 查询 Ave 的关注聚合状态。如果 `line.minFollowStates > 0` 且关注数未达标：
   - 在 `ReserveToken` 写入或更新一条 `type=bad`；
   - 抛出“没有关注地址”。
8. 查询当前 `eid` 下同 token 的 `pending` 或 `buy` 记录：
   - 没有则创建新的 `ExecuteToken`，初始 `status=pending`；
   - 有则复用原来的 `tid`，避免重复创建。
9. 返回代币信息，并附带该 token 历史 `status=end` 的次数 `buyTimes`。

`ExecuteToken` 的状态在主流程中通常是：

```text
pending --买入成功--> buy --全部卖出--> sell
   ^                    |
   +---重新检查（若原状态 sell，会先回到 buy）
```

### 3.6 买入：从 `ExecuteToken` 选择钱包并路由到 AMM

入口：`POST /v1/execute/buyToken`。批量买入传 `tid` 和 `stage`；单钱包买入传 `tid` 和 `walletAddress`，`stage` 可省略（默认 `1`）。买入接口不再接受 `type`。

`walletConfig` 中单个钱包的示例：

```json
{
  "transferAmount": 0.3,
  "buyStages": [
    { "stage": 1, "amount": 0.1, "isAxiom": true },
    { "stage": 10, "amount": 0.01, "buyTimes": 2 }
  ]
}
```

- `buyStages` 可写成上面的数组，也可用单个阶段对象，例如 `"buyStages": { "stage": 1, "amount": 0.1, "isAxiom": true }`，等价于只含一项的数组。`walletConfig` 仍为钱包数组，`firstWallet.buyStages` 同样支持两种写法。
- `stage` 是 `1–10` 的整数，允许跳号，同一钱包内不能重复。存在即启用，不支持 `enable`；省略 `buyStages` 或配置 `[]` 表示不参与买入。
- `amount` 必填，单位为 SOL。可用正数或非空正数数组；数组会为当前钱包和阶段随机选一个候选金额。`buyTimes` 默认 `1`，允许 `1–100` 的整数，重复订单使用该次选定金额。`isAxiom` 等阶段选项及线路滑点优先规则保留。
- 旧的 `firstBuy`、`multiBuy`、`secondBuy`、`thirdBuy` 配置按原阶段编号迁移为 `1`、`2`、`3`、`4`。旧阶段为关闭状态时直接省略；`buyAmount` 改为阶段内的 `amount`，不再继承钱包级金额。数据库已有配置需在部署前迁移。
- `POST /v1/execute/getWallets`（请求仍为 `{ "line": 线路编号 }`）的 `data` 为当前批次活动钱包数组，每项只返回 `address`、`balance`、`mainWallet`、`transferAmount`、`buyStages`。`balance` 和配置好的 `transferAmount` 单位为 SOL；没配置补款金额时为 `null`。`mainWallet` 始终是布尔值；`buyStages` 保留对象或数组原形态，未配置时返回 `[]`。
- 钱包列表不再返回重复的 `publicKey`、派生的 `buyAmount`/`buyAmountArr`，也不返回 `limit`、`price`、`fee` 等内部参数。前端读取买入金额请用各阶段的 `amount`（单个对象可按单项数组处理）；内部余额检查仍使用最大单笔候选金额，不代表整轮预算。

请求方式：

- `{ "tid": "任务编号", "stage": 1 }`：批量执行第 1 阶段。阶段编号用 `1–10` 的数字，不接受 `"1"`、`"stage1"` 或 `"first"` 等字符串。
- `{ "tid": "任务编号", "stage": [10, 1] }`：按请求顺序批量执行。阶段不能重复，数组内只接受整数。
- `{ "tid": "任务编号", "stage": "all" }`：按编号升序批量执行已配置的阶段。
- `{ "tid": "任务编号", "walletAddress": "活动钱包地址", "stage": 1 }`：只按目标钱包的第 1 阶段买入。`stage` 可省略；目标钱包没配置第 1 阶段，或传入其他阶段、`"all"`、数组，均返回 `400`。

启用额外的 `firstWallet` 时也使用 `firstWallet.buyStages`，不再配置买入用的顶层 `type` 或 `buyAmount`。它只加入批量买入，按匹配阶段和 `position` 插入；`isBundle=false` 时使用独立发送流程。各阶段继续使用原 AMM。`autoSwap` 只请求 `stage1`。

批量请求成功后更新 `status=buy`、`buyStatus` 和 `buyStartTime`。阶段之间不保证原子性；后续阶段失败不会回滚前面已提交的交易。发送结果未知时先核对原交易，不要直接重发整组。

### 3.7 卖出：分阶段卖出或全部卖出

入口：`POST /v1/execute/sellToken`，批量卖出继续使用 `tid`、`type` 和可选 `percent`。指定 `walletAddress` 时只全量卖出该钱包持有的指定代币，不要求 `buyStages`；`type` 可省略，`percent` 省略或填 `100`，其他比例报错。

1. 读取 `ExecuteToken` 和线路钱包。
2. `getWalletsWithSellConfig` 根据阶段配置和 `percent` 计算卖出钱包及 `sellRatio`。
3. 同样根据 `amm` 路由到四类 AMM 服务的 `batchSellToken`。
4. 当 `type=all` 时，将 `ExecuteToken.status` 更新为 `sell`；分阶段卖出不会立即改为 `sell`。

随后可以调用 `POST /v1/execute/closeAllAccounts` 关闭各钱包的 token account，释放剩余资产。`isFirst=true` 时控制器只操作线路配置里的 `firstWallet`，否则操作当前批次的 `ExecuteWallet`。

### 3.8 结束一轮：回收钱包余额和提现

入口：`POST /v1/execute/end`，参数 `{ "line": lineId, "force": boolean }`。

`end` 当前只调用 `recycleSol(line, force)`：

1. 查询当前 `eid` 的全部钱包（包括 `isActive=false` 的历史替换钱包）。
2. 逐个关闭 token accounts。
3. 将每个钱包剩余 SOL 全部转回当前 `ExecuteData.bossAddress`。

这一步不会把当前 `ExecuteData.active` 改为 `false`，也不会自动创建新批次。下一次调用 `/v1/execute/start` 时，只有在钱包余额已经清空的前提下才会执行 `generateBoss` 完成批次切换。

如需从 boss 转到线路提现地址，可调用 `POST /v1/execute/withdraw`：

- 传 `amount` 时转固定数量；
- 不传时调用 `transferAllSol` 转出 boss 的全部 SOL；
- 目标来自 `ExecuteLine.withdrawAddress`。

## 4. `nextWallet`：替换一批执行钱包

入口：`POST /v1/execute/nextWallet`。

该方法针对当前活动钱包逐个执行：

1. 生成新 keypair，并创建新的 `ExecuteWallet`，绑定当前 `eid`。
2. 从旧钱包转出约 `0.01 SOL` 给新钱包。
3. 将新地址设为 `isActive=true`，旧地址设为 `isActive=false`。

切换前会检查活动钱包的 SPL Token 和 Token-2022 账户；任一账户的原始余额大于 `100` 时会报错。请求体可传 `force: true` 跳过持仓检查并强制切换。

同一条 line 的钱包轮换会通过分布式锁串行执行；轮换进行中再次请求会返回错误，不会重复创建钱包。新钱包会先以非活动状态创建，完成转账后再切换活动状态。

替换后，普通交易只使用新钱包；`getWallets(line, true)` 仍可查到旧钱包，便于后续余额回收或审计。

## 5. 自动交易 `autoSwap`

自动服务位于 [`app/service/autoSwap.js`](../app/service/autoSwap.js)，设计上的循环为：

```text
检查线路开关和钱包余额
        |
        +-- 余额不足 --> recycleSol
        |                 -> generateNewBoss
        |                 -> generateWallets
        |                 -> 重新 start
        |
        +-- 余额足够 --> 随机选择 tokenList
                          -> checkToken
                          -> buy first
                          -> 等待机器人入场（最多约 60 秒）
                          -> sell multi（有入场时）
                          -> 再等待机器人入场
                          -> sell all
                          -> closeAllAccounts
                          -> 重新 start
```

自动循环使用的关键数据仍然是同一套四模型：

- 从 `ExecuteLine` 读取 `autoSwap`、线路和钱包配置；
- 从 `ExecuteData` 取得当前 `eid`；
- 通过 `ExecuteToken` 记录每次 token 检查和交易状态；
- 通过 `ExecuteWallet` 查询余额和 token 持仓。

## 6. 主要接口入口

| 接口 | 作用 | 主要落点 |
| --- | --- | --- |
| `POST /v1/execute/start` | 启动线路或切换 boss 批次 | `executeSwap.start` |
| `POST /v1/execute/generateWallets` | 按线路配置生成/补款执行钱包 | `executeSwap.generateWallets` |
| `POST /v1/executetoken/tokenList` | 获取线路可选代币 | `executeToken.getTokenList` |
| `POST /v1/execute/checkToken` | 校验代币并创建/复用 `ExecuteToken` | `executeSwap.checkToken` |
| `POST /v1/execute/buyToken` | 按阶段或指定钱包买入 | `executeSwap.buyToken*` |
| `POST /v1/execute/sellToken` | 按阶段、比例或全部卖出 | `executeSwap.sellToken*` |
| `POST /v1/execute/closeAllAccounts` | 关闭 token accounts | `executeSwap.closeAllAccounts` |
| `POST /v1/execute/end` | 回收当前批次钱包 SOL 到 boss | `executeSwap.end/recycleSol` |
| `POST /v1/execute/nextWallet` | 替换当前活动钱包 | `executeSwap.nextWallet` |
| `POST /v1/execute/withdraw` | 从 boss 提现到线路地址 | `executeSwap.withdraw` |
| `POST /v1/execute/autoSwap` | 查询/更新线路自动交易开关 | `ExecuteLine.autoSwap` |

路由定义见 [`app/router.js`](../app/router.js)，控制器入口见 [`app/controller/executeSwap.js`](../app/controller/executeSwap.js) 和 [`app/controller/executeToken.js`](../app/controller/executeToken.js)。

## 7. 当前代码的注意点

以下是阅读当前实现时需要特别注意的地方：

1. **自动交易开关不会真正启动服务。** `POST /v1/execute/autoSwap` 只更新 `ExecuteLine.autoSwap`；启用分支中的 `ctx.service.autoSwap.start(line)` 当前被注释掉了。
2. **`autoSwap.start` 先初始化批次。** 启动时先获取当前 `ExecuteData`，恢复 pending boss，并在新活动批次尚无钱包时生成钱包，然后执行余额检查。首次 boss 未充值时会返回待充值提示。
3. **钱包和配置依赖数组下标匹配。** 活动钱包按 `wid`、`_id` 排序后与 `walletConfig[index]` 配对。调整配置顺序或钱包数量时，应确认每项仍对应预期地址。
4. **`nextWallet` 创建时使用了 `active:false`，模型字段实际叫 `isActive`。** 后续代码会再把新地址更新成 `isActive=true`，但字段命名不一致，且新记录没有补充 `createTime` 等批次元数据。
5. **私钥以明文 Base58 保存。** `ExecuteData`、`ExecuteWallet`、根目录 `keypair.json` 都直接保存私钥；生产环境至少应限制数据库和文件权限，并考虑加密存储和密钥轮换。
6. **`initTokenList` 目前是空实现。** 调用初始化接口不会生成或同步 `ExecuteToken`。
7. **`end` 不负责切换批次。** 它只回收资产；批次状态切换要等下一次 `/start`，且 `/start` 会先检查钱包余额是否已清零。
8. **`status=end` 更像历史兼容状态。** 当前 `sellToken(type="all")` 实际写入的是 `status=sell`，代码只在统计 `buyTimes` 时查询 `status=end`，主流程中没有看到把代币更新为 `end` 的路径。

## 8. 推荐的人工操作顺序

如果不使用自动服务，一轮线路执行可以按下面顺序调用：

```text
1. 确认 ExecuteLine 配置
2. /v1/execute/start
3. /v1/execute/generateWallets
4. /v1/executetoken/tokenList（可选）
5. /v1/execute/checkToken
6. /v1/execute/buyToken
7. /v1/execute/sellToken（可多阶段）
8. /v1/execute/closeAllAccounts
9. /v1/execute/end
10. /v1/execute/withdraw（可选）
11. 下一轮再次 /v1/execute/start，触发新 eid
```

排查问题时，优先用 `line` 找当前活动 `ExecuteData`，再用 `eid` 关联 `ExecuteWallet` 和 `ExecuteToken`。不要只按钱包地址或 token 地址排查，因为同一个地址可能跨线路或跨批次出现。
