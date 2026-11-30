const { strict: assert } = require("node:assert");

process.env.RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
process.env.WSS_RPC_URL = process.env.WSS_RPC_URL || "ws://127.0.0.1:8900";
process.env.JITO_RPC = process.env.JITO_RPC || "http://127.0.0.1:8899";

const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");
const ExecuteSwap = require("../../../app/service/executeSwap");
const ExecuteSwapController = require("../../../app/controller/executeSwap");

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

describe("executeSwap same-line wallet reuse", () => {
  it("reassigns a recycled address in place and preserves its old batch history", async () => {
    const keypair = Keypair.generate();
    const boss = Keypair.generate();
    const recycledAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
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
    };
    const updates = [];
    let funded;
    let historyQuery;
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWallet: {
          updateOne: async (filter, update) => {
            updates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
        ExecuteWalletHistory: {
          find: (filter) => {
            historyQuery = filter;
            return {
              sort: () => ({
                read: () => ({ lean: async () => [history] }),
              }),
            };
          },
          updateOne: async (filter, update) => {
            updates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
        ExecuteWalletAddress: {},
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
      { line: 1, eid: 20, active: true },
      boss,
      [0.5],
      async () => {},
    );

    assert.equal(historyQuery.recycledAt.$type, "date");
    assert.equal(historyQuery.hasTransaction, true);
    assert.deepEqual(historyQuery.$or, [
      { reuseCount: { $lt: 1 } },
      { reuseCount: { $exists: false } },
    ]);
    assert.equal(historyQuery.recycledAt.$lte instanceof Date, true);
    assert.equal(historyQuery.recycledAt.$lte <= new Date(Date.now() - 5 * 24 * 60 * 60 * 1000), true);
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

  it("restores a claim when the canonical wallet row cannot be reassigned", async () => {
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
      recycledAt: new Date("2026-11-28T12:00:00.000Z"),
    };
    const historyUpdates = [];
    const walletUpdates = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWallet: {
          updateOne: async (filter, update) => {
            walletUpdates.push({ filter, update });
            return { matchedCount: walletUpdates.length === 1 ? 0 : 1 };
          },
        },
        ExecuteWalletHistory: {
          find: () => ({
            sort: () => ({
              read: () => ({ lean: async () => [history] }),
            }),
          }),
          updateOne: async (filter, update) => {
            historyUpdates.push({ filter, update });
            return { matchedCount: 1 };
          },
        },
        ExecuteWalletAddress: {},
      },
    };
    service.isExecuteWalletEmpty = async () => true;
    service.fundExecuteWallets = async () => {
      throw new Error("funding should not start after reassignment fails");
    };

    await assert.rejects(
      () => service.generateWalletsFromLineHistory(
        { line: 1, eid: 20, active: true },
        Keypair.generate(),
        [0.5],
        async () => {},
      ),
      /Canonical wallet row changed/,
    );

    assert.equal(walletUpdates.length, 2);
    assert.equal(walletUpdates[1].update.$set.eid, history.eid);
    assert.equal(walletUpdates[1].update.$set.isActive, false);
    assert.deepEqual(walletUpdates[1].update.$unset, {
      reusedFromEid: 1,
      reusedFromWid: 1,
      lastTradeAt: 1,
      lastTradeSignature: 1,
    });
    assert.equal(historyUpdates.length, 2);
    assert.deepEqual(historyUpdates[1].update.$unset, {
      reusedByEid: 1,
      reusedByWid: 1,
    });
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
                read: () => ({ lean: async () => [] }),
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
    assert.equal(historyQuery.recycledAt.$lt, cutoff);
  });

  it("accepts a custom recycling-age cutoff", async () => {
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
      recycledAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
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
                read: () => ({ lean: async () => [] }),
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
    assert.equal(historyQuery.recycledAt.$lte <= new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), true);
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
                read: () => ({ lean: async () => [] }),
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
    assert.equal(historyQuery.recycledAt.$lte, undefined);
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
      recycledAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    };
    let claimFilter;
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWallet: { updateOne: async () => { throw new Error("canonical row must not change"); } },
        ExecuteWalletHistory: {
          find: () => ({
            sort: () => ({ read: () => ({ lean: async () => [history] }) }),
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

  it("rejects when the requested batch needs more recycled wallets than available", async () => {
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteWalletHistory: {
          find: () => ({
            sort: () => ({
              read: () => ({ lean: async () => [] }),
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
  });
});
