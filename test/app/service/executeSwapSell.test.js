const { strict: assert } = require("node:assert");

process.env.RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
process.env.WSS_RPC_URL = process.env.WSS_RPC_URL || "ws://127.0.0.1:8900";
process.env.JITO_RPC = process.env.JITO_RPC || "http://127.0.0.1:8899";

const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");
const ExecuteSwap = require("../../../app/service/executeSwap");
const ExecuteSwapController = require("../../../app/controller/executeSwap");

describe("executeSwap single-wallet sell", () => {
  it("dispatches a single-wallet sell using positional settings and only the target key", async () => {
    const walletKeypair = Keypair.generate();
    const address = walletKeypair.publicKey.toBase58();
    const unrelatedAddress = Keypair.generate().publicKey.toBase58();
    const service = Object.create(ExecuteSwap.prototype);
    const calls = [];
    const keyLookups = [];
    service.ctx = createLineContext(
      {
        slippage: 0.12,
        needFirstWallet: true,
        firstWallet: { address: Keypair.generate().publicKey.toBase58() },
        walletConfig: [
          { price: 10, isJup: false },
          { price: 20, slippage: 0.05, buyStages: { stage: 10, amount: 0.01, isJup: true } },
        ],
      },
      [
        { address, wid: 5, eid: 7, isActive: true, privateKey: bs58.encode(walletKeypair.secretKey) },
        { address: unrelatedAddress, wid: 2, eid: 7, isActive: true },
      ],
      keyLookups,
    );
    service.ctx.service = {
      pumpfun: { batchSellToken: async (...args) => calls.push(args) },
    };
    service.ctx.model.ExecuteToken = {
      findOne: async () => ({ token: "token-mint", line: 1, amm: "pump" }),
    };
    const markedAddresses = [];
    service.markWalletsAsTransacted = async (addresses) => markedAddresses.push(addresses);

    assert.equal(await service.sellTokenByWallet("tid", address), true);
    assert.deepEqual(markedAddresses, [[address]]);
    assert.deepEqual(keyLookups, [address]);
    assert.equal(calls.length, 1);
    const [mint, wallets, type, percent] = calls[0];
    assert.equal(mint, "token-mint");
    assert.equal(type, "all");
    assert.equal(wallets.length, 1);
    const [wallet] = wallets;
    assert.equal(wallet.address, address);
    assert.equal(wallet.keypair.publicKey.toBase58(), address);
    assert.equal(wallet.price, 20);
    assert.equal(wallet.slippage, 0.12);
    assert.equal(wallet.isJup, true);
    assert.equal(wallet.sellRatio, 1);
    assert.equal(percent, 100);
    assert.equal(Object.hasOwn(wallet, "privateKey"), false);
  });

  it("uses the new line settings for single, staged, and full batch sells", async () => {
    const keypair = Keypair.generate();
    const address = keypair.publicKey.toBase58();
    const first = Keypair.generate();
    const service = Object.create(ExecuteSwap.prototype);
    const trade = { limit: 200000, price: 0, fee: 0.00001, slippage: 0 };
    const line = {
      slippage: 0.1, tradeConfig: trade, needFirstWallet: true,
      firstWallet: { address: first.publicKey.toBase58(), privateKey: bs58.encode(first.secretKey), fee: 0.00002 },
      walletConfig: [{ limit: 300000, price: 10, firstSell: { enable: true, sellRatio: 0.25, price: 99, slippage: 0.2 } }],
    };
    service.ctx = createLineContext(line, [
      { address, wid: 1, eid: 7, isActive: true, privateKey: bs58.encode(keypair.secretKey) },
    ]);
    service.getWallets = async () => [{ address, keypair, publicKey: keypair.publicKey }];
    const single = await service.getWalletWithSellConfig(1, address);
    const [staged] = await service.getWalletsWithSellConfig(1, "first");
    const [firstSell, all] = await service.getWalletsWithSellConfig(1, "all");
    for (const { limit, price, fee, slippage } of [single, staged, all]) {
      assert.deepEqual({ limit, price, fee, slippage }, trade);
    }
    assert.equal(single.sellRatio, 1);
    assert.equal(staged.sellRatio, 0.25);
    assert.equal(all.sellRatio, 1);
    const firstSingle = await service.getWalletWithSellConfig(1, first.publicKey.toBase58());
    for (const wallet of [firstSell, firstSingle]) {
      assert.equal(wallet.slippage, 0);
      assert.equal(wallet.fee, 0.00002);
      assert.equal(wallet.limit, 2000000);
    }
  });

  it("uses default settings when the target has no positional settings", async () => {
    const keypair = Keypair.generate();
    const address = keypair.publicKey.toBase58();
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = createLineContext({}, [
      { address, wid: 1, eid: 7, isActive: true, privateKey: bs58.encode(keypair.secretKey) },
    ]);

    const wallet = await service.getWalletWithSellConfig(1, address, 0.25);
    assert.equal(wallet.address, address);
    assert.equal(wallet.sellRatio, 0.25);
    assert.equal(wallet.slippage, undefined);
  });

  it("rejects an inactive or out-of-batch wallet without looking up its key", async () => {
    const inactiveAddress = Keypair.generate().publicKey.toBase58();
    const oldAddress = Keypair.generate().publicKey.toBase58();
    const service = Object.create(ExecuteSwap.prototype);
    const keyLookups = [];
    service.ctx = createLineContext({}, [
      { address: inactiveAddress, wid: 1, eid: 7, isActive: false },
      { address: oldAddress, wid: 1, eid: 6, isActive: true },
    ], keyLookups);

    for (const address of [inactiveAddress, oldAddress]) {
      await assert.rejects(
        () => service.getWalletWithSellConfig(1, address),
        /Active sell wallet not found for line 1/,
      );
    }
    assert.deepEqual(keyLookups, []);
  });

  it("fails clearly for missing or mismatched keys on the selected wallet", async () => {
    const address = Keypair.generate().publicKey.toBase58();
    const service = Object.create(ExecuteSwap.prototype);
    const record = { address, wid: 1, eid: 7, isActive: true };
    service.ctx = createLineContext({}, [record]);

    await assert.rejects(
      () => service.getWalletWithSellConfig(1, address),
      /sell wallet private key is missing or invalid/,
    );
    record.privateKey = bs58.encode(Keypair.generate().secretKey);
    await assert.rejects(
      () => service.getWalletWithSellConfig(1, address),
      /Wallet private key does not match address/,
    );
  });

  it("uses the first wallet only if it is enabled and is the target", async () => {
    const keypair = Keypair.generate();
    const address = keypair.publicKey.toBase58();
    const line = { needFirstWallet: false, firstWallet: { address } };
    const service = Object.create(ExecuteSwap.prototype);
    const keyLookups = [];
    service.ctx = createLineContext(line, [], keyLookups);

    await assert.rejects(
      () => service.getWalletWithSellConfig(1, address),
      /Active sell wallet not found/,
    );
    line.needFirstWallet = true;
    await assert.rejects(
      () => service.getWalletWithSellConfig(1, address),
      /First wallet private key is missing or invalid/,
    );
    line.firstWallet.privateKey = bs58.encode(keypair.secretKey);
    const wallet = await service.getWalletWithSellConfig(1, address);
    assert.equal(wallet.isFirstWallet, true);
    assert.equal(wallet.keypair.publicKey.toBase58(), address);
    assert.deepEqual(keyLookups, []);
  });

  it("sells only the selected Pump.fun wallet at 100% through the controller without a buy stage or type", async () => {
    const walletAddress = Keypair.generate().publicKey.toBase58();
    const wallet = { address: walletAddress, sellRatio: 1 };
    const calls = [];
    const markedAddresses = [];
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteToken: {
          findOne: async () => ({ token: "token-mint", line: 1, amm: "pump" }),
        },
      },
      service: {
        pumpfun: {
          batchSellToken: async (...args) => calls.push(args),
        },
      },
    };
    service.markWalletsAsTransacted = async (addresses) => markedAddresses.push(addresses);
    service.getWalletWithSellConfig = async (line, address, sellRatio) => {
      assert.equal(line, 1);
      assert.equal(address, walletAddress);
      assert.equal(sellRatio, 1);
      return wallet;
    };
    service.getWalletsWithSellConfig = async () => {
      throw new Error("single-wallet sell must not load every wallet");
    };

    const controller = Object.create(ExecuteSwapController.prototype);
    controller.ctx = {
      request: { body: { tid: "tid", walletAddress } },
      service: { executeSwap: service },
    };
    await controller.sellToken();

    assert.deepEqual(controller.ctx.body, { code: 0, data: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "token-mint");
    assert.deepEqual(calls[0][1], [wallet]);
    assert.equal(calls[0][2], "all");
    assert.equal(calls[0][3], 100);
    assert.deepEqual(markedAddresses, [[walletAddress]]);
  });

  it("rejects an invalid sell percentage before loading the token", async () => {
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = {
      model: {
        ExecuteToken: {
          findOne: async () => {
            throw new Error("token should not be loaded");
          },
        },
      },
    };

    for (const percent of [25, 101]) {
      await assert.rejects(() => service.sellTokenByWallet("tid", "wallet", percent), {
        status: 400,
        message: /only supports 100 percent/,
      });
    }
  });
});

