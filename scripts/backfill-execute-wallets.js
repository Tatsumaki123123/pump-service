"use strict";

const path = require("node:path");
const { createHash } = require("node:crypto");
const { parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { mongo: { MongoClient, ObjectId } } = require("mongoose");
const { Connection, PublicKey } = require("@solana/web3.js");
const bs58 = require("bs58");
const { getParsedTransactions } = require("../app/utils/solanaRpc");
const pump = require("../app/libs/pumpfun/IDL/pump-fun.json");
const pumpAmm = require("../app/libs/pumpfun/IDL/pumpswap.json");
const { RAYDIUM_CPMM_PROGRAM_ID, RAYDIUM_LAUNCHPAD_PROGRAM_ID } = require("../app/constants/raydium");

const ONE_DAY = 24 * 60 * 60 * 1000;
const TEN_DAYS = 10 * ONE_DAY;
const DEFAULT_REUSE_DAYS = 5;
const PAGE_SIZE = 20;
const MAX_PAGES = 10;
const DETAIL_BATCH = 8;
const TRADE_FIELDS = ["lastTradeAt", "lastTradeSignature"];
const POSITION_FIELDS = ["address", "eid", "wid", "line", "isActive", "active", "reusedFromEid", "reusedByEid", "recycledAt"];
const WALLET_FIELDS = { address: 1, eid: 1, wid: 1, isActive: 1, createTime: 1, reusedFromEid: 1, hasTransaction: 1, lastTradeAt: 1, lastTradeSignature: 1 };
const HISTORY_FIELDS = { ...WALLET_FIELDS, line: 1, active: 1, recycledAt: 1, reusedByEid: 1 };
const discriminator = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");
const swapProgram = (position, names) => ({ position, tags: new Set(names.map(discriminator)) });
const SWAP_PROGRAMS = new Map([
  [pump.address, swapProgram(6, ["buy", "sell", "buy_exact_sol_in"])],
  [pumpAmm.address, swapProgram(1, ["buy", "sell", "buy_exact_quote_in"])],
  [RAYDIUM_CPMM_PROGRAM_ID.toBase58(), swapProgram(0, ["swap_base_input", "swap_base_output"])],
  [RAYDIUM_LAUNCHPAD_PROGRAM_ID.toBase58(), swapProgram(0, ["buy_exact_in", "buy_exact_out", "sell_exact_in", "sell_exact_out"])],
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

function isConfirmedSwap(transaction, address) {
  if (transaction?.meta?.err !== null) return false;
  const message = transaction.transaction?.message;
  if (!message?.accountKeys?.some((key) => key.signer === true && key.pubkey?.toString() === address)) {
    return false;
  }
  const instructions = [
    ...(message.instructions || []),
    ...(transaction.meta.innerInstructions || []).flatMap(({ instructions }) => instructions || []),
  ];
  return instructions.some((ix) => {
    const program = SWAP_PROGRAMS.get(ix.programId?.toString());
    if (!program || ix.accounts?.[program.position]?.toString() !== address || !ix.data) return false;
    try {
      const tag = Buffer.from(bs58.decode(ix.data).subarray(0, 8)).toString("hex");
      return program.tags.has(tag);
    } catch {
      return false;
    }
  });
}

async function findLatestTrade({ connection, rpc, address, start, end, maxPages = MAX_PAGES }) {
  const key = new PublicKey(address);
  const after = Math.floor(start.getTime() / 1000);
  const beforeTime = end ? Math.floor(end.getTime() / 1000) : Infinity;
  let before;
  for (let page = 0; page < maxPages; page++) {
    const signatures = await rpc(() => connection.getSignaturesForAddress(key, {
      limit: PAGE_SIZE,
      ...(before ? { before } : {}),
    }, "finalized"));
    const eligible = [];
    let reachedStart = false;
    for (const item of signatures) {
      if (Number.isFinite(item.blockTime) && item.blockTime < after) {
        reachedStart = true;
        break;
      }
      if (!item.err && (!Number.isFinite(item.blockTime) || item.blockTime <= beforeTime)) eligible.push(item);
    }
    for (let i = 0; i < eligible.length; i += DETAIL_BATCH) {
      const items = eligible.slice(i, i + DETAIL_BATCH);
      const transactions = await rpc(() => getParsedTransactions(connection, items.map((item) => item.signature), {
        commitment: "finalized", maxSupportedTransactionVersion: 1,
      }));
      // JSON-RPC batch responses may arrive out of order.
      const bySignature = new Map(transactions.filter(Boolean).map((transaction) => [transaction.transaction?.signatures?.[0], transaction]));
      for (const item of items) {
        const transaction = bySignature.get(item.signature);
        // Missing detail could be a more recent swap: do not save an older one as the latest.
        if (!transaction?.meta) return { status: "incomplete" };
        if (!isConfirmedSwap(transaction, address)) continue;
        const blockTime = transaction.blockTime ?? item.blockTime;
        if (!Number.isFinite(blockTime)) return { status: "incomplete" };
        if (blockTime < after || blockTime > beforeTime) continue;
        return { status: "found", lastTradeAt: new Date(blockTime * 1000), lastTradeSignature: item.signature };
      }
    }
    if (reachedStart || signatures.length < PAGE_SIZE) return { status: "not_found" };
    const next = signatures.at(-1)?.signature;
    if (!next || next === before) return { status: "incomplete" };
    before = next;
  }
  return { status: "incomplete" };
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
      const savedTrade = targets.map(([, row]) => row).find(hasTradeDetails);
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

async function diagnoseReuse({ histories, pool, asOf = new Date() }) {
  // asOf changes the five-day cutoff only; the documents are read from the live database.
  const cutoff = new Date(asOf.getTime() - DEFAULT_REUSE_DAYS * ONE_DAY);
  const options = { readPreference: "primary", maxTimeMS: 5000 };
  const inactive = { active: false };
  const withDate = { ...inactive, recycledAt: { $type: "date" } };
  const oldEnough = { ...inactive, recycledAt: { $type: "date", $lte: cutoff } };
  const traded = { ...oldEnough, hasTransaction: true };
  const unclaimed = { ...traded, reusedByEid: { $exists: false } };
  const eligible = { ...unclaimed, $or: [{ reuseCount: { $lt: 1 } }, { reuseCount: { $exists: false } }] };
  return {
    asOf: asOf.toISOString(),
    cutoff: cutoff.toISOString(),
    history: {
      total: await histories.countDocuments({}, options),
      inactive: await histories.countDocuments(inactive, options),
      withRecycleDate: await histories.countDocuments(withDate, options),
      oldEnough: await histories.countDocuments(oldEnough, options),
      traded: await histories.countDocuments(traded, options),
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
    "diagnose-reuse": { type: "boolean" }, "as-of": { type: "string" },
  } });
  if (values.help) {
    console.log("node scripts/backfill-execute-wallets.js [--limit 100] [--apply] [--config prod|local] [--rpc-rps 8]");
    console.log("node scripts/backfill-execute-wallets.js --diagnose-reuse [--config prod|local] [--as-of ISO-8601-with-timezone]");
    return;
  }
  const diagnose = values["diagnose-reuse"];
  if (diagnose && (values.apply || values.limit !== undefined || values["rpc-rps"] !== undefined)) {
    throw new Error("--diagnose-reuse cannot be combined with --apply, --limit or --rpc-rps");
  }
  const referenceTime = values["as-of"];
  let asOf;
  if (referenceTime !== undefined) {
    if (!diagnose || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(referenceTime) || Number.isNaN(Date.parse(referenceTime))) {
      throw new Error("--as-of requires --diagnose-reuse and an ISO-8601 datetime with timezone");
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
  if (!diagnose && !endpoint) throw new Error("RPC_URL or WALLET_BACKFILL_RPC_URL is required");
  const client = new MongoClient(uri, { ...config.options, serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    console.log(JSON.stringify({ mode: diagnose ? "diagnose-reuse" : values.apply ? "apply" : "dry-run", config: values.config, database: db.databaseName }));
    if (!await db.listCollections({ name: "executewallets" }, { nameOnly: true }).hasNext()) {
      throw new Error("ExecuteWallet collection is missing in the selected database");
    }
    const histories = db.collection("executewallethistories", { promoteLongs: false });
    const pool = db.collection("executewalletaddresses", { promoteLongs: false });
    if (diagnose) {
      console.log(JSON.stringify(await diagnoseReuse({ histories, pool, asOf }), null, 2));
      return;
    }
    const connection = new Connection(endpoint, {
      commitment: "finalized",
      disableRetryOnRateLimit: true,
      fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15000) }),
    });
    const rpc = createRpc(rps);
    const summary = await backfill({
      collections: {
        wallets: db.collection("executewallets", { promoteLongs: false }),
        histories,
        pool,
      },
      apply: values.apply,
      limit,
      lookupTrade: (params) => findLatestTrade({ ...params, connection, rpc }),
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

module.exports = { backfill, diagnoseReuse, findLatestTrade, isConfirmedSwap };
