"use strict";

/**
 * pumpfundata.com 数据下载层。
 *
 * 官方限制（见 https://pumpfundata.com/docs）：
 *  - 只有 /range 与 /download 两个接口，均需 X-API-Key
 *  - 1 credit = 1 个「小时」文件，重复下载会重复扣费
 *  - 30 请求 / 分钟
 *
 * 因此这里做了三件事：本地磁盘缓存（同一小时只下一次）、串行限速、
 * 以及把 401/402 翻译成可识别的错误码，避免把余额问题当成网络错误重试。
 */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const axios = require("axios");

const PARQUET_MAGIC = "PAR1";

class PfdError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PfdError";
    this.code = code;
  }
}

class RateLimiter {
  constructor(minIntervalMs) {
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.tail = Promise.resolve();
    this.nextAt = 0;
  }

  run(task) {
    const exec = this.tail.then(async () => {
      const wait = this.nextAt - Date.now();
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      this.nextAt = Date.now() + this.minIntervalMs;
      return task();
    });
    this.tail = exec.then(
      () => undefined,
      () => undefined,
    );
    return exec;
  }
}

function isParquet(buf) {
  if (!buf || buf.length < 12) return false;
  return isParquetMagic(buf);
}

async function parquetFileSize(file) {
  const handle = await fsp.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size < 12) return 0;
    const magic = Buffer.alloc(8);
    const head = await handle.read(magic, 0, 4, 0);
    const tail = await handle.read(magic, 4, 4, size - 4);
    return head.bytesRead === 4 && tail.bytesRead === 4 && isParquetMagic(magic) ? size : 0;
  } finally {
    await handle.close();
  }
}

function isParquetMagic(buf) {
  return buf.toString("latin1", 0, 4) === PARQUET_MAGIC &&
    buf.toString("latin1", buf.length - 4, buf.length) === PARQUET_MAGIC;
}

async function readErrorBody(stream) {
  const chunks = [];
  let remaining = 4096;
  try {
    for await (const chunk of stream) {
      const part = chunk.subarray(0, remaining);
      chunks.push(part);
      remaining -= part.length;
      if (!remaining) break;
    }
  } catch (error) {
    // HTTP 状态仍可用于识别授权、额度和限流错误。
  }
  return Buffer.concat(chunks);
}

class PfdStore {
  constructor(options = {}) {
    this.apiKey = String(options.apiKey || "").trim();
    this.baseUrl = String(options.baseUrl || "https://api.pumpfundata.com").replace(
      /\/+$/,
      "",
    );
    this.cacheDir = options.cacheDir;
    this.timeout = Number(options.timeoutMs) || 60000;
    this.logger = options.logger || console;
    this.limiter = new RateLimiter(options.minIntervalMs ?? 2100);
    this.rangeTtlMs = Number(options.rangeTtlMs) || 10 * 60 * 1000;

    this._rangeCache = new Map();
    this._inflight = new Map();
    this._noCreditsAt = 0;
    this.stats = { downloads: 0, cacheHits: 0, bytes: 0, requests: 0 };
  }

  get enabled() {
    return Boolean(this.apiKey);
  }

