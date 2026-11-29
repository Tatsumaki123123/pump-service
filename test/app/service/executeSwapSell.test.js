const { strict: assert } = require("node:assert");

process.env.RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
process.env.WSS_RPC_URL = process.env.WSS_RPC_URL || "ws://127.0.0.1:8900";
process.env.JITO_RPC = process.env.JITO_RPC || "http://127.0.0.1:8899";

const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");
const ExecuteSwap = require("../../../app/service/executeSwap");

describe("executeSwap single-wallet sell", () => {
  it("builds only the requested active wallet without decoding an unrelated first wallet", async () => {
    const walletKeypair = Keypair.generate();
    const walletAddress = walletKeypair.publicKey.toBase58();
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = createLineContext(
      {
        lineId: 1,
        needFirstWallet: true,
        firstWallet: { address: Keypair.generate().publicKey.toBase58() },
        walletConfig: [
          {
            address: walletAddress,
            privateKey: bs58.encode(walletKeypair.secretKey),
          },
        ],
      },
      [
        {
          address: walletAddress,
          privateKey: bs58.encode(walletKeypair.secretKey),
        },
      ],
    );

    const wallet = await service.getWalletWithSellConfig(1, walletAddress, 0.25);

    assert.equal(wallet.address, walletAddress);
    assert.equal(wallet.keypair.publicKey.toBase58(), walletAddress);
    assert.equal(wallet.sellRatio, 0.25);
  });

  it("fails clearly when the selected wallet has no private key", async () => {
    const walletAddress = Keypair.generate().publicKey.toBase58();
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = createLineContext(
      {
        lineId: 1,
        needFirstWallet: false,
        walletConfig: [{ address: walletAddress }],
      },
      [{ address: walletAddress }],
    );

    await assert.rejects(
      () => service.getWalletWithSellConfig(1, walletAddress),
      /sell wallet private key is missing or invalid/,
    );
  });

  it("rejects a first wallet without a private key with a clear error", async () => {
    const firstWalletAddress = Keypair.generate().publicKey.toBase58();
    const service = Object.create(ExecuteSwap.prototype);
    service.ctx = createLineContext(
      {
        lineId: 1,
        needFirstWallet: true,
        firstWallet: { address: firstWalletAddress },
        walletConfig: [],
      },
      [],
    );

    await assert.rejects(
      () => service.getWalletWithSellConfig(1, firstWalletAddress),
      /First wallet private key is missing or invalid/,
    );
  });

  it("sells the selected Pump.fun wallet at the requested percentage", async () => {
    const walletAddress = Keypair.generate().publicKey.toBase58();
    const wallet = { address: walletAddress, sellRatio: 0.25 };
    const calls = [];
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
    service.getWalletWithSellConfig = async (line, address, sellRatio) => {
      assert.equal(line, 1);
      assert.equal(address, walletAddress);
      assert.equal(sellRatio, 0.25);
      return wallet;
    };
    service.getWalletsWithSellConfig = async () => {
      throw new Error("single-wallet sell must not load every wallet");
    };

    const result = await service.sellTokenByWallet("tid", walletAddress, 25);

    assert.equal(result, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "token-mint");
    assert.deepEqual(calls[0][1], [wallet]);
    assert.equal(calls[0][2], "");
    assert.equal(calls[0][3], 25);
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

    await assert.rejects(
      () => service.sellTokenByWallet("tid", "wallet", 101),
      /sell percent must be greater than 0 and less than or equal to 100/,
    );
  });
});

function createLineContext(lineData, walletConfigs) {
  return {
    model: {
      ExecuteData: {
        findOne: () => ({
          read: () => ({ lean: async () => ({ eid: 1 }) }),
        }),
      },
      ExecuteLine: {
        findOne: () => {
          const result = {
            ...lineData,
            walletConfig: lineData.walletConfig || walletConfigs,
          };
          return {
            lean: async () => result,
            then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
          };
        },
      },
    },
  };
}
