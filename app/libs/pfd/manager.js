"use strict";

/**
 * pumpfundata 数据管理器（进程内单例，挂在 app 上）。
 *
 * 设计要点：
 *  - 官方只给「逐小时 parquet」，没有筛选/排序接口，也没有市值字段，
 *    所以这里把原始事件聚合成 token 级索引（Mongo），筛选在本地做。
 *  - 1 credit = 1 小时文件，因此每个小时文件只下一次（磁盘缓存），
 *    并且用 coverage 表记录已入库的小时，重启后不会重复扣费。
 *  - 只有「已经结束的小时」才永久入库；当前小时按 refreshLatestMinutes
 *    节流刷新，避免反复调用把 credit 烧光。
 *  - 所有可能烧钱的操作都有日预算上限。
 */

const path = require("path");
const { PfdStore } = require("./store");
const { readRows } = require("./parquet");
const { SolPrice } = require("./solPrice");
const { IconResolver } = require("./icon");
const {
  HourAggregator,
  upsertAggregates,
  PUMP_FUN_COLUMNS,
  PUMP_AMM_COLUMNS,
} = require("./indexer");
const { buildTailStats, toAveToken, TAIL_RETENTION_MS, WALLET_WINDOW_MS } = require("./aveShape");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TOKEN_LOOKUP_BATCH = 1000;
const TAIL_ONLY_COLUMNS = new Set(["action", "lamports_amount", "user_wallet"]);
const INDEX_ONLY_COLUMNS = new Set(["token_creator", "token_total_supply", "name", "symbol", "uri"]);
// 外盘在内存里筛，按 AMM 最新成交截取活跃候选
const OUT_CANDIDATE_LIMIT = 5000;

function pad2(value) {
  return String(value).padStart(2, "0");
}

function slotKey(date, hour) {
  return `${date}-${pad2(hour)}`;
}

function slotKeyOf(ms) {
  const slot = slotFromTs(ms);
  return slotKey(slot.date, slot.hour);
}

function pickedDeletedCount(result) {
  if (!result) return 0;
  if (typeof result.deletedCount === "number") return result.deletedCount;
  if (typeof result.n === "number") return result.n;
  return 0;
}

function formatMb(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) {
    return `${(value / 1024 / 1024 / 1024).toFixed(2)}GB`;
  }
  return `${(value / 1024 / 1024).toFixed(1)}MB`;
}

function slotFromTs(ts) {
  const at = Math.floor(ts / HOUR_MS) * HOUR_MS;
  const date = new Date(at);
  return {
    ts: at,
    date: `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`,
    hour: date.getUTCHours(),
  };
}

function slotsBetween(fromMs, toMs) {  const slots = [];
  const start = Math.floor(fromMs / HOUR_MS) * HOUR_MS;
  for (let ts = start; ts <= toMs; ts += HOUR_MS) {
    slots.push(slotFromTs(ts));
  }
  return slots;
}

function categoryMode(category) {
  const value = String(category || "");
  if (value.startsWith("pump_in") || value === "pump_in_new") {
    return { mode: "in", exchange: "pump_fun" };
  }
  if (value.startsWith("pump_out") || value.startsWith("stonk_out")) {
    return { mode: "out", exchange: "pump_fun" };
  }
  return null;
}

/**
 * 把 AVE 风格的筛选参数翻成 Mongo 查询。
 * 市值是 USD，库里存的是 SOL 市值，所以要用 SOL 价格换算区间。
 * 只返回以 WSOL 计价的 token，其它计价单位（USDC / 各种 SPL 代币）一律排除。
 */
function buildTokenQuery(params, solUsd) {
  const now = Date.now();
  const createFrom = now - params.createDay * DAY_MS;
  const createTo = now - params.createDayEnd * DAY_MS;

  const query = {
    exchange: "pump_fun",
    quoteKind: "sol",
    createAt: { $gte: createFrom, $lte: createTo },
  };
  // 内盘 = 还没毕业；外盘 = 已毕业（bonding_complete）
  if (params.mode === "in") {
    query.graduatedAt = null;
  } else {
    query.graduatedAt = { $ne: null };
  }

  let mcapFilterSkipped = false;
  if (solUsd > 0) {
    query.mcapQuote = {
      $gte: params.mcpMin / solUsd,
      $lte: params.mcpMax / solUsd,
    };
  } else {
    mcapFilterSkipped = true;
  }

  return { query, createFrom, createTo, mcapFilterSkipped };
}

/** 用 AMM 的最新状态覆盖内盘记录（AMM 数据更新时才覆盖） */
function pickEffective(row, ammRow) {
  if (!ammRow || (ammRow.lastAt || 0) < (row.lastAt || 0)) return row;
  return {
    ...row,
    priceQuote: ammRow.priceQuote,
    mcapQuote: ammRow.mcapQuote,
    mcapUsd: ammRow.mcapUsd,
    quoteKind: ammRow.quoteKind || row.quoteKind,
    quoteMint: ammRow.quoteMint || row.quoteMint,
    lastAt: ammRow.lastAt,
  };
}

