"use strict";

/**
 * pumpfundata 数据链路自测（不需要 API key / 不需要 Mongo）。
 *
 * 用法：node scripts/pfd-selftest.js
 *
 * 覆盖：
 *  1. 合成 parquet -> 分块读取 -> 事件聚合
 *  2. 内盘虚拟储备定价、USDC 计价、毕业事件
 *  3. 5m/15m/1h 指标与 AVE 字段结构对齐
 *  4. Mongo 查询条件与市值区间换算
 *  5. 落库写入操作形态（幂等）
 *  6. 分批识别旧 token，过期 token 和小时水位不随采集轮数累积
 */

const assert = require("assert");
const path = require("path");
const os = require("os");
const fs = require("fs");
const http = require("node:http");
const { once } = require("node:events");

const { readRows } = require("../app/libs/pfd/parquet");
const {
  HourAggregator,
  WSOL,
  USDC,
} = require("../app/libs/pfd/indexer");
const { buildTailStats, toAveToken } = require("../app/libs/pfd/aveShape");
const { PfdManager, buildTokenQuery, categoryMode, slotKey } = require("../app/libs/pfd/manager");
const { PfdStore } = require("../app/libs/pfd/store");

const AVE_KEYS = [
  "token",
  "symbol",
  "icon",
  "token1_address",
  "token1_symbol",
  "token1_logo_url",
  "mkt_cap",
  "create_time",
  "amm",
  "usdPrice",
  "pool",
  "volume_u_5m",
  "volume_u_1h",
  "gas_fee_sum",
  "wallet_count",
  "transaction_count",
  "buy_count",
  "sell_count",
  "percent5m",
  "percent1h",
  "latest_time",
  "holders",
];

const TOKEN_MINT_A = "MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOKEN_MINT_B = "MintBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const TOKEN_MINT_C = "MintCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const CREATOR = "CreatorWa11et111111111111111111111111111111";

const now = Date.now();
// 放在 4 分钟前，保证落在 5m/15m 指标窗口内
const baseTs = Math.floor((now - 4 * 60 * 1000) / 1000);

const rows = [];
function addRow(overrides) {
  rows.push({
    event_type: "swap",
    timestamp: baseTs,
    token_mint: TOKEN_MINT_A,
    token_creator: "",
    token_total_supply: 0,
    name: "",
    symbol: "",
    uri: "",
    action: "buy",
    user_wallet: "",
    token_amount: 0,
    lamports_amount: 0,
    lamports_mint: WSOL,
    fee_lamports: 0,
    real_token_reserve: 0,
    real_lamports_reserve: 0,
    virtual_token_reserve: 0,
    virtual_lamports_reserve: 0,
    ...overrides,
  });
}

// A：标准内盘，两笔买单把市值推到约 47.37 SOL
addRow({
  event_type: "create",
  timestamp: baseTs,
  token_mint: TOKEN_MINT_A,
  token_creator: CREATOR,
  token_total_supply: 1_000_000_000 * 1e6,
  name: "Alpha",
  symbol: "ALPHA",
  uri: "https://example.com/a.json",
  action: "",
});
addRow({
  timestamp: baseTs + 60,
  token_mint: TOKEN_MINT_A,
  user_wallet: "Wallet111",
  lamports_amount: 10 * 1e9,
  fee_lamports: 0.01 * 1e9,
  virtual_lamports_reserve: 40 * 1e9,
  virtual_token_reserve: 980_000_000 * 1e6,
});
addRow({
  timestamp: baseTs + 120,
  token_mint: TOKEN_MINT_A,
  user_wallet: "Wallet222",
  lamports_amount: 5 * 1e9,
  fee_lamports: 0.005 * 1e9,
  virtual_lamports_reserve: 45 * 1e9,
  virtual_token_reserve: 950_000_000 * 1e6,
});

