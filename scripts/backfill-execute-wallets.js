"use strict";

const path = require("node:path");
const { parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { mongo: { Long, MongoClient, ObjectId } } = require("mongoose");
const { Connection } = require("@solana/web3.js");
const { findLatestTrade, isConfirmedSwap } = require("../app/utils/solanaRpc");
const {
  DEFAULT_WALLET_REUSE_BEFORE_DAYS: DEFAULT_REUSE_DAYS, WALLET_REUSE_TRADE_EVIDENCE,
  WALLET_REUSE_BATCH_FIELDS, WALLET_REUSE_POOL_FIELDS, getWalletReuseCriteria,
  hasWalletReuseEvidence, getWalletReuseBatchRejection, matchesWalletReusePool,
} = require("../app/utils/utils");

const ONE_DAY = 24 * 60 * 60 * 1000;
const TEN_DAYS = 10 * ONE_DAY;
const TRADE_FIELDS = ["lastTradeAt", "lastTradeSignature"];
const POSITION_FIELDS = ["address", "eid", "wid", "line", "isActive", "active", "reusedFromEid", "reusedByEid", "recycledAt"];
const WALLET_FIELDS = { address: 1, eid: 1, wid: 1, isActive: 1, createTime: 1, reusedFromEid: 1, hasTransaction: 1, lastTradeAt: 1, lastTradeSignature: 1, recycledAt: 1 };
const HISTORY_FIELDS = { ...WALLET_FIELDS, line: 1, active: 1, recycledAt: 1, reusedByEid: 1 };
const HISTORY_SCAN_FIELDS = { ...HISTORY_FIELDS, sourceExecuteWalletId: 1 };
const NOT_FOUND_TALLIES = new Map([
  ["no_window_signatures", "noWindowSignatures"],
  ["only_failed_signatures", "onlyFailedSignatures"],
  ["no_recognized_swap", "noRecognizedSwap"],
]);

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

async function readTradeWindow({ wallet, history, pool, readOptions }) {
  const poolRow = wallet.eid != null && wallet.address
    ? await pool.findOne({ address: wallet.address, useEid: wallet.eid }, { ...readOptions, projection: { status: 1, useTime: 1, endTime: 1, useLine: 1 } })
    : null;
  const createdAt = [wallet.createTime, poolRow?.useTime, history?.createTime, wallet.reusedFromEid == null ? wallet._id.getTimestamp() : null].find(isDate);
  const poolEnd = poolRow?.status === "ended" && (!history || poolRow.useLine === history.line || history.line == null)
    ? poolRow.endTime : null;
  const recycledAt = [wallet.recycledAt, history?.recycledAt, poolEnd].find((value) => isDate(value) && (!createdAt || value >= createdAt));
  return { createdAt, recycledAt };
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
      const { createdAt, recycledAt } = await readTradeWindow({ wallet, history, pool });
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

async function dryRunRecoveredHistory({ collections, lookupTrade, limit, now = new Date() }) {
  const { histories, wallets, pool } = collections;
  const walletCutoff = ObjectId.createFromTime(Math.ceil((now.getTime() - TEN_DAYS) / 1000));
  const tradeCutoff = new Date(now.getTime() - DEFAULT_REUSE_DAYS * ONE_DAY);
  const readOptions = { readPreference: "primary", maxTimeMS: 5000 };
  // The reference is the canonical wallet's ObjectId, not the date the history row was inserted.
  const cursor = histories.find({
    sourceExecuteWalletId: { $type: "objectId", $gte: walletCutoff },
    active: false,
    recycledAt: { $type: "date", $lte: now },
    reusedByEid: { $exists: false },
    $or: [{ reuseCount: { $lt: 1 } }, { reuseCount: { $exists: false } }],
  }, { ...readOptions, projection: HISTORY_SCAN_FIELDS, batchSize: 20 }).sort({ sourceExecuteWalletId: -1, _id: -1 });
  if (limit) cursor.limit(limit);
  const summary = {
    scanned: 0, skipped: 0, canonicalMismatch: 0, canonicalIneligible: 0, invalidTradeWindow: 0,
    tradeFound: 0, tradeNotFound: 0, tradeIncomplete: 0, rpcErrors: 0,
    noWindowSignatures: 0, onlyFailedSignatures: 0, noRecognizedSwap: 0, unclassifiedNotFound: 0,
    historyEvidenceConflict: 0, historyWouldUpdate: 0, historyWouldUpdateOldEnough: 0,
    walletIdCutoff: walletCutoff.getTimestamp().toISOString(), tradeCutoff: tradeCutoff.toISOString(),
  };
  try {
    for await (const history of cursor) {
      summary.scanned++;
      if (!history.address || history.eid == null || history.wid == null) {
        summary.canonicalMismatch++;
        continue;
      }
      const wallet = await wallets.findOne({
        _id: history.sourceExecuteWalletId, address: history.address, eid: history.eid, wid: history.wid,
      }, { ...readOptions, projection: { ...WALLET_FIELDS, reuseCount: 1 } });
      if (!wallet) {
        summary.canonicalMismatch++;
        continue;
      }
      if (wallet.isActive !== false || (Object.hasOwn(wallet, "reuseCount") && wallet.reuseCount !== 0)) {
        summary.canonicalIneligible++;
        continue;
      }
      const { createdAt } = await readTradeWindow({ wallet, history, pool, readOptions });
      const end = history.recycledAt;
      if (!createdAt || !isDate(end) || createdAt > end) {
        summary.invalidTradeWindow++;
        continue;
      }
      // Solana block time has second precision; keep this consistent with the RPC lookup.
      const windowStart = Math.floor(createdAt.getTime() / 1000) * 1000;
      let trade;
      if (hasTradeDetails(history) && history.lastTradeAt.getTime() >= windowStart && history.lastTradeAt <= end) {
        if (history.hasTransaction === true) {
          summary.skipped++;
          continue;
        }
        trade = { status: "found", lastTradeAt: history.lastTradeAt, lastTradeSignature: history.lastTradeSignature };
      } else {
        try {
          trade = await lookupTrade({ address: history.address, start: createdAt, end });
        } catch {
          summary.rpcErrors++;
          continue;
        }
        if (trade.status === "not_found") {
          summary.tradeNotFound++;
          summary[NOT_FOUND_TALLIES.get(trade.reason) ?? "unclassifiedNotFound"]++;
          continue;
        }
        if (trade.status !== "found" || !hasTradeDetails(trade) ||
            trade.lastTradeAt.getTime() < windowStart || trade.lastTradeAt > end) {
          summary.tradeIncomplete++;
          continue;
        }
        summary.tradeFound++;
      }
      const patch = recordPatch(history, createdAt, trade, end, true);
      const tradeAt = patch.lastTradeAt ?? history.lastTradeAt;
      const signature = patch.lastTradeSignature ?? history.lastTradeSignature;
      if (patch.hasTransaction !== true || !isDate(tradeAt) ||
          tradeAt.getTime() !== trade.lastTradeAt.getTime() || signature !== trade.lastTradeSignature) {
        summary.historyEvidenceConflict++;
        continue;
      }
      summary.historyWouldUpdate++;
      if (tradeAt <= tradeCutoff) summary.historyWouldUpdateOldEnough++;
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

async function diagnoseReuse({ wallets, pool, batches, line, asOf = new Date() }) {
  // asOf is the reference clock for eligibility, not a snapshot of the database.
  const options = { readPreference: "primary", maxTimeMS: 5000 };
  const target = line == null ? null : await batches.findOne({ line, active: true }, {
    ...options, projection: { eid: 1, bossAddress: 1, walletsExist: 1 },
  });
  if (line != null && !isPositiveId(target?.eid)) throw new Error(`No active batch found for target line ${line}`);
  let targetStatus;
  if (target) {
    const filter = { eid: target.eid };
    const [assigned, active, reused] = await Promise.all([
      wallets.countDocuments(filter, options),
      wallets.countDocuments({ ...filter, isActive: true }, options),
      wallets.countDocuments({ ...filter, reusedFromEid: { $gt: 0 } }, options),
    ]);
    const walletsExist = Boolean(target.walletsExist);
    targetStatus = {
      targetLine: line, targetEid: String(target.eid), targetWalletsExist: walletsExist,
      targetAction: walletsExist ? "refill" : assigned > 0 ? "reconcile" : "allocate",
      targetWallets: { assigned, active, reused },
    };
  }
  const criteria = getWalletReuseCriteria(asOf, target?.eid);
  const { filter, cutoff } = criteria;
  const inactive = { isActive: false, eid: filter.eid };
  const traded = { ...inactive, hasTransaction: true };
  const withTradeEvidence = { ...traded, ...WALLET_REUSE_TRADE_EVIDENCE };
  const stats = {
    inactive: await wallets.countDocuments(inactive, options),
    traded: await wallets.countDocuments(traded, options),
    withTradeEvidence: await wallets.countDocuments(withTradeEvidence, options),
    lastTradeOldEnough: await wallets.countDocuments({ ...withTradeEvidence, lastTradeAt: filter.lastTradeAt }, options),
    walletMatched: 0, invalidTradeEvidence: 0, bossAddress: 0, sourceBatchMismatch: 0,
    legacyBatchNotRetired: 0, poolMismatch: 0, withRecycleDate: 0, legacyWithoutRecycleDate: 0, metadataEligible: 0,
  };
  const cursor = wallets.find(filter, {
    ...options, batchSize: 50,
    projection: { address: 1, eid: 1, walletAddressId: 1, recycledAt: 1, lastTradeAt: 1, lastTradeSignature: 1 },
  });
  const sourceBatches = new Map();
  try {
    for await (const wallet of cursor) {
      stats.walletMatched++;
      if (!hasWalletReuseEvidence(wallet, asOf, criteria)) { stats.invalidTradeEvidence++; continue; }
      const key = String(wallet.eid);
      if (!sourceBatches.has(key)) {
        sourceBatches.set(key, await batches.findOne({ eid: wallet.eid }, { ...options, projection: WALLET_REUSE_BATCH_FIELDS }));
      }
      const batch = sourceBatches.get(key);
      const batchRejection = getWalletReuseBatchRejection(wallet, batch, target?.bossAddress);
      if (batchRejection) { stats[batchRejection]++; continue; }
      const poolRow = await pool.findOne({ address: wallet.address }, { ...options, projection: WALLET_REUSE_POOL_FIELDS });
      if (!matchesWalletReusePool(wallet, poolRow, batch.line, asOf)) { stats.poolMismatch++; continue; }
      stats[Object.hasOwn(wallet, "recycledAt") ? "withRecycleDate" : "legacyWithoutRecycleDate"]++;
      stats.metadataEligible++;
    }
  } finally {
    await cursor.close();
  }
  return {
    asOf: asOf.toISOString(), cutoff: cutoff.toISOString(),
    ...targetStatus,
    wallet: stats,
    pool: { ended: await pool.countDocuments({ status: "ended" }, options) },
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    apply: { type: "boolean" }, help: { type: "boolean" },
    config: { type: "string", default: "prod" },
    limit: { type: "string" }, "rpc-rps": { type: "string" },
    "diagnose-reuse": { type: "boolean" }, "audit-legacy-pool": { type: "boolean" },
    "history-only": { type: "boolean" }, "as-of": { type: "string" }, line: { type: "string" },
  } });
  if (values.help) {
    console.log("node scripts/backfill-execute-wallets.js [--limit 100] [--apply] [--config prod|local] [--rpc-rps 8]");
    console.log("node scripts/backfill-execute-wallets.js --diagnose-reuse [--config prod|local] [--line 10001] [--as-of ISO-8601-with-timezone]");
    console.log("node scripts/backfill-execute-wallets.js --audit-legacy-pool [--config prod|local] [--as-of ISO-8601-with-timezone]");
    console.log("node scripts/backfill-execute-wallets.js --history-only [--config prod|local] [--limit 100] [--rpc-rps 8]");
    return;
  }
  const diagnose = values["diagnose-reuse"];
  const audit = values["audit-legacy-pool"];
  const historyOnly = values["history-only"];
  const readOnlyCheck = audit ? "audit-legacy-pool" : diagnose ? "diagnose-reuse" : null;
  if ([audit, diagnose, historyOnly].filter(Boolean).length > 1) {
    throw new Error("Use only one of --diagnose-reuse, --audit-legacy-pool or --history-only");
  }
  if (historyOnly && values.apply) throw new Error("--history-only cannot be combined with --apply");
  if (readOnlyCheck && (values.apply || values.limit !== undefined || values["rpc-rps"] !== undefined)) {
    throw new Error(`--${readOnlyCheck} cannot be combined with --apply, --limit or --rpc-rps`);
  }
  const line = values.line === undefined ? undefined : Number(values.line);
  if (line !== undefined && (!diagnose || !/^\d+$/.test(values.line) || !Number.isSafeInteger(line) || line < 1)) {
    throw new Error("--line requires --diagnose-reuse and a positive integer");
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
    console.log(JSON.stringify({ mode: readOnlyCheck || (historyOnly ? "history-only" : values.apply ? "apply" : "dry-run"), config: values.config, database: db.databaseName }));
    if (!await db.listCollections({ name: "executewallets" }, { nameOnly: true }).hasNext()) {
      throw new Error("ExecuteWallet collection is missing in the selected database");
    }
    const wallets = db.collection("executewallets", { promoteLongs: false });
    const histories = db.collection("executewallethistories", { promoteLongs: false });
    const pool = db.collection("executewalletaddresses", { promoteLongs: false });
    const batches = db.collection("executedatas", { promoteLongs: false });
    if (diagnose) {
      console.log(JSON.stringify(await diagnoseReuse({ wallets, pool, batches, line, asOf }), null, 2));
      return;
    }
    if (audit) {
      console.log(JSON.stringify(await auditLegacyPool({ pool, wallets, histories, batches, asOf }), null, 2));
      return;
    }
    const connection = new Connection(endpoint, {
      commitment: "finalized",
      disableRetryOnRateLimit: true,
      fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15000) }),
    });
    const rpc = createRpc(rps);
    const options = {
      collections: { wallets, histories, pool },
      limit,
      lookupTrade: (params) => findLatestTrade({ ...params, connection, rpc, signatureCommitment: "confirmed" }),
    };
    const summary = historyOnly ? await dryRunRecoveredHistory(options) : await backfill({
      ...options,
      apply: values.apply,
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

module.exports = { auditLegacyPool, backfill, diagnoseReuse, dryRunRecoveredHistory, findLatestTrade, isConfirmedSwap };