  async request(pathname, params = {}, options = {}) {
    if (!this.apiKey) {
      throw new PfdError(
        "PFD_NO_API_KEY",
        "pumpfundata api key is not configured (set PFD_API_KEY or config.pumpFunData.apiKey)",
      );
    }

    const url = new URL(this.baseUrl + pathname);
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    });

    const streamed = typeof options.consumeStream === "function";
    return this.limiter.run(async () => {
      this.stats.requests += 1;
      const res = await axios.get(url.toString(), {
        headers: { "X-API-Key": this.apiKey },
        responseType: streamed ? "stream" : "json",
        timeout: this.timeout,
        validateStatus: () => true,
        proxy: false,
      });
      try {
        if (res.status === 200) {
          return streamed ? await options.consumeStream(res.data) : res.data;
        }
        const body = streamed ? await readErrorBody(res.data) : res.data;
        throw this._requestError(res.status, body);
      } finally {
        if (streamed) res.data.destroy();
      }
    });
  }

  _requestError(status, body) {
    const detail = this._errorDetail(body);
    if (status === 401 || status === 403) {
      return new PfdError("PFD_UNAUTHORIZED", `pumpfundata rejected the api key (HTTP ${status}${detail})`);
    }
    if (status === 402) {
      return new PfdError(
        "PFD_NO_CREDITS",
        `pumpfundata credits exhausted (HTTP 402${detail}); top up at https://pumpfundata.com/account`,
      );
    }
    if (status === 429) {
      return new PfdError("PFD_RATE_LIMITED", "pumpfundata rate limit hit (HTTP 429)");
    }
    return new PfdError("PFD_HTTP_" + status, `pumpfundata request failed (HTTP ${status}${detail})`);
  }

  _errorDetail(body) {
    try {
      let text = body;
      if (Buffer.isBuffer(body)) text = body.toString("utf8");
      if (typeof text === "string") text = JSON.parse(text);
      if (text && typeof text === "object" && text.error) {
        return `: ${text.error}`;
      }
    } catch (error) {
      return "";
    }
    return "";
  }

  async getRange(exchange, options = {}) {
    const cached = this._rangeCache.get(exchange);
    if (!options.force && cached && Date.now() - cached.at < this.rangeTtlMs) {
      return cached.data;
    }
    const data = await this.request("/range", { exchange });
    if (!data || !data.start || !data.end) {
      throw new PfdError("PFD_BAD_RANGE", "pumpfundata returned an unexpected /range payload");
    }
    const normalized = {
      exchange: data.exchange || exchange,
      start: data.start,
      end: data.end,
      files: Number(data.files) || 0,
    };
    this._rangeCache.set(exchange, { at: Date.now(), data: normalized });
    return normalized;
  }

  hourKey(exchange, date, hour) {
    return `${date}-${String(hour).padStart(2, "0")}`;
  }

  hourPath(exchange, date, hour) {
    return path.join(
      this.cacheDir,
      exchange,
      date,
      `${String(hour).padStart(2, "0")}.parquet`,
    );
  }

  hasHour(exchange, date, hour) {
    try {
      const file = this.hourPath(exchange, date, hour);
      return fs.statSync(file).size > 0;
    } catch (error) {
      return false;
    }
  }

  async readHour(exchange, date, hour) {
    const buf = await fsp.readFile(this.hourPath(exchange, date, hour));
    if (!isParquet(buf)) {
      throw new PfdError(
        "PFD_BAD_CACHE",
        `cached file is not parquet: ${this.hourPath(exchange, date, hour)}`,
      );
    }
    return buf;
  }

  /**
   * 删掉已入库的小时文件。数据已经在 MongoDB 里，本地文件只是省 credit 的缓存；
   * 30 天窗口下全留会占 20GB+，所以入库完成后就清掉。
   */
  async dropHour(exchange, date, hour) {
    try {
      await fsp.unlink(this.hourPath(exchange, date, hour));
      return true;
    } catch (error) {
      return false;
    }
  }

  async _downloadHour(exchange, date, hour, file, force) {
    if (!force && Date.now() - this._noCreditsAt < 5 * 60 * 1000) {
      throw new PfdError(
        "PFD_NO_CREDITS",
        "pumpfundata credits exhausted recently; skipping download for 5 minutes",
      );
    }
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await this.request("/download", { exchange, date, hour: String(hour) }, {
        consumeStream: (stream) => pipeline(stream, fs.createWriteStream(file, { flags: "wx" })),
      });
      const size = await parquetFileSize(file);
      if (!size) {
        throw new PfdError("PFD_BAD_FILE", `pumpfundata returned a non-parquet payload for ${exchange} ${date} ${hour}`);
      }
      this.stats.downloads += 1;
      this.stats.bytes += size;
    } catch (error) {
      if (error.code === "PFD_NO_CREDITS") this._noCreditsAt = Date.now();
      throw error;
    }
  }

  async _cachedHour(exchange, date, hour, file, options) {
    const inflight = this._inflight.get(file);
    if (inflight) return inflight;
    const task = (async () => {
      if (!options.force) {
        const size = await parquetFileSize(file).catch((error) => {
          if (error.code === "ENOENT") return 0;
          throw error;
        });
        if (size) {
          this.stats.cacheHits += 1;
          return;
        }
      }
      const tmp = `${file}.${randomUUID()}.part`;
      try {
        await this._downloadHour(exchange, date, hour, tmp, options.force);
        // 校验完成后才发布缓存；下载失败不会覆盖已有文件。
        await fsp.rename(tmp, file);
      } finally {
        await fsp.unlink(tmp).catch(() => undefined);
      }
    })();
    this._inflight.set(file, task);
    try {
      await task;
    } finally {
      this._inflight.delete(file);
    }
  }

  async withHourFile(exchange, date, hour, options, consume) {
    const file = this.hourPath(exchange, date, hour);
    if (options.cacheOnly) {
      const size = await parquetFileSize(file).catch((error) => {
        if (error.code === "ENOENT") return 0;
        throw error;
      });
      if (!size) return null;
      this.stats.cacheHits += 1;
      return consume(file);
    }
    if (options.cache !== false) {
      await this._cachedHour(exchange, date, hour, file, options);
      return consume(file);
    }
    // 当前小时不完整：仅在处理期间临时落盘，不污染正式小时缓存。
    const tmp = `${file}.${randomUUID()}.part`;
    try {
      await this._downloadHour(exchange, date, hour, tmp, options.force);
      return await consume(tmp);
    } finally {
      await fsp.unlink(tmp).catch(() => undefined);
    }
  }

  // 保留诊断脚本的 Buffer 接口。采集使用 withHourFile，避免整文件驻留。
  async getHour(exchange, date, hour, options = {}) {
    return this.withHourFile(exchange, date, hour, options, (file) => fsp.readFile(file));
  }
  /**
   * 全量扫描并清理磁盘缓存。
   *
   * `ensureRange` 里是「下完就删」，覆盖不到这几种情况：
   *  - 改配置之前下载的旧文件（例如 cacheKeepHours 曾经是 0）
   *  - 进程崩溃留在磁盘上的 .part 半成品
   *  - 入库失败、没走完 dropHour 的 slot
   * 所以需要一条按「数据时间」而不是「下载时间」的兜底扫描。
   *
   * 删掉不会丢数据（Mongo 里已经有），代价是下次补同一小时会再扣 1 credit。
   *
   * @param {object} [options]
   * @param {number} options.keepHours 保留最近多少小时；<=0 表示不清理
   * @param {boolean} [options.dryRun] 只统计不删
   * @param {boolean} [options.all] 无视 keepHours 全清（运维手段，慎用）
   */
  async pruneCache(options = {}) {
    const keepHours = Number(options.keepHours);
    const dryRun = options.dryRun === true;
    const purgeAll = options.all === true;
    const result = { scanned: 0, removed: 0, bytes: 0, dirs: 0, parts: 0 };
    if (!purgeAll && (!Number.isFinite(keepHours) || keepHours <= 0)) {
      return { ...result, skipped: "keepHours<=0" };
    }
    if (!this.cacheDir) {
      return { ...result, skipped: "no-cache-dir" };
    }

    const HOUR = 60 * 60 * 1000;
    const cutoff = purgeAll ? Number.POSITIVE_INFINITY : Date.now() - keepHours * HOUR;
    // 半成品没有可靠的时间语义，按 mtime 留 1 小时余量
    const partCutoff = purgeAll ? Number.POSITIVE_INFINITY : Date.now() - HOUR;
    const exchanges = await fsp.readdir(this.cacheDir).catch(() => []);

    for (const exchange of exchanges) {
      const exchangeDir = path.join(this.cacheDir, exchange);
      const dateEntries = await fsp
        .readdir(exchangeDir, { withFileTypes: true })
        .catch(() => []);
      for (const dateEntry of dateEntries) {
        if (!dateEntry.isDirectory()) continue;
        const dateDir = path.join(exchangeDir, dateEntry.name);
        const files = await fsp.readdir(dateDir).catch(() => []);

        for (const name of files) {
          const filePath = path.join(dateDir, name);
          result.scanned += 1;

          let expired = false;
          if (name.endsWith(".part")) {
            const stat = await fsp.stat(filePath).catch(() => null);
            if (stat && stat.mtimeMs < partCutoff) {
              expired = true;
              result.parts += 1;
            }
          } else if (name.endsWith(".parquet")) {
            const hour = Number(name.slice(0, -".parquet".length));
            const dayStart = Date.parse(`${dateEntry.name}T00:00:00Z`);
            if (
              Number.isInteger(hour) &&
              hour >= 0 &&
              hour <= 23 &&
              Number.isFinite(dayStart)
            ) {
              expired = dayStart + hour * HOUR < cutoff;
            }
          }

          if (!expired) continue;
          const stat = await fsp.stat(filePath).catch(() => null);
          if (!dryRun) {
            const ok = await fsp
              .unlink(filePath)
              .then(() => true)
              .catch(() => false);
            if (!ok) continue;
          }
          result.removed += 1;
          result.bytes += stat ? stat.size : 0;
        }

        if (dryRun) continue;
        const rest = await fsp.readdir(dateDir).catch(() => null);
        if (rest && rest.length === 0) {
          // 只删空目录：rmdir 遇到非空会报错，正好当保护
          const ok = await fsp
            .rmdir(dateDir)
            .then(() => true)
            .catch(() => false);
          if (ok) result.dirs += 1;
        }
      }
    }

    return result;
  }
}

module.exports = { PfdStore, PfdError, RateLimiter, isParquet };
