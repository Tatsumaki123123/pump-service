"use strict";

const { strict: assert } = require("node:assert");
const bs58 = require("bs58");
const { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } = require("@solana/web3.js");

process.env.RPC_URL ||= "http://127.0.0.1:8899";
process.env.WSS_RPC_URL ||= "ws://127.0.0.1:8900";
process.env.JITO_RPC ||= "http://127.0.0.1:8899";

const { connection } = require("../../../app/constants");
const { TOKEN_PROGRAM_ID } = require("@solana/spl-token");
const { appendBuyOrderMemo, configuredFeeLamports } = require("../../../app/libs/txInstructions");
const Jupiter = require("../../../app/libs/jup");
const PumpAMM = require("../../../app/service/pumpAMM");
const PumpFun = require("../../../app/service/pumpfun");
const RaydiumCpmm = require("../../../app/service/raydiumCpmm");
const RaydiumLaunch = require("../../../app/service/raydiumLaunch");
const ExecuteSwap = require("../../../app/service/executeSwap");
const Controller = require("../../../app/controller/executeSwap");

function fixture(walletConfig, extra = {}) {
  const wallets = walletConfig.map(() => {
    const keypair = Keypair.generate();
    return { keypair, publicKey: keypair.publicKey, address: keypair.publicKey.toBase58() };
  });
  const lineData = { walletConfig, batchPlatform: "jito", ...extra };
  const token = { tid: "tid", token: "test-mint", line: 1, amm: "pumpfunamm", status: "pending" };
  const sent = [], status = [], marked = [];
  const service = Object.create(ExecuteSwap.prototype);
  service.getWallets = async () => wallets;
  service.ctx = {
    model: {
      ExecuteLine: { findOne: () => ({ ...lineData, select() { return this; }, lean: async () => lineData }) },
      ExecuteToken: { findOne: async () => token, updateOne: async (...args) => status.push(args) },
    },
    service: { pumpAMM: { batchBuyToken: async (...args) => sent.push(args) } },
  };
  service.markWalletsAsTransacted = async (addresses) => marked.push(addresses);
  return { service, wallets, lineData, token, sent, status, marked };
}

function firstWallet(fields = {}) {
  const keypair = Keypair.generate();
  return { address: keypair.publicKey.toBase58(), privateKey: bs58.encode(keypair.secretKey), ...fields };
}

describe("executeSwap line trade configuration", () => {
  const defaults = { limit: 200000, price: 0, fee: 0.00001 };

  function configController(lineData) {
    const { service } = fixture([]);
    const writes = [];
    let locked = false;
    service.withBossGenerationLock = async (line, action, options) => {
      assert.equal(line, 1);
      assert.deepEqual(options, { waitMs: 0 });
      locked = true;
      try { return await action(async () => assert.equal(locked, true)); }
      finally { locked = false; }
    };
    const controller = Object.create(Controller.prototype);
    controller.ctx = {
      request: { body: {} },
      throw: (status, message) => { throw Object.assign(new Error(message), { status }); },
      service: { executeSwap: service, walletAdmin: { getMainWalletIndex: Array.isArray } },
      model: { ExecuteLine: {
        findOne: () => ({ read() { return this; }, lean: async () => lineData }),
        updateOne: async (filter, change) => {
          assert.equal(locked, true);
          assert.deepEqual(filter, { lineId: 1 });
          writes.push(structuredClone(change));
          Object.assign(lineData, change.$set);
          for (const key of Object.keys(change.$unset ?? {})) delete lineData[key];
        },
      } },
    };
    const call = (data) => {
      controller.ctx.request.body = { line: 1, data: JSON.stringify(data) };
      return controller.updateLineData();
    };
    return { call, controller, writes };
  }

  it("migrates old settings atomically, preserves optional values and returns the new shape", async () => {
    const { call, controller, writes } = configController({
      walletConfig: [{ ...defaults, mainWallet: true }], slippage: 0.2, batchPlatform: "quickNode",
      firstWallet: { address: "test-address", privateKey: "test-only" },
    });
    await call();
    assert.equal(JSON.parse(controller.ctx.body.data).slippage, 0.2);
    await assert.rejects(() => call({ tradeConfig: defaults }), { status: 400, message: /walletConfig\[0\]\.limit/ });
    assert.deepEqual(writes, []);
    const walletConfig = [{ mainWallet: true, buyStages: { stage: 1, amount: 0.1 } }];
    const tradeConfig = { ...defaults, slippage: 0, batchPlatform: "quickNode" };
    await call({ tradeConfig: { ...defaults, slippage: 0 }, walletConfig });
    assert.deepEqual(writes[0], { $set: { tradeConfig, walletConfig }, $unset: { slippage: 1, batchPlatform: 1 } });
    assert.deepEqual(controller.ctx.body, { code: 0, data: true });
    await call();
    const data = JSON.parse(controller.ctx.body.data);
    assert.deepEqual(data.tradeConfig, tradeConfig);
    assert.deepEqual(data.walletConfig, walletConfig);
    assert.deepEqual(data.firstWallet, { address: "test-address" });
    assert.equal(Object.hasOwn(data, "slippage") || Object.hasOwn(data, "batchPlatform"), false);
    await call({ tradeConfig: { ...defaults, price: 20 } });
    assert.deepEqual(writes[1].$set, { tradeConfig: { ...defaults, price: 20 } });
    await assert.rejects(() => call({ slippage: 0.5 }), { status: 400, message: /tradeConfig\.slippage/ });
    await assert.rejects(() => call({ walletConfig: [{ buyStages: { stage: 1, amount: 1, price: 1 } }] }), {
      status: 400, message: /buyStages\.price/,
    });
    await assert.rejects(() => call({ walletConfig: [{ firstSell: { enable: true, fee: 0 } }] }), {
      status: 400, message: /firstSell\.fee/,
    });
    assert.equal(writes.length, 2);
  });

  it("rejects invalid values, obsolete keys, and conflicting locations before writing", async () => {
    const { call, writes } = configController({ walletConfig: [] });
    for (const tradeConfig of [null, [], {}, { ...defaults, limit: 0 }, { ...defaults, limit: 2 ** 32 },
      { ...defaults, price: -1 }, { ...defaults, price: "0" }, { ...defaults, fee: 0.0000000001 },
      { ...defaults, slippage: 1.01 }, { ...defaults, slippage: "0.5" }, { ...defaults, slippage: null },
      { ...defaults, batchPlatform: " " }, { ...defaults, batchPlatform: false }, { ...defaults, extra: true }]) {
      await assert.rejects(() => call({ tradeConfig }), { status: 400, message: /tradeConfig/ });
    }
    await assert.rejects(() => call({ txConfig: defaults }), { status: 400, message: /Use tradeConfig/ });
    await assert.rejects(() => call({ tradeConfig: defaults, limit: 100 }), { status: 400, message: /tradeConfig\.limit/ });
    await assert.rejects(() => call({ tradeConfig: defaults, batchPlatform: "nozomi" }), {
      status: 400, message: /tradeConfig\.batchPlatform/,
    });
    assert.deepEqual(writes, []);
    await call({ walletConfig: [{ price: 10 }], batchPlatform: "nozomi" });
    assert.deepEqual(writes[0].$set, { walletConfig: [{ price: 10 }], batchPlatform: "nozomi" });
  });
});

