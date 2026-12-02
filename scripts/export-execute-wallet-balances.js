"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { mongo: { Long, MongoClient } } = require("mongoose");
const { Connection, PublicKey } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = require("@solana/spl-token");

const ROOT = path.resolve(__dirname, "..");
const COMMITMENT = "finalized";
const BATCH_SIZE = 100;
const BATCH_FIELDS = ["_id", "eid", "line", "bossAddress", "active", "bossStatus", "bossPending", "walletsExist", "createTime", "activatedAt"];
const WALLET_FIELDS = ["_id", "eid", "address", "wid", "isActive", "hasTransaction", "createTime", "lastTradeAt"];

const project = (fields) => Object.fromEntries(fields.map((key) => [key, 1]));

function eidString(eid) {
  // Keep current BSON Int64 IDs exact while still accepting legacy Number IDs.
  if (Long.isLong(eid) && eid.greaterThan(Long.ZERO)) return eid.toString();
  if (Number.isSafeInteger(eid) && eid > 0) return String(eid);
  throw new Error("Invalid ExecuteData/ExecuteWallet eid; expected a positive BSON Int64 or safe integer");
}

function record(row, fields) {
  return Object.fromEntries(fields.filter((key) => row[key] !== undefined).map((key) => [
    key, key === "eid" ? eidString(row[key]) : key === "_id" ? String(row[key]) : row[key],
  ]));
}

async function selectCandidates({ batches, wallets, line }) {
  const batchRows = await batches.find(line === undefined ? {} : { line }, {
    projection: project(BATCH_FIELDS), maxTimeMS: 15000,
  }).sort({ line: 1, eid: 1, _id: 1 }).toArray();
  const executeData = batchRows.map((row) => record(row, BATCH_FIELDS));
  const active = batchRows.filter((row) => row.active === true);
  const linesByEid = new Map();
  const activeLines = new Set();
  for (const row of active) {
    const eid = eidString(row.eid);
    if (!Number.isSafeInteger(row.line) || row.line < 1 || activeLines.has(row.line) || linesByEid.has(eid)) {
      throw new Error(`Invalid or duplicate active batch (line ${row.line}, eid ${eid})`);
    }
    activeLines.add(row.line);
    linesByEid.set(eid, row.line);
  }
  const executeWallet = [];
  for (let i = 0; i < active.length; i += BATCH_SIZE) {
    const eids = active.slice(i, i + BATCH_SIZE).map((row) => row.eid);
    const rows = await wallets.find({ eid: { $in: eids }, isActive: true }, {
      projection: project(WALLET_FIELDS), maxTimeMS: 15000,
    }).sort({ eid: 1, wid: 1, _id: 1 }).toArray();
    for (const row of rows) {
      const wallet = record(row, WALLET_FIELDS);
      if (!linesByEid.has(wallet.eid) || wallet.isActive !== true) throw new Error(`Unexpected wallet status or batch: eid ${wallet.eid}`);
      executeWallet.push({ ...wallet, line: linesByEid.get(wallet.eid) });
    }
  }
  return { executeData, executeWallet };
}

function createRpc(rps) {
  let nextRequestAt = 0;
  return async (label, request) => {
    for (let attempt = 0; ; attempt++) {
      const wait = nextRequestAt - Date.now();
      if (wait > 0) await delay(wait);
      nextRequestAt = Date.now() + Math.ceil(1000 / rps);
      try {
        return await request();
      } catch (error) {
        const transient = /\b(429|500|502|503|504)\b|rate.?limit|timed?\s*out|fetch failed|timeout/i.test(error.message);
        if (!transient || attempt === 2) {
          throw new Error(`${label}: RPC request failed${transient ? " after retries" : ""}; check RPC URL, access and availability`);
        }
        nextRequestAt = Math.max(nextRequestAt, Date.now() + 500 * 2 ** attempt);
      }
    }
  };
}

function checkedSlot(response, label) {
  const slot = response?.context?.slot;
  if (!Number.isSafeInteger(slot) || slot < 0) throw new Error(`${label}: invalid RPC slot`);
  return slot;
}

async function readTokenBalances(connection, rpc, owner, programId) {
  const label = `Token accounts for ${owner.toBase58()} (${programId.toBase58()})`;
  const response = await rpc(label, () => connection.getParsedTokenAccountsByOwner(owner, { programId }, COMMITMENT));
  const slot = checkedSlot(response, label);
  if (!Array.isArray(response.value)) throw new Error(`${label}: invalid RPC account list`);
  const balances = [];
  for (const entry of response.value) {
    const info = entry?.account?.data?.parsed?.info;
    const { amount, decimals } = info?.tokenAmount || {};
    if (typeof amount !== "string" || !/^(0|[1-9]\d*)$/.test(amount) ||
        !Number.isInteger(decimals) || decimals < 0 || decimals > 255 ||
        typeof info?.mint !== "string" || !(entry.pubkey instanceof PublicKey)) {
      throw new Error(`${label}: RPC returned an unreadable token account`);
    }
    if (amount !== "0") balances.push({
      tokenAccount: entry.pubkey.toBase58(), mint: new PublicKey(info.mint).toBase58(),
      programId: programId.toBase58(), amountRaw: amount, decimals, slot,
    });
  }
  return balances;
}

async function readBalances(connection, rpc, addresses) {
  const balances = new Map();
  for (let i = 0; i < addresses.length; i += BATCH_SIZE) {
    const owners = addresses.slice(i, i + BATCH_SIZE).map((address) => new PublicKey(address));
    const response = await rpc("SOL account batch", () => connection.getMultipleAccountsInfoAndContext(owners, COMMITMENT));
    const solSlot = checkedSlot(response, "SOL account batch");
    if (!Array.isArray(response.value) || response.value.length !== owners.length) throw new Error("Invalid SOL account batch length");
    for (let index = 0; index < owners.length; index++) {
      const owner = owners[index];
      const address = owner.toBase58();
      const account = response.value[index];
      const lamports = account === null ? 0 : account?.lamports;
      if (!Number.isSafeInteger(lamports) || lamports < 0) throw new Error(`Invalid SOL balance for ${address}`);
      const tokenBalances = [];
      for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
        tokenBalances.push(...await readTokenBalances(connection, rpc, owner, programId));
      }
      balances.set(address, { solLamports: String(lamports), solSlot, tokenBalances });
    }
  }
  return balances;
}

async function buildExport({ batches, wallets, connection, line, rpc }) {
  const scanStartedAt = new Date().toISOString();
  const candidates = await selectCandidates({ batches, wallets, line });
  const addresses = [...new Set([
    ...candidates.executeData.map((row) => row.bossAddress),
    ...candidates.executeWallet.map((row) => row.address),
  ])];
  if (addresses.some((address) => typeof address !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address))) {
    throw new Error("A selected row has a missing or invalid wallet address");
  }
  const balances = await readBalances(connection, rpc, addresses);
  function funded(rows, addressField) {
    return rows.flatMap((row) => {
      const balance = balances.get(row[addressField]);
      if (!balance) throw new Error(`Missing balance result for ${addressField} in eid ${row.eid}`);
      return balance.solLamports !== "0" || balance.tokenBalances.length ? [{ ...row, balance }] : [];
    });
  }
  const executeData = funded(candidates.executeData, "bossAddress");
  const executeWallet = funded(candidates.executeWallet, "address");
  return {
    schemaVersion: 1,
    scanStartedAt,
    generatedAt: new Date().toISOString(),
    commitment: COMMITMENT,
    scope: { line: line ?? null, executeData: "all_boss_statuses", executeWallet: "active_wallets_in_active_batches" },
    summary: {
      scannedBosses: candidates.executeData.length, scannedExecuteWallets: candidates.executeWallet.length,
      uniqueAddresses: addresses.length, savedBosses: executeData.length, savedExecuteWallets: executeWallet.length,
    },
    executeData,
    executeWallet,
  };
}

async function saveExport(output, snapshot) {
  const parent = path.dirname(output);
  await fs.mkdir(parent, { recursive: true });
  const staging = await fs.mkdtemp(path.join(parent, ".wallet-export-"));
  const temporary = path.join(staging, "snapshot.json");
  try {
    await fs.writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    // Publish only a complete file, and never replace an existing snapshot.
    await fs.link(temporary, output);
  } finally {
    await fs.unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
    await fs.rmdir(staging);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean", short: "h" }, config: { type: "string" }, line: { type: "string" },
    output: { type: "string" }, "rpc-rps": { type: "string", default: "8" },
  } });
  if (values.help) {
    console.log("node scripts/export-execute-wallet-balances.js [--config local|prod] [--line ID] [--output FILE.json] [--rpc-rps 8]");
    console.log("Without --config, set WALLET_EXPORT_MONGO_URI. RPC: WALLET_EXPORT_RPC_URL or RPC_URL, including from .env.");
    console.log("Read-only: exports nonzero SOL, SPL Token and Token-2022 balances, never private keys.");
    console.log("Bosses: all statuses. ExecuteWallet: isActive=true in the current active batch per line.");
    return;
  }
  const line = values.line === undefined ? undefined : Number(values.line);
  if (line !== undefined && (!/^\d+$/.test(values.line) || !Number.isSafeInteger(line) || line < 1)) {
    throw new Error("--line must be a positive safe integer");
  }
  const rps = Number(values["rpc-rps"]);
  if (!Number.isFinite(rps) || rps < 1 || rps > 20) throw new Error("--rpc-rps must be between 1 and 20");
  if (values.output !== undefined && !values.output.trim()) throw new Error("--output cannot be empty");
  if (values.config !== undefined && !["local", "prod"].includes(values.config)) throw new Error("--config must be local or prod");
  require("dotenv").config({ path: path.join(ROOT, ".env") });
  const config = values.config === undefined ? null
    : require(`../config/config.${values.config}`)({ baseDir: ROOT, name: "pump-service" }).mongoose.client;
  const uri = config ? config.url : process.env.WALLET_EXPORT_MONGO_URI?.trim();
  if (!uri) throw new Error("Set WALLET_EXPORT_MONGO_URI or explicitly pass --config local|prod");
  const endpoint = process.env.WALLET_EXPORT_RPC_URL?.trim() || process.env.RPC_URL?.trim();
  if (!endpoint) throw new Error("Set WALLET_EXPORT_RPC_URL or RPC_URL");
  const connection = new Connection(endpoint, {
    commitment: COMMITMENT, disableRetryOnRateLimit: true,
    fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(15000) }),
  });
  const client = new MongoClient(uri, {
    ...config?.options, readPreference: "primary", retryWrites: false,
    serverSelectionTimeoutMS: 5000, socketTimeoutMS: 20000,
  });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const output = path.resolve(values.output ?? path.join(ROOT, "run", "wallet-exports", `execute-wallet-balances-${timestamp}.json`));
  let snapshot;
  try {
    await client.connect();
    const db = client.db();
    const names = ["executedatas", "executewallets"];
    const existing = await db.listCollections({ name: { $in: names } }, { nameOnly: true, authorizedCollections: true }).toArray();
    const missing = names.filter((name) => !existing.some((row) => row.name === name));
    if (missing.length) throw new Error(`Selected database is missing accessible collection(s): ${missing.join(", ")}`);
    snapshot = await buildExport({
      batches: db.collection(names[0], { promoteLongs: false }), wallets: db.collection(names[1], { promoteLongs: false }),
      connection, line, rpc: createRpc(rps),
    });
  } finally {
    await client.close();
  }
  await saveExport(output, snapshot);
  console.log(JSON.stringify({ output, ...snapshot.summary }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(String(error.message).replace(/(?:mongodb(?:\+srv)?|https?):\/\/\S+/gi, "[URL hidden]"));
    process.exitCode = 1;
  });
}

module.exports = { buildExport, saveExport };
