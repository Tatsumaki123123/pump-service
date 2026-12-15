"use strict";

const { strict: assert } = require("node:assert");
const bs58 = require("bs58");
const { Keypair, PublicKey, SendTransactionError, TransactionMessage } = require("@solana/web3.js");
const {
  AccountLayout, AccountState, MintLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID, decodeTransferCheckedInstruction, getAssociatedTokenAddressSync,
} = require("@solana/spl-token");

process.env.RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
process.env.WSS_RPC_URL = process.env.WSS_RPC_URL || "ws://127.0.0.1:8900";
process.env.JITO_RPC = process.env.JITO_RPC || "http://127.0.0.1:8899";

const WalletAdmin = require("../../../app/service/walletAdmin");
const ExecuteSwap = require("../../../app/service/executeSwap");
const ExecuteSwapController = require("../../../app/controller/executeSwap");
const registerRoutes = require("../../../app/router");

function httpThrow(status, message) {
  throw Object.assign(new Error(message), { status });
}

function query(value, fields, order) {
  return {
    select(selected) { assert.equal(selected, fields); return this; },
    sort(sort) { assert.deepEqual(sort, order); return this; },
    read(preference) { assert.equal(preference, "primary"); return this; },
    async lean() { return value; },
  };
}

function wallet(wid, isActive) {
  const keypair = Keypair.generate();
  return { address: keypair.publicKey.toBase58(), privateKey: bs58.encode(keypair.secretKey), wid, isActive };
}