describe("executeSwap numbered buy stages", () => {
  it("validates stage range, required amounts, repetition, and format exclusivity", () => {
    const { service } = fixture([]);
    const validStage = { stage: 10, amount: [0.01, 0.02], buyTimes: 2 };
    service.validateWalletBuyStages([{ buyStages: [validStage, { stage: 1, amount: 0.01 }] }, { buyStages: [] }, { firstSell: true }]);
    assert.deepEqual(service.readWalletBuyStages({ buyStages: validStage }), [validStage]);
    assert.deepEqual(service.readFirstWalletBuyStages({ buyStages: [validStage] }), [validStage]);
    assert.deepEqual(service.readFirstWalletBuyStages({ buyStages: validStage }), [validStage]);
    assert.throws(() => service.readFirstWalletBuyStages({ type: "stage1" }), /inside buyStages/);
    const invalid = [
      [{ buyStages: null }, /must be a stage object or an array/],
      [{ buyStages: "stage1" }, /must be a stage object or an array/],
      [{ buyStages: {} }, /buyStages\.stage must be an integer/],
      [{ buyStages: { stage: 10 } }, /buyStages\.amount is required/],
      [{ buyStages: { ...validStage, enable: false } }, /enable is not supported/],
      [{ buyStages: { ...validStage, buyTimes: 0 } }, /integer from 1 to 100/],
      [{ buyStages: [null] }, /must be an object/],
      [{ buyStages: [validStage, validStage] }, /duplicates stage 10/],
      [{ buyStages: [{ ...validStage, stage: 11 }] }, /integer from 1 to 10/],
      [{ buyStages: [{ ...validStage, stage: "1" }] }, /integer from 1 to 10/],
      [{ buyStages: [{ ...validStage, enable: true }] }, /enable is not supported/],
      [{ buyStages: [{ stage: 10 }] }, /amount is required/],
      [{ buyStages: [{ ...validStage, amount: [] }] }, /amount is required/],
      [{ buyStages: [{ ...validStage, amount: [0.01, 0] }] }, /amount is required/],
      [{ buyStages: [{ ...validStage, amount: "0.01" }] }, /amount is required/],
      [{ buyStages: [{ stage: 1, buyAmount: 0.01 }] }, /buyAmount is no longer supported/],
      [{ buyStages: [{ ...validStage, buyAmount: 0.01 }] }, /buyAmount is no longer supported/],
      [{ buyAmount: 0.5 }, /buyAmount is no longer supported/],
      [{ buyStages: [{ ...validStage, buyTimes: 1.5 }] }, /integer from 1 to 100/],
      [{ buyStages: [{ ...validStage, buyTimes: 101 }] }, /integer from 1 to 100/],
      ...["firstBuy", "multiBuy", "secondBuy", "thirdBuy"].flatMap((key) => [
        [{ [key]: true }, /is no longer supported/],
        [{ buyStages: [validStage], [key]: false }, /is no longer supported/],
      ]),
    ];
    for (const [config, error] of invalid) {
      assert.throws(() => service.validateWalletBuyStages([config]), error);
    }
  });

  it("uses only stage 1 of the requested wallet and builds distinct transactions for equal buys", async () => {
    const { service, wallets, sent, marked } = fixture([
      { isPardre: true, buyStages: [
        { stage: 10, amount: 0.02 },
        { stage: 1, amount: 0.01, buyTimes: 2, isAxiom: true, isPadre: false, slippage: 0.01, address: "not-the-wallet" },
      ] },
      { buyStages: [{ stage: 1, amount: 5 }] },
    ], { slippage: 0.07 });
    assert.equal(await service.buyTokenByWallet("tid", wallets[0].address), true);
    assert.equal(sent.length, 1);
    const [, orders, type, options] = sent[0];
    assert.equal(type, "stage1");
    assert.equal(options.batchPlatform, "jito");
    assert.equal(orders.length, 2);
    for (const order of orders) {
      assert.equal(order.address, wallets[0].address);
      assert.equal(order.keypair, wallets[0].keypair);
      assert.equal(order.buyAmount, 0.01);
      assert.equal(order.isAxiom, true);
      assert.equal(order.isPadre || order.isPardre, false);
      assert.equal(order.slippage, 0.07);
    }
    const swap = [SystemProgram.transfer({ fromPubkey: wallets[0].publicKey, toPubkey: wallets[1].publicKey, lamports: 1 })];
    const recentBlockhash = Keypair.generate().publicKey.toBase58();
    const signatures = orders.map((order) => {
      const message = new TransactionMessage({ payerKey: order.publicKey, recentBlockhash,
        instructions: appendBuyOrderMemo(swap, order.buyOrderId) }).compileToV0Message();
      const tx = new VersionedTransaction(message);
      tx.sign([order.keypair]);
      return bs58.encode(tx.signatures[0]);
    });
    assert.equal(swap.length, 1);
    assert.notEqual(...signatures);
    assert.deepEqual(marked, [[wallets[0].address]]);
  });

  it("uses tradeConfig for single and batch buys without changing the first wallet's fees", async () => {
    const tradeConfig = { limit: 200000, price: 0, fee: 0.00001, slippage: 0.5, batchPlatform: "quickNode" };
    const first = firstWallet({ buyStages: { stage: 1, amount: 0.02 }, price: 12, slippage: 0.01 });
    const { service, wallets, sent } = fixture([
      { limit: 100000, price: 10, buyStages: { stage: 1, amount: 0.01, price: 20, slippage: 0.02 } },
      { buyStages: { stage: 1, amount: 0.03 } },
    ], { tradeConfig, slippage: 0.05, needFirstWallet: true, firstWallet: first });
    await service.buyTokenByWallet("tid", wallets[0].address);
    await service.buyToken("tid", "all");
    assert.deepEqual(sent.map(([, orders]) => orders.map(({ address }) => address)), [
      [wallets[0].address], [first.address, wallets[0].address, wallets[1].address],
    ]);
    assert(sent.every(([, , , options]) => options.batchPlatform === "quickNode"));
    const verify = ({ limit, price, fee, slippage }) => assert.deepEqual({ limit, price, fee, slippage }, {
      limit: 200000, price: 0, fee: 0.00001, slippage: 0.5,
    });
    [sent[0][1][0], ...sent[1][1].slice(1)].forEach(verify);
    const [extra] = sent[1][1];
    assert.deepEqual([extra.limit, extra.price, extra.fee, extra.slippage], [2000000, 12, 0.00002, 0.5]);
  });

  it("preserves old per-stage fees when tradeConfig is absent", async () => {
    const { service, sent } = fixture([{ price: 10, fee: 0.00002, buyStages: { stage: 1, amount: 0.01, price: 30 } }]);
    await service.buyToken("tid", "stage1");
    const [, [order], , options] = sent[0];
    assert.deepEqual([order.price, order.fee, options.batchPlatform], [30, 0.00002, "jito"]);
  });

  it("normalizes floating point noise when encoding an exact whole-lamport fee", () => {
    const { service } = fixture([]);
    const fee = 0.0001234;
    assert.notEqual(fee * 1e9, 123400);
    assert.equal(configuredFeeLamports(fee), 123400);
    assert.doesNotThrow(() => service.validateTradeConfig({ limit: 200000, price: 0, fee }));
    assert.throws(() => service.validateTradeConfig({ limit: 200000, price: 0, fee: 1e-10 }), /whole number of lamports/);
    assert.throws(() => service.validateTradeConfig({ limit: 200000, price: 0, fee: Number.MIN_VALUE }), /whole number of lamports/);
  });

  it("splits a repeat count larger than the bundle limit without dropping orders", async () => {
    const { service, sent } = fixture([{ buyStages: [{ stage: 10, amount: 0.01, buyTimes: 7 }] }]);
    await service.buyToken("tid", "stage10");
    assert.deepEqual(sent.map(([, orders]) => orders.length), [5, 2]);
    assert.equal(new Set(sent.flatMap(([, orders]) => orders.map((order) => order.buyOrderId))).size, 7);
  });

  it("keeps repeat signatures distinct in all four adapters with fully mocked RPC and quotes", async () => {
    const { service, wallets } = fixture([{ buyStages: [{ stage: 10, amount: 0.01, buyTimes: 2, isJup: true }] }]);
    const tokenMint = Keypair.generate().publicKey;
    const tip = Keypair.generate().publicKey;
    const recipient = Keypair.generate().publicKey;
    const blockhash = Keypair.generate().publicKey.toBase58();
    const ix = SystemProgram.transfer({ fromPubkey: wallets[0].publicKey, toPubkey: recipient, lamports: 1 });
    const original = {
      getLatestBlockhash: connection.getLatestBlockhash,
      getParsedAccountInfo: connection.getParsedAccountInfo,
      simulateTransaction: connection.simulateTransaction,
      getBuyInstructions: Jupiter.prototype.getBuyInstructions,
    };
    connection.getLatestBlockhash = async () => ({ blockhash, lastValidBlockHeight: 100 });
    connection.getParsedAccountInfo = async () => ({ value: { owner: TOKEN_PROGRAM_ID } });
    connection.simulateTransaction = async () => ({ value: { err: null, logs: [] } });
    Jupiter.prototype.getBuyInstructions = async () => ({ instructions: [ix], lookupTableAccounts: [] });
    const ctx = {
      app: { config: { env: "unittest" } },
      logger: { info() {} },
      service: { jito: { getTipAcc: () => tip, getTipAmount: () => 1000 } },
    };
    try {
      for (const [Adapter, amm] of [[PumpAMM, "pumpfunamm"], [PumpFun, "pump"], [RaydiumCpmm, "raydiumcpmm"], [RaydiumLaunch, "raydiumlaunchlab"]]) {
        const instance = Object.create(Adapter.prototype);
        instance.ctx = ctx;
        instance.getProxyPumpSwapLookupTables = async () => [];
        instance.getJupRouteInfo = async () => ({ useJup: true });
        instance.prepareJupInstructions = async (_ctx, { wallets, buildOne }) => Promise.all(wallets.map((wallet) => buildOne(wallet)));
        const sent = [];
        ctx.service.jito.sendBundle = async (transactions) => sent.push(...transactions);
        const orders = service.expandBuyTimes(await service.getWalletsWithConfig(1, "stage10"));
        await instance.batchBuyToken(tokenMint.toBase58(), orders, "stage10", { batchPlatform: "nozomi" });
        assert.equal(sent.length, 2, amm);
        assert.notDeepEqual(sent[0].signatures[0], sent[1].signatures[0], amm);
        for (const [index, tx] of sent.entries()) {
          const memo = TransactionMessage.decompile(tx.message).instructions.find((ix) =>
            ix.programId.toBase58() === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
          );
          assert.equal(memo?.data.toString(), orders[index].buyOrderId, amm);
        }
      }
    } finally {
      connection.getLatestBlockhash = original.getLatestBlockhash;
      connection.getParsedAccountInfo = original.getParsedAccountInfo;
      connection.simulateTransaction = original.simulateTransaction;
      Jupiter.prototype.getBuyInstructions = original.getBuyInstructions;
    }
  });

  it("dispatches all in numeric order, including a bundled first wallet in its own stage", async () => {
    const extra = firstWallet({ buyStages: { stage: 10, amount: 0.015, isAxiom: true }, position: "after" });
    const { service, wallets, sent, status } = fixture([
      { buyStages: [{ stage: 10, amount: 0.03 }, { stage: 1, amount: 0.01 }] },
      { buyStages: { stage: 2, amount: 0.02 } },
      { buyStages: [] },
    ], { needFirstWallet: true, firstWallet: extra });
    assert.equal(await service.buyToken("tid", "all"), true);
    assert.deepEqual(sent.map(([, orders, type]) => [type, orders.map((wallet) => wallet.address)]), [
      ["stage1", [wallets[0].address]],
      ["stage2", [wallets[1].address]],
      ["stage10", [wallets[0].address, extra.address]],
    ]);
    assert.equal(sent[2][1][1].buyAmount, 0.015);
    assert.equal(sent[2][1][1].isAxiom, true);
    assert.equal(status[0][1].buyStatus, "all");
  });

  it("keeps independent before/after dispatch for a configured firstWallet", async () => {
    const extra = firstWallet({ buyStages: [{ stage: 1, amount: 0.03 }], isBundle: false });
    const { service, wallets, lineData, sent } = fixture([{ buyStages: [{ stage: 1, amount: 0.01 }] }], {
      needFirstWallet: true, firstWallet: extra,
    });
    // Suppress the existing standalone pacing delay; all dispatches remain mocked.
    const dispatch = service.dispatchStandaloneWallets.bind(service);
    service.dispatchStandaloneWallets = (amm, mint, orders, type, options) =>
      dispatch(amm, mint, orders, type, { ...options, sleepAfter: false });
    await service.buyToken("tid", "stage1");
    assert.deepEqual(sent.map(([, orders]) => orders[0].address), [extra.address, wallets[0].address]);
    sent.length = 0;
    lineData.firstWallet.position = "after";
    await service.buyToken("tid", "all");
    assert.deepEqual(sent.map(([, orders]) => orders[0].address), [wallets[0].address, extra.address]);
    assert.equal(sent[0][3].waitForAnyLanding, true);
    assert.equal(sent[1][3].waitForLanding, false);
  });

  it("rejects removed configs at runtime without dispatching and keeps short request aliases", async () => {
    const { service, wallets, lineData, sent } = fixture([{ firstBuy: true }]);
    await assert.rejects(() => service.buyToken("tid", "all"), /firstBuy is no longer supported/);
    await assert.rejects(() => service.buyTokenByWallet("tid", wallets[0].address), /firstBuy is no longer supported/);
    assert.deepEqual(sent, []);
    lineData.walletConfig[0] = { buyStages: [{ stage: 4, amount: 0.01 }] };
    await service.buyToken("tid", "third");
    assert.equal(sent[0][2], "stage4");
  });

  it("accepts numeric stage, stage arrays in request order, and all through the buy endpoint", async () => {
    const { service, sent } = fixture([{ buyStages: [
      { stage: 1, amount: 0.01 }, { stage: 10, amount: 0.02 },
    ] }]);
    const controller = Object.create(Controller.prototype);
    const body = { tid: "tid", stage: 1 };
    controller.ctx = { request: { body }, service: { executeSwap: service } };
    await controller.buyToken();
    assert.deepEqual(controller.ctx.body, { code: 0, data: true });
    body.stage = [10, 1];
    await controller.buyToken();
    body.stage = "all";
    await controller.buyToken();
    assert.deepEqual(sent.map(([, , type]) => type), ["stage1", "stage10", "stage1", "stage1", "stage10"]);
  });

  it("rejects missing, invalid or duplicate stages and legacy type before dispatch", async () => {
    const { service, sent } = fixture([{ buyStages: [{ stage: 1, amount: 0.01 }] }]);
    const controller = Object.create(Controller.prototype);
    const body = { tid: "tid" };
    controller.ctx = { request: { body }, service: { executeSwap: service } };
    await assert.rejects(() => controller.buyToken(), { status: 400 });
    for (const stage of [0, 11, 1.5, "1", "stage1", "first", null, true, {}, [], [1, 11], [1, 1], [1, "all"], [[1]]]) {
      body.stage = stage;
      await assert.rejects(() => controller.buyToken(), { status: 400 });
    }
    body.stage = 1;
    body.type = "stage1";
    await assert.rejects(() => controller.buyToken(), { status: 400, message: /use stage instead of type/ });
    delete body.stage;
    await assert.rejects(() => controller.buyToken(), { status: 400, message: /use stage instead of type/ });
    assert.deepEqual(sent, []);
  });

  it("rejects single-wallet requests for other stages, all, arrays, or a wallet without stage 1", async () => {
    const { service, wallets, sent } = fixture([
      { buyStages: { stage: 1, amount: 0.01 } },
      { buyStages: { stage: 10, amount: 0.03 } }, {},
    ]);
    const controller = Object.create(Controller.prototype);
    const body = { tid: "tid", walletAddress: wallets[0].address };
    controller.ctx = { request: { body }, service: { executeSwap: service } };
    for (const stage of [10, "all", "1", "stage1", null, [1, 10], [1]]) {
      body.stage = stage;
      await assert.rejects(() => controller.buyToken(), { status: 400, message: /only supports stage: 1/ });
    }
    delete body.stage;
    body.type = "stage1";
    await assert.rejects(() => controller.buyToken(), { status: 400, message: /use stage instead of type/ });
    await assert.rejects(() => service.buyTokenArr("tid", ["stage1"], wallets[0].address), {
      status: 400, message: /only supports stage1/,
    });
    delete body.type;
    body.stage = 1;
    for (const address of [wallets[1].address, wallets[2].address, Keypair.generate().publicKey.toBase58()]) {
      body.walletAddress = address;
      await assert.rejects(() => controller.buyToken(), { status: 400, message: /stage 1 in buyStages/ });
    }
    body.walletAddress = "";
    await assert.rejects(() => controller.buyToken(), { status: 400, message: /walletAddress/ });
    assert.deepEqual(sent, []);
    body.walletAddress = wallets[0].address;
    await controller.buyToken();
    body.stage = 1;
    await controller.buyToken();
    assert.deepEqual(sent.map(([, orders, type]) => [type, orders[0].buyAmount]), [["stage1", 0.01], ["stage1", 0.01]]);
  });

  it("stops when a stage dispatch fails and does not record an all-success status", async () => {
    const { service, sent, status } = fixture([{ buyStages: [{ stage: 1, amount: 0.01 }, { stage: 10, amount: 0.01 }] }]);
    service.ctx.service.pumpAMM.batchBuyToken = async (...args) => {
      sent.push(args[2]);
      throw new Error("mock send failed");
    };
    await assert.rejects(() => service.buyToken("tid", "all"), /mock send failed/);
    assert.deepEqual(sent, ["stage1"]);
    assert.deepEqual(status, []);
  });

  it("returns only the public wallet summary fields by default through the controller", async () => {
    const single = { stage: 1, amount: 0.01, isAxiom: true };
    const multiple = [{ stage: 10, amount: [0.01, 0.02], buyTimes: 2 }, single];
    const { service, wallets } = fixture([
      { address: "not-the-active-wallet", mainWallet: true, transferAmount: 2, limit: 200000, price: 0,
        fee: 0.00001, privateKey: "test-only", buyStages: single },
      { transferAmount: 0, buyStages: multiple },
      { firstSell: true },
    ]);
    const controller = Object.create(Controller.prototype);
    controller.ctx = { request: { body: { line: 1 } }, service: { executeSwap: service } };
    const original = connection.getBalance;
    const balanceCalls = [];
    connection.getBalance = async (publicKey) => {
      balanceCalls.push(publicKey.toBase58());
      return balanceCalls.length === 1 ? 688_715_348 : 0;
    };
    try {
      await controller.getWallets();
      assert.deepEqual(balanceCalls, wallets.map(({ address }) => address));
      assert.deepEqual(controller.ctx.body, { code: 0, data: [
        { address: wallets[0].address, balance: 0.688715348, mainWallet: true, transferAmount: 2, buyStages: single },
        { address: wallets[1].address, balance: 0, mainWallet: false, transferAmount: 0, buyStages: multiple },
        { address: wallets[2].address, balance: 0, mainWallet: false, transferAmount: null, buyStages: [] },
      ] });
    } finally {
      connection.getBalance = original;
    }
  });

  it("retains internal balance and maximum buy amounts without falling back to a wallet-level amount", async () => {
    const { service } = fixture([
      { buyStages: [{ stage: 10, amount: [0.02, 0.03] }, { stage: 1, amount: 0.01 }] },
      { buyStages: { stage: 1, amount: [0.02, 0.03] } },
      { buyStages: [] },
      { firstSell: true },
    ]);
    const original = connection.getBalance;
    connection.getBalance = async () => 100_000_000;
    try {
      const rows = await service.getWalletsWithBalance(1);
      assert.deepEqual(rows.map(({ buyAmount, buyAmountArr, balance }) => [buyAmount, buyAmountArr, balance]), [
        [0.03, [0.01, 0.02, 0.03], 0.1], [0.03, [0.02, 0.03], 0.1], [0, [], 0.1], [0, [], 0.1],
      ]);
    } finally {
      connection.getBalance = original;
    }
  });
});
