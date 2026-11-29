const { strict: assert } = require("node:assert");

process.env.RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
process.env.WSS_RPC_URL = process.env.WSS_RPC_URL || "ws://127.0.0.1:8900";
process.env.JITO_RPC = process.env.JITO_RPC || "http://127.0.0.1:8899";

const bs58 = require("bs58");
const { Keypair } = require("@solana/web3.js");
const ExecuteSwap = require("../../../app/service/executeSwap");

describe("executeSwap same-line wallet reuse", () => {
  it("reassigns a recycled address in place and preserves its old batch history", async () => {
    const keypair = Keypair.generate();
    const boss = Keypair.generate();
    const recycledAt = new Date("2026-11-28T12:00:00.000Z");
    const createTime = new Date("2026-11-20T12:00:00.000Z");
    const history = {
      _id: "history-id",
      sourceExecuteWalletId: "canonical-wallet-id",
      address: keypair.publicKey.toBase58(),
      privateKey: bs58.encode(keypair.secretKey),
      eid: 10,
      line: 1,
      wid: 3,
      active: false,
      createTime,
      recycledAt,
    };
    const updates = [];
    let funded;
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
          find: () => ({
            sort: () => ({
              read: () => ({ lean: async () => [history] }),
            }),
          }),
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
    });
    assert.equal(historyUpdates.length, 2);
    assert.deepEqual(historyUpdates[1].update.$unset, {
      reusedByEid: 1,
      reusedByWid: 1,
    });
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
      /Not enough recycled wallets for line 1: need 1, found 0/,
    );
  });
});
