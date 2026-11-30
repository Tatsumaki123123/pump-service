const { strict: assert } = require("node:assert");

process.env.RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
process.env.WSS_RPC_URL = process.env.WSS_RPC_URL || "ws://127.0.0.1:8900";
process.env.JITO_RPC = process.env.JITO_RPC || "http://127.0.0.1:8899";

const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");
const ExecuteSwap = require("../../../app/service/executeSwap");
const ExecuteSwapController = require("../../../app/controller/executeSwap");
const { connection } = require("../../../app/constants");

describe("executeSwap wallet recycle trade evidence", () => {
  it("saves verified evidence in both records and still recycles if the evidence is unavailable", async () => {
    const originals = { getTokenAccountsByOwner: connection.getTokenAccountsByOwner, getBalance: connection.getBalance, getLatestBlockhash: connection.getLatestBlockhash };
    connection.getTokenAccountsByOwner = async () => ({ value: [] });
    connection.getBalance = async () => 0;
    connection.getLatestBlockhash = async () => ({ blockhash: "not-used", lastValidBlockHeight: 0 });
    try {
      const keypair = Keypair.generate();
      const wallet = { address: keypair.publicKey.toBase58(), keypair };
      const createTime = new Date(Date.now() - 10 * 86400000);
      const evidence = { lastTradeAt: new Date(Date.now() - 7 * 86400000), lastTradeSignature: "verified" };
      for (const trade of [evidence, null]) {
        let historyUpdate;
        let walletUpdate;
        const service = Object.create(ExecuteSwap.prototype);
        service.ctx = { model: {
          ExecuteWallet: {
            findOne: () => ({ read: () => ({ lean: async () => ({ _id: "wallet", wid: 1, createTime, walletAddressId: "pool" }) }) }),
            updateOne: async (filter, update) => { walletUpdate = update; return { matchedCount: 1 }; },
          },
          ExecuteWalletAddress: { findOneAndUpdate: () => ({ lean: async () => ({ _id: "pool" }) }) },
          ExecuteWalletHistory: { findOneAndUpdate: (filter, update) => {
            historyUpdate = update;
            return { lean: async () => ({ _id: "history" }) };
          } },
        } };
        service.getWallets = async () => [wallet];
        service.getExecuteData = async () => ({ eid: 10, bossAddress: Keypair.generate().publicKey.toBase58() });
        service.isExecuteWalletEmpty = async () => true;
        service.getRecycleTradeEvidence = async (selectedWallet, start, end) => {
          assert.equal(selectedWallet, wallet);
          assert.equal(start, createTime);
          assert.ok(end >= evidence.lastTradeAt);
          return trade;
        };
        assert.equal(await service.recycleSolUnderLock(1, false, async () => {}), true);
        assert.equal(walletUpdate.$set.isActive, false);
        assert.equal(historyUpdate.$set.active, false);
        assert.ok(historyUpdate.$set.recycledAt > evidence.lastTradeAt);
        for (const update of [walletUpdate, historyUpdate]) {
          if (trade) {
            assert.equal(update.$set.hasTransaction, true);
            assert.equal(update.$set.lastTradeAt, trade.lastTradeAt);
            assert.equal(update.$set.lastTradeSignature, trade.lastTradeSignature);
            assert.equal(update.$unset, undefined);
          } else {
            assert.equal(update.$set.lastTradeAt, undefined);
            assert.deepEqual(update.$unset, { lastTradeAt: 1, lastTradeSignature: 1 });
          }
        }
      }
    } finally {
      Object.assign(connection, originals);
    }
  });
});