/** 记录里的市值换算成美元；非 SOL/USDC 计价返回 0 */
function toUsdMcap(row, solUsd) {
  if (row.quoteKind === "usd") return Number(row.mcapQuote) || 0;
  if (!row.quoteKind || row.quoteKind === "sol") {
    return (Number(row.mcapQuote) || 0) * (Number(solUsd) || 0);
  }
  return 0;
}

class PfdManager {
  constructor(app) {
    this.app = app;
    const config = (app.config && app.config.pumpFunData) || {};
    this.config = config;
    this.logger = app.logger || console;

    this.cacheDir =
      config.cacheDir || path.join(app.baseDir, "run", "pfd-cache");

    this.store = new PfdStore({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      cacheDir: this.cacheDir,
      minIntervalMs: config.minIntervalMs,
      timeoutMs: config.timeoutMs,
      logger: this.logger,
    });

    this.solPrice = new SolPrice({
      persistPath: path.join(app.baseDir, "run", "pfd-cache", "sol-price.json"),
      logger: this.logger,
      fallbackPrice: Number(config.solUsdFallback) || 0,
    });

    // 图标后台解析：请求 uri 拿 metadata 里的 image，结果写回 Mongo
    this.icons = new IconResolver(app, {
      enabled: config.resolveIcon !== false,
      concurrency: config.iconConcurrency,
      perCall: config.iconPerCall,
    });

    this.maxFilesPerRun = Number(config.maxFilesPerRun) || 48;
    this.refreshLatestMinutes = Number(config.refreshLatestMinutes) || 10;
    this.tailHours = Math.max(2, Number(config.tailHours) || 2);
    // 入库后保留多少小时的 parquet 文件，其余删掉省磁盘（0 = 不清理）
    this.cacheKeepHours = Math.max(0, Number(config.cacheKeepHours ?? 72));
    // 定时任务覆盖最近多少天；每小时补缺失的完整小时，稳态约 24 credit/天/交易所
    this.warmDays = Math.max(1, Number(config.warmDays) || 30);
    // 下面两个上限跟着 warmDays 走，避免改了窗口却忘记放大上限、回补被截断
    this.dailyMaxFiles = Math.max(
      1,
      Number(config.dailyMaxFiles) || this.warmDays * 24 + 60,
    );
    this.dailyCreditBudget =
      Number(config.dailyCreditBudget) || this.warmDays * 48 + 200;
    // 是否同时采集 pump_amm（外盘）。关掉可以省一半 credit，但 pump_out_* 会没数据
    this.ingestAmm = config.ingestAmm !== false;
    // 拿不到 SOL/USD 时的行为：empty=返回空列表（安全，默认），skip=不筛市值照常返回
    this.missingSolPrice = config.missingSolPrice === "skip" ? "skip" : "empty";
    this.lastIngest = null;
    this.ingestRunning = false;

    this._coverage = new Map();
    this._tailBySlot = new Map();
    this._nextTailRefreshAt = 0;
    this._tailRefresh = null;
    this._ingestQueue = Promise.resolve();
    this._initPromise = null;
    this._currentHourFetchedAt = new Map();
    this._creditsUsedToday = { date: "", count: 0 };
    this.lastWarmSummary = null;
  }

  // ---------------------------------------------------------------- 基础状态

  get enabled() {
    return this.store.enabled;
  }

  async ready() {
    if (!this._initPromise) {
      this._initPromise = this._init().catch((error) => {
        this._initPromise = null;
        throw error;
      });
    }
    return this._initPromise;
  }

  _retentionCutoff(now = Date.now()) {
    return now - (this.warmDays + 2) * DAY_MS;
  }

  async _init() {
    const Coverage = this.app.model.PfdCoverage;
    const firstHour = slotKeyOf(this._retentionCutoff());

    const coverages = await Coverage.find({}).lean();
    for (const doc of coverages) {
      this._coverage.set(
        doc.exchange,
        new Set((doc.hours || []).filter((key) => key >= firstHour)),
      );
      if (doc.stats && doc.stats.creditDate && doc.stats.creditDate === this._today()) {
        this._creditsUsedToday = {
          date: doc.stats.creditDate,
          count: Number(doc.stats.creditCount) || 0,
        };
      }
    }
    if (!this._coverage.has("pump_fun")) this._coverage.set("pump_fun", new Set());
    if (!this._coverage.has("pump_amm")) this._coverage.set("pump_amm", new Set());

    this.logger.info(`[pfd] ready: pump_fun hours=${this._coverage.get("pump_fun").size}`);
  }

  _today() {
    return new Date().toISOString().slice(0, 10);
  }

  _spendCredit(count = 1) {
    const today = this._today();
    if (this._creditsUsedToday.date !== today) {
      this._creditsUsedToday = { date: today, count: 0 };
    }
    this._creditsUsedToday.count += count;
  }

  _budgetLeft() {
    const today = this._today();
    if (this._creditsUsedToday.date !== today) return this.dailyCreditBudget;
    return Math.max(0, this.dailyCreditBudget - this._creditsUsedToday.count);
  }

  _isIngested(exchange, key) {
    const set = this._coverage.get(exchange);
    return Boolean(set && set.has(key));
  }

