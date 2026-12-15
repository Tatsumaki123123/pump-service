# 项目约定

- 买入配置只用 `buyStages`（含 `firstWallet`），支持单个阶段对象 `{ stage, amount, ... }` 或阶段数组 `[{ stage, amount, ... }]`。`amount` 为 SOL、必填；不使用 `enable`、旧 `*Buy` 或配置字段 `buyAmount`。旧阶段迁移顺序：`firstBuy` → 1，`multiBuy` → 2，`secondBuy` → 3，`thirdBuy` → 4。
- `POST /v1/execute/getWallets` 默认只返回 `address`、`balance`、`mainWallet`、`transferAmount`、`buyStages`。没有 `buyStages` 时返回 `[]`；内部余额检查仍保留派生的 `buyAmount` / `buyAmountArr`，不在接口中返回。
- `POST /v1/execute/buyToken` 传 `stage`（数字 1–10、整数阶段数组或 `"all"`），不接受旧 `type`。指定 `walletAddress` 时 `stage` 可省略或显式传 1，只使用目标活动钱包的第 1 阶段；缺失该配置则报错。指定钱包的卖出按 100% 全量卖出，不依赖 `buyStages`；批量卖出保持原规则。
- `POST /v1/execute/sweepToken` 只传 `line` 和 `token` 时全量归集到 `mainWallet`；同时传 `sourceWalletAddresses` 和 `targetWalletAddress` 时只归集指定来源到当前批次的活动执行钱包。定向模式不改主钱包配置，不接受跨线路或历史批次钱包。