describe("executeSwap wallet source selection", () => {
  function mockController(body) {
    const calls = [];
    const controller = Object.create(ExecuteSwapController.prototype);
    controller.ctx = {
      request: { body },
      throw(status, message) { throw Object.assign(new Error(message), { status }); },
      service: { executeSwap: { generateWallets: async (...args) => { calls.push(args); return true; } } },
    };
    return { controller, calls };
  }

  it("accepts the three wallet sources and defaults to new", async () => {
    for (const walletSource of [undefined, "new", "addressPool", "lineHistory"]) {
      const { controller, calls } = mockController(walletSource ? { line: 1, walletSource } : { line: 1 });
      await controller.generateWallets();
      assert.deepEqual(calls, [[1, walletSource ?? "new", {}]]);
      assert.deepEqual(controller.ctx.body, { code: 0, data: true });
    }
  });

  it("rejects obsolete fields and invalid sources instead of creating new wallets", async () => {
    const invalid = [
      [{ isOld: false }, /no longer supported/],
      [{ reuseLineWallets: true }, /no longer supported/],
      [{ walletSource: "lineHistory", reuseLineWallets: null }, /no longer supported/],
      [{ walletSource: "unknown" }, /walletSource must be/],
      [{ walletSource: true }, /walletSource must be/],
      [{ walletSource: null }, /walletSource must be/],
    ];
    for (const [body, message] of invalid) {
      const { controller, calls } = mockController({ ...body, line: 1 });
      await assert.rejects(() => controller.generateWallets(), { status: 400, message });
      assert.deepEqual(calls, []);
    }
  });

  it("only accepts one valid reuse cutoff in lineHistory mode", async () => {
    const value = "2026-11-24T00:00:00+08:00";
    const { controller, calls } = mockController({ line: 1, walletSource: "lineHistory", reuseBeforeTime: value });
    await controller.generateWallets();
    assert.deepEqual(calls, [[1, "lineHistory", { reuseBeforeTime: new Date(value) }]]);

    for (const [body, message] of [
      [{ reuseBeforeEid: 10 }, /require walletSource=lineHistory/],
      [{ walletSource: "addressPool", reuseBeforeDays: 5 }, /require walletSource=lineHistory/],
      [{ walletSource: "lineHistory", reuseBeforeDays: 5, reuseBeforeEid: 10 }, /Only one/],
      [{ walletSource: "lineHistory", reuseBeforeTime: "2026-11-24T00:00:00" }, /ISO-8601/],
    ]) {
      const invalid = mockController({ ...body, line: 1 });
      await assert.rejects(() => invalid.controller.generateWallets(), { status: 400, message });
      assert.deepEqual(invalid.calls, []);
    }
  });

  function mockService(walletsExist = false) {
    const boss = Keypair.generate();
    const executeData = { line: 1, eid: 20, privateKey: bs58.encode(boss.secretKey), walletsExist };
    const service = Object.create(ExecuteSwap.prototype);
    const assertLock = async () => {};
    service.ctx = { model: { ExecuteWallet: { exists: () => ({ read: async () => null }) } } };
    service.withBossFundsLock = async (line, fn) => {
      assert.equal(line, executeData.line);
      return fn(assertLock);
    };
    service.getExecuteData = async () => executeData;
    service.getWalletConfig = async () => [{ transferAmount: 0.5 }];
    const expected = [executeData, boss, [0.5], assertLock];
    const check = (actual, args = expected) => {
      assert.equal(actual.length, args.length);
      for (let i = 0; i < args.length; i++) {
        if (args[i] === boss) assert.ok(actual[i].publicKey.equals(boss.publicKey));
        else assert.deepEqual(actual[i], args[i]);
      }
    };
    service.generateNewExecuteWallets = async (...args) => { check(args); return "new"; };
    service.generateWalletsFromAddressPool = async (...args) => { check(args, [1, ...expected]); return "addressPool"; };
    service.generateWalletsFromLineHistory = async (...args) => { check(args, [...expected, { reuseBeforeEid: 10 }]); return "lineHistory"; };
    service.refillExecuteWallets = async (...args) => { check(args); return "refill"; };
    return service;
  }

  it("dispatches each source under the line lock without changing inputs", async () => {
    const service = mockService();
    assert.equal(await service.generateWallets(1), "new");
    assert.equal(await service.generateWallets(1, "new"), "new");
    assert.equal(await service.generateWallets(1, "addressPool"), "addressPool");
    const options = Object.freeze({ reuseBeforeEid: 10 });
    assert.equal(await service.generateWallets(1, "lineHistory", options), "lineHistory");
  });

  it("keeps the refill branch independent of the wallet source", async () => {
    const service = mockService(true);
    for (const source of ["new", "addressPool", "lineHistory"]) {
      assert.equal(await service.generateWallets(1, source), "refill");
    }
  });

  it("rejects invalid direct calls before taking the line lock", async () => {
    const service = Object.create(ExecuteSwap.prototype);
    service.withBossFundsLock = async () => assert.fail("the lock must not be taken");
    await assert.rejects(() => service.generateWallets(1, false, true), /walletSource must be/);
    await assert.rejects(() => service.generateWallets(1, "new", { reuseBeforeDays: 5 }), /require walletSource=lineHistory/);
    await assert.rejects(() => service.generateWallets(1, "lineHistory", { reuseBeforeDays: 5, reuseBeforeEid: 10 }), /Only one/);
  });
});