// B：以 USDC 计价，价格 1.0001e-5 USD/枚 -> 市值约 10001 USD
addRow({
  event_type: "create",
  timestamp: baseTs + 10,
  token_mint: TOKEN_MINT_B,
  token_creator: CREATOR,
  token_total_supply: 1_000_000_000 * 1e6,
  name: "Beta",
  symbol: "BETA",
  action: "",
});
addRow({
  timestamp: baseTs + 200,
  token_mint: TOKEN_MINT_B,
  user_wallet: "Wallet333",
  action: "sell",
  lamports_mint: USDC,
  lamports_decimal: 6,
  lamports_amount: 100 * 1e6,
  fee_lamports: 0.1 * 1e6,
  virtual_lamports_reserve: 10_000 * 1e6,
  virtual_token_reserve: 999_900_000 * 1e6,
});

// C：毕业币
addRow({
  event_type: "create",
  timestamp: baseTs + 20,
  token_mint: TOKEN_MINT_C,
  token_creator: CREATOR,
  token_total_supply: 1_000_000_000 * 1e6,
  symbol: "GAMMA",
  action: "",
});
addRow({
  timestamp: baseTs + 300,
  token_mint: TOKEN_MINT_C,
  virtual_lamports_reserve: 85 * 1e9,
  virtual_token_reserve: 500_000_000 * 1e6,
});
addRow({
  event_type: "bonding_complete",
  timestamp: baseTs + 400,
  token_mint: TOKEN_MINT_C,
  action: "",
});

