"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mongo: { ObjectId } } = require("mongoose");
const { Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");
const { backfill, diagnoseReuse, findLatestTrade, isConfirmedSwap } = require("../../../scripts/backfill-execute-wallets");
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
  it("counts the progressively eligible cross-line histories and old ended pool rows without fetching wallet records", async () => {
    const inactive = { active: false };
    const oldEnough = { ...inactive, recycledAt: { $type: "date", $lte: at(5) } };
    const traded = { ...oldEnough, hasTransaction: true };
    const unclaimed = { ...traded, reusedByEid: { $exists: false } };
    const historySteps = [
      [{}, 50],
      [inactive, 42],
      [{ ...inactive, recycledAt: { $type: "date" } }, 39],
      [oldEnough, 26],
      [traded, 11],
      [unclaimed, 8],
      [{ ...unclaimed, $or: [{ reuseCount: { $lt: 1 } }, { reuseCount: { $exists: false } }] }, 3],
    ];
    const poolSteps = [
      [{ status: "ended" }, 40],
      [{ status: "ended", endTime: { $type: "date", $lte: at(5) } }, 29],
    ];
    function countOnly(steps) {
      return { countDocuments: async (filter, options) => {
        const [expectedFilter, count] = steps.shift();
        assert.deepEqual(filter, expectedFilter);
        assert.deepEqual(options, { readPreference: "primary", maxTimeMS: 5000 });
        return count;
      } };
    }
    const summary = await diagnoseReuse({ histories: countOnly(historySteps), pool: countOnly(poolSteps), asOf: now });
    assert.deepEqual(summary, {
      asOf: now.toISOString(),
      cutoff: at(5).toISOString(),
      history: { total: 50, inactive: 42, withRecycleDate: 39, oldEnough: 26, traded: 11, unclaimed: 8, eligible: 3 },
      pool: { ended: 40, endedOldEnough: 29 },
    });
    assert.equal(historySteps.length + poolSteps.length, 0);
  });
});

describe("execute wallet one-time backfill", () => {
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
});
