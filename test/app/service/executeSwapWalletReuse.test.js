const { strict: assert } = require("node:assert");

process.env.RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
process.env.WSS_RPC_URL = process.env.WSS_RPC_URL || "ws://127.0.0.1:8900";
process.env.JITO_RPC = process.env.JITO_RPC || "http://127.0.0.1:8899";

const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");
const { ACCOUNT_SIZE, AccountLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = require("@solana/spl-token");
const ExecuteSwap = require("../../../app/service/executeSwap");
const ExecuteSwapController = require("../../../app/controller/executeSwap");
const AxiomWallet = require("../../../app/service/axiomWallet");
const { connection } = require("../../../app/constants");
const { PASSWORD_ENV, generateWalletPassword, openWalletKeypair } = require("../../../app/utils/executeWalletCrypto");

const day = 86400000;
const daysAgo = (days) => new Date(Date.now() - days * day);
const read = (callback) => ({ read: (preference) => {
  assert.equal(preference, "primary");
  return { lean: async () => callback() };
} });

function mockUpdate(row, filter, update) {
  const compare = (actual, expected) => actual instanceof Date && expected instanceof Date
    ? +actual === +expected : actual === expected;
  const matches = row && Object.entries(filter).every(([key, value]) => {
    if (value && typeof value === "object" && !(value instanceof Date)) {
      return (!Object.hasOwn(value, "$exists") || Object.hasOwn(row, key) === value.$exists) &&
        (!Object.hasOwn(value, "$eq") || compare(row[key], value.$eq));
    }
    return compare(row[key], value);
  });
  if (!matches) return { matchedCount: 0 };
  Object.assign(row, update.$set);
  for (const field of Object.keys(update.$unset || {})) delete row[field];
  return { matchedCount: 1 };
}

function walletRow(id, fields = {}, keypair = Keypair.generate()) {
  return {
    _id: id, address: keypair.publicKey.toBase58(), privateKey: bs58.encode(keypair.secretKey),
    eid: 10, wid: 3, isActive: false, hasTransaction: true, reuseCount: 0,
    createTime: daysAgo(10), lastTradeAt: daysAgo(7), lastTradeSignature: "verified-signature",
    recycledAt: daysAgo(0), ...fields,
  };
}

function mockReuse(rows, options = {}) {
  const service = Object.create(ExecuteSwap.prototype);
  const warnings = [], writes = [], funded = [], queries = [], lookups = [];
  const pools = options.pools || [];
  const sourceBatch = { line: 1, active: false, bossStatus: "retired" };
  let reads = 0, closes = 0;
  service.ctx = { logger: { warn: (message) => warnings.push(message) }, model: {
    ExecuteWallet: {
      find(filter) {
        queries.push(filter);
        const matched = rows.filter((row) => row.isActive === false && row.hasTransaction === true &&
          row.eid > filter.eid.$gt && String(row.eid) !== String(filter.eid.$ne) &&
          (filter.eid.$lt == null || row.eid < filter.eid.$lt) &&
          !Object.hasOwn(row, "reusedFromEid") && !Object.hasOwn(row, "reusedFromWid") &&
          (!Object.hasOwn(row, "reuseCount") || row.reuseCount === 0) &&
          row.lastTradeAt instanceof Date && row.lastTradeAt <= filter.lastTradeAt.$lte &&
          (!filter.lastTradeAt.$lt || row.lastTradeAt < filter.lastTradeAt.$lt) &&
          typeof row.lastTradeSignature === "string" && row.lastTradeSignature.length > 0)
          .sort((a, b) => Number(a.eid) - Number(b.eid) || a.lastTradeAt - b.lastTradeAt || String(a._id).localeCompare(String(b._id)))
          .map((row) => ({ ...row }));
        const query = {
          select(fields) { assert.equal(fields, "+privateKey"); return this; },
          sort(sort) { assert.deepEqual(sort, { eid: 1, lastTradeAt: 1, _id: 1 }); return this; },
          read(preference) { assert.equal(preference, "primary"); return this; },
          lean() { return this; },
          allowDiskUse(value) { assert.equal(value, true); return this; },
          cursor({ batchSize }) {
            assert.equal(batchSize, 50);
            let i = 0;
            return { next: async () => { reads++; return matched[i++] ?? null; }, close: async () => { closes++; } };
          },
        };
        return query;
      },
      async updateOne(filter, update) {
        writes.push({ model: "wallet", filter, update });
        if (options.beforeWalletWrite) await options.beforeWalletWrite(filter, update);
        return mockUpdate(rows.find((row) => row._id === filter._id), filter, update);
      },
      exists: (filter) => ({ read: async () => mockUpdate(rows.find((row) => row._id === filter._id), filter, {}).matchedCount }),
    },
    ExecuteData: {
      findOne: ({ eid }) => read(() => options.readBatch ? options.readBatch(eid) : sourceBatch),
    },
    ExecuteWalletAddress: {
      findOne: ({ address }) => read(() => {
        lookups.push(address);
        const row = pools.find((item) => item.address === address);
        return row ? { ...row } : null;
      }),
      async updateOne(filter, update) {
        writes.push({ model: "pool", filter, update });
        if (options.beforePoolWrite) await options.beforePoolWrite(filter, update);
        return mockUpdate(pools.find((row) => row._id === filter._id), filter, update);
      },
      exists: (filter) => ({ read: async () => mockUpdate(pools.find((row) => row._id === filter._id), filter, {}).matchedCount }),
    },
  } };
  service.isExecuteWalletEmpty = options.isEmpty || (async () => true);
  service.fundExecuteWallets = async (batch, boss, wallets, amounts) => {
    funded.push({ batch, wallets, amounts });
    if (options.fundError) throw options.fundError;
    return true;
  };
  const apply = (batch = { line: 2, eid: 20 }, boss = Keypair.generate(), amounts = [0.5], cutoffs = {}) =>
    service.generateWalletsFromLineHistory(batch, boss, amounts, async () => {}, cutoffs);
  return { service, apply, warnings, writes, funded, queries, lookups, get reads() { return reads; }, get closes() { return closes; } };
}

function poolRow(wallet, fields = {}) {
  return { _id: `pool-${wallet._id}`, address: wallet.address, status: "ended", useLine: 1, useEid: wallet.eid,
    useTime: daysAgo(10), endTime: daysAgo(1), ...fields };
}

describe("executeSwap wallet recycle trade evidence", () => {
  it("writes recovery to the main wallet only and clears stale evidence if the latest trade is unavailable", async () => {
    const originals = {
      getTokenAccountsByOwner: connection.getTokenAccountsByOwner,
      getBalanceAndContext: connection.getBalanceAndContext,
      getParsedTokenAccountsByOwner: connection.getParsedTokenAccountsByOwner,
      getLatestBlockhash: connection.getLatestBlockhash,
      sendTransaction: connection.sendTransaction,
    };
    connection.getTokenAccountsByOwner = async () => ({ value: [] });
    connection.getBalanceAndContext = async () => ({ context: { slot: 100 }, value: 0 });
    connection.getParsedTokenAccountsByOwner = async () => ({ context: { slot: 100 }, value: [] });
    connection.getLatestBlockhash = async () => ({ blockhash: "not-used", lastValidBlockHeight: 0 });
    connection.sendTransaction = async () => assert.fail("an already empty wallet must not send a transfer");
    const priorPassword = process.env[PASSWORD_ENV];
    process.env[PASSWORD_ENV] = generateWalletPassword();
    try {
      const keypair = Keypair.generate();
      const wallet = { address: keypair.publicKey.toBase58(), keypair };
      const createTime = daysAgo(10);
      const evidence = { lastTradeAt: daysAgo(7), lastTradeSignature: "verified" };
      for (const trade of [evidence, null]) {
        let walletUpdate, poolUpdate;
        const service = Object.create(ExecuteSwap.prototype);
        service.ctx = { model: {
          ExecuteWallet: {
            findOne: () => read(() => ({ _id: "wallet", createTime })),
            updateOne: async (filter, update) => {
              assert.deepEqual(filter, { _id: "wallet", eid: 10, isActive: true });
              assert.ok(poolUpdate);
              walletUpdate = update;
              return { matchedCount: 1 };
            },
          },
          ExecuteWalletAddress: { findOneAndUpdate: (filter, update) => {
            assert.equal(Object.hasOwn(update.$set, "privateKey"), false);
            assert.deepEqual(openWalletKeypair("pool", wallet.address, update.$setOnInsert.privateKey, { allowLegacy: false }).secretKey, keypair.secretKey);
            poolUpdate = update;
            return { lean: async () => ({ _id: "pool" }) };
          } },
        } };
        service.getWallets = async () => [wallet];
        service.getExecuteData = async () => ({ eid: 10, bossAddress: Keypair.generate().publicKey.toBase58() });
        service.getRecycleTradeEvidence = async (selected, start, end) => {
          assert.equal(selected, wallet);
          assert.equal(start, createTime);
          assert.ok(end >= evidence.lastTradeAt);
          return trade;
        };
        assert.equal(await service.recycleSolUnderLock(1, false, async () => {}), true);
        assert.equal(walletUpdate.$set.isActive, false);
        assert.equal(walletUpdate.$set.walletAddressId, "pool");
        assert.equal(walletUpdate.$set.recycledAt, poolUpdate.$set.endTime);
        if (trade) {
          assert.equal(walletUpdate.$set.hasTransaction, true);
          assert.equal(walletUpdate.$set.lastTradeAt, trade.lastTradeAt);
          assert.equal(walletUpdate.$set.lastTradeSignature, trade.lastTradeSignature);
          assert.equal(walletUpdate.$unset, undefined);
        } else {
          assert.equal(walletUpdate.$set.lastTradeAt, undefined);
          assert.deepEqual(walletUpdate.$unset, { lastTradeAt: 1, lastTradeSignature: 1 });
        }
      }
    } finally {
      Object.assign(connection, originals);
      if (priorPassword === undefined) delete process.env[PASSWORD_ENV];
      else process.env[PASSWORD_ENV] = priorPassword;
    }
  });
});

describe("executeSwap wallet recycle RPC slots", () => {
  const atSlot = (slot, value) => ({ context: { slot }, value });
  const parsedToken = (amount) => ({ account: { data: { parsed: { info: { tokenAmount: { amount } } } } } });

  async function runRecycle(options, check) {
    const keypair = Keypair.generate();
    const address = keypair.publicKey.toBase58();
    const boss = Keypair.generate().publicKey;
    const txSlot = 110;
    const initialBalance = options.initialBalance ?? 1000000;
    const writes = [];
    let balanceReads = 0, solSends = 0, closeSends = 0;
    const tokenReads = new Map();
    const service = Object.create(ExecuteSwap.prototype);
    service.getWallets = async () => [{ address, keypair }];
    service.getExecuteData = async () => ({ eid: 10, bossAddress: boss.toBase58() });
    service.getRecycleTradeEvidence = async () => null;
    service.ctx = { model: {
      ExecuteWallet: {
        findOne: () => read(() => ({ _id: "wallet", createTime: daysAgo(10) })),
        updateOne: async (_, update) => { writes.push(update.$set); return { matchedCount: 1 }; },
      },
      ExecuteWalletAddress: { findOneAndUpdate: (_, update) => {
        assert.equal(Object.hasOwn(update.$set, "privateKey"), false);
        writes.push({ ...update.$set, privateKey: update.$setOnInsert.privateKey });
        return { lean: async () => ({ _id: "pool" }) };
      } },
    } };
    const tokenAccount = Keypair.generate().publicKey;
    const tokenData = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode({
      mint: Keypair.generate().publicKey, owner: keypair.publicKey, amount: 0n,
      delegateOption: 0, delegate: boss, state: 1, isNativeOption: 0, isNative: 0n,
      delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: boss,
    }, tokenData);
    const mocked = {
      getTokenAccountsByOwner: async (_, { programId }) => atSlot(100,
        options.closeSlot && programId.equals(TOKEN_PROGRAM_ID) ? [{
          pubkey: tokenAccount, account: { owner: TOKEN_PROGRAM_ID },
        }] : []),
      getAccountInfo: async (pubkey) => {
        assert.ok(pubkey.equals(tokenAccount));
        return { owner: TOKEN_PROGRAM_ID, data: tokenData };
      },
      confirmTransaction: async () => {
        if (options.closeError) throw options.closeError;
        return atSlot(options.closeSlot, { err: null });
      },
      getLatestBlockhash: async () => ({ blockhash: boss.toBase58(), lastValidBlockHeight: 200 }),
      getBalanceAndContext: async (pubkey, config) => {
        assert.ok(pubkey.equals(keypair.publicKey));
        if (++balanceReads === 1) {
          assert.deepEqual(config, { commitment: "confirmed", ...(options.closeSlot ? { minContextSlot: options.closeSlot } : {}) });
          return atSlot(options.closeSlot ?? 100, initialBalance);
        }
        const floor = initialBalance > 5000 ? txSlot : options.closeSlot ?? 100;
        assert.deepEqual(config, { commitment: "confirmed", minContextSlot: floor });
        return options.balance ? options.balance(balanceReads - 1, floor) : atSlot(floor, 0);
      },
      getParsedTokenAccountsByOwner: async (pubkey, { programId }, commitment) => {
        assert.ok(pubkey.equals(keypair.publicKey));
        assert.equal(commitment, "confirmed");
        const name = programId.toBase58();
        const count = (tokenReads.get(name) || 0) + 1;
        tokenReads.set(name, count);
        const floor = initialBalance > 5000 ? txSlot : options.closeSlot ?? 100;
        return options.tokens ? options.tokens(programId, count, floor) : atSlot(floor, []);
      },
      sendTransaction: async (tx) => {
        if (tx.version === undefined) { closeSends++; return "mock-close-signature"; }
        solSends++;
        if (options.sendError) throw options.sendError;
        return bs58.encode(tx.signatures[0]);
      },
      getSignatureStatuses: async () => atSlot(115, [{
        err: null, confirmationStatus: "confirmed", ...(!options.missingTxSlot && { slot: txSlot }),
      }]),
      getBlockHeight: async () => 111,
    };
    const originals = Object.fromEntries(Object.keys(mocked).map((name) => [name, connection[name]]));
    const priorPassword = process.env[PASSWORD_ENV];
    process.env[PASSWORD_ENV] = generateWalletPassword();
    Object.assign(connection, mocked);
    try {
      await check(() => service.recycleSolUnderLock(1, options.force ?? false, async () => {}), {
        writes, tokenReads, get balanceReads() { return balanceReads; },
        get solSends() { return solSends; }, get closeSends() { return closeSends; },
      });
      if (writes.length) {
        assert.deepEqual(openWalletKeypair("pool", address, writes[0].privateKey, { allowLegacy: false }).secretKey, keypair.secretKey);
      }
    } finally {
      Object.assign(connection, originals);
      if (priorPassword === undefined) delete process.env[PASSWORD_ENV];
      else process.env[PASSWORD_ENV] = priorPassword;
    }
  }

  it("retries stale SOL and both token programs without sending the sweep twice", async () => {
    await runRecycle({
      balance: (attempt, floor) => {
        if (attempt === 1) throw Object.assign(new Error("node behind"), { code: -32016 });
        return attempt === 2 ? atSlot(floor - 1, 1000000) : atSlot(floor, 5000);
      },
      tokens: (_, attempt, floor) => attempt === 1 ? atSlot(floor - 1, [parsedToken("5")]) : atSlot(floor, [parsedToken("0")]),
    }, async (recycle, result) => {
      assert.equal(await recycle(), true);
      assert.equal(result.solSends, 1);
      assert.equal(result.balanceReads, 4);
      assert.deepEqual([...result.tokenReads.values()], [2, 2]);
      assert.equal(result.writes.length, 2);
      assert.equal(result.writes[1].isActive, false);
    });
  });

  it("uses the confirmation slot even when broadcast threw before returning a signature", async () => {
    await runRecycle({ sendError: new Error("broadcast response lost") }, async (recycle, result) => {
      assert.equal(await recycle(), true);
      assert.equal(result.solSends, 1);
      assert.equal(result.writes.length, 2);
    });
  });

  it("checks the close slot even when the wallet no longer needs a SOL sweep", async () => {
    await runRecycle({ closeSlot: 105, initialBalance: 0 }, async (recycle, result) => {
      assert.equal(await recycle(), true);
      assert.equal(result.closeSends, 1);
      assert.equal(result.solSends, 0);
      assert.equal(result.writes.length, 2);
    });
  });

  it("does not retry a token close or sweep when close confirmation is unknown", async () => {
    const closeError = new Error("close confirmation unavailable");
    await runRecycle({ closeSlot: 105, closeError, force: true }, async (recycle, result) => {
      await assert.rejects(recycle, closeError);
      assert.equal(result.closeSends, 1);
      assert.equal(result.solSends, 0);
      assert.deepEqual(result.writes, []);
    });
  });

  for (const [title, options, expected] of [
    ["SOL remains above the reserve", { balance: (_, floor) => atSlot(floor, 5001) },
      { status: 409, code: "WALLET_RECYCLE_ASSETS_REMAIN", message: /5001 lamports at slot/ }],
    ["SPL Token still has a balance", { tokens: (program, _, floor) => atSlot(floor, program.equals(TOKEN_PROGRAM_ID) ? [parsedToken("1")] : []) },
      { status: 409, code: "WALLET_RECYCLE_ASSETS_REMAIN", message: /SPL Token balance at slot/ }],
    ["Token-2022 still has a balance", { tokens: (program, _, floor) => atSlot(floor, program.equals(TOKEN_2022_PROGRAM_ID) ? [parsedToken("1")] : []) },
      { status: 409, code: "WALLET_RECYCLE_ASSETS_REMAIN", message: /Token-2022 balance at slot/ }],
    ["a token read stays stale even though it reports zero", { tokens: (program, _, floor) => atSlot(floor - Number(program.equals(TOKEN_2022_PROGRAM_ID)), []) },
      { status: 503, code: "WALLET_RECYCLE_RPC_SLOT_LAG", message: /slot 110: RPC returned slot 109/ }],
    ["a token amount cannot be verified", { tokens: (_, __, floor) => atSlot(floor, [parsedToken(undefined)]) },
      { status: 503, code: "WALLET_RECYCLE_ASSET_READ_FAILED", message: /unreadable token amount/ }],
    ["the SOL read fails", { balance: () => { throw new Error("RPC unavailable"); } },
      { status: 503, code: "WALLET_RECYCLE_ASSET_READ_FAILED", message: /SOL balance.*RPC read failed/ }],
    ["the sweep confirmation has no transaction slot", { missingTxSlot: true },
      { status: 503, code: "WALLET_RECYCLE_ASSET_READ_FAILED", message: /no valid transaction slot/ }],
  ]) {
    it(`keeps the wallet and pool unchanged when ${title}`, async () => {
      await runRecycle(options, async (recycle, result) => {
        await assert.rejects(recycle, expected);
        assert.equal(result.solSends, 1);
        assert.deepEqual(result.writes, []);
      });
    });
  }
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
    for (const [body, message] of [
      [{ isOld: false }, /no longer supported/],
      [{ reuseLineWallets: true }, /no longer supported/],
      [{ walletSource: "lineHistory", reuseLineWallets: null }, /no longer supported/],
      [{ walletSource: "unknown" }, /walletSource must be/],
      [{ walletSource: true }, /walletSource must be/],
      [{ walletSource: null }, /walletSource must be/],
    ]) {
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

  function mockService(walletsExist = false, hasAssignments = false) {
    const boss = Keypair.generate();
    const executeData = { line: 1, eid: 20, bossAddress: boss.publicKey.toBase58(), privateKey: bs58.encode(boss.secretKey), walletsExist };
    const service = Object.create(ExecuteSwap.prototype);
    const assertLock = async () => {};
    service.ctx = { model: { ExecuteWallet: { exists: () => ({ read: async () => hasAssignments }) } } };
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
    assert.equal(await service.generateWallets(1, "lineHistory", Object.freeze({ reuseBeforeEid: 10 })), "lineHistory");
  });

  it("keeps the refill branch independent of the wallet source", async () => {
    const service = mockService(true);
    for (const source of ["new", "addressPool", "lineHistory"]) assert.equal(await service.generateWallets(1, source), "refill");
  });

  it("does not allocate again if assignments exist but funding has not been reconciled", async () => {
    await assert.rejects(() => mockService(false, true).generateWallets(1, "lineHistory"), /reconcile funding before retrying/);
  });

  it("rejects invalid direct calls before taking the line lock", async () => {
    const service = Object.create(ExecuteSwap.prototype);
    service.withBossFundsLock = async () => assert.fail("the lock must not be taken");
    await assert.rejects(() => service.generateWallets(1, false, true), /walletSource must be/);
    await assert.rejects(() => service.generateWallets(1, "new", { reuseBeforeDays: 5 }), /require walletSource=lineHistory/);
    await assert.rejects(() => service.generateWallets(1, "lineHistory", { reuseBeforeDays: 5, reuseBeforeEid: 10 }), /Only one/);
  });
});

describe("executeSwap wallet refill", () => {
  for (const [active, reason, message] of [
    [0, "no_active_wallets", /no active wallets to refill/],
    [2, "no_empty_wallets", /none of 2 active wallets passed the SOL\/token balance check/],
  ]) {
    it(`reports ${reason} without sending or modifying the assigned wallets`, async () => {
      const wallets = Array.from({ length: active }, () => ({ address: Keypair.generate().publicKey.toBase58() }));
      const alerts = [];
      const query = {
        select(fields) { assert.equal(fields, "address"); return this; },
        sort(order) { assert.deepEqual(order, { wid: 1, _id: 1 }); return this; },
        read(preference) { assert.equal(preference, "primary"); return this; },
        lean: async () => wallets,
      };
      const service = Object.create(ExecuteSwap.prototype);
      service.ctx = {
        logger: { warn: (message) => alerts.push(message) },
        model: {
          ExecuteWallet: { find(filter) { assert.deepEqual(filter, { eid: 20n, isActive: true }); return query; } },
          ExecuteWalletAddress: { updateMany: () => assert.fail("pool must not be updated") },
        },
      };
      const checked = [];
      service.isExecuteWalletEmpty = async (key) => { checked.push(key.toBase58()); return false; };
      await assert.rejects(() => service.refillExecuteWallets(
        { eid: 20n, line: 10001 }, Keypair.generate(), [0.5, 0.5],
        async () => assert.fail("must exit before preparing a transfer"),
      ), { status: 409, message });
      assert.deepEqual(checked, wallets.map(({ address }) => address));
      assert.equal(alerts.length, 1);
      assert.deepEqual(JSON.parse(alerts[0].replace("[wallet-refill] ", "")), {
        line: 10001, eid: "20", active, eligible: 0, reason,
      });
      for (const { address } of wallets) assert.equal(alerts[0].includes(address), false);
    });
  }
});

describe("executeSwap main wallet reuse", () => {
  it("moves an address recycled today across lines based on the last successful swap, without reading history", async () => {
    const wallet = walletRow(1);
    const pool = poolRow(wallet);
    wallet.walletAddressId = pool._id;
    const old = { ...wallet };
    const mock = mockReuse([wallet], { pools: [pool], readBatch: () => ({ line: 1, active: true }) });
    assert.equal(await mock.apply(), true);
    assert.equal(Object.hasOwn(mock.queries[0], "line"), false);
    assert.deepEqual(mock.queries[0].eid, { $gt: 0, $ne: 20 });
    assert.equal(mock.queries[0].hasTransaction, true);
    assert.ok(old.lastTradeAt <= mock.queries[0].lastTradeAt.$lte);
    assert.ok(old.recycledAt > mock.queries[0].lastTradeAt.$lte);
    assert.deepEqual(mock.lookups, [wallet.address]);
    assert.equal(mock.reads, 1);
    assert.equal(mock.closes, 1);
    assert.deepEqual(mock.writes.map(({ model }) => model), ["wallet", "pool"]);
    assert.deepEqual(mock.writes[0].filter.lastTradeAt, { $eq: old.lastTradeAt, $exists: true });
    assert.deepEqual(mock.writes[0].filter.lastTradeSignature, { $eq: old.lastTradeSignature, $exists: true });
    assert.deepEqual(mock.writes[1].filter.useLine, { $eq: 1, $exists: true });
    assert.deepEqual(mock.funded, [{ batch: { line: 2, eid: 20 }, wallets: [{ address: wallet.address, wid: 1 }], amounts: [0.5] }]);
    assert.deepEqual(wallet, { _id: old._id, privateKey: old.privateKey, address: old.address, eid: 20, wid: 1, isActive: true,
      hasTransaction: false, reuseCount: 1, createTime: pool.useTime, reusedFromEid: 10, reusedFromWid: 3, walletAddressId: pool._id });
    assert.ok(wallet.createTime > old.createTime);
    assert.equal(pool.status, "in_use");
    assert.equal(pool.useLine, 2);
    assert.equal(pool.useEid, 20);
    assert.equal(Object.hasOwn(pool, "endTime"), false);
  });

  it("uses a retired legacy wallet with no wid, recycle marker or history and attaches its pool by address", async () => {
    const wallet = walletRow(1);
    delete wallet.wid;
    delete wallet.recycledAt;
    delete wallet.reuseCount;
    const pool = poolRow(wallet);
    const mock = mockReuse([wallet], { pools: [pool], readBatch: () => ({ line: 1, active: false }) });
    assert.equal(await mock.apply(), true);
    for (const field of ["wid", "recycledAt", "reuseCount", "walletAddressId"]) {
      assert.deepEqual(mock.writes[0].filter[field], { $exists: false });
    }
    assert.equal(wallet.wid, 1);
    assert.equal(wallet.walletAddressId, pool._id);
    assert.equal(Object.hasOwn(wallet, "reusedFromWid"), false);
  });

  it("applies explicit time, age and batch cutoffs without allowing future swaps or the target batch itself", async () => {
    const cutoff = daysAgo(3);
    const equalTime = walletRow(1, { lastTradeAt: cutoff });
    const earlier = walletRow(2, { lastTradeAt: new Date(+cutoff - 1) });
    const byTime = mockReuse([equalTime, earlier]);
    await byTime.apply(undefined, undefined, undefined, { reuseBeforeTime: cutoff });
    assert.equal(byTime.funded[0].wallets[0].address, earlier.address);
    const twoDays = walletRow(3, { lastTradeAt: daysAgo(2) });
    const byDays = mockReuse([twoDays]);
    await assert.rejects(() => byDays.apply(), /last successful swap at least 5 days ago/);
    await byDays.apply(undefined, undefined, undefined, { reuseBeforeDays: 2 });
    const same = walletRow(4, { eid: 15 });
    const edge = walletRow(5, { eid: 17 });
    const recent = walletRow(6, { eid: 16, lastTradeAt: daysAgo(1) });
    const future = walletRow(7, { eid: 11, lastTradeAt: daysAgo(-1) });
    const byEid = mockReuse([same, edge, recent, future]);
    await byEid.apply({ line: 2, eid: 15 }, undefined, undefined, { reuseBeforeEid: 17 });
    assert.deepEqual(byEid.queries[0].eid, { $gt: 0, $ne: 15, $lt: 17 });
    assert.equal(byEid.funded[0].wallets[0].address, recent.address);
  });

  it("rejects wallets used twice, active wallets, missing evidence and recent swaps at database preselection", async () => {
    const mock = mockReuse([
      walletRow(1, { reuseCount: 1 }), walletRow(2, { reusedFromEid: 9 }), walletRow(3, { reusedFromWid: 1 }),
      walletRow(4, { lastTradeAt: undefined }), walletRow(5, { lastTradeSignature: "" }),
      walletRow(6, { lastTradeAt: daysAgo(1) }), walletRow(7, { isActive: true }), walletRow(8, { hasTransaction: false }),
    ], { isEmpty: async () => assert.fail("unmatched wallets must not reach RPC") });
    await assert.rejects(() => mock.apply(), /need 1, found 0/);
    const stats = JSON.parse(mock.warnings[0].replace("[wallet-reuse] ", ""));
    assert.equal(stats.walletMatched, 0);
    assert.equal(mock.writes.length, 0);
  });

  it("reports the reason each rejected candidate was skipped without exposing addresses or private keys", async () => {
    const boss = Keypair.generate();
    const legacy = walletRow(1, { eid: 11 });
    delete legacy.recycledAt;
    const rows = [legacy, walletRow(2, { recycledAt: null }), walletRow(3, { recycledAt: daysAgo(8) }),
      walletRow(4, {}, boss), walletRow(5, { eid: 12 }), walletRow(6), walletRow(7, { privateKey: "invalid-key" }), walletRow(8)];
    const mock = mockReuse(rows, {
      pools: [poolRow(rows[5], { useLine: 3 })],
      readBatch: (eid) => eid === 12 ? null : { line: 1, active: true },
      isEmpty: async (key) => {
        assert.equal(key.toBase58(), rows[7].address);
        return false;
      },
    });
    await assert.rejects(() => mock.apply({ line: 2, eid: 20n }, boss), /need 1, found 0/);
    const { cutoff, ...counts } = JSON.parse(mock.warnings[0].replace("[wallet-reuse] ", ""));
    assert.equal(new Date(cutoff).toISOString(), cutoff);
    assert.deepEqual(counts, {
      targetLine: 2, targetEid: "20", need: 1, found: 0, walletMatched: 8,
      invalidTradeEvidence: 2, invalidKey: 1, bossAddress: 1, sourceBatchMismatch: 1, legacyBatchNotRetired: 1,
      poolMismatch: 1, nonEmpty: 1,
    });
    assert.equal(mock.writes.length, 0);
    assert.equal(mock.funded.length, 0);
    for (const { address, privateKey } of rows) {
      assert.equal(mock.warnings[0].includes(address), false);
      assert.equal(mock.warnings[0].includes(privateKey), false);
    }
  });

  it("checks both token programs and allows only the 5,000-lamport reserve", async () => {
    const service = Object.create(ExecuteSwap.prototype);
    const publicKey = Keypair.generate().publicKey;
    const originals = { getBalance: connection.getBalance, getParsedTokenAccountsByOwner: connection.getParsedTokenAccountsByOwner };
    let balance = 5000;
    let token2022 = "0";
    const programs = [];
    try {
      connection.getBalance = async () => balance;
      connection.getParsedTokenAccountsByOwner = async (key, { programId }) => {
        assert.equal(key, publicKey);
        programs.push(programId.toBase58());
        const amount = programId.equals(TOKEN_2022_PROGRAM_ID) ? token2022 : "0";
        return { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount } } } } } }] };
      };
      assert.equal(await service.isExecuteWalletEmpty(publicKey), true);
      assert.deepEqual(programs, [TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()]);
      token2022 = "1";
      assert.equal(await service.isExecuteWalletEmpty(publicKey), false);
      token2022 = undefined;
      assert.equal(await service.isExecuteWalletEmpty(publicKey), false);
      balance = 5001;
      const calls = programs.length;
      assert.equal(await service.isExecuteWalletEmpty(publicKey), false);
      assert.equal(programs.length, calls);
    } finally {
      Object.assign(connection, originals);
    }
  });

  it("rechecks legacy batch retirement before claiming", async () => {
    const wallet = walletRow(1);
    delete wallet.recycledAt;
    let batchReads = 0;
    const mock = mockReuse([wallet], { readBatch: () => ({ line: 1, active: batchReads++ > 0 }) });
    await assert.rejects(() => mock.apply(), /source batch changed/);
    assert.equal(mock.writes.length, 0);
  });

  it("allows only one target line to claim and fund the same wallet", async () => {
    const wallet = walletRow(1);
    let arrivals = 0, proceed;
    const bothReady = new Promise((resolve) => { proceed = resolve; });
    const mock = mockReuse([wallet], { beforeWalletWrite: async () => {
      if (++arrivals === 2) proceed();
      await bothReady;
    } });
    const results = await Promise.allSettled([mock.apply({ line: 2, eid: 20 }), mock.apply({ line: 3, eid: 21 })]);
    assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
    assert.match(results.find(({ status }) => status === "rejected").reason.message, /^Historical wallet claim changed/);
    assert.equal(mock.writes.length, 2);
    assert.equal(mock.funded.length, 1);
    assert.equal(mock.funded[0].batch.eid, wallet.eid);
  });

  it("restores earlier pool and wallet assignments, including missing fields, if another pool claim is rejected", async () => {
    const first = walletRow(1), second = walletRow(2, { eid: 11 });
    delete first.wid;
    delete first.recycledAt;
    delete first.reuseCount;
    const original = [{ ...first }, { ...second }];
    const pools = [poolRow(first), poolRow(second)];
    const oldPool = { ...pools[0] };
    const mock = mockReuse([first, second], { pools, beforePoolWrite: async (filter, update) => {
      if (filter._id === pools[1]._id && update.$set.status === "in_use") pools[1].status = "in_use";
    } });
    await assert.rejects(() => mock.apply(undefined, undefined, [0.5, 0.5]), /pool claim changed/);
    assert.deepEqual([first, second], original);
    assert.deepEqual(pools[0], oldPool);
    assert.equal(pools[1].status, "in_use");
    assert.deepEqual(mock.writes.map(({ model }) => model), ["wallet", "pool", "wallet", "pool", "wallet", "pool", "wallet"]);
    assert.equal(mock.funded.length, 0);
  });

  it("compensates an acknowledged-on-server pool update when the response is lost before funding", async () => {
    const wallet = walletRow(1), pool = poolRow(wallet);
    const original = { ...wallet }, oldPool = { ...pool };
    const mock = mockReuse([wallet], { pools: [pool], beforePoolWrite: async (filter, update) => {
      if (update.$set.status === "in_use") {
        mockUpdate(pool, filter, update);
        throw new Error("pool response lost");
      }
    } });
    await assert.rejects(() => mock.apply(), /pool response lost/);
    assert.deepEqual(wallet, original);
    assert.deepEqual(pool, oldPool);
    assert.equal(mock.funded.length, 0);
  });

  it("does not reopen an assignment if the pool cannot be restored", async () => {
    const wallet = walletRow(1), pool = poolRow(wallet);
    const mock = mockReuse([wallet], { pools: [pool], beforePoolWrite: async (filter, update) => {
      if (update.$set.status === "in_use") {
        mockUpdate(pool, filter, update);
        pool.useEid = 99;
        throw new Error("pool response lost");
      }
    } });
    await assert.rejects(() => mock.apply(), /compensation needs reconciliation/);
    assert.equal(wallet.eid, 20);
    assert.equal(wallet.reuseCount, 1);
    assert.equal(pool.useEid, 99);
    assert.equal(mock.funded.length, 0);
  });

  it("keeps the assignment on any error after funding is attempted", async () => {
    const wallet = walletRow(1), pool = poolRow(wallet);
    const mock = mockReuse([wallet], { pools: [pool], fundError: new Error("confirmation unknown") });
    await assert.rejects(() => mock.apply(), /confirmation unknown/);
    assert.equal(mock.writes.length, 2);
    assert.equal(wallet.isActive, true);
    assert.equal(wallet.eid, 20);
    assert.equal(wallet.reuseCount, 1);
    assert.equal(pool.useEid, 20);
    await assert.rejects(() => mock.apply({ line: 3, eid: 21 }), /need 1, found 0/);
  });

  it("marks trades on the main wallet without changing the legacy history", async () => {
    const updates = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = { model: { ExecuteWallet: { updateMany: async (...args) => updates.push(args) } } };
    await service.markWalletsAsTransacted(["wallet-a", "wallet-a", "wallet-b"]);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0][0], { address: { $in: ["wallet-a", "wallet-b"] } });
    assert.deepEqual(updates[0][1], { $set: { hasTransaction: true } });
  });

  it("marks a single-wallet buy only after the AMM call succeeds", async () => {
    for (const fail of [false, true]) {
      const keypair = Keypair.generate();
      const address = keypair.publicKey.toBase58();
      const marked = [];
      const service = Object.create(ExecuteSwap.prototype);
      service.ctx = {
        model: {
          ExecuteToken: { findOne: async () => ({ token: "token-mint", line: 1, amm: "pump" }) },
          ExecuteLine: { findOne: () => ({ select: () => ({ lean: async () => ({ batchPlatform: "jito" }) }) }) },
        },
        service: { pumpfun: { batchBuyToken: async () => { if (fail) throw new Error("send failed"); } } },
      };
      service.getWalletsWithConfig = async () => [{ address, publicKey: keypair.publicKey, keypair }];
      service.markWalletsAsTransacted = async (addresses) => marked.push(addresses);
      if (fail) await assert.rejects(() => service.buyTokenByWallet("tid", address), /send failed/);
      else assert.equal(await service.buyTokenByWallet("tid", address), true);
      assert.deepEqual(marked, fail ? [] : [[address]]);
    }
  });
});

