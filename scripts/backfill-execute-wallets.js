"use strict";

const path = require("node:path");
const { parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { mongo: { Long, MongoClient, ObjectId } } = require("mongoose");
const { Connection } = require("@solana/web3.js");
const { findLatestTrade, isConfirmedSwap } = require("../app/utils/solanaRpc");

const ONE_DAY = 24 * 60 * 60 * 1000;
const TEN_DAYS = 10 * ONE_DAY;
const DEFAULT_REUSE_DAYS = 5;
const TRADE_FIELDS = ["lastTradeAt", "lastTradeSignature"];
const POSITION_FIELDS = ["address", "eid", "wid", "line", "isActive", "active", "reusedFromEid", "reusedByEid", "recycledAt"];
const WALLET_FIELDS = { address: 1, eid: 1, wid: 1, isActive: 1, createTime: 1, reusedFromEid: 1, hasTransaction: 1, lastTradeAt: 1, lastTradeSignature: 1 };
const HISTORY_FIELDS = { ...WALLET_FIELDS, line: 1, active: 1, recycledAt: 1, reusedByEid: 1 };

function isDate(value) {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function isFilled(row, field) {
  return field === "lastTradeSignature"
    ? typeof row[field] === "string" && row[field].length > 0
    : isDate(row[field]);
}

function hasTradeDetails(row) {
  return TRADE_FIELDS.every((field) => isFilled(row, field));
}

function createRpc(rps) {
  let nextRequestAt = 0;
  return async (request) => {
    for (let attempt = 0; ; attempt++) {
      const wait = nextRequestAt - Date.now();
      if (wait > 0) await delay(wait);
      nextRequestAt = Date.now() + Math.ceil(1000 / rps);
      try {
        return await request();
      } catch (error) {
        const retryable = /\b(429|502|503|504)\b|rate.?limit|timed?\s*out|fetch failed|timeout/i.test(error.message);
        if (!retryable || attempt === 3) throw error;
        nextRequestAt = Math.max(nextRequestAt, Date.now() + 1000 * 2 ** attempt);
      }
    }
  };
}

function recordPatch(row, createdAt, trade, recycledAt, isHistory) {
  const patch = {};
  if (!isFilled(row, "createTime") && createdAt) patch.createTime = createdAt;
  if (isHistory && !isDate(row.recycledAt) && recycledAt) patch.recycledAt = recycledAt;
  if (hasTradeDetails(row)) {
    if (row.hasTransaction !== true) patch.hasTransaction = true;
  } else if (trade.status === "found") {
    // Never splice evidence from two different trades into a partially filled record.
    if (TRADE_FIELDS.every((field) => !isFilled(row, field) || row[field].valueOf() === trade[field].valueOf())) {
      for (const field of TRADE_FIELDS) {
        if (!isFilled(row, field)) patch[field] = trade[field];
      }
      patch.hasTransaction = true;
    }
  }
  return patch;
}

async function backfill({ collections, lookupTrade, apply = false, limit, now = new Date(), onProgress = () => {} }) {
  const { wallets, histories, pool } = collections;
  // ObjectId only stores whole seconds; ceil excludes the entire older second.
  const cutoff = ObjectId.createFromTime(Math.ceil((now.getTime() - TEN_DAYS) / 1000));
  const cursor = wallets.find({ _id: { $gte: cutoff, $type: "objectId" } }, { projection: WALLET_FIELDS, batchSize: 10 })
    .sort({ _id: -1 });
  if (limit) cursor.limit(limit);
  const summary = { scanned: 0, skipped: 0, toUpdate: 0, updated: 0, conflicts: 0, tradeFound: 0, tradeNotFound: 0, tradeIncomplete: 0, rpcErrors: 0, withoutHistory: 0, historyWithoutRecycleTime: 0, cutoff: cutoff.getTimestamp().toISOString() };
  try {
    for await (const wallet of cursor) {
      summary.scanned++;
      const history = wallet.eid != null && wallet.wid != null
        ? await histories.findOne({ sourceExecuteWalletId: wallet._id, address: wallet.address, eid: wallet.eid, wid: wallet.wid }, { projection: HISTORY_FIELDS })
        : null;
      if (!history) summary.withoutHistory++;
      const targets = [[wallets, wallet, false], ...(history ? [[histories, history, true]] : [])];
      if (targets.every(([, row, isHistory]) => isDate(row.createTime) && hasTradeDetails(row) &&
        row.hasTransaction === true && (!isHistory || isDate(row.recycledAt)))) {
        summary.skipped++;
        continue;
      }
      const poolRow = wallet.eid != null && wallet.address
        ? await pool.findOne({ address: wallet.address, useEid: wallet.eid }, { projection: { status: 1, useTime: 1, endTime: 1, useLine: 1 } })
        : null;
      const createdAt = [wallet.createTime, poolRow?.useTime, history?.createTime, wallet.reusedFromEid == null ? wallet._id.getTimestamp() : null].find(isDate);
      const poolEnd = poolRow?.status === "ended" && (!history || poolRow.useLine === history.line || history.line == null)
        ? poolRow.endTime : null;
      const recycledAt = [history?.recycledAt, poolEnd].find((value) => isDate(value) && (!createdAt || value >= createdAt));
      if (history && !recycledAt) summary.historyWithoutRecycleTime++;
      // A trade saved while the wallet was still active may not be its final swap.
      // For a recovered history, verify again unless the history itself has evidence.
      const tradeSource = history || wallet;
      const savedTrade = hasTradeDetails(tradeSource) && tradeSource;
      let trade = savedTrade && { status: "found", lastTradeAt: savedTrade.lastTradeAt, lastTradeSignature: savedTrade.lastTradeSignature };
      if (!trade && createdAt) {
        try {
          trade = await lookupTrade({ address: wallet.address, start: createdAt, end: recycledAt || now });
          if (trade.status === "found") summary.tradeFound++;
          else if (trade.status === "not_found") summary.tradeNotFound++;
          else summary.tradeIncomplete++;
        } catch {
          summary.rpcErrors++;
          // Unavailable RPC is not evidence that a wallet has never traded.
        }
      } else if (!trade) summary.tradeIncomplete++;
      for (const [collection, row, isHistory] of targets) {
        const patch = recordPatch(row, createdAt, trade || {}, recycledAt, isHistory);
        if (Object.keys(patch).length === 0) continue;
        summary.toUpdate++;
        if (!apply) continue;
        const filter = { _id: row._id };
        for (const field of new Set([...POSITION_FIELDS, "createTime", ...TRADE_FIELDS])) {
          filter[field] = Object.hasOwn(row, field) ? { $eq: row[field], $exists: true } : { $exists: false };
        }
        const result = await collection.updateOne(filter, { $set: patch }, { writeConcern: { w: 1, j: true } });
        if (result.modifiedCount === 1) summary.updated++;
        else summary.conflicts++;
      }
      if (summary.scanned % 100 === 0) onProgress(summary);
    }
  } finally {
    await cursor.close();
  }
  return summary;
}

function isPositiveId(value) {
  return (Number.isSafeInteger(value) && value > 0) || (Long.isLong(value) && value.greaterThan(Long.ZERO));
}

async function auditLegacyPool({ pool, wallets, histories, batches, asOf = new Date() }) {
  const cutoff = new Date(asOf.getTime() - DEFAULT_REUSE_DAYS * ONE_DAY);
  const walletCutoff = ObjectId.createFromTime(Math.ceil((asOf.getTime() - TEN_DAYS) / 1000));
  const options = { readPreference: "primary", maxTimeMS: 5000 };
  const cursor = pool.find(
    { status: "ended", endTime: { $type: "date", $lte: asOf } },
    { ...options, batchSize: 50, projection: { address: 1, useEid: 1, useLine: 1, useTime: 1, endTime: 1 } },
  ).sort({ endTime: 1, _id: 1 });
  const counts = {
    scanned: 0, existingHistory: 0, invalidPoolData: 0, canonicalMismatch: 0,
    outsideWalletWindow: 0, priorReuseOrInvalidState: 0, batchMismatch: 0, batchNotRetired: 0,
    metadataCandidates: 0, alreadyInactive: 0, needsInactive: 0,
    savedTradeInWindow: 0, savedTradeOldEnough: 0, needsTradeVerification: 0,
  };
  try {
    for await (const row of cursor) {
      counts.scanned++;
      if (typeof row.address !== "string" || !row.address || !isPositiveId(row.useEid) ||
          !Number.isSafeInteger(row.useLine) || row.useLine < 1 || !isDate(row.useTime) || !isDate(row.endTime) || row.useTime > row.endTime) {
        counts.invalidPoolData++;
        continue;
      }
      // Any history for this address rules out legacy reconstruction here;
      // do not replace a current history or overlook a reuse across lines.
      if (await histories.findOne({ address: row.address }, { ...options, projection: { _id: 1 } })) {
        counts.existingHistory++;
        continue;
      }
      const wallet = await wallets.findOne({ address: row.address, eid: row.useEid, walletAddressId: row._id }, {
        ...options, projection: { ...WALLET_FIELDS, reuseCount: 1, reusedFromWid: 1 },
      });
      if (!wallet || !(wallet._id instanceof ObjectId) || !Number.isSafeInteger(wallet.wid) || wallet.wid < 1) {
        counts.canonicalMismatch++;
        continue;
      }
      const walletIdTime = wallet._id.getTimestamp();
      if (walletIdTime > row.endTime || (isDate(wallet.createTime) && wallet.createTime > row.endTime)) {
        counts.canonicalMismatch++;
        continue;
      }
      if (walletIdTime < walletCutoff.getTimestamp()) {
        counts.outsideWalletWindow++;
        continue;
      }
      if (wallet.reusedFromEid != null || wallet.reusedFromWid != null ||
          (Object.hasOwn(wallet, "reuseCount") && wallet.reuseCount !== 0) ||
          (Object.hasOwn(wallet, "isActive") && typeof wallet.isActive !== "boolean")) {
        counts.priorReuseOrInvalidState++;
        continue;
      }
      const batch = await batches.findOne({ eid: row.useEid, line: row.useLine }, {
        ...options, projection: { active: 1, bossPending: 1, bossStatus: 1 },
      });
      if (!batch) {
        counts.batchMismatch++;
        continue;
      }
      if (batch.active !== false || batch.bossPending === true || (batch.bossStatus != null && batch.bossStatus !== "retired")) {
        counts.batchNotRetired++;
        continue;
      }
      counts.metadataCandidates++;
      counts[wallet.isActive === false ? "alreadyInactive" : "needsInactive"]++;
      const hasSavedTrade = hasTradeDetails(wallet) && wallet.lastTradeAt >= row.useTime && wallet.lastTradeAt <= row.endTime;
      counts[hasSavedTrade ? "savedTradeInWindow" : "needsTradeVerification"]++;
      if (hasSavedTrade && wallet.lastTradeAt <= cutoff) counts.savedTradeOldEnough++;
    }
  } finally {
    await cursor.close();
  }
  return { asOf: asOf.toISOString(), cutoff: cutoff.toISOString(), walletIdCutoff: walletCutoff.getTimestamp().toISOString(), ...counts };
}

async function diagnoseReuse({ histories, pool, asOf = new Date() }) {
  // asOf changes the five-day cutoff only; the documents are read from the live database.
  const cutoff = new Date(asOf.getTime() - DEFAULT_REUSE_DAYS * ONE_DAY);
  const options = { readPreference: "primary", maxTimeMS: 5000 };
  const inactive = { active: false };
  const withDate = { ...inactive, recycledAt: { $type: "date" } };
  const traded = { ...withDate, hasTransaction: true };
  const withTradeEvidence = {
    ...traded,
    lastTradeAt: { $type: "date" },
    lastTradeSignature: { $type: "string", $gt: "" },
    $expr: { $lte: ["$lastTradeAt", "$recycledAt"] },
  };
  const oldEnough = { ...withTradeEvidence, lastTradeAt: { $type: "date", $lte: cutoff } };
  const unclaimed = { ...oldEnough, reusedByEid: { $exists: false } };
  const eligible = { ...unclaimed, $or: [{ reuseCount: { $lt: 1 } }, { reuseCount: { $exists: false } }] };
  return {
    asOf: asOf.toISOString(),
    cutoff: cutoff.toISOString(),
    history: {
      total: await histories.countDocuments({}, options),
      inactive: await histories.countDocuments(inactive, options),
      withRecycleDate: await histories.countDocuments(withDate, options),
      traded: await histories.countDocuments(traded, options),
      withTradeEvidence: await histories.countDocuments(withTradeEvidence, options),
      lastTradeOldEnough: await histories.countDocuments(oldEnough, options),
      unclaimed: await histories.countDocuments(unclaimed, options),
      eligible: await histories.countDocuments(eligible, options),
    },
    pool: {
      ended: await pool.countDocuments({ status: "ended" }, options),
      endedOldEnough: await pool.countDocuments({ status: "ended", endTime: { $type: "date", $lte: cutoff } }, options),
    },
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    apply: { type: "boolean" }, help: { type: "boolean" },
    config: { type: "string", default: "prod" },
    limit: { type: "string" }, "rpc-rps": { type: "string" },
    "diagnose-reuse": { type: "boolean" }, "audit-legacy-pool": { type: "boolean" }, "as-of": { type: "string" },
  } });
  if (values.help) {
    console.log("node scripts/backfill-execute-wallets.js [--limit 100] [--apply] [--config prod|local] [--rpc-rps 8]");
    console.log("node scripts/backfill-execute-wallets.js --diagnose-reuse [--config prod|local] [--as-of ISO-8601-with-timezone]");
    console.log("node scripts/backfill-execute-wallets.js --audit-legacy-pool [--config prod|local] [--as-of ISO-8601-with-timezone]");
    return;
  }
  const diagnose = values["diagnose-reuse"];
  const audit = values["audit-legacy-pool"];
  const readOnlyCheck = audit ? "audit-legacy-pool" : diagnose ? "diagnose-reuse" : null;
  if (audit && diagnose) throw new Error("Use only one of --diagnose-reuse or --audit-legacy-pool");
  if (readOnlyCheck && (values.apply || values.limit !== undefined || values["rpc-rps"] !== undefined)) {
    throw new Error(`--${readOnlyCheck} cannot be combined with --apply, --limit or --rpc-rps`);
  }
  const referenceTime = values["as-of"];
  let asOf;
  if (referenceTime !== undefined) {
    if (!readOnlyCheck || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(referenceTime) || Number.isNaN(Date.parse(referenceTime))) {
      throw new Error("--as-of requires --diagnose-reuse or --audit-legacy-pool and an ISO-8601 datetime with timezone");
    }
    asOf = new Date(referenceTime);
  }
  const limit = Number(values.limit);
  const rps = Number(values["rpc-rps"] ?? 8);
  if (values.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit must be a positive integer");
  if (!Number.isFinite(rps) || rps <= 0 || rps > 20) throw new Error("--rpc-rps must be greater than 0 and at most 20");
  if (!["prod", "local"].includes(values.config)) throw new Error("--config must be prod or local");
  const baseDir = path.resolve(__dirname, "..");
  require("dotenv").config({ path: path.join(baseDir, ".env") });
  const explicitConfig = process.argv.some((arg) => arg === "--config" || arg.startsWith("--config="));
  if (values.apply && !process.env.WALLET_BACKFILL_MONGO_URI?.trim() && !explicitConfig) {
    throw new Error("--apply requires explicit --config prod|local or WALLET_BACKFILL_MONGO_URI");
  }
  const config = require(`../config/config.${values.config}`)({ baseDir, name: "pump-service" }).mongoose.client;
  const uri = process.env.WALLET_BACKFILL_MONGO_URI || config.url;
  const endpoint = process.env.WALLET_BACKFILL_RPC_URL || process.env.RPC_URL;
  if (!readOnlyCheck && !endpoint) throw new Error("RPC_URL or WALLET_BACKFILL_RPC_URL is required");
  const client = new MongoClient(uri, { ...config.options, serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    console.log(JSON.stringify({ mode: readOnlyCheck ?? (values.apply ? "apply" : "dry-run"), config: values.config, database: db.databaseName }));
    if (!await db.listCollections({ name: "executewallets" }, { nameOnly: true }).hasNext()) {
      throw new Error("ExecuteWallet collection is missing in the selected database");
    }
    const wallets = db.collection("executewallets", { promoteLongs: false });
    const histories = db.collection("executewallethistories", { promoteLongs: false });
    const pool = db.collection("executewalletaddresses", { promoteLongs: false });
    if (diagnose) {
      console.log(JSON.stringify(await diagnoseReuse({ histories, pool, asOf }), null, 2));
      return;
    }
    if (audit) {
      const batches = db.collection("executedatas", { promoteLongs: false });
      console.log(JSON.stringify(await auditLegacyPool({ pool, wallets, histories, batches, asOf }), null, 2));
      return;
    }
    const connection = new Connection(endpoint, {
      commitment: "finalized",
      disableRetryOnRateLimit: true,
      fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15000) }),
    });
    const rpc = createRpc(rps);
    const summary = await backfill({
      collections: { wallets, histories, pool },
      apply: values.apply,
      limit,
      lookupTrade: (params) => findLatestTrade({ ...params, connection, rpc, signatureCommitment: "confirmed" }),
      onProgress: (progress) => console.log(JSON.stringify({ progress })),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.rpcErrors || summary.conflicts) process.exitCode = 2;
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    const message = String(error.message).replace(/(?:mongodb(?:\+srv)?|https?):\/\/\S+/gi, "[URL hidden]");
    console.error(`${error.name}: ${message}`);
    process.exitCode = 1;
  });
}

module.exports = { auditLegacyPool, backfill, diagnoseReuse, findLatestTrade, isConfirmedSwap };