async function checkIngestRetention() {
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  const docs = new Map();
  const covered = new Map([["pump_fun", new Set()]]);
  const lookups = [];
  const logs = [];
  const keyOf = (at) => {
    const iso = new Date(at).toISOString();
    return slotKey(iso.slice(0, 10), Number(iso.slice(11, 13)));
  };
  const firstAt = Math.floor(Date.now() / hour) * hour;
  covered.get("pump_fun").add(keyOf(firstAt - 24 * day));
  const manager = new PfdManager({
    baseDir: __dirname,
    config: { pumpFunData: { apiKey: "offline", warmDays: 20, ingestAmm: false } },
    logger: { info: (line) => logs.push(line), warn() {}, error() {} },
    model: {
      PfdCoverage: {
        find: () => ({ lean: async () => [...covered].map(([exchange, hours]) => ({ exchange, hours: [...hours] })) }),
        findOne: ({ exchange }) => ({ lean: async () => ({ hours: [...(covered.get(exchange) || [])] }) }),
        async updateOne({ exchange }, update) {
          if (!covered.has(exchange)) covered.set(exchange, new Set());
          for (const key of update.$addToSet.hours.$each) covered.get(exchange).add(key);
        },
        async updateMany(query, update) {
          for (const hours of covered.values()) {
            for (const key of hours) if (key < update.$pull.hours.$lt) hours.delete(key);
          }
        },
      },
      PfdToken: {
        find(query, projection) {
          assert.strictEqual(query.exchange, "pump_fun");
          assert.deepStrictEqual(projection, { _id: 0, token: 1 });
          assert.ok(query.token.$in.length > 0 && query.token.$in.length <= 1000);
          lookups.push(query.token.$in.length);
          return {
            lean: async () => query.token.$in.filter((token) => {
              const doc = docs.get(`pump_fun:${token}`);
              return doc && doc.createAt >= query.createAt.$gte;
            }).map((token) => ({ token })),
          };
        },
        async bulkWrite(ops) {
          for (const { updateOne } of ops) {
            const { exchange, token } = updateOne.filter;
            const key = `${exchange}:${token}`;
            const previous = docs.get(key);
            if (exchange === "pump_fun") {
              assert.strictEqual(updateOne.upsert, Boolean(updateOne.update.$set.createAt));
            }
            const cutoff = updateOne.filter.createAt?.$gte;
            const matches = previous && (cutoff === undefined || previous.createAt >= cutoff);
            if (matches || updateOne.upsert) {
              docs.set(key, {
                ...previous,
                ...updateOne.update.$set,
                exchange,
                lastAt: Math.max(previous?.lastAt || 0, updateOne.update.$max.lastAt),
              });
            }
          }
        },
        async deleteMany({ exchange, createAt, lastAt }) {
          let deletedCount = 0;
          for (const [key, doc] of docs) {
            if (doc.exchange !== exchange) continue;
            if (createAt ? doc.createAt < createAt.$lt : doc.lastAt < lastAt.$lt) {
              docs.delete(key);
              deletedCount += 1;
            }
          }
          return { deletedCount };
        },
      },
    },
  });
  manager._rebuildTail = async () => {};
  manager.pruneDiskCache = async () => ({ removed: 0 });
  const realNow = Date.now;
  try {
    Date.now = () => firstAt;
    await manager.ready();
    assert.deepStrictEqual(lookups, [], "初始化不再扫描 token 库");
    assert.strictEqual(manager._coverage.get("pump_fun").size, 0);
    assert.strictEqual(manager._tracked, undefined);

    const olderAt = firstAt - 24 * day;
    const olderDate = new Date(olderAt).toISOString().slice(0, 10);
    manager.store.getRange = async () => ({ start: olderDate, end: olderDate });
    let summary = await manager.ensureRange("pump_fun", olderAt, olderAt, { dryRun: true });
    assert.strictEqual(summary.missing, 0, "手动补历史时仍应识别已入库的小时");

    for (let round = 0; round < 3; round += 1) {
      const at = firstAt + round * 23 * day;
      Date.now = () => at;
      const token = `created-${round}`;
      await manager._persistSlotAggregates("pump_fun", [{ token, createAt: at, priceQuote: 1 }], {});
      const unknown = Array.from({ length: 1000 }, (_, i) => ({ token: `unknown-${i}`, priceQuote: 2 }));
      await manager._persistSlotAggregates("pump_fun", [...unknown, { token, priceQuote: 3 }], {});
      assert.deepStrictEqual(lookups.slice(-2), [1000, 1]);
      assert.strictEqual(docs.get(`pump_fun:${token}`).priceQuote, 3);
      await manager._persistSlotAggregates("pump_amm", [
        { token, priceQuote: 4, lastAt: at },
        { token: `created-${round - 1}`, priceQuote: 5, lastAt: at },
      ], {});
      assert.strictEqual(docs.get(`pump_amm:${token}`).priceQuote, 4);
      if (round > 0) {
        const expired = `created-${round - 1}`;
        await manager._persistSlotAggregates("pump_fun", [{ token: expired, priceQuote: 9 }], {});
        assert.strictEqual(docs.get(`pump_fun:${expired}`).priceQuote, 3, "已过窗口的 token 不再更新内盘");
        assert.strictEqual(docs.get(`pump_amm:${expired}`).priceQuote, 4, "已过窗口的 token 不再更新 AMM");
      }
      const oldKey = keyOf(at - 24 * day);
      const activeKey = keyOf(at - hour);
      await manager._markIngested("pump_fun", [oldKey, activeKey]);
      assert.ok(covered.get("pump_fun").has(oldKey), "允许显式补录历史水位");
      const pruned = await manager.prune();
      assert.strictEqual(pruned.pumpFun, round === 0 ? 0 : 1);
      assert.deepStrictEqual([...docs.keys()], [`pump_fun:${token}`, `pump_amm:${token}`]);
      assert.deepStrictEqual([...covered.get("pump_fun")], [activeKey]);
      assert.deepStrictEqual([...manager._coverage.get("pump_fun")], [activeKey]);
    }

    const backfillAt = firstAt - 30 * day;
    const backfillDate = new Date(backfillAt).toISOString().slice(0, 10);
    manager.store.getRange = async () => ({ start: backfillDate, end: backfillDate });
    manager._solUsd = async () => 0;
    manager.cacheKeepHours = 0;
    manager._ingestSlot = (exchange, slot, options) => manager._persistSlotAggregates(
      exchange,
      [{ token: "historical", ...(slot.ts === backfillAt ? { createAt: backfillAt, priceQuote: 1 } : { priceQuote: 2 }) }],
      options,
    );
    summary = await manager.ensureRange("pump_fun", backfillAt, backfillAt + hour);
    assert.strictEqual(summary.downloaded, 2);
    assert.strictEqual(docs.get("pump_fun:historical").priceQuote, 2, "手动补数应保留同一历史区间内的后续更新");
    assert.strictEqual(manager._coverage.get("pump_fun").size, 1);
    assert.strictEqual((await manager.dailyIngest()).error, undefined);
    assert.ok(logs.some((line) => line.includes(`采集内存 pid=${process.pid}`) &&
      line.includes("heapUsed=") && line.includes("arrayBuffers=") && line.includes("sampledPeakRss=")));
  } finally {
    Date.now = realNow;
  }
}