describe("executeSwap historical wallet reuse", () => {
  const oldTrade = {
    lastTradeAt: new Date(Date.now() - 7 * 86400000),
    lastTradeSignature: "verified-signature",
  };

  function historyCursor(rows, { onRead = () => {}, onClose = () => {} } = {}) {
    return () => ({
      cursor: ({ batchSize }) => {
        assert.equal(batchSize, 50);
        let index = 0;
        return {
          next: async () => { onRead(); return rows[index++] ?? null; },
          close: async () => onClose(),
        };
      },
    });
  }
  it("moves a wallet recycled today to another line if its last successful swap was old enough", async () => {
    const keypair = Keypair.generate();
    const boss = Keypair.generate();
    const recycledAt = new Date();
    const createTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const history = {
      _id: "history-id",
      sourceExecuteWalletId: "canonical-wallet-id",
      address: keypair.publicKey.toBase58(),
      privateKey: bs58.encode(keypair.secretKey),
      eid: 10,
      line: 1,
      wid: 3,
      active: false,
      hasTransaction: true,
      reuseCount: 0,
      createTime,
      recycledAt,
      ...oldTrade,
      walletAddressId: "pool-id",
    };
    const updates = [];
    const poolLookups = [];
    const poolUpdates = [];
    const walletLookups = [];
    let reads = 0;
    let closed = false;
    let funded;
    let historyQuery;
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWallet: {
          exists: (filter) => ({ read: async () => { walletLookups.push(filter); return true; } }),
          updateOne: async (filter, update) => {
            updates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
        ExecuteWalletHistory: {
          find: (filter) => {
            historyQuery = filter;
            return {
              sort: (sort) => {
                assert.deepEqual(sort, { eid: 1, recycledAt: 1, wid: 1, _id: 1 });
                return {
                  read: () => ({ lean: historyCursor([history], {
                    onRead: () => reads++,
                    onClose: () => { closed = true; },
                  }) }),
                };
              },
            };
          },
          updateOne: async (filter, update) => {
            updates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
        ExecuteWalletAddress: {
          exists: (filter) => ({ read: async () => { poolLookups.push(filter); return true; } }),
          updateOne: async (filter, update) => {
            poolUpdates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
        ExecuteData: {
          updateOne: async (filter, update) => {
            updates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
      },
    };
    service.isExecuteWalletEmpty = async () => true;
    service.fundExecuteWallets = async (...args) => {
      funded = args;
      return true;
    };

    const result = await service.generateWalletsFromLineHistory(
      { line: 2, eid: 20, active: true },
      boss,
      [0.5],
      async () => {},
    );

    assert.equal(Object.hasOwn(historyQuery, "line"), false);
    assert.equal(historyQuery.recycledAt.$type, "date");
    assert.equal(historyQuery.hasTransaction, true);
    assert.equal(reads, 1);
    assert.equal(closed, true);
    assert.equal(walletLookups[0].isActive, false);
    assert.deepEqual(walletLookups[0].$or, historyQuery.$or);
    assert.deepEqual(poolLookups, [{ _id: "pool-id", address: history.address, status: "ended", useLine: 1, useEid: 10 }]);
    assert.equal(poolUpdates.length, 1);
    assert.deepEqual(poolUpdates[0].filter, poolLookups[0]);
    assert.equal(poolUpdates[0].update.$set.useLine, 2);
    assert.equal(poolUpdates[0].update.$set.useEid, 20);
    assert.deepEqual(historyQuery.$or, [
      { reuseCount: { $lt: 1 } },
      { reuseCount: { $exists: false } },
    ]);
    assert.deepEqual(historyQuery.recycledAt, { $type: "date" });
    assert.deepEqual(historyQuery.lastTradeSignature, { $type: "string", $gt: "" });
    assert.deepEqual(historyQuery.$expr, { $lte: ["$lastTradeAt", "$recycledAt"] });
    assert.ok(historyQuery.lastTradeAt.$lte >= history.lastTradeAt);
    assert.ok(historyQuery.lastTradeAt.$lte <= new Date(Date.now() - 5 * 86400000));
    assert.ok(history.recycledAt > historyQuery.lastTradeAt.$lte);
    const historyClaim = updates.find(({ filter }) => filter._id === history._id);
    assert.equal(historyClaim.filter.lastTradeAt, history.lastTradeAt);
    assert.equal(historyClaim.filter.lastTradeSignature, history.lastTradeSignature);
    assert.equal(result, true);
    assert.equal(funded[0].eid, 20);
    assert.deepEqual(funded[2], [{ address: history.address, wid: 1 }]);
    assert.deepEqual(funded[3], [0.5]);
    const canonicalUpdate = updates.find(({ filter }) => filter._id === history.sourceExecuteWalletId);
    assert.ok(canonicalUpdate);
    assert.equal(canonicalUpdate.update.$set.eid, 20);
    assert.equal(canonicalUpdate.update.$set.wid, 1);
    assert.equal(canonicalUpdate.update.$set.isActive, true);
    assert.equal(canonicalUpdate.update.$set.createTime > createTime, true);
    assert.equal(canonicalUpdate.update.$set.reusedFromEid, history.eid);
    assert.equal(canonicalUpdate.update.$set.reusedFromWid, history.wid);
    assert.equal(canonicalUpdate.update.$set.reuseCount, 1);
    assert.equal(
      updates.some(({ filter, update }) => filter._id === history._id && update.$set?.reusedByEid === 20),
      true,
    );
    assert.equal(updates.some(({ filter }) => filter.eid === 20 && filter.active === true), true);
  });

  it("restores the original line and releases the claim if cross-line reassignment fails", async () => {
    const keypair = Keypair.generate();
    const history = {
      _id: "history-id",
      sourceExecuteWalletId: "canonical-wallet-id",
      address: keypair.publicKey.toBase58(),
      privateKey: bs58.encode(keypair.secretKey),
      eid: 10,
      line: 1,
      wid: 3,
      active: false,
      createTime: new Date("2026-11-20T12:00:00.000Z"),
      recycledAt: new Date(Date.now() - 6 * 86400000),
      ...oldTrade,
      walletAddressId: "pool-id",
    };
    const historyUpdates = [];
    const walletUpdates = [];
    const poolUpdates = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWallet: {
          exists: () => ({ read: async () => true }),
          updateOne: async (filter, update) => {
            walletUpdates.push({ filter, update });
            return { matchedCount: 0 };
          },
        },
        ExecuteWalletHistory: {
          find: () => ({
            sort: () => ({
              read: () => ({ lean: historyCursor([history]) }),
            }),
          }),
          updateOne: async (filter, update) => {
            historyUpdates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
        ExecuteWalletAddress: {
          exists: () => ({ read: async () => true }),
          updateOne: async (filter, update) => {
            poolUpdates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
      },
    };
    service.isExecuteWalletEmpty = async () => true;
    service.fundExecuteWallets = async () => {
      assert.fail("funding should not start after reassignment fails");
    };

    await assert.rejects(
      () => service.generateWalletsFromLineHistory(
        { line: 2, eid: 20, active: true },
        Keypair.generate(),
        [0.5],
        async () => {},
      ),
      /^Error: Canonical wallet row changed/,
    );

    assert.equal(poolUpdates.length, 2);
    assert.equal(poolUpdates[0].filter.useLine, 1);
    assert.equal(poolUpdates[0].update.$set.useLine, 2);
    assert.deepEqual(poolUpdates[1].filter, { _id: "pool-id", address: history.address, status: "in_use", useLine: 2, useEid: 20 });
    assert.deepEqual(poolUpdates[1].update.$set, { status: "ended", useLine: 1, useEid: 10, endTime: history.recycledAt });
    assert.equal(walletUpdates.length, 2);
    assert.equal(walletUpdates[1].filter.eid, 20);
    assert.equal(walletUpdates[1].update.$set.eid, history.eid);
    assert.equal(walletUpdates[1].update.$set.isActive, false);
    assert.equal(walletUpdates[1].update.$set.lastTradeAt, oldTrade.lastTradeAt);
    assert.equal(walletUpdates[1].update.$set.lastTradeSignature, oldTrade.lastTradeSignature);
    assert.deepEqual(walletUpdates[1].update.$unset, {
      reusedFromEid: 1,
      reusedFromWid: 1,
    });
    assert.equal(historyUpdates.length, 2);
    assert.deepEqual(historyUpdates[1].update.$unset, {
      reusedByEid: 1,
      reusedByWid: 1,
    });
  });

  it("allows only one target line to claim and fund the same history record", async () => {
    const wallet = Keypair.generate();
    const history = {
      _id: "shared-history",
      sourceExecuteWalletId: "shared-wallet",
      address: wallet.publicKey.toBase58(),
      privateKey: bs58.encode(wallet.secretKey),
      line: 3,
      eid: 10,
      wid: 1,
      recycledAt: new Date(Date.now() - 6 * 86400000),
      ...oldTrade,
    };
    let claim;
    let arrivals = 0;
    let letClaimsProceed;
    const bothReady = new Promise((resolve) => { letClaimsProceed = resolve; });
    const assigned = [];
    const funded = [];
    const model = {
      ExecuteWalletHistory: {
        find: () => ({ sort: () => ({ read: () => ({ lean: historyCursor([history]) }) }) }),
        async updateOne(filter, update) {
          assert.equal(filter._id, history._id);
          assert.deepEqual(filter.reusedByEid, { $exists: false });
          if (++arrivals === 2) letClaimsProceed();
          await bothReady;
          if (claim) return { matchedCount: 0 };
          claim = update.$set.reusedByEid;
          return { matchedCount: 1 };
        },
      },
      ExecuteWallet: {
        exists: () => ({ read: async () => true }),
        async updateOne(filter, update) {
          assert.equal(filter.eid, history.eid);
          assert.equal(filter.isActive, false);
          assigned.push(update.$set.eid);
          return { matchedCount: 1 };
        },
      },
      ExecuteData: { updateOne: async () => ({ matchedCount: 1 }) },
    };
    const apply = (line, eid) => {
      const service = Object.create(ExecuteSwap.prototype);
      service.ctx = { model };
      service.isExecuteWalletEmpty = async () => true;
      service.fundExecuteWallets = async (batch) => funded.push(batch.eid);
      return service.generateWalletsFromLineHistory({ line, eid }, Keypair.generate(), [0.5], async () => {});
    };
    const results = await Promise.allSettled([apply(1, 20), apply(2, 21)]);
    assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
    assert.match(results.find(({ status }) => status === "rejected").reason.message, /^Historical wallet claim changed/);
    assert.deepEqual(assigned, [claim]);
    assert.deepEqual(funded, [claim]);
  });

  it("accepts an explicit ISO time cutoff", async () => {
    let historyQuery;
    const service = Object.create(ExecuteSwap.prototype);
    const cutoff = new Date("2026-11-01T00:00:00.000Z");
    service.ctx = {
      model: {
        ExecuteWalletHistory: {
          find: (filter) => {
            historyQuery = filter;
            return {
              sort: () => ({
                read: () => ({ lean: historyCursor([]) }),
              }),
            };
          },
        },
      },
    };

    await assert.rejects(
      () => service.generateWalletsFromLineHistory(
        { line: 1, eid: 20 },
        Keypair.generate(),
        [0.5],
        async () => {},
        { reuseBeforeTime: cutoff },
      ),
      /Not enough recycled wallets/,
    );
    assert.equal(historyQuery.lastTradeAt.$lt, cutoff);
    assert.deepEqual(historyQuery.recycledAt, { $type: "date" });
  });

  it("accepts a custom last-swap age cutoff", async () => {
    const keypair = Keypair.generate();
    const history = {
      _id: "old-history",
      sourceExecuteWalletId: "old-wallet",
      address: keypair.publicKey.toBase58(),
      privateKey: bs58.encode(keypair.secretKey),
      eid: 8,
      line: 1,
      wid: 1,
      active: false,
      createTime: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
      recycledAt: new Date(Date.now() - 6 * 86400000),
      ...oldTrade,
    };
    let historyQuery;
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWalletHistory: {
          find: (filter) => {
            historyQuery = filter;
            return {
              sort: () => ({
                read: () => ({ lean: historyCursor([]) }),
              }),
            };
          },
        },
      },
    };

    await assert.rejects(
      () => service.generateWalletsFromLineHistory(
        { line: 1, eid: 20 },
        Keypair.generate(),
        [0.5],
        async () => {},
        { reuseBeforeDays: 2 },
      ),
      /Not enough recycled wallets/,
    );
    assert.equal(historyQuery.recycledAt.$type, "date");
    assert.deepEqual(historyQuery.recycledAt, { $type: "date" });
    assert.ok(historyQuery.lastTradeAt.$lte <= new Date(Date.now() - 2 * 86400000));
  });

  it("supports an exclusive EID cutoff for selecting older batches", async () => {
    let historyQuery;
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWalletHistory: {
          find: (filter) => {
            historyQuery = filter;
            return {
              sort: () => ({
                read: () => ({ lean: historyCursor([]) }),
              }),
            };
          },
        },
      },
    };

    await assert.rejects(
      () => service.generateWalletsFromLineHistory(
        { line: 1, eid: 20 },
        Keypair.generate(),
        [0.5],
        async () => {},
        { reuseBeforeEid: 17 },
      ),
      /Not enough recycled wallets/,
    );
    assert.deepEqual(historyQuery.eid, { $lt: 17 });
    assert.deepEqual(historyQuery.recycledAt, { $type: "date" });
    assert.deepEqual(historyQuery.lastTradeAt, { $type: "date" });
  });

  it("conditionally rejects a wallet already reused once", async () => {
    const keypair = Keypair.generate();
    const history = {
      _id: "already-reused-history",
      sourceExecuteWalletId: "canonical-wallet-id",
      address: keypair.publicKey.toBase58(),
      privateKey: bs58.encode(keypair.secretKey),
      eid: 10,
      line: 1,
      wid: 1,
      active: false,
      hasTransaction: true,
      reuseCount: 1,
      createTime: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
      recycledAt: new Date(Date.now() - 6 * 86400000),
      ...oldTrade,
    };
    let claimFilter;
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWallet: {
          exists: () => ({ read: async () => true }),
          updateOne: async () => assert.fail("canonical row must not change"),
        },
        ExecuteWalletHistory: {
          find: () => ({
            sort: () => ({ read: () => ({ lean: historyCursor([history]) }) }),
          }),
          updateOne: async (filter) => {
            claimFilter = filter;
            return { matchedCount: 0 };
          },
        },
        ExecuteWalletAddress: {},
      },
    };
    service.isExecuteWalletEmpty = async () => true;

    await assert.rejects(
      () => service.generateWalletsFromLineHistory(
        { line: 1, eid: 20 },
        Keypair.generate(),
        [0.5],
        async () => {},
      ),
      /Historical wallet claim changed/,
    );
    assert.deepEqual(claimFilter.$or, [
      { reuseCount: { $lt: 1 } },
      { reuseCount: { $exists: false } },
    ]);
    assert.equal(claimFilter.hasTransaction, true);
  });

  it("marks wallet records and prior inactive histories as transacted", async () => {
    const updates = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWallet: {
          updateMany: async (...args) => updates.push({ model: "wallet", args }),
        },
        ExecuteWalletHistory: {
          updateMany: async (...args) => updates.push({ model: "history", args }),
        },
      },
    };

    await service.markWalletsAsTransacted(["wallet-a", "wallet-a", "wallet-b"]);

    assert.equal(updates.length, 2);
    assert.deepEqual(updates[0].args[0], { address: { $in: ["wallet-a", "wallet-b"] } });
    assert.deepEqual(updates[0].args[1], { $set: { hasTransaction: true } });
    assert.deepEqual(updates[1].args[0], {
      address: { $in: ["wallet-a", "wallet-b"] },
      active: false,
    });
    assert.deepEqual(updates[1].args[1], { $set: { hasTransaction: true } });
  });

  it("marks a single-wallet buy only after the AMM call succeeds", async () => {
    const keypair = Keypair.generate();
    const walletAddress = keypair.publicKey.toBase58();
    const markedAddresses = [];
    const calls = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteToken: {
          findOne: async () => ({ token: "token-mint", line: 1, amm: "pump" }),
        },
        ExecuteLine: {
          findOne: () => ({
            select: () => ({ lean: async () => ({ batchPlatform: "jito" }) }),
          }),
        },
      },
      service: {
        pumpfun: { batchBuyToken: async (...args) => calls.push(args) },
      },
    };
    service.getWalletsWithConfig = async () => [{ address: walletAddress, publicKey: keypair.publicKey, keypair }];
    service.markWalletsAsTransacted = async (addresses) => markedAddresses.push(addresses);

    assert.equal(await service.buyTokenByWallet("tid", walletAddress), true);
    assert.equal(calls.length, 1);
    assert.deepEqual(markedAddresses, [[walletAddress]]);
  });

  it("does not mark a single-wallet buy when the AMM call fails", async () => {
    const keypair = Keypair.generate();
    const walletAddress = keypair.publicKey.toBase58();
    let marked = false;
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteToken: {
          findOne: async () => ({ token: "token-mint", line: 1, amm: "pump" }),
        },
        ExecuteLine: {
          findOne: () => ({
            select: () => ({ lean: async () => ({}) }),
          }),
        },
      },
      service: {
        pumpfun: { batchBuyToken: async () => { throw new Error("send failed"); } },
      },
    };
    service.getWalletsWithConfig = async () => [{ address: walletAddress, publicKey: keypair.publicKey, keypair }];
    service.markWalletsAsTransacted = async () => { marked = true; };

    await assert.rejects(() => service.buyTokenByWallet("tid", walletAddress), /send failed/);
    assert.equal(marked, false);
  });

  it("distinguishes an empty history query from later checks without exposing wallet data", async () => {
    const service = Object.create(ExecuteSwap.prototype);
    const warnings = [];
    service.ctx = {
      logger: { warn: (line) => warnings.push(line) },
      model: {
        ExecuteWalletHistory: {
          find: () => ({
            sort: () => ({
              read: () => ({ lean: historyCursor([]) }),
            }),
          }),
        },
      },
    };

    await assert.rejects(
      () => service.generateWalletsFromLineHistory(
        { line: 1, eid: 20 },
        Keypair.generate(),
        [0.5],
        async () => {},
      ),
      /Not enough recycled wallets for line 1 .*need 1, found 0/,
    );
    assert.equal(warnings.length, 1);
    const { cutoff, ...counts } = JSON.parse(warnings[0].slice("[wallet-reuse] ".length));
    assert.equal(new Date(cutoff).toISOString(), cutoff);
    assert.deepEqual(counts, {
      targetLine: 1, targetEid: "20", need: 1, found: 0, historyMatched: 0,
      invalidTradeEvidence: 0, missingWalletReferenceOrKey: 0, bossAddress: 0, duplicateAddress: 0, canonicalMismatch: 0, poolMismatch: 0, nonEmpty: 0,
    });
  });

  it("rejects missing, recent, or post-recycle swaps without checking balances or claiming", async () => {
    const address = Keypair.generate().publicKey.toBase58();
    const now = new Date();
    const base = { address, sourceExecuteWalletId: "wallet", privateKey: "not-used", recycledAt: now, ...oldTrade };
    const rows = [
      { ...base, lastTradeAt: undefined },
      { ...base, lastTradeSignature: undefined },
      { ...base, lastTradeAt: new Date(now.getTime() - 86400000) },
      { ...base, recycledAt: new Date(now.getTime() - 8 * 86400000) },
    ];
    const warnings = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      logger: { warn: (line) => warnings.push(line) },
      model: {
        ExecuteWalletHistory: { find: () => ({ sort: () => ({ read: () => ({ lean: historyCursor(rows) }) }) }) },
        ExecuteWallet: { exists: () => assert.fail("invalid transaction evidence must not reach wallet lookup") },
      },
    };
    await assert.rejects(
      () => service.generateWalletsFromLineHistory({ line: 1, eid: 20 }, Keypair.generate(), [0.5], async () => {}),
      /last successful swap at least 5 days ago.*need 1, found 0/,
    );
    assert.equal(JSON.parse(warnings[0].slice("[wallet-reuse] ".length)).invalidTradeEvidence, 4);
  });

  it("reports why preselected histories fail subsequent reuse checks without claiming or funding", async () => {
    const boss = Keypair.generate();
    function row(id, keypair = Keypair.generate()) {
      return { _id: id, sourceExecuteWalletId: id, address: keypair.publicKey.toBase58(), privateKey: bs58.encode(keypair.secretKey), eid: 10, wid: id, line: 1, recycledAt: new Date(), ...oldTrade };
    }
    const selected = row(6);
    const rows = [
      { ...row(1), privateKey: undefined }, row(2, boss), row(3),
      { ...row(4), walletAddressId: 4 }, row(5), selected, { ...selected, _id: 7 },
    ];
    const warnings = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      logger: { warn: (line) => warnings.push(line) },
      model: {
        ExecuteWalletHistory: { find: () => ({ sort: () => ({ read: () => ({ lean: historyCursor(rows) }) }) }) },
        ExecuteWallet: { exists: ({ _id }) => ({ read: async () => _id !== 3 }) },
        ExecuteWalletAddress: { exists: () => ({ read: async () => false }) },
      },
    };
    service.isExecuteWalletEmpty = async (key) => key.toBase58() !== rows[4].address;
    service.fundExecuteWallets = async () => assert.fail("selection failure must not fund wallets");
    await assert.rejects(
      () => service.generateWalletsFromLineHistory({ line: 10001, eid: 20n }, boss, [0.5, 0.5], async () => {}, { reuseBeforeEid: 15 }),
      /need 2, found 1/,
    );
    assert.deepEqual(JSON.parse(warnings[0].slice("[wallet-reuse] ".length)), {
      targetLine: 10001, targetEid: "20", beforeEid: 15, need: 2, found: 1, historyMatched: 7,
      invalidTradeEvidence: 0, missingWalletReferenceOrKey: 1, bossAddress: 1, duplicateAddress: 1, canonicalMismatch: 1, poolMismatch: 1, nonEmpty: 1,
    });
    for (const { address, privateKey } of rows) {
      assert.equal(warnings[0].includes(address), false);
      if (privateKey) assert.equal(warnings[0].includes(privateKey), false);
    }
  });
});