describe("Axiom execute wallet batch attribution", () => {
  it("keeps original batch membership from the main wallet and merges old history without duplicates", async () => {
    const service = Object.create(AxiomWallet.prototype);
    service.ctx = { model: {
      ExecuteWallet: { find: (filter, projection) => {
        assert.deepEqual(filter.$or, [{ eid: { $in: [10, 12, 20] } }, { reusedFromEid: { $in: [10, 12, 20] } }]);
        assert.equal(projection.reusedFromEid, 1);
        return { lean: async () => [
          { _id: 1, address: "moved", eid: 20, reusedFromEid: 10n, isActive: true },
          { _id: 2, address: "moved-without-history", eid: 30, reusedFromEid: 12, isActive: true },
          { _id: 3, address: "current-only", eid: 20, reusedFromEid: 15, isActive: true },
        ] };
      } },
      ExecuteWalletHistory: { find: () => ({ lean: async () => [
        { address: "moved", eid: 10 }, { address: "old-only", eid: 10 }, { address: "moved", eid: 20 },
      ] }) },
    } };
    const rows = await service.getWalletsForExecuteBatches([10, 12, 20]);
    assert.deepEqual(rows.map(({ address, eid, isActive }) => `${eid}:${address}:${isActive}`).sort(), [
      "10:moved:false", "10:old-only:false", "12:moved-without-history:false", "20:current-only:true", "20:moved:true",
    ]);
  });
});