async function checkHourStore(tmpDir, buffer) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    const hour = new URL(req.url, "http://127.0.0.1").searchParams.get("hour");
    if (hour === "2") return res.end("not parquet");
    if (hour === "3") {
      res.writeHead(402, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "out of credits" }));
    }
    if (hour === "4") {
      res.writeHead(200, { "Content-Length": buffer.length });
      res.write(buffer.subarray(0, 4));
      return setImmediate(() => res.destroy());
    }
    res.write(buffer.subarray(0, 13));
    setImmediate(() => res.end(buffer.subarray(13)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cacheDir = path.join(tmpDir, "cache");
  const store = new PfdStore({
    apiKey: "offline", cacheDir, baseUrl: `http://127.0.0.1:${server.address().port}`, minIntervalMs: 0,
  });
  const date = "2026-01-01";
  const exchange = "pump_fun";
  try {
    assert.strictEqual(await store.withHourFile(exchange, date, 1, { cacheOnly: true }, () => 1), null);
    assert.strictEqual(requests, 0, "恢复尾窗时，缓存缺失不得发下载请求");
    const copies = await Promise.all([store.getHour(exchange, date, 1), store.getHour(exchange, date, 1)]);
    assert.deepStrictEqual(copies, [buffer, buffer]);
    assert.strictEqual(requests, 1, "并发缓存未命中只下载一次");
    assert.deepStrictEqual(await store.getHour(exchange, date, 1), buffer);
    assert.strictEqual(store.stats.cacheHits, 1);
    fs.writeFileSync(store.hourPath(exchange, date, 1), "broken cache");
    assert.strictEqual(await store.withHourFile(exchange, date, 1, { cacheOnly: true }, () => 1), null);
    assert.deepStrictEqual(await store.getHour(exchange, date, 1), buffer, "损坏缓存应自动重下");
    assert.strictEqual(requests, 2);
    const transient = await store.withHourFile(exchange, date, 0, { cache: false, force: true }, (file) => {
      assert.deepStrictEqual(fs.readFileSync(file), buffer);
      return file;
    });
    assert.ok(!fs.existsSync(transient) && !store.hasHour(exchange, date, 0), "临时文件处理后删除，不发布为缓存");
    await assert.rejects(store.withHourFile(exchange, date, 0, { cache: false }, () => {
      throw new Error("consumer failed");
    }), /consumer failed/);
    await assert.rejects(store.getHour(exchange, date, 2), { code: "PFD_BAD_FILE" });
    await assert.rejects(store.getHour(exchange, date, 4));
    await assert.rejects(store.getHour(exchange, date, 3), (error) =>
      error.code === "PFD_NO_CREDITS" && /out of credits/.test(error.message),
    );
    await assert.rejects(store.getHour(exchange, date, 5), { code: "PFD_NO_CREDITS" });
    assert.strictEqual(requests, 7, "额度耗尽后的重复请求在本地拦截");
    assert.deepStrictEqual(fs.readdirSync(path.dirname(store.hourPath(exchange, date, 1))), ["01.parquet"]);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function checkTailCache(file) {
  const hour = 60 * 60 * 1000;
  const realNow = Date.now;
  // 文件名与合成数据的时间无关；选择一个近期小时槽，避免测试在整点附近跨小时。
  const slotAt = Math.floor((baseTs * 1000 + 5 * 60 * 1000) / hour) * hour;
  const iso = new Date(slotAt).toISOString();
  const slot = { ts: slotAt, date: iso.slice(0, 10), hour: Number(iso.slice(11, 13)) };
  const manager = new PfdManager({
    baseDir: __dirname,
    config: { pumpFunData: { apiKey: "offline", ingestAmm: false } },
    logger: { info() {}, warn() {} },
  });
  let reads = 0;
  let active = 0;
  let peak = 0;
  manager.store.withHourFile = async (exchange, date, hour, options, consume) => {
    if (date !== slot.date || hour !== slot.hour) return null;
    reads += 1;
    peak = Math.max(peak, ++active);
    try { return await consume(file); } finally { active -= 1; }
  };
  try {
    const firstNow = baseTs * 1000 + 4 * 60 * 1000;
    Date.now = () => firstNow;
    const expected = [];
    new HourAggregator("pump_fun", { onSwap: (trade) => expected.push(trade) }).addRows(rows);
    // 采集保持现有字段口径（逐笔手续费此前未投影）。
    expected.forEach((trade) => { trade.f = 0; });
    await Promise.all([
      manager._ingestSlot("pump_fun", slot, { persistIndex: false, cache: false }),
      manager._ingestSlot("pump_fun", slot, { persistIndex: false, cache: false }),
    ]);
    assert.strictEqual(peak, 1, "同一进程不并发解码多个小时");
    assert.deepStrictEqual([...manager._tailRecords()], expected, "重复刷新同一小时不得重复计数");

    Date.now = () => Math.max(firstNow, slotAt + hour);
    await manager._rebuildTail();
    await manager._rebuildTail();
    assert.strictEqual(reads, 3, "完整小时替换临时数据，已加载小时不再重复解码");
    assert.deepStrictEqual(
      buildTailStats(manager._tailRecords(), Date.now()), buildTailStats(expected, Date.now()),
      "裁剪已过 15 分钟的钱包字段不改变成交指标",
    );
    Date.now = () => slotAt + 3 * hour;
    assert.strictEqual(manager._tailCount(), 0, "过期小时整体释放");
  } finally {
    Date.now = realNow;
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pfd-selftest-"));
  const file = path.join(tmpDir, "sample.parquet");

  const { parquetWriteBuffer } = await import("hyparquet-writer");
  const INT64_COLUMNS = new Set([
    "token_total_supply",
    "token_amount",
    "lamports_amount",
    "fee_lamports",
    "real_token_reserve",
    "real_lamports_reserve",
    "virtual_token_reserve",
    "virtual_lamports_reserve",
  ]);
  const DOUBLE_COLUMNS = new Set(["timestamp"]);
  const columnData = Object.keys(rows[0]).map((name) => {
    if (INT64_COLUMNS.has(name)) {
      return {
        name,
        type: "INT64",
        data: rows.map((row) => BigInt(Math.round(row[name] || 0))),
      };
    }
    if (DOUBLE_COLUMNS.has(name)) {
      return { name, type: "DOUBLE", data: rows.map((row) => Number(row[name])) };
    }
    return { name, type: "STRING", data: rows.map((row) => String(row[name] ?? "")) };
  });
  const buffer = Buffer.from(parquetWriteBuffer({ columnData, rowGroupSize: 5 }));
  fs.writeFileSync(file, buffer);
  console.log(`✓ 生成测试 parquet：${file} (${buffer.length} bytes, ${rows.length} 行)`);

  await checkHourStore(tmpDir, buffer);

  // ---- 1. 分块读取 + 聚合
  const trades = [];
  const aggregator = new HourAggregator("pump_fun", {
    onSwap: (record) => trades.push(record),
  });
  const chunks = [];
  const result = await readRows(
    file,
    Object.keys(rows[0]),
    (chunk) => { chunks.push(chunk.length); aggregator.addRows(chunk); },
    { chunkSize: 3 },
  );
  assert.strictEqual(result.numRows, rows.length, "行数应与写入一致");
  assert.strictEqual(result.emitted, rows.length);
  assert.deepStrictEqual(chunks, [3, 2, 3], "分块不能跨物理行组");
  const bufferResult = await readRows(buffer, Object.keys(rows[0]), () => {}, { chunkSize: 3 });
  assert.deepStrictEqual(bufferResult, result, "文件和 Buffer 输入的解码结果一致");
  await checkTailCache(file);
  console.log(`✓ 分块读取 ${result.numRows} 行，触发 ${trades.length} 笔 swap 回调`);

  const aggList = aggregator.finalize();
  const byMint = new Map(aggList.map((item) => [item.token, item]));

  const a = byMint.get(TOKEN_MINT_A);
  const b = byMint.get(TOKEN_MINT_B);
  const c = byMint.get(TOKEN_MINT_C);

  assert.ok(a && b && c, "三个 token 都应聚合出来");

  // ---- 2. 定价与市值
  const expectedPriceA = 45 / 950_000_000;
  assert.ok(
    Math.abs(a.priceQuote - expectedPriceA) / expectedPriceA < 1e-6,
    `A 价格应约 ${expectedPriceA}，实际 ${a.priceQuote}`,
  );
  assert.ok(
    Math.abs(a.mcapQuote - expectedPriceA * 1e9) / (expectedPriceA * 1e9) < 1e-6,
    `A 市值应约 ${expectedPriceA * 1e9} SOL，实际 ${a.mcapQuote}`,
  );
  assert.strictEqual(a.symbol, "ALPHA");
  assert.strictEqual(a.creator, CREATOR);
  assert.strictEqual(a.graduatedAt, null);
  console.log(`✓ 内盘定价：price=${a.priceQuote.toExponential(4)} SOL, mcap=${a.mcapQuote.toFixed(4)} SOL`);

  const expectedPriceB = 10_000 / 999_900_000;
  assert.ok(
    Math.abs(b.priceQuote - expectedPriceB) / expectedPriceB < 1e-6,
    `B 价格应约 ${expectedPriceB}，实际 ${b.priceQuote}`,
  );
  assert.strictEqual(b.quoteKind, "usd");
  assert.strictEqual(b.quoteMint, USDC);
  console.log(`✓ USDC 计价：price=${b.priceQuote.toExponential(4)} USD, mcap=${b.mcapQuote.toFixed(2)} USD`);

  assert.ok(c.graduatedAt > 0, "C 应记录毕业时间");
  console.log(`✓ 毕业事件：token 仍被保留，graduatedAt=${c.graduatedAt}`);

  // ---- 3. 尾窗指标 + AVE 结构
  const solUsd = 200;
  const statsMap = buildTailStats(trades, Date.now(), new Set([TOKEN_MINT_A]));
  const statsA = statsMap.get(TOKEN_MINT_A);
  assert.ok(statsA, "A 应有尾窗统计");
  assert.strictEqual(statsA.tx15m, 2, "A 的 15m 成交数");
  assert.strictEqual(statsA.buy15m, 2);
  assert.strictEqual(statsA.vol15m > 0, true);

  const aveToken = toAveToken(a, { solUsd, stats: statsA, amm: "pump" });
  assert.deepStrictEqual(Object.keys(aveToken), AVE_KEYS, "字段必须与 aveTokenToDB 完全一致");
  assert.ok(
    Math.abs(aveToken.mkt_cap - a.mcapQuote * solUsd) < 1e-3,
    "USD 市值 = SOL 市值 × SOL 价格",
  );
  assert.strictEqual(aveToken.amm, "pump");
  assert.strictEqual(aveToken.token1_address, WSOL);
  assert.strictEqual(aveToken.wallet_count, 2, "15m 内两个不同钱包");
  assert.strictEqual(aveToken.holders, 0, "数据源没有 holders");

  const separateWindowStats = buildTailStats(
    [
      { m: TOKEN_MINT_A, t: Date.now() - 10 * 60 * 1000, q: 1, p: 1, k: "sol" },
      { m: TOKEN_MINT_A, t: Date.now() - 4 * 60 * 1000, q: 2, p: 2, k: "sol" },
    ],
    Date.now(),
    new Set([TOKEN_MINT_A]),
  ).get(TOKEN_MINT_A);
  const windowToken = toAveToken(a, { solUsd, stats: separateWindowStats });
  assert.strictEqual(windowToken.volume_u_5m, 400, "5m 成交额只包含最近 5 分钟");
  assert.strictEqual(windowToken.volume_u_1h, 600, "1h 成交额包含最近 1 小时");
  console.log(
    `✓ AVE 结构对齐：${Object.keys(aveToken).length} 个字段，mkt_cap=$${aveToken.mkt_cap.toFixed(2)}`,
  );

  // ---- 4. 查询条件
  const inQuery = buildTokenQuery(
    { mode: "in", mcpMin: 2000, mcpMax: 50000, createDay: 5, createDayEnd: 1 },
    200,
  );
  assert.strictEqual(inQuery.query.graduatedAt, null, "内盘必须过滤掉已毕业");
  assert.strictEqual(inQuery.query.quoteKind, "sol", "只返回 SOL 计价的 token");
  assert.strictEqual(inQuery.query.$or, undefined, "非 SOL 计价已排除，不需要 $or");
  assert.strictEqual(
    inQuery.query.createAt.$gte < inQuery.query.createAt.$lte,
    true,
  );
  assert.ok(
    Math.abs(inQuery.query.mcapQuote.$gte - 10) < 1e-9,
    "2000 USD / 200 = 10 SOL",
  );
  assert.ok(
    Math.abs(inQuery.query.mcapQuote.$lte - 250) < 1e-9,
    "50000 USD / 200 = 250 SOL",
  );

  const outQuery = buildTokenQuery(
    { mode: "out", mcpMin: 2000, mcpMax: 50000, createDay: 5, createDayEnd: 1 },
    200,
  );
  assert.deepStrictEqual(outQuery.query.graduatedAt, { $ne: null });

  const noPrice = buildTokenQuery(
    { mode: "in", mcpMin: 1, mcpMax: 2, createDay: 1, createDayEnd: 0 },
    0,
  );
  assert.strictEqual(noPrice.mcapFilterSkipped, true, "无 SOL 价格时必须标记跳过筛选");
  console.log("✓ 查询条件：内盘/外盘、美元→SOL 市值区间换算正确");

  // ---- 5. category 映射
  assert.deepStrictEqual(categoryMode("pump_in_new"), { mode: "in", exchange: "pump_fun" });
  assert.deepStrictEqual(categoryMode("pump_out_hot"), { mode: "out", exchange: "pump_fun" });
  assert.strictEqual(categoryMode("user"), null);
  console.log("✓ category 映射：pump_in_* -> 内盘，pump_out_* -> 外盘");

  // ---- 6. 落库写入形态
  const captured = [];
  const fakeApp = {
    model: {
      PfdToken: {
        bulkWrite: async (ops) => {
          captured.push(...ops);
          return { ok: 1 };
        },
      },
    },
  };
  const { upsertAggregates } = require("../app/libs/pfd/indexer");
  await upsertAggregates(fakeApp, "pump_fun", aggList, null);
  assert.strictEqual(captured.length, 3);
  const opA = captured.find((op) => op.updateOne.filter.token === TOKEN_MINT_A);
  assert.strictEqual(opA.updateOne.upsert, true);
  assert.ok(opA.updateOne.update.$max.lastAt > 0, "lastAt 必须用 $max 防止回退");
  assert.ok(opA.updateOne.update.$set.graduatedAt === undefined, "内盘 token 不应写 graduatedAt");
  const opC = captured.find((op) => op.updateOne.filter.token === TOKEN_MINT_C);
  assert.ok(opC.updateOne.update.$set.graduatedAt > 0, "毕业 token 应写入 graduatedAt");
  console.log("✓ 落库：$set 幂等 + $max 防回退，graduatedAt 只写一次");

  // ---- 7. 长期采集、历史回补与保留窗口
  await checkIngestRetention();
  console.log("采集保留窗口：三轮采集、分批查库、历史回补与内存日志验证通过");

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log("\n全部自测通过 ✅");
}

main().catch((error) => {
  console.error("\n自测失败 ❌");
  console.error(error);
  process.exit(1);
});
