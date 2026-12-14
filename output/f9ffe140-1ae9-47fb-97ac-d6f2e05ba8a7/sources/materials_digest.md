# 资料摘要：buyStages 配置说明

## 来源

- 项目实现：`app/service/executeSwap.js`（买入阶段解析与校验、按阶段选择与分发、首钱包顺序、余额展示）。
- 配置写入入口：`app/controller/executeSwap.js` 中的 `updateLineData()`。
- 项目说明：`docs/execute-workflow.md` 第 3.6 节。
- 测试：`test/app/service/executeSwapBuyStages.test.js`。
- 现存配置样例：`app/alines/line-1-备份.json`、`app/constants/executeData.js`（说明旧配置仍有现实用例）。

## 已核实行为

### 新格式

- `walletConfig` 数组每项按活动钱包稳定顺序对应一个钱包。新配置形如 `{"transferAmount":0.1,"buyStages":[{"stage":1,"isAxiom":true,"buyAmount":0.01},{"stage":10,"buyTimes":2,"buyAmount":0.01}]}`。
- `stage` 为整数 1–10，可跳号，同一钱包内不可重复；最多十个条目。没有 `enable` 字段；显式出现 `enable` 会被拒绝。删除阶段条目可停用，空数组表示不参与买入。
- 每条阶段必须带正数 `buyAmount`，可为非空的正数数组（供随机抽取一个候选金额）。新版不从钱包级 `buyAmount` 继承。每笔以 SOL 为单位。
- `buyTimes` 默认 1，范围为整数 1–100；指定 n 时该阶段生成 n 笔等金额订单。带重复笔数时服务按小批次分发（当前适配器每批规模受限，订单不会被截断）。为重复订单加唯一 Memo，使相同输入交易也能产生不同签名。
- `isAxiom` 等买入路由参数在阶段级配置；配置项一般先取钱包默认，再由阶段值覆盖；线路级滑点会覆盖钱包或阶段级滑点。
- 不同钱包可新旧格式混用；同一个钱包项如果同时含 `buyStages` 与 `firstBuy` / `multiBuy` / `secondBuy` / `thirdBuy`，配置校验会拒绝。

### 旧格式与兼容

- 旧字段仍受支持，既可布尔值（例如 `firstBuy: true`），也可对象：`firstBuy: {"enable":true,"isAxiom":true,"buyAmount":0.01}`。其他三个字段同理。
- 映射：`first` → 阶段 1，`multi` → 阶段 2，`second` → 阶段 3，`third` → 阶段 4；类型可写请求名，也可在 `firstWallet.type` 等旧格式中写 `firstBuy` 等字段名。
- 旧格式不要求迁移。旧买入分支保留既有适配器路径；已有配置样例仍采用旧字段。
- 切换到新格式时，迁移同一个钱包的买入阶段，不要在同一对象同时保留新旧字段。

### 请求和执行

- `POST /v1/execute/buyToken` 参数 `tid`、`type`，可选 `walletAddress`。
- `type: "stage10"` 执行第 10 阶段；附 `walletAddress` 时只对指定活动钱包执行。
- `type: ["stage10","stage1"]` 按数组顺序依次执行；不允许重复编号（包括 `first` 与 `stage1` 等价导致的重复），也不能将 `all` 与其他阶段混用。
- `type: "all"`：新阶段存在时按数字编号升序执行，仅执行已配置阶段；纯旧配置保持原适配器路径。只指定一个旧配置钱包时，`all` 保留原先单笔首匹配行为。
- 旧名称与编号关系：`first`/`stage1`、`multi`/`stage2`、`second`/`stage3`、`third`/`stage4`。
- 配置中的 `firstWallet` 是单独的钱包设置，不属于 `walletConfig` 中的执行钱包。其阶段按相同编号匹配；`position` 决定前置/后置，`isBundle: false` 使用既有独立发送流程。`autoSwap` 仍只请求 `first`（阶段 1）。
- 钱包余额接口：新版 `buyAmountArr` 展示配置中的候选金额；`buyAmount` 是最大单笔候选金额，空阶段为 0，不代表整轮预算或手续费。旧配置按原规则汇总可用金额。
- 阶段执行不是原子操作：后续阶段失败不会回滚已发出的前序交易。发送结果未知时应先核对链上原交易，不要盲目重发整组。

## 经回归测试覆盖

- stage10、跳号、金额必填、金额数组、buyTimes 上下限及互斥校验。
- 单钱包阶段选择与数组顺序、all 数字顺序、firstWallet 别名/前后顺序。
- 旧格式兼容及余额展示。
- 四类 AMM 的重复买入签名在模拟 RPC 环境下验证。

无真实交易广播；写入入口由 `updateLineData()` 在保存前校验 `walletConfig`。