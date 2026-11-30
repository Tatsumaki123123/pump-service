"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { mongo: { Long, ObjectId } } = require("mongoose");
const { Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");
const { auditLegacyPool, backfill, diagnoseReuse, dryRunRecoveredHistory, findLatestTrade, isConfirmedSwap } = require("../../../scripts/backfill-execute-wallets");
const pump = require("../../../app/libs/pumpfun/IDL/pump-fun.json");

const now = new Date("2026-11-30T02:00:00Z");
const day = 86400000;
const at = (daysAgo) => new Date(now.getTime() - daysAgo * day);
const oid = (daysAgo) => ObjectId.createFromTime(at(daysAgo).getTime() / 1000);
const address = Keypair.generate().publicKey.toBase58();
const trade = { status: "found", lastTradeAt: at(4), lastTradeSignature: "trade-signature" };

function transaction(name = "buy", { signer = true, err = null, inner = false, trader = address, signature = "trade-signature" } = {}) {
  const accounts = Array(7).fill("non-user");
  accounts[6] = trader;
  const ix = {
    programId: pump.address,
    accounts,
    data: bs58.encode(createHash("sha256").update(`global:${name}`).digest().subarray(0, 8)),
  };
  return {
    blockTime: at(4).getTime() / 1000,
    meta: { err, innerInstructions: inner ? [{ instructions: [ix] }] : [] },
    transaction: { signatures: [signature], message: { accountKeys: [{ pubkey: address, signer }], instructions: inner ? [] : [ix] } },
  };
}

function mockCollections(walletRows, historyRows = [], poolRows = []) {
  const writes = [];
  const lookups = [];
  function collection(rows, name) {
    return {
      async findOne(filter, options) {
        lookups.push({ name, filter, options });
        assert.equal(Object.hasOwn(options.projection, "privateKey"), false);
        return rows.find((row) => Object.entries(filter).every(([key, value]) => String(row[key]) === String(value))) || null;
      },
      async updateOne(filter, update) {
        writes.push({ name, filter, update });
        const row = rows.find(({ _id }) => _id.equals(filter._id));
        Object.assign(row, update.$set);
        return { modifiedCount: 1 };
      },
    };
  }
  const wallets = collection(walletRows, "wallets");
  wallets.find = (filter, options) => {
    assert.equal(Object.hasOwn(options.projection, "privateKey"), false);
    assert.deepEqual(filter._id.$gte, oid(10));
    let max = Infinity;
    return {
      sort(order) { assert.deepEqual(order, { _id: -1 }); return this; },
      limit(value) { max = value; return this; },
      async *[Symbol.asyncIterator]() {
        const sorted = walletRows.filter((row) => row._id.toHexString() >= filter._id.$gte.toHexString())
          .sort((left, right) => right._id.toHexString().localeCompare(left._id.toHexString()));
        yield* sorted.slice(0, max);
      },
      async close() {},
    };
  };
  return { collections: { wallets, histories: collection(historyRows, "histories"), pool: collection(poolRows, "pool") }, writes, lookups };
}

describe("execute wallet reuse diagnostics", () => {
  it("diagnoses main-wallet eligibility by target batch, using only read-only metadata", async () => {
    const targetEid = Long.fromNumber(20);
    const inactive = { isActive: false, eid: { $gt: 0, $ne: targetEid } };
    const traded = { ...inactive, hasTransaction: true };
    const withTradeEvidence = { ...traded, lastTradeAt: { $type: "date" }, lastTradeSignature: { $type: "string", $gt: "" } };
    const oldEnough = { ...withTradeEvidence, lastTradeAt: { $type: "date", $lte: at(5) } };
    const targetFilter = { eid: targetEid };
    const counts = [
      [targetFilter, 5], [{ ...targetFilter, isActive: true }, 3], [{ ...targetFilter, reusedFromEid: { $gt: 0 } }, 5],
      [inactive, 42], [traded, 26], [withTradeEvidence, 15], [oldEnough, 11],
    ];
    const readOnly = (options) => {
      assert.equal(options.readPreference, "primary");
      assert.equal(options.maxTimeMS, 5000);
      assert.equal(Object.hasOwn(options.projection ?? {}, "privateKey"), false);
    };
    const wallet = (address, eid, patch = {}) => ({ address, eid: Long.fromNumber(eid), lastTradeAt: at(5), lastTradeSignature: "saved", ...patch });
    const rows = [wallet("recorded", 7, { recycledAt: now }), wallet("legacy", 7), wallet("active-source", 8),
      wallet("invalid-recycle", 7, { recycledAt: null }), wallet("missing-source", 9), wallet("wrong-pool", 7), wallet("boss", 7)];
    let closed = false;
    const calls = [];
    const wallets = {
      async countDocuments(filter, options) {
        readOnly(options);
        const [expected, count] = counts.shift();
        assert.deepEqual(expected, filter);
        return count;
      },
      find(filter, options) {
        readOnly(options);
        assert.deepEqual(filter, { ...oldEnough, reusedFromEid: { $exists: false }, reusedFromWid: { $exists: false },
          $or: [{ reuseCount: 0 }, { reuseCount: { $exists: false } }] });
        return { async *[Symbol.asyncIterator]() { yield* rows; }, async close() { closed = true; } };
      },
    };
    const batches = { async findOne(filter, options) {
      readOnly(options);
      calls.push(filter);
      if (filter.line === 10001) return { eid: targetEid, bossAddress: "boss" };
      if (String(filter.eid) === "7") return { line: 10002, active: false };
      if (String(filter.eid) === "8") return { line: 10003, active: true };
      return null;
    } };
    const pool = {
      async countDocuments(filter, options) { readOnly(options); assert.deepEqual(filter, { status: "ended" }); return 40; },
      async findOne({ address }, options) {
        readOnly(options);
        if (address === "wrong-pool") return { status: "ended", useLine: 9, useEid: Long.fromNumber(7), endTime: now };
        return null;
      },
    };
    const summary = await diagnoseReuse({ wallets, batches, pool, line: 10001, asOf: now });
    assert.deepEqual(summary, {
      asOf: now.toISOString(), cutoff: at(5).toISOString(), targetLine: 10001, targetEid: "20", targetWalletsExist: false,
      targetAction: "reconcile", targetWallets: { assigned: 5, active: 3, reused: 5 },
      wallet: { inactive: 42, traded: 26, withTradeEvidence: 15, lastTradeOldEnough: 11, walletMatched: 7,
        invalidTradeEvidence: 1, bossAddress: 1, sourceBatchMismatch: 1, legacyBatchNotRetired: 1, poolMismatch: 1,
        withRecycleDate: 1, legacyWithoutRecycleDate: 1, metadataEligible: 2 },
      pool: { ended: 40 },
    });
    assert.deepEqual(calls.map((filter) => filter.line ?? String(filter.eid)), [10001, "7", "8", "9"]);
    assert.equal(counts.length, 0);
    assert.equal(closed, true);
  });

  it("distinguishes an unassigned batch from an already generated batch with no active wallets", async () => {
    for (const [walletsExist, action, assigned] of [[false, "allocate", 0], [true, "refill", 5]]) {
      const wallets = {
        countDocuments: async (filter) => Object.keys(filter).length === 1 && filter.eid === 20 ? assigned : 0,
        find: () => ({ async *[Symbol.asyncIterator]() {}, async close() {} }),
      };
      const batches = { findOne: async () => ({ eid: 20, walletsExist }) };
      const pool = { countDocuments: async () => 0 };
      const result = await diagnoseReuse({ wallets, batches, pool, line: 10001, asOf: now });
      assert.equal(result.targetAction, action);
      assert.deepEqual(result.targetWallets, { assigned, active: 0, reused: 0 });
    }
  });

  it("rejects writes in diagnose mode before a database connection is opened", () => {
    const result = spawnSync(process.execPath, ["scripts/backfill-execute-wallets.js", "--diagnose-reuse", "--line", "10001", "--apply"], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--diagnose-reuse cannot be combined with --apply/);
  });

  it("audits ended pool records without requiring the recovery date to be five days old", async () => {
    const options = { readPreference: "primary", maxTimeMS: 5000 };
    const poolRow = (id, patch = {}) => ({ _id: id, address: `address-${id}`, useEid: Long.fromNumber(id), useLine: 100 + id, useTime: at(8), endTime: at(5), ...patch });
    const rows = [poolRow(1, { endTime: now }), poolRow(2), poolRow(3), poolRow(4), poolRow(5), poolRow(6), poolRow(7), poolRow(8), poolRow(9, { useTime: at(4) }), poolRow(10), poolRow(11)];
    const wallet = { _id: oid(7), wid: 1 };
    const canonical = new Map([
      [1, { ...wallet, _id: oid(10), isActive: false, lastTradeAt: at(6), lastTradeSignature: "saved" }],
      [2, { ...wallet, hasTransaction: true, lastTradeAt: at(4), lastTradeSignature: "outside" }],
      [5, { ...wallet, _id: oid(11) }], [6, { ...wallet, reuseCount: 1 }],
      [7, wallet], [8, wallet], [10, { ...wallet, _id: oid(4) }], [11, wallet],
    ]);
    const assertProjection = (read) => {
      assert.equal(read.readPreference, options.readPreference);
      assert.equal(read.maxTimeMS, options.maxTimeMS);
      assert.equal(Object.hasOwn(read.projection, "privateKey"), false);
    };
    let closed = false;
    const pool = { find: (filter, read) => {
      assert.deepEqual(filter, { status: "ended", endTime: { $type: "date", $lte: now } });
      assertProjection(read);
      return { sort(order) {
        assert.deepEqual(order, { endTime: 1, _id: 1 });
        return {
          async *[Symbol.asyncIterator]() { yield* rows; },
          async close() { closed = true; },
        };
      } };
    } };
    const histories = { findOne: async ({ address }, read) => {
      assertProjection(read);
      return address === rows[2].address ? { _id: oid(4) } : null;
    } };
    const wallets = { findOne: async (filter, read) => {
      assertProjection(read);
      const row = rows[filter.walletAddressId - 1];
      assert.deepEqual(filter, { address: row.address, eid: row.useEid, walletAddressId: row._id });
      return canonical.get(row._id);
    } };
    const batches = { findOne: async (filter, read) => {
      assertProjection(read);
      const row = rows[filter.eid.toNumber() - 1];
      assert.deepEqual(filter, { eid: row.useEid, line: row.useLine });
      if (row._id === 7) return null;
      if (row._id === 8) return { active: true };
      if (row._id === 11) return { active: false, bossPending: true };
      return { active: false, ...(row._id === 1 && { bossStatus: "retired" }) };
    } };
    assert.deepEqual(await auditLegacyPool({ pool, wallets, histories, batches, asOf: now }), {
      asOf: now.toISOString(), cutoff: at(5).toISOString(), walletIdCutoff: at(10).toISOString(),
      scanned: 11, existingHistory: 1, invalidPoolData: 1, canonicalMismatch: 2, outsideWalletWindow: 1,
      priorReuseOrInvalidState: 1, batchMismatch: 1, batchNotRetired: 2, metadataCandidates: 2,
      alreadyInactive: 1, needsInactive: 1, savedTradeInWindow: 1, savedTradeOldEnough: 1, needsTradeVerification: 1,
    });
    assert.equal(closed, true);
  });
});

describe("execute wallet recovered-history dry-run", () => {
  it("keeps the canonical ObjectId window, scans newest first and reports only patchable evidence", async () => {
    const rows = [{ age: 11 }, { age: 10, result: { ...trade, lastTradeAt: at(5) } }, { age: 9, mismatch: true },
      { age: 8, isActive: true }, { age: 7, result: { status: "not_found", reason: "no_window_signatures" } },
      { age: 6.5, result: { status: "not_found", reason: "only_failed_signatures" } },
      { age: 6, result: { status: "not_found", reason: "no_recognized_swap" } },
      { age: 5, evidence: { lastTradeSignature: "different-transaction" }, result: trade },
      { age: 4, result: trade }, { age: 3, result: { status: "incomplete" } },
      { age: 2, evidence: { ...trade, lastTradeAt: at(1), hasTransaction: true } }];
    const historyRows = rows.map((row, idx) => ({
      _id: oid(0.1 + idx / 100), sourceExecuteWalletId: oid(row.age), address: `wallet-${row.age}`, eid: Long.fromNumber(idx + 1),
      wid: idx + 1, active: false, recycledAt: at(0.2), ...row.evidence,
    }));
    const metadata = new Map(rows.map((row, i) => [historyRows[i].address, { ...row, history: historyRows[i] }]));
    const noSecret = ({ projection }) => assert.equal(Object.hasOwn(projection, "privateKey"), false);
    const scannedOrder = [];
    let closed = false;
    const collections = {
      histories: { find(filter, options) {
        noSecret(options);
        assert.deepEqual(filter.sourceExecuteWalletId, { $type: "objectId", $gte: oid(10) });
        assert.equal(filter.active, false);
        assert.deepEqual(filter.reusedByEid, { $exists: false });
        assert.deepEqual(filter.$or, [{ reuseCount: { $lt: 1 } }, { reuseCount: { $exists: false } }]);
        return { sort(sortOrder) {
          assert.deepEqual(sortOrder, { sourceExecuteWalletId: -1, _id: -1 });
          return {
            async *[Symbol.asyncIterator]() {
              const sorted = historyRows.filter(({ sourceExecuteWalletId }) => sourceExecuteWalletId.toHexString() >= filter.sourceExecuteWalletId.$gte.toHexString())
                .sort((a, b) => b.sourceExecuteWalletId.toHexString().localeCompare(a.sourceExecuteWalletId.toHexString()));
              yield* sorted;
            },
            async close() { closed = true; },
          };
        } };
      } },
      wallets: { async findOne(filter, options) {
        noSecret(options);
        const entry = metadata.get(filter.address);
        const { sourceExecuteWalletId: _id, address, eid, wid } = entry.history;
        assert.deepEqual(filter, { _id, address, eid, wid });
        scannedOrder.push(entry.age);
        if (entry.mismatch) return null;
        return { ...filter, isActive: entry.isActive === true, createTime: at(entry.age) };
      } },
      pool: { async findOne(filter, options) { noSecret(options); return null; } },
    };
    const result = await dryRunRecoveredHistory({ collections, now, apply: true, lookupTrade: async ({ address, start, end }) => {
      const entry = metadata.get(address);
      assert.deepEqual(start, at(entry.age));
      assert.deepEqual(end, at(0.2));
      return entry.result;
    } });
    assert.deepEqual(scannedOrder, [2, 3, 4, 5, 6, 6.5, 7, 8, 9, 10]);
    assert.equal(closed, true);
    assert.deepEqual(result, {
      scanned: 10, skipped: 1, canonicalMismatch: 1, canonicalIneligible: 1, invalidTradeWindow: 0,
      tradeFound: 3, tradeNotFound: 3, tradeIncomplete: 1, rpcErrors: 0,
      noWindowSignatures: 1, onlyFailedSignatures: 1, noRecognizedSwap: 1, unclassifiedNotFound: 0,
      historyEvidenceConflict: 1, historyWouldUpdate: 2, historyWouldUpdateOldEnough: 1,
      walletIdCutoff: at(10).toISOString(), tradeCutoff: at(5).toISOString(),
    });
  });

  it("refuses writes and other audit modes before attempting a DB connection", () => {
    const script = require.resolve("../../../scripts/backfill-execute-wallets");
    for (const [flag, message] of [["--apply", /cannot be combined with --apply/], ["--diagnose-reuse", /Use only one/]]) {
      const result = spawnSync(process.execPath, [script, "--config", "prod", "--history-only", flag], { encoding: "utf8", timeout: 4000 });
      assert.equal(result.status, 1);
      assert.match(result.stderr, message);
      assert.equal(result.stdout, "");
    }
  });
});

describe("execute wallet one-time backfill", () => {
  it("uses the main wallet recycle time as the trade window even when there is no legacy history", async () => {
    const wallet = { _id: oid(9), address, eid: 4, createTime: at(9), recycledAt: at(1), isActive: false };
    const { collections, writes } = mockCollections([wallet]);
    const summary = await backfill({ collections, now, lookupTrade: async ({ start, end }) => {
      assert.equal(start, wallet.createTime);
      assert.equal(end, wallet.recycledAt);
      return trade;
    } });
    assert.equal(summary.withoutHistory, 1);
    assert.equal(summary.toUpdate, 1);
    assert.equal(writes.length, 0);
  });
  it("scans the last ten days by descending ObjectId, skips completed rows and cannot write in dry-run", async () => {
    const wallet = (age) => ({ _id: oid(age), address: String(age), eid: 1, wid: age });
    const older = wallet(11);
    const complete = { ...wallet(2), createTime: at(2), hasTransaction: true, ...trade };
    const mock = mockCollections([older, wallet(10), complete, wallet(5)]);
    const order = [];
    const result = await backfill({
      ...mock, now, lookupTrade: async ({ address, start }) => {
        order.push(address);
        assert.deepEqual(start, at(Number(address)));
        return trade;
      },
    });
    assert.deepEqual(order, ["5", "10"]);
    assert.equal(result.scanned, 3);
    assert.equal(result.skipped, 1);
    assert.equal(result.toUpdate, 2);
    assert.deepEqual(mock.writes, []);
  });

  it("fills matching history using recorded pool timestamps and skips completed rows on rerun", async () => {
    const wallet = { _id: oid(8), address, eid: 6, wid: 2, isActive: false };
    const history = { _id: oid(3), sourceExecuteWalletId: wallet._id, address, eid: 6, wid: 2, line: 4, active: false };
    const mock = mockCollections([wallet], [history], [{ address, useEid: 6, useLine: 4, useTime: at(7), endTime: at(3), status: "ended" }]);
    let scans = 0;
    const options = { ...mock, now, apply: true, lookupTrade: async ({ start, end }) => {
      scans++;
      assert.deepEqual(start, at(7));
      assert.deepEqual(end, at(3));
      return trade;
    } };
    const first = await backfill(options);
    assert.equal(first.updated, 2);
    assert.deepEqual(mock.writes[0].update.$set, {
      createTime: at(7), lastTradeAt: trade.lastTradeAt, lastTradeSignature: trade.lastTradeSignature, hasTransaction: true,
    });
    assert.deepEqual(mock.writes[1].update.$set.recycledAt, at(3));
    assert.deepEqual(mock.writes[1].filter.eid, { $eq: 6, $exists: true });
    assert.deepEqual(mock.writes[1].filter.lastTradeSignature, { $exists: false });
    assert.equal((await backfill(options)).skipped, 1);
    assert.equal(scans, 1);
  });

  it("rechecks an existing history without trade evidence instead of copying a potentially stale wallet timestamp", async () => {
    const wallet = { _id: oid(8), address, eid: 6, wid: 2, createTime: at(8), lastTradeAt: at(6), lastTradeSignature: "older-while-active", hasTransaction: true };
    const history = { _id: oid(3), sourceExecuteWalletId: wallet._id, address, eid: 6, wid: 2, line: 4, active: false, createTime: at(8), recycledAt: at(3) };
    const mock = mockCollections([wallet], [history]);
    const result = await backfill({ ...mock, apply: true, now, lookupTrade: async ({ start, end }) => {
      assert.deepEqual(start, at(8));
      assert.deepEqual(end, at(3));
      return trade;
    } });
    assert.equal(result.updated, 1);
    assert.equal(history.lastTradeAt, trade.lastTradeAt);
    assert.equal(history.lastTradeSignature, trade.lastTradeSignature);
  });

  it("does not invent a recycle date or transaction success when RPC fails", async () => {
    const wallet = { _id: oid(8), address, eid: 6, wid: 2, hasTransaction: false };
    const history = { _id: oid(3), sourceExecuteWalletId: wallet._id, address, eid: 6, wid: 2, line: 4, active: false };
    const mock = mockCollections([wallet], [history], [{ address, useEid: 6, useLine: 5, endTime: at(3), status: "ended" }]);
    const result = await backfill({ ...mock, apply: true, now, lookupTrade: async () => { throw new Error("RPC unavailable"); } });
    assert.equal(result.rpcErrors, 1);
    assert.equal(result.historyWithoutRecycleTime, 1);
    assert.deepEqual(mock.writes.map(({ update }) => update.$set), [{ createTime: at(8) }, { createTime: at(8) }]);
  });

  it("does not combine an existing partial record with evidence from a different trade", async () => {
    const wallet = { _id: oid(8), address, eid: 6, wid: 2, lastTradeSignature: "previous-signature" };
    const mock = mockCollections([wallet]);
    const result = await backfill({ ...mock, apply: true, now, lookupTrade: async () => trade });
    assert.equal(result.withoutHistory, 1);
    assert.equal(result.updated, 1);
    assert.deepEqual(mock.writes[0].update.$set, { createTime: at(8) });
  });

  it("recognizes successful signer swaps but rejects non-swap instructions, errors and unrelated signers", () => {
    assert.equal(isConfirmedSwap(transaction("buy", { inner: true }), address), true);
    assert.equal(isConfirmedSwap(transaction("sell"), address), true);
    assert.equal(isConfirmedSwap(transaction("claim_cashback"), address), false);
    assert.equal(isConfirmedSwap(transaction("buy", { err: { InstructionError: [0, 1] } }), address), false);
    assert.equal(isConfirmedSwap(transaction("buy", { signer: false }), address), false);
    assert.equal(isConfirmedSwap(transaction("buy", { trader: "other-wallet" }), address), false);
  });

  it("chooses the newest successful buy or sell and leaves missing newer details unresolved", async () => {
    const rpc = (call) => call();
    const signatures = [
      { signature: "post-recycle", blockTime: at(2).getTime() / 1000, err: null },
      { signature: "failed", blockTime: at(3).getTime() / 1000, err: true },
      { signature: "cashback", blockTime: at(4).getTime() / 1000, err: null },
      { signature: "trade-signature", blockTime: at(4).getTime() / 1000, err: null },
      { signature: "older", blockTime: at(9).getTime() / 1000, err: null },
    ];
    const options = {
      address, start: at(8), end: at(3), rpc,
      connection: {
        async getSignaturesForAddress() { return signatures; },
        async getParsedTransactions(keys) {
          assert.deepEqual(keys, ["cashback", "trade-signature"]);
          return [transaction("sell"), transaction("claim_cashback", { signature: "cashback" })];
        },
      },
    };
    assert.deepEqual(await findLatestTrade(options), trade);
    options.connection.getParsedTransactions = async () => [null, transaction("sell")];
    assert.deepEqual(await findLatestTrade(options), { status: "incomplete" });
  });

  it("distinguishes empty windows, failed signatures and successful non-swap instructions", async () => {
    const blockTime = at(4).getTime() / 1000;
    const options = {
      address, start: at(8), end: at(3), rpc: (call) => call(),
      connection: {
        async getSignaturesForAddress() { return []; },
        async getParsedTransactions() { throw new Error("unexpected transaction lookup"); },
      },
    };
    assert.deepEqual(await findLatestTrade(options), { status: "not_found", reason: "no_window_signatures" });
    options.connection.getSignaturesForAddress = async () => [{ signature: "failed", blockTime, err: { code: 1 } }];
    assert.deepEqual(await findLatestTrade(options), { status: "not_found", reason: "only_failed_signatures" });
    options.connection.getSignaturesForAddress = async () => [{ signature: "cashback", blockTime, err: null }];
    options.connection.getParsedTransactions = async () => [transaction("claim_cashback", { signature: "cashback" })];
    assert.deepEqual(await findLatestTrade(options), { status: "not_found", reason: "no_recognized_swap" });
    options.connection.getSignaturesForAddress = async () => [{ signature: "cashback", blockTime: null, err: null }];
    options.connection.getParsedTransactions = async () => [{ ...transaction("claim_cashback", { signature: "cashback" }), blockTime: null }];
    assert.deepEqual(await findLatestTrade(options), { status: "incomplete" });
  });

  it("does not report an older finalized swap when a newer swap is still confirming", async () => {
    const time = at(4).getTime() / 1000;
    const signatures = [
      { signature: "transfer", blockTime: time, err: null, confirmationStatus: "confirmed" },
      { signature: "newer", blockTime: time, err: null, confirmationStatus: "confirmed" },
      { signature: "trade-signature", blockTime: time, err: null, confirmationStatus: "finalized" },
    ];
    const options = {
      address, start: at(8), end: now, rpc: (request) => request(), signatureCommitment: "confirmed",
      connection: {
        async getSignaturesForAddress(key, args, commitment) {
          assert.equal(commitment, "confirmed");
          return signatures;
        },
        async getParsedTransactions(keys, config) {
          assert.equal(config.commitment, "confirmed");
          assert.deepEqual(keys, ["transfer", "newer", "trade-signature"]);
          return [transaction("sell"), transaction("buy", { signature: "newer" }), transaction("claim_cashback", { signature: "transfer" })];
        },
      },
    };
    assert.deepEqual(await findLatestTrade(options), { status: "incomplete" });
    signatures[1].confirmationStatus = "finalized";
    assert.deepEqual(await findLatestTrade(options), { ...trade, lastTradeSignature: "newer" });
  });
});