function fixture(programId = TOKEN_PROGRAM_ID) {
  const main = wallet(2, true);
  const active = wallet(1, true);
  const inactive = wallet(0, false);
  const empty = wallet(3, true);
  const mint = Keypair.generate().publicKey;
  const mintBuffer = Buffer.alloc(MintLayout.span);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 50_000_000_000_000_000n,
    decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, mintBuffer);
  const config = { walletConfig: [{}, { mainWallet: true }, {}] };
  const batch = { eid: 17n, walletsExist: true };
  const walletQueries = [];
  const ownerReads = [];
  const transactions = [];
  const sources = new Map();
  const service = Object.create(WalletAdmin.prototype);
  let locked = false;
  const rpc = {
    async getAccountInfo(pubkey, commitment) {
      assert(pubkey.equals(mint));
      assert.equal(commitment, "confirmed");
      return { owner: programId, data: mintBuffer };
    },
    async getTokenAccountsByOwner(owner, filter, commitment) {
      assert(filter.mint.equals(mint));
      assert.equal(commitment, "confirmed");
      const address = owner.toBase58();
      ownerReads.push(address);
      return { value: sources.get(address) ?? [] };
    },
    async getLatestBlockhash() { return { blockhash: Keypair.generate().publicKey.toBase58() }; },
    async sendTransaction(transaction, options) {
      assert.equal(locked, true);
      locked = false;
      assert.equal(options.skipPreflight, false);
      const signature = bs58.encode(transaction.signatures[0]);
      transactions.push({ ...TransactionMessage.decompile(transaction.message), signature });
      return signature;
    },
    async getSignatureStatuses(signatures) {
      assert.deepEqual(signatures, [transactions.at(-1).signature]);
      return { value: [{ confirmationStatus: "confirmed", err: null }] };
    },
  };
  service.ctx = {
    throw: httpThrow,
    model: {
      ExecuteLine: { findOne(filter) {
        assert.deepEqual(filter, { lineId: 1 });
        return {
          select(fields) {
            assert(["_id", "walletConfig"].includes(fields));
            return query(fields === "_id" ? { _id: "line-1" } : config);
          },
        };
      } },
      ExecuteWallet: { find(filter) {
        assert.equal(filter.eid, 17n);
        walletQueries.push(filter);
        const all = [inactive, active, main, empty];
        const selected = filter.address ? all.filter(({ address }) => filter.address.$in.includes(address)) : all;
        return query(selected, "address wid isActive +privateKey", { wid: 1, _id: 1 });
      } },
    },
    service: { executeSwap: {
      async getExecuteData(line) { assert.equal(line, 1); return batch; },
      async withBossFundsLock(line, action, options) {
        assert.equal(line, 1);
        assert.deepEqual(options, { waitMs: 0 });
        return action(async () => { locked = true; });
      },
    } },
  };
  const sweepUnderLock = service.sweepTokenUnderLock.bind(service);
  service.sweepTokenUnderLock = (line, token, assertLock, options) =>
    sweepUnderLock(line, token, assertLock, { ...options, rpc });
  function source(w, amount, state = AccountState.Initialized) {
    const pubkey = Keypair.generate().publicKey;
    const data = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({ mint, owner: new PublicKey(w.address), amount, state,
      delegateOption: 0, delegate: PublicKey.default, isNativeOption: 0, isNative: 0n,
      delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
    sources.set(w.address, [...(sources.get(w.address) ?? []), { pubkey, account: { owner: programId, data } }]);
    return pubkey;
  }
  return { service, config, batch, rpc, mint, active, inactive, main, empty, walletQueries, ownerReads, transactions, source,
    run: (options) => service.sweepToken(1, mint.toBase58(), options) };
}

function controllerWith(ctx, service) {
  return Object.assign(Object.create(ExecuteSwapController.prototype), {
    ctx: { throw: httpThrow, request: { body: {} }, set() {},
      get() { assert.fail("Sweep and wallet configuration must not read authorization headers"); },
      service: { walletAdmin: service }, ...ctx },
  });
}

describe("wallet token sweep", () => {
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    it(`consolidates each account with exact amounts under ${programId.toBase58()}`, async () => {
      const f = fixture(programId);
      const amounts = [9_007_199_254_740_993n, 11n, 5n];
      const expectedAccounts = [f.source(f.inactive, amounts[0]), f.source(f.active, amounts[1]), f.source(f.active, amounts[2])];
      f.source(f.main, 99n);
      f.source(f.empty, 0n);
      delete f.empty.privateKey;
      const result = await f.run();
      const owner = new PublicKey(f.main.address);
      const destination = getAssociatedTokenAddressSync(f.mint, owner, false, programId);
      assert.deepEqual(f.ownerReads, [f.inactive.address, f.active.address, f.empty.address]);
      assert.deepEqual([result.mainWallet, result.destinationTokenAccount, result.eid], [f.main.address, destination.toBase58(), "17"]);
      assert.deepEqual([result.success, result.skipped, result.failed, result.partial, result.unconfirmed], [2, 1, 0, 0, 0]);
      assert.equal(result.totalDebitedRaw, amounts.reduce((a, b) => a + b).toString());
      assert.equal(JSON.stringify(result).includes(f.active.privateKey), false);
      assert.equal(f.transactions.length, 3);
      f.transactions.forEach(({ instructions, payerKey, signature }, index) => {
        assert.equal(payerKey.toBase58(), index === 0 ? f.inactive.address : f.active.address);
        assert.equal(instructions.length, 2);
        const [create, transfer] = instructions;
        assert(create.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID));
        assert.equal(create.data[0], 1);
        assert(create.keys[2].pubkey.equals(owner));
        const decoded = decodeTransferCheckedInstruction(transfer, programId);
        assert(decoded.keys.source.pubkey.equals(expectedAccounts[index]));
        assert(decoded.keys.mint.pubkey.equals(f.mint));
        assert(decoded.keys.destination.pubkey.equals(destination));
        assert.equal(decoded.data.amount, amounts[index]);
        assert.equal(decoded.data.decimals, 6);
        assert(result.list.flatMap((item) => item.accounts).some((account) => account.signature === signature));
      });
    });
  }

  it("sweeps only selected sources to an active non-main target without consulting walletConfig", async () => {
    const f = fixture(TOKEN_2022_PROGRAM_ID);
    f.config.walletConfig = [];
    const mainAccount = f.source(f.main, 17n);
    const inactiveAccount = f.source(f.inactive, 29n);
    f.source(f.empty, 51n);
    f.source(f.active, 63n);
    const sources = [f.main.address, f.inactive.address];
    const target = f.active.address;
    const result = await f.run({ sourceWalletAddresses: sources, targetWalletAddress: target });
    const destination = getAssociatedTokenAddressSync(f.mint, new PublicKey(target), false, TOKEN_2022_PROGRAM_ID);
    assert.deepEqual(f.walletQueries, [{ eid: 17n, address: { $in: [...sources, target] } }]);
    assert.deepEqual(f.ownerReads, sources);
    assert.deepEqual(result.list.map((item) => item.address), sources);
    assert.equal(result.targetWalletAddress, target);
    assert.equal(Object.hasOwn(result, "mainWallet"), false);
    assert.equal(result.destinationTokenAccount, destination.toBase58());
    assert.deepEqual([result.total, result.success, result.totalDebitedRaw], [2, 2, "46"]);
    assert.equal(f.transactions.length, 2);
    f.transactions.forEach(({ instructions, payerKey }, index) => {
      assert.equal(payerKey.toBase58(), sources[index]);
      const transfer = decodeTransferCheckedInstruction(instructions[1], TOKEN_2022_PROGRAM_ID);
      assert(transfer.keys.source.pubkey.equals([mainAccount, inactiveAccount][index]));
      assert(transfer.keys.destination.pubkey.equals(destination));
    });
  });

  it("rejects incomplete, empty, invalid, duplicate, or self-directed selection before locking", async () => {
    const f = fixture();
    const source = f.active.address;
    const target = f.empty.address;
    f.service.ctx.service.executeSwap.withBossFundsLock = () => assert.fail("invalid selection must not lock");
    for (const [selection, message] of [
      [{ sourceWalletAddresses: [source] }, /targetWalletAddress is required/],
      [{ targetWalletAddress: target }, /non-empty array/],
      [{ sourceWalletAddresses: null, targetWalletAddress: target }, /non-empty array/],
      [{ sourceWalletAddresses: [], targetWalletAddress: target }, /non-empty array/],
      [{ sourceWalletAddresses: [source], targetWalletAddress: null }, /targetWalletAddress is required/],
      [{ sourceWalletAddresses: [source], targetWalletAddress: "invalid" }, /targetWalletAddress is invalid/],
      [{ sourceWalletAddresses: ["invalid"], targetWalletAddress: target }, /sourceWalletAddresses\[0\] is invalid/],
      [{ sourceWalletAddresses: [source, ` ${source} `], targetWalletAddress: target }, /duplicate/],
      [{ sourceWalletAddresses: [target], targetWalletAddress: target }, /must not contain targetWalletAddress/],
    ]) {
      await assert.rejects(() => f.run(selection), { status: 400, message });
    }
  });

  it("validates every selected wallet before accessing RPC or transferring", async () => {
    const f = fixture();
    const outsideBatch = wallet(4, true).address;
    f.rpc.getAccountInfo = () => assert.fail("must validate selection before RPC");
    for (const [target, sources, message] of [
      [outsideBatch, [f.active.address], /active execution wallet/],
      [f.inactive.address, [f.active.address], /active execution wallet/],
      [f.main.address, [f.active.address, outsideBatch], /is not in the current batch/],
    ]) {
      await assert.rejects(() => f.run({ sourceWalletAddresses: sources, targetWalletAddress: target }), { status: 409, message });
    }
    assert.deepEqual(f.ownerReads, []);
    assert.deepEqual(f.transactions, []);
  });

  it("rejects ambiguous configuration or an unavailable recipient before RPC", async () => {
    for (const [change, message] of [
      [(f) => { f.config.walletConfig = [{}, {}, {}]; }, /exactly one/],
      [(f) => { f.config.walletConfig[0].mainWallet = true; }, /multiple/],
      [(f) => { f.config.walletConfig[1].mainWallet = "true"; }, /must be a boolean/],
      [(f) => { f.main.isActive = false; }, /wallet count/],
      [(f) => { f.main.privateKey = f.active.privateKey; }, /Main wallet key/],
      [(f) => { f.batch.walletsExist = false; }, /No initialized/],
    ]) {
      const f = fixture();
      change(f);
      f.rpc.getAccountInfo = () => assert.fail("must validate the main wallet before RPC");
      await assert.rejects(f.run, { status: 409, message });
    }
  });

  it("reports known failures, skipped wallets, and partial completion without treating RPC errors as zero balances", async () => {
    const f = fixture();
    f.source(f.inactive, 7n, AccountState.Frozen);
    f.source(f.inactive, 12n);
    f.source(f.active, 9n);
    const send = f.rpc.sendTransaction;
    f.rpc.sendTransaction = async (...args) => {
      if (f.transactions.length) throw new SendTransactionError({
        action: "simulate", signature: "", transactionMessage: "Insufficient funds for rent",
      });
      return send(...args);
    };
    const getAccounts = f.rpc.getTokenAccountsByOwner;
    f.rpc.getTokenAccountsByOwner = (owner, ...args) => owner.toBase58() === f.empty.address
      ? Promise.reject(new Error("RPC unavailable")) : getAccounts(owner, ...args);
    const result = await f.run();
    assert.deepEqual([result.partial, result.failed, result.skipped], [1, 2, 0]);
    assert.equal(result.totalDebitedRaw, "12");
    assert.match(result.list[0].accounts[0].message, /frozen/);
    assert.match(result.list[1].accounts[0].message, /Insufficient funds/);
    assert.match(result.list[2].message, /Unable to read/);
  });

  it("rejects a non-mint account without reading source wallets", async () => {
    const f = fixture();
    f.rpc.getAccountInfo = async () => ({ owner: TOKEN_PROGRAM_ID, data: Buffer.alloc(0) });
    await assert.rejects(f.run, { status: 400, message: /not a valid mint account/ });
    assert.deepEqual(f.ownerReads, []);
  });

  it("distinguishes an on-chain failure from missing confirmation", async () => {
    const f = fixture();
    f.source(f.inactive, 12n);
    f.source(f.active, 9n);
    f.rpc.getSignatureStatuses = async () => {
      if (f.transactions.length === 1) return { value: [{ confirmationStatus: "confirmed", err: "InstructionError" }] };
      throw new Error("RPC unavailable");
    };
    const result = await f.run();
    assert.deepEqual([result.failed, result.unconfirmed, result.totalDebitedRaw], [1, 1, "0"]);
    assert.match(result.list[0].accounts[0].message, /InstructionError/);
    assert.equal(result.list[1].accounts[0].signature, f.transactions[1].signature);
  });

  it("retains the locally derived signature when the send RPC response is lost", async () => {
    const f = fixture();
    f.source(f.active, 9n);
    const send = f.rpc.sendTransaction;
    f.rpc.sendTransaction = async (...args) => {
      await send(...args);
      throw new Error("socket closed");
    };
    const result = await f.run();
    assert.deepEqual([result.unconfirmed, result.totalDebitedRaw, f.transactions.length], [1, "0", 1]);
    assert.equal(result.list[1].accounts[0].signature, f.transactions[0].signature);
    assert.match(result.list[1].accounts[0].message, /check the signature/);
  });

  it("validates the two body parameters and uses the existing wallet-operation lock", async () => {
    const f = fixture();
    const service = f.service;
    service.ctx.service.executeSwap.withBossFundsLock = async (line, action, options) => {
      assert.equal(line, 1);
      assert.deepEqual(options, { waitMs: 0 });
      return action(async () => {});
    };
    service.sweepTokenUnderLock = async (line, mint) => [line, mint.toBase58()];
    for (const [line, token] of [[false, f.mint.toBase58()], [1, "not-a-mint"], [1, undefined]]) {
      await assert.rejects(() => service.sweepToken(line, token), { status: 400 });
    }
    assert.deepEqual(await service.sweepToken("1", f.mint.toBase58()), [1, f.mint.toBase58()]);
    service.ctx.service.executeSwap.withBossFundsLock = async () => {
      throw Object.assign(new Error("locked"), { code: "LINE_OPERATION_LOCKED" });
    };
    await assert.rejects(() => service.sweepToken(1, f.mint.toBase58()), { status: 409 });
  });

  it("keeps the POST route, forwards both modes and rejects mistyped fields", async () => {
    const routeCalls = [];
    const action = ExecuteSwapController.prototype.sweepToken;
    const handlers = new Proxy({ sweepToken: action }, { get: (object, key) => object[key] ?? (() => {}) });
    registerRoutes({ router: { get() {}, post(...args) { routeCalls.push(args); } },
      controller: new Proxy({}, { get: () => handlers }) });
    assert(routeCalls.some(([path, handler]) => path === "/v1/execute/sweepToken" && handler === action));
    const f = fixture();
    const token = f.mint.toBase58();
    const headers = [];
    const controller = controllerWith({ request: { body: { line: 1, token } },
      set(...args) { headers.push(args); } }, f.service);
    await controller.sweepToken();
    assert.equal(controller.ctx.body.code, 0);
    assert.equal(controller.ctx.body.data.mainWallet, f.main.address);
    const selection = { sourceWalletAddresses: [f.active.address], targetWalletAddress: f.empty.address };
    controller.ctx.request.body = { line: 1, token, ...selection };
    await controller.sweepToken();
    assert.equal(controller.ctx.body.data.targetWalletAddress, f.empty.address);
    assert.deepEqual(controller.ctx.body.data.list.map((item) => item.address), [f.active.address]);
    assert.deepEqual(headers, [["Cache-Control", "no-store"], ["Cache-Control", "no-store"]]);
    controller.ctx.request.body = { line: 1, token, sourceWalletAddress: f.active.address, targetWallet: f.empty.address };
    await assert.rejects(() => controller.sweepToken(), { status: 400, message: /Use only/ });
    assert.equal(f.walletQueries.length, 2);
  });

  it("changes the configured recipient without authorization but still rejects duplicate or invalid flags", async () => {
    const f = fixture();
    const old = [{}, { mainWallet: true }];
    const writes = [];
    const executeSwap = Object.create(ExecuteSwap.prototype);
    executeSwap.withBossGenerationLock = async (line, action) => {
      assert.equal(line, 1);
      await action(async () => {});
    };
    const controller = controllerWith({
      service: { walletAdmin: f.service, executeSwap },
      model: { ExecuteLine: {
        findOne: () => query({ walletConfig: old }),
        updateOne: async (filter, update) => { assert.deepEqual(filter, { lineId: 1 }); writes.push(update.$set.walletConfig); },
      } },
    }, f.service);
    const save = (walletConfig) => {
      controller.ctx.request.body = { line: 1, data: JSON.stringify({ walletConfig }) };
      return controller.updateLineData();
    };
    await assert.rejects(() => save([{ mainWallet: true }, { mainWallet: true }]), { status: 400 });
    await assert.rejects(() => save([{ mainWallet: "true" }, {}]), { status: 400 });
    assert.deepEqual(writes, []);
    await save([{ mainWallet: true }, {}]);
    await save([{}, {}]);
    const staged = [{ mainWallet: true, buyStages: [{ stage: 10, amount: 0.01, buyTimes: 2 }] }, {}];
    await save(staged);
    const objectStage = [{ mainWallet: true, buyStages: { stage: 1, amount: 0.01 } }, {}];
    await save(objectStage);
    await assert.rejects(() => save([{ buyStages: { stage: 10 } }]), {
      status: 400,
      message: /amount is required/,
    });
    await assert.rejects(() => save([{ buyStages: [{ stage: 10 }] }]), {
      status: 400,
      message: /amount is required/,
    });
    await assert.rejects(() => save([{ firstBuy: false }]), { status: 400, message: /no longer supported/ });
    assert.deepEqual(writes, [[{ mainWallet: true }, {}], [{}, {}], staged, objectStage]);
  });
});