  _pruneMemoryCoverage(firstHour) {
    for (const covered of this._coverage.values()) {
      for (const key of covered) {
        if (key < firstHour) covered.delete(key);
      }
    }
  }

  async _markIngested(exchange, keys) {
    if (!keys.length) return;
    const firstHour = slotKeyOf(this._retentionCutoff());
    this._pruneMemoryCoverage(firstHour);
    let set = this._coverage.get(exchange);
    if (!set) {
      set = new Set();
      this._coverage.set(exchange, set);
    }
    const fresh = keys.filter((key) => !set.has(key));
    if (!fresh.length) return;

    await this.app.model.PfdCoverage.updateOne(
      { exchange },
      {
        $addToSet: { hours: { $each: fresh } },
        $set: {
          lastRunAt: new Date(),
          "stats.creditDate": this._today(),
          "stats.creditCount": this._creditsUsedToday.count,
        },
      },
      { upsert: true },
    );
    // 早于保留窗口的手动补数仍记录在库里，但不常驻内存。
    const keepFrom = slotKeyOf(this._retentionCutoff());
    for (const key of fresh) {
      if (key >= keepFrom) set.add(key);
    }
  }

  async _markError(exchange, error) {
    try {
      await this.app.model.PfdCoverage.updateOne(
        { exchange },
        {
          $set: {
            lastError: `${error.code || error.name}: ${error.message}`.slice(0, 500),
            lastErrorAt: new Date(),
          },
        },
        { upsert: true },
      );
    } catch (inner) {
      // 记录错误失败不影响主流程
    }
  }

  // ---------------------------------------------------------------- 逐笔缓冲

  _tailSlotKey(exchange, slot) {
    return `${exchange}:${slot.ts}`;
  }

  _pruneTail(now = Date.now()) {
    const cutoff = now - TAIL_RETENTION_MS;
    for (const [key, entry] of this._tailBySlot) {
      if (entry.ts + HOUR_MS <= cutoff) this._tailBySlot.delete(key);
    }
  }

  _tailCount() {
    this._pruneTail();
    let count = 0;
    for (const { trades } of this._tailBySlot.values()) count += trades.length;
    return count;
  }

  *_tailRecords() {
    this._pruneTail();
    const entries = [...this._tailBySlot.values()].sort((a, b) =>
      Number(a.exchange === "pump_amm") - Number(b.exchange === "pump_amm") || a.ts - b.ts,
    );
    for (const { trades } of entries) yield* trades;
  }

  async _rebuildTail(sampleMemory) {
    if (!this.enabled) return;
    const now = Date.now();
    this._pruneTail(now);
    const slots = slotsBetween(now - this.tailHours * HOUR_MS, now - HOUR_MS)
      .filter((slot) => slot.ts + HOUR_MS > now - TAIL_RETENTION_MS);
    const exchanges = this.ingestAmm ? ["pump_fun", "pump_amm"] : ["pump_fun"];
    let loaded = 0;
    for (const exchange of exchanges) {
      for (const slot of slots) {
        if (this._tailBySlot.get(this._tailSlotKey(exchange, slot))?.complete) continue;
        try {
          // 仅恢复本地已缓存的小时，缺失小时由定时或显式采集负责。
          if (await this._ingestSlot(exchange, slot, {
            persistIndex: false, cacheOnly: true, sampleMemory,
          })) loaded += 1;
        } catch (error) {
          this.logger.warn(`[pfd] 重建尾窗 ${exchange} ${slotKey(slot.date, slot.hour)} 失败: ${error.message}`);
        }
      }
    }
    if (loaded) this.logger.info(`[pfd] tail rebuilt from ${loaded} hour file(s), ${this._tailCount()} trades`);
  }

  async _refreshTailFromCache() {
    if (this._tailRefresh) return this._tailRefresh;
    const now = Date.now();
    if (now < this._nextTailRefreshAt) return;
    this._nextTailRefreshAt = now + 60 * 1000;
    this._tailRefresh = this._rebuildTail().finally(() => { this._tailRefresh = null; });
    return this._tailRefresh;
  }

  // ---------------------------------------------------------------- 采集

  async _persistSlotAggregates(exchange, items, options) {
    const Token = this.app.model.PfdToken;
    const since = options.tokenLookupCutoff ?? this._retentionCutoff();
    const isCreate = (item) => exchange === "pump_fun" && item.createAt > 0;
    let count = 0;
    const writeBatch = async (batch) => {
      const candidates = batch.filter((item) => !isCreate(item)).map((item) => item.token);
      // 只查当前批候选；内盘旧币和 AMM 都以已入库的 pump_fun token 为准。
      const found = candidates.length
        ? await Token.find(
            { exchange: "pump_fun", token: { $in: candidates }, createAt: { $gte: since } },
            { _id: 0, token: 1 },
          ).lean()
        : [];
      const existing = new Set(found.map((item) => item.token));
      const keep = batch.filter((item) => isCreate(item) || existing.has(item.token));
      if (keep.length) {
        await upsertAggregates(this.app, exchange, keep, null, {
          solUsd: options.solUsd || 0,
          tokenLookupCutoff: since,
        });
      }
    };
    let batch = [];
    for (const item of items) {
      batch.push(item);
      count += 1;
      if (batch.length === TOKEN_LOOKUP_BATCH) {
        await writeBatch(batch);
        batch = [];
      }
    }
    if (batch.length) await writeBatch(batch);
    return count;
  }