function createLineContext(lineData, walletRecords, keyLookups = []) {
  const activeFilter = { eid: 7, isActive: true };
  const findActive = () => walletRecords.filter(
    (wallet) => wallet.eid === activeFilter.eid && wallet.isActive === true,
  );
  const primaryRead = (getResult) => ({
    read: (preference) => {
      assert.equal(preference, "primary");
      return { lean: async () => getResult() };
    },
  });

  return {
    model: {
      ExecuteData: {
        findOne: (filter) => {
          assert.deepEqual(filter, { line: 1, active: true });
          return primaryRead(() => ({ eid: activeFilter.eid }));
        },
      },
      ExecuteLine: {
        findOne: (filter) => {
          assert.deepEqual(filter, { lineId: 1 });
          return { lean: async () => lineData };
        },
      },
      ExecuteWallet: {
        find: (filter) => {
          assert.deepEqual(filter, activeFilter);
          return {
            select: (fields) => {
              assert.equal(fields, "address");
              return {
                sort: (order) => {
                  assert.deepEqual(order, { wid: 1, _id: 1 });
                  return primaryRead(() => findActive()
                    .sort((left, right) => left.wid - right.wid)
                    .map(({ address }) => ({ address })));
                },
              };
            },
          };
        },
        findOne: (filter) => {
          assert.deepEqual(filter, { ...activeFilter, address: filter.address });
          keyLookups.push(filter.address);
          return {
            select: (fields) => {
              assert.equal(fields, "privateKey");
              return primaryRead(() => {
                const wallet = findActive().find(({ address }) => address === filter.address);
                return wallet ? { privateKey: wallet.privateKey } : null;
              });
            },
          };
        },
      },
    },
  };
}