  _ingestSlot(exchange, slot, options = {}) {
    // 手动补数与定时采集可能在同一 worker 并发，避免同时解码多个文件。
    const task = this._ingestQueue.then(() => {
      if (options.cacheOnly && this._tailBySlot.get(this._tailSlotKey(exchange, slot))?.complete) return null;
      return this._readSlot(exchange, slot, options);
    });
    this._ingestQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  async _readSlot(exchange, slot, options) {
    const persistIndex = options.persistIndex !== false;
    const now = Date.now();
    const cutoff = now - TAIL_RETENTION_MS;
    const walletSince = now - WALLET_WINDOW_MS;
    const keepTail = slot.ts + HOUR_MS > cutoff;
    const columns = exchange === "pump_amm" ? PUMP_AMM_COLUMNS : PUMP_FUN_COLUMNS;
    const wanted = columns.filter((column) => {
      if (!keepTail && TAIL_ONLY_COLUMNS.has(column)) return false;
      if (!persistIndex && INDEX_ONLY_COLUMNS.has(column)) return false;
      return column !== "user_wallet" || slot.ts + HOUR_MS > walletSince;
    });
    const trades = keepTail ? [] : null;
    const aggregator = new HourAggregator(exchange, {
      tailOnly: !persistIndex,
      swapSince: cutoff,
      walletSince,
      onSwap: keepTail ? (record) => trades.push(record) : null,
    });
    const result = await this.store.withHourFile(exchange, slot.date, slot.hour, options, (file) =>
      readRows(file, wanted, (rows) => {
        options.sampleMemory?.();
        aggregator.addRows(rows);
        options.sampleMemory?.();
      }),
    );
    if (!result) return null;
    const tokens = persistIndex ? await this._persistSlotAggregates(
      exchange, aggregator.aggregates({ drain: true }), options,
    ) : 0;
    this._pruneTail();
    const key = this._tailSlotKey(exchange, slot);
    const complete = options.cache !== false;
    if (trades && slot.ts + HOUR_MS > Date.now() - TAIL_RETENTION_MS &&
        (complete || !this._tailBySlot.get(key)?.complete)) {
      this._tailBySlot.set(key, { exchange, ts: slot.ts, complete, trades });
    }
    options.sampleMemory?.();
    return { ...result, tokens };
  }

  /**
   * 补齐 [fromMs, toMs] 内缺失的小时。
   * @param {object} options
   * @param {number} [options.maxFiles] 本次最多下多少个文件
   * @param {"asc"|"desc"} [options.order] 默认升序（先补老的，create 事件必须先入库）
   * @param {boolean} [options.persistIndex]
   * @param {boolean} [options.dryRun] 只算计划，不下载
   */
  async ensureRange(exchange, fromMs, toMs, options = {}) {
    await this.ready();

    const order = options.order === "desc" ? "desc" : "asc";
    const persistIndex = options.persistIndex !== false;
    const maxFiles = Math.max(0, Number(options.maxFiles) || this.maxFilesPerRun);

    let range;
    try {
      range = await this.store.getRange(exchange);
    } catch (error) {
      this.logger.warn(`[pfd] range unavailable: ${error.message}`);
      return { downloaded: 0, missing: 0, error: error.message, keys: [] };
    }

    const rangeStart = Date.parse(`${range.start}T00:00:00Z`);
    const rangeEnd = Date.parse(`${range.end}T23:59:59Z`);
    const now = Date.now();
    const latestComplete = Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;

    const clampedFrom = Math.max(fromMs, rangeStart);
    const clampedTo = Math.min(toMs, latestComplete, rangeEnd);
    if (!(clampedTo >= clampedFrom)) {
      return { downloaded: 0, missing: 0, keys: [], skipped: "out-of-range" };
    }

    const slots = slotsBetween(clampedFrom, clampedTo);
    const retentionCutoff = this._retentionCutoff(now);
    // 手动回补更老的区间时，后续小时仍要能更新本次较早小时写入的 token。
    const tokenLookupCutoff = Math.min(retentionCutoff, slots[0].ts);
    const firstHour = slotKeyOf(retentionCutoff);
    this._pruneMemoryCoverage(firstHour);
    let historicalCoverage;
    if (slotKeyOf(clampedFrom) < firstHour) {
      // 显式补更早的小时仍能识别已采集水位，不因内存淘汰而重复下载。
      const doc = await this.app.model.PfdCoverage.findOne(
        { exchange },
        { _id: 0, hours: 1 },
      ).lean();
      historicalCoverage = new Set(doc?.hours || []);
    }
    let missing = slots.filter((slot) => {
      const key = slotKey(slot.date, slot.hour);
      return !this._isIngested(exchange, key) && !historicalCoverage?.has(key);
    });

    const currentHourFetchedAt = this._currentHourFetchedAt.get(exchange) || 0;
    const needCurrentHour =
      options.refreshCurrentHour !== false &&
      toMs >= Math.floor(now / HOUR_MS) * HOUR_MS &&
      Date.now() - currentHourFetchedAt > this.refreshLatestMinutes * 60 * 1000;

    if (order === "desc") missing = missing.reverse();

    const plan = { missing: missing.length, downloaded: 0, keys: [], errors: [] };
    if (options.dryRun) {
      plan.planned = missing.slice(0, maxFiles).map((s) => slotKey(s.date, s.hour));
      return plan;
    }

    const budget = this._budgetLeft();
    const allow = Math.min(maxFiles, budget);
    if (missing.length > allow) {
      this.logger.warn(
        `[pfd] ${exchange} 缺 ${missing.length} 个小时，本次只补 ${allow} 个（预算/单次上限），剩余下次继续`,
      );
    }

    const done = [];
    let pending = [];
    const solUsd = persistIndex ? await this._solUsd() : 0;
    for (const slot of missing.slice(0, allow)) {
      try {
        await this._ingestSlot(exchange, slot, {
          persistIndex, solUsd, tokenLookupCutoff, sampleMemory: options.sampleMemory,
        });
        const key = slotKey(slot.date, slot.hour);
        done.push(key);
        pending.push(key);
        plan.downloaded += 1;
        this._spendCredit(1);

        // 每 20 个小时落一次水位：30 天回补要跑几十分钟，
        // 中途崩溃可以从断点继续，不用把已下载的几百个文件重下一遍
        if (persistIndex && pending.length >= 20) {
          await this._markIngested(exchange, pending);
          pending = [];
        }

        // 入库完就把 parquet 文件删掉（数据已经在 Mongo）
        if (
          this.cacheKeepHours > 0 &&
          Date.now() - slot.ts > this.cacheKeepHours * HOUR_MS
        ) {
          await this.store.dropHour(exchange, slot.date, slot.hour);
        }
      } catch (error) {
        plan.errors.push({ key: slotKey(slot.date, slot.hour), code: error.code, message: error.message });
        await this._markError(exchange, error);
        if (error.code === "PFD_NO_CREDITS" || error.code === "PFD_UNAUTHORIZED") {
          this.logger.error(`[pfd] 停止采集: ${error.message}`);
          break;
        }
      }
    }

    if (persistIndex && pending.length) {
      await this._markIngested(exchange, pending);
    }
    plan.keys = done;

    // 手动补数时可节流刷新当前小时；定时采集只补完整小时，避免重复消耗 credit
    if (needCurrentHour && persistIndex && this._budgetLeft() > 0) {
      const currentSlot = slotFromTs(Math.floor(now / HOUR_MS) * HOUR_MS);
      try {
        await this._ingestSlot(exchange, currentSlot, {
          persistIndex: true,
          solUsd,
          tokenLookupCutoff,
          force: true,
          cache: false,
        });
        this._currentHourFetchedAt.set(exchange, Date.now());
        this._spendCredit(1);
        plan.currentHour = slotKey(currentSlot.date, currentSlot.hour);
      } catch (error) {
        plan.errors.push({ key: "current", code: error.code, message: error.message });
        this._currentHourFetchedAt.set(exchange, Date.now());
      }
    }

    this.lastWarmSummary = { exchange, at: new Date().toISOString(), ...plan };
    return plan;
  }

  // ---------------------------------------------------------------- 定时采集

  /**
   * 采集入口：启动后跑一次 + 每小时补齐已结束小时。
   * 稳态成本约 24 credit/天/交易所；定时任务不重复下载未结束的当前小时。
   */
  async dailyIngest() {
    if (this.ingestRunning) {
      this.logger.warn("[pfd] 上一次采集还没结束，跳过本次");
      return this.lastIngest;
    }
    if (!this.enabled) {
      this.logger.warn("[pfd] 未配置 pumpfundata api key，跳过采集");
      return null;
    }

    this.ingestRunning = true;
    const startedAt = Date.now();
    const memoryBefore = process.memoryUsage();
    const sampledPeak = { ...memoryBefore };
    const sampleMemory = () => {
      const current = process.memoryUsage();
      for (const key of ["rss", "heapUsed", "arrayBuffers"]) {
        sampledPeak[key] = Math.max(sampledPeak[key], current[key]);
      }
    };
    try {
      await this.ready();
      const from = startedAt - this.warmDays * DAY_MS;
      const targets = this.ingestAmm ? ["pump_fun", "pump_amm"] : ["pump_fun"];
      const summary = {};

      for (const exchange of targets) {
        summary[exchange] = await this.ensureRange(exchange, from, startedAt, {
          order: "asc",
          maxFiles: this.dailyMaxFiles,
          refreshCurrentHour: false,
          sampleMemory,
        });
      }
      await this._rebuildTail(sampleMemory).catch((error) => {
        this.logger.warn(`[pfd] rebuild tail failed: ${error.message}`);
      });
      const pruned = await this.prune();
      // 采集循环里是「下完就删」，历史残留/半成品靠这一遍全量扫描兜底
      const cachePruned = await this.pruneDiskCache();
      this.lastIngest = {
        at: new Date(startedAt).toISOString(),
        ms: Date.now() - startedAt,
        summary,
        pruned,
        cachePruned,
      };
      this.logger.info(
        `[pfd] 采集完成，用时 ${this.lastIngest.ms}ms，` +
          `pump_fun 新增 ${summary.pump_fun?.downloaded || 0} 个文件` +
          (summary.pump_amm ? `，pump_amm 新增 ${summary.pump_amm.downloaded || 0} 个` : "") +
          `，清理 token ${pruned.pumpFun} + ${pruned.pumpAmm}` +
          (cachePruned.removed
            ? `，清理本地缓存 ${cachePruned.removed} 个（${formatMb(cachePruned.bytes)}）`
            : ""),
      );
      return this.lastIngest;
    } catch (error) {
      this.lastIngest = {
        at: new Date(startedAt).toISOString(),
        ms: Date.now() - startedAt,
        error: error.message,
        code: error.code,
      };
      this.logger.error(`[pfd] 采集失败: ${error.message}`);
      return this.lastIngest;
    } finally {
      this.ingestRunning = false;
      const after = process.memoryUsage();
      this.logger.info(
        `[pfd] 采集内存 pid=${process.pid} ` +
          `rss=${formatMb(memoryBefore.rss)}->${formatMb(after.rss)} ` +
          `heapUsed=${formatMb(memoryBefore.heapUsed)}->${formatMb(after.heapUsed)} ` +
          `arrayBuffers=${formatMb(memoryBefore.arrayBuffers)}->${formatMb(after.arrayBuffers)} ` +
          `sampledPeakRss=${formatMb(Math.max(sampledPeak.rss, after.rss))} ` +
          `sampledPeakHeap=${formatMb(Math.max(sampledPeak.heapUsed, after.heapUsed))} ` +
          `sampledPeakArrayBuffers=${formatMb(Math.max(sampledPeak.arrayBuffers, after.arrayBuffers))} ` +
          `tailTrades=${this._tailCount()}`,
      );
    }
  }

  /** 清理超出窗口的旧数据，避免 Mongo 无限增长 */
  async prune() {
    const Token = this.app.model.PfdToken;
    const cutoff = this._retentionCutoff();
    const firstHour = slotKeyOf(cutoff);
    this._pruneMemoryCoverage(firstHour);

    const [pumpFun, pumpAmm] = await Promise.all([
      Token.deleteMany({ exchange: "pump_fun", createAt: { $lt: cutoff } }),
      Token.deleteMany({ exchange: "pump_amm", lastAt: { $lt: cutoff } }),
    ]);

    // coverage 里的小时水位同样只需要保留窗口内
    try {
      await this.app.model.PfdCoverage.updateMany(
        {},
        { $pull: { hours: { $lt: firstHour } } },
      );
    } catch (error) {
      this.logger.warn(`[pfd] 清理 coverage 失败: ${error.message}`);
    }

    return {
      pumpFun: pickedDeletedCount(pumpFun),
      pumpAmm: pickedDeletedCount(pumpAmm),
    };
  }

  /**
   * 清理本地 parquet 缓存。
   *
   * 采集循环里每下完一个文件就 dropHour 一次，但那只覆盖「本次真正下到的 slot」。
   * 改配置前下的旧文件、崩溃留下的 .part、入库失败的 slot 都不会走到，
   * 所以每次采集结束再按数据时间全量扫一遍。
   *
   * @param {object} [options]
   * @param {number} [options.keepHours] 覆盖默认的 cacheKeepHours
   * @param {boolean} [options.dryRun] 只统计不删
   */
  async pruneDiskCache(options = {}) {
    const keepHours =
      options.keepHours === undefined ? this.cacheKeepHours : Number(options.keepHours);
    if (!(keepHours > 0)) {
      return { scanned: 0, removed: 0, bytes: 0, dirs: 0, parts: 0, skipped: "keepHours<=0" };
    }
    try {
      const result = await this.store.pruneCache({
        keepHours,
        dryRun: options.dryRun === true,
      });
      this.lastCachePrune = { at: new Date().toISOString(), ...result };
      return result;
    } catch (error) {
      this.logger.warn(`[pfd] 清理本地缓存失败: ${error.message}`);
      return { scanned: 0, removed: 0, bytes: 0, dirs: 0, parts: 0, error: error.message };
    }
  }

  // ---------------------------------------------------------------- 查询

  async _solUsd() {
    const record = await this.solPrice.getSolUsd();
    return Number(record && record.value) || 0;
  }

  async queryList(params) {
    await this.ready();
    const Token = this.app.model.PfdToken;

    const now = Date.now();
    const createFrom = now - params.createDay * DAY_MS;
    const createTo = now - params.createDayEnd * DAY_MS;

    // 数据只由定时任务采集，请求路径不再触发任何下载（不烧 credit、不阻塞请求）
    if (params.createDay > this.warmDays) {
      this.logger.warn(
        `[pfd] create_day=${params.createDay} 超过采集窗口 warmDays=${this.warmDays}，` +
          "更早的 token 库里没有数据，需要调大 warmDays",
      );
    }
    const solUsd = await this._solUsd();

    const { query, mcapFilterSkipped } = buildTokenQuery(params, solUsd);
    if (mcapFilterSkipped) {
      this.logger.warn("[pfd] SOL/USD 价格不可用，无法按美元市值筛选");
      if (this.missingSolPrice === "empty") {
        // 宁可不出单，也不要买进市值区间外的币
        this.logger.error(
          "[pfd] missingSolPrice=empty，本次返回空列表；请配置 PFD_SOL_USD 或放通行情源",
        );
        return { list: [], solUsd, scanned: 0, mcapFilterSkipped };
      }
    }

    const sortDir = params.sortOrder === "desc" ? -1 : 1;
    let rows;

    if (params.mode === "in") {
      const sort = {};
      sort[params.sortField] = sortDir;
      rows = await Token.find(query)
        .sort(sort)
        .skip((params.pageNo - 1) * params.pageSize)
        .limit(params.pageSize)
        .lean();
    } else {
      // 外盘市值来自 AMM，先按 AMM 最新成交截取活跃 token，再叠泵曲线记录筛选。
      // 内盘最后成交价（≈毕业线）不能用于外盘市值筛选。
      const activePools = await Token.find(
        {
          exchange: "pump_amm",
          lastAt: { $gte: createFrom },
        },
        { _id: 0, token: 1, lastAt: 1 },
      )
        .sort({ lastAt: -1 })
        .limit(OUT_CANDIDATE_LIMIT)
        .lean();
      const activeByToken = new Map(activePools.map((row) => [row.token, row]));
      const candidates = activePools.length
        ? await Token.find({
            exchange: "pump_fun",
            token: { $in: activePools.map((row) => row.token) },
            createAt: { $gte: createFrom, $lte: createTo },
            graduatedAt: { $ne: null },
          }).lean()
        : [];
      candidates.sort(
        (a, b) =>
          (activeByToken.get(b.token)?.lastAt || 0) -
          (activeByToken.get(a.token)?.lastAt || 0),
      );

      const ammMap = new Map();
      if (candidates.length) {
        const ammRows = await Token.find(
          {
            exchange: "pump_amm",
            token: { $in: candidates.map((row) => row.token) },
          },
          {
            token: 1,
            priceQuote: 1,
            mcapQuote: 1,
            mcapUsd: 1,
            lastAt: 1,
            quoteKind: 1,
            quoteMint: 1,
          },
        ).lean();
        ammRows.forEach((row) => ammMap.set(row.token, row));
      }

      const kept = [];
      for (const row of candidates) {
        const effective = pickEffective(row, ammMap.get(row.token));
        // 只保留 SOL 计价的，其它计价单位一律不返回
        if (effective.quoteKind !== "sol") continue;
        const usdMcap = toUsdMcap(effective, solUsd);
        if (!(usdMcap > 0)) continue;
        if (usdMcap < params.mcpMin || usdMcap > params.mcpMax) continue;
        kept.push({ row: effective, usdMcap });
      }

      const sortKey = (item) => {
        if (params.sortField === "mcapUsd") return item.usdMcap;
        if (params.sortField === "lastAt") return item.row.lastAt || 0;
        return item.row.createAt || 0;
      };
      kept.sort((a, b) => (sortKey(a) - sortKey(b)) * sortDir);

      rows = kept
        .slice(
          (params.pageNo - 1) * params.pageSize,
          params.pageNo * params.pageSize,
        )
        .map((item) => item.row);

      this.logger.info(
        `[pfd] 外盘候选 ${candidates.length} 个，市值区间内 ${kept.length} 个`,
      );
    }

    if (!rows.length) {
      // 空结果时补一条诊断，直接从日志区分「库里没数据」还是「被市值区间筛掉」
      const explain = await this._explainEmpty(params, { solUsd });
      this.logger.info(
        `[pfd] 空结果诊断 category=${params.mode} ` +
          `窗口内=${explain.totalInWindow} 其中市值区间内=${explain.withBand} ` +
          `缺小时=${explain.missingHours} solUsd=${solUsd} 库里最老=${explain.dbFrom || "空库"}`,
      );
      return { list: [], solUsd, scanned: 0, mcapFilterSkipped, explain };
    }

    await this._refreshTailFromCache();
    const mintFilter = new Set(rows.map((row) => row.token));
    const statsMap = buildTailStats(this._tailRecords(), Date.now(), mintFilter);

    // 把本次返回里还没有图标的 token 丢到后台异步解析，下轮请求就能带上
    this.icons.enqueue(rows);

    const ammName = params.amm || (params.mode === "in" ? "pump" : "pumpfunamm");

    const list = rows.map((row) =>
      toAveToken(row, {
        solUsd,
        stats: statsMap.get(row.token),
        amm: ammName,
      }),
    );

    return { list, solUsd, scanned: rows.length, mcapFilterSkipped };
  }

  /**
   * 空结果诊断：窗口内有多少 token、其中落在市值区间内多少、还缺多少小时没入库。
   * 只在结果为空时执行，常态请求不会多一次 count。
   */
  async _explainEmpty(params, context) {
    const Token = this.app.model.PfdToken;
    const createFrom = Date.now() - params.createDay * DAY_MS;
    const createTo = Date.now() - params.createDayEnd * DAY_MS;

    const base = {
      exchange: "pump_fun",
      quoteKind: "sol",
      createAt: { $gte: createFrom, $lte: createTo },
    };
    if (params.mode === "in") base.graduatedAt = null;
    else base.graduatedAt = { $ne: null };

    const [totalInWindow, withBand, oldest] = await Promise.all([
      Token.countDocuments(base).catch(() => -1),
      context.solUsd > 0
        ? Token.countDocuments({
            ...base,
            mcapQuote: {
              $gte: params.mcpMin / context.solUsd,
              $lte: params.mcpMax / context.solUsd,
            },
          }).catch(() => -1)
        : Promise.resolve(-1),
      Token.findOne({ exchange: "pump_fun" }, { createAt: 1 })
        .sort({ createAt: 1 })
        .lean()
        .catch(() => null),
    ]);

    const slots = slotsBetween(createFrom, createTo);
    const missingHours = slots.filter(
      (slot) => !this._isIngested("pump_fun", slotKey(slot.date, slot.hour)),
    ).length;

    return {
      totalInWindow,
      withBand,
      missingHours,
      windowHours: slots.length,
      // 库里最老的 token 时间，直接回答「为什么更早的没有」
      dbFrom: oldest && oldest.createAt ? new Date(oldest.createAt).toISOString() : null,
    };
  }

  async status() {
    await this.ready();
    const Token = this.app.model.PfdToken;
    const [
      pumpFunCount,
      pumpAmmCount,
      graduatedCount,
      solRecord,
      oldestToken,
      newestToken,
    ] = await Promise.all([
      Token.countDocuments({ exchange: "pump_fun" }),
      Token.countDocuments({ exchange: "pump_amm" }),
      Token.countDocuments({ exchange: "pump_fun", graduatedAt: { $ne: null } }),
      this.solPrice.snapshot(),
      Token.findOne({ exchange: "pump_fun" }, { createAt: 1 })
        .sort({ createAt: 1 })
        .lean(),
      Token.findOne({ exchange: "pump_fun" }, { createAt: 1 })
        .sort({ createAt: -1 })
        .lean(),
    ]);

    // 库里实际能查到的时间范围：排查「为什么更早的币没有」时直接看这个
    const dataRange =
      oldestToken && newestToken && newestToken.createAt
        ? {
            from: new Date(oldestToken.createAt || 0).toISOString(),
            to: new Date(newestToken.createAt).toISOString(),
            days: Math.round(
              (newestToken.createAt - (oldestToken.createAt || 0)) / DAY_MS,
            ),
          }
        : null;

    let range = null;
    if (this.enabled) {
      range = await this.store.getRange("pump_fun").catch((error) => ({
        error: error.message,
      }));
    }

    // 当前采集窗口里还差哪些小时没入库
    const needSlots = slotsBetween(
      Date.now() - this.warmDays * DAY_MS,
      Date.now() - HOUR_MS,
    );
    const countMissing = (exchange) =>
      needSlots.filter(
        (slot) => !this._isIngested(exchange, slotKey(slot.date, slot.hour)),
      ).length;

    return {
      enabled: this.enabled,
      cacheDir: this.cacheDir,
      range,
      solUsd: solRecord,
      solPriceMissing: !(solRecord && solRecord.value > 0),
      tokens: {
        pump_fun: pumpFunCount,
        pump_amm: pumpAmmCount,
        graduated: graduatedCount,
      },
      coverage: {
        pump_fun: this._coverage.get("pump_fun")?.size || 0,
        pump_amm: this._coverage.get("pump_amm")?.size || 0,
        missingHours: {
          pump_fun: countMissing("pump_fun"),
          pump_amm: countMissing("pump_amm"),
        },
      },
      dataRange,
      config: {
        warmDays: this.warmDays,
        ingestAmm: this.ingestAmm,
        missingSolPrice: this.missingSolPrice,
        dailyCreditBudget: this.dailyCreditBudget,
      },
      credits: {
        date: this._creditsUsedToday.date,
        usedToday: this._creditsUsedToday.count,
        dailyBudget: this.dailyCreditBudget,
      },
      tailTrades: this._tailCount(),
      icons: { ...this.icons.stats, queued: this.icons.queue.length },
      downloadStats: this.store.stats,
      lastIngest: this.lastIngest,
      lastWarm: this.lastWarmSummary,
    };
  }
}

const registry = new WeakMap();

function getManager(app) {
  let manager = registry.get(app);
  if (!manager) {
    manager = new PfdManager(app);
    registry.set(app, manager);
  }
  return manager;
}

module.exports = {
  PfdManager,
  getManager,
  categoryMode,
  buildTokenQuery,
  slotsBetween,
  slotKey,
};
