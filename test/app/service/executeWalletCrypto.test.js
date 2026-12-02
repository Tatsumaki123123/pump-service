"use strict";

const { strict: assert } = require("node:assert");
const { Keypair, SystemProgram, Transaction } = require("@solana/web3.js");
const mongoose = require("mongoose");
const {
  PASSWORD_ENV, deriveWalletKey, generateWalletPassword, openWalletKeypair,
  sealWalletKeypair, encodeWalletKeypair,
} = require("../../../app/utils/executeWalletCrypto");
const { recover } = require("../../../scripts/execute-wallet-keys");

const EXPORT_ENV = "EXECUTE_WALLET_EXPORT_KEY";

async function withCredentials(action) {
  const prior = { [PASSWORD_ENV]: process.env[PASSWORD_ENV], [EXPORT_ENV]: process.env[EXPORT_ENV] };
  const password = generateWalletPassword();
  const exportKey = generateWalletPassword();
  const key = deriveWalletKey(password);
  process.env[PASSWORD_ENV] = password;
  process.env[EXPORT_ENV] = exportKey;
  try {
    return await action({ key, password, exportKey });
  } finally {
    key.fill(0);
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function readOnlyCollection(rows) {
  return {
    find(filter, options) {
      assert.deepEqual(options.projection, { _id: 0, privateKey: 1 });
      let matches = rows.filter((row) => Object.entries(filter).every(([field, value]) => row[field] === value));
      return {
        limit(count) { matches = matches.slice(0, count); return this; },
        async toArray() { return matches; },
      };
    },
  };
}

function fixture(scope, id, key) {
  const signer = Keypair.generate();
  const address = signer.publicKey.toBase58();
  const field = scope === "boss" ? "bossAddress" : "address";
  return { address, signer, row: {
    _id: id, [field]: address,
    privateKey: key ? sealWalletKeypair(scope, signer, key) : encodeWalletKeypair(signer),
  } };
}

describe("Execute wallet private key storage", () => {
  it("authenticates ciphertext and its scope/address, while preserving usable signing keys", async () => withCredentials(({ key }) => {
    const { signer, address } = fixture("wallet", "a");
    const first = sealWalletKeypair("wallet", signer, key);
    const second = sealWalletKeypair("wallet", signer, key);
    assert.notEqual(first, second);
    assert.ok(!first.includes(encodeWalletKeypair(signer)));
    const opened = openWalletKeypair("wallet", address, first, { key });
    assert.deepEqual(opened.secretKey, signer.secretKey);
    const tx = new Transaction({ recentBlockhash: signer.publicKey.toBase58(), feePayer: signer.publicKey }).add(
      SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }),
    );
    tx.sign(opened);
    assert.equal(tx.verifySignatures(), true);
    const wrongKey = deriveWalletKey(generateWalletPassword());
    const index = first.lastIndexOf(":") + 1;
    const tampered = first.slice(0, index) + (first[index] === "A" ? "B" : "A") + first.slice(index + 1);
    for (const [scope, pubkey, value, actualKey] of [
      ["boss", address, first, key], ["wallet", Keypair.generate().publicKey.toBase58(), first, key],
      ["wallet", address, first, wrongKey], ["wallet", address, tampered, key],
    ]) {
      assert.throws(() => openWalletKeypair(scope, pubkey, value, { key: actualKey }), { code: "WALLET_KEY_DECRYPT" });
    }
    wrongKey.fill(0);
    assert.throws(() => deriveWalletKey("guessable"), { code: "WALLET_KEY_CONFIG" });
    assert.deepEqual(openWalletKeypair("wallet", address, encodeWalletKeypair(signer)).secretKey, signer.secretKey);
  }));

  it("does not serialize privateKey and does not validate new plaintext records", async () => withCredentials(({ key }) => {
    const instance = new mongoose.Mongoose();
    for (const [model, scope] of [["executeData", "boss"], ["executeWallet", "wallet"], ["executeWalletAddress", "pool"], ["executeWalletHistory", "history"]]) {
      const Model = require(`../../../app/model/${model}`)({ mongoose: instance });
      const { signer, row } = fixture(scope, undefined, key);
      const data = { ...row, sourceExecuteWalletId: new mongoose.Types.ObjectId(), line: 1, wid: 1 };
      delete data._id;
      const doc = new Model(data);
      assert.equal(doc.validateSync(), undefined);
      assert.equal(doc.schema.path("privateKey").options.select, false);
      assert.equal(Object.hasOwn(doc.toJSON(), "privateKey"), false);
      assert.equal(Object.hasOwn(doc.toObject(), "privateKey"), false);
      doc.privateKey = encodeWalletKeypair(signer);
      assert.ok(doc.validateSync().errors.privateKey);

      const legacy = Model.hydrate({ ...data, privateKey: doc.privateKey });
      legacy.wid = 2;
      assert.equal(legacy.validateSync(), undefined);
      assert.equal(legacy.isModified("privateKey"), false);
      assert.equal(Object.hasOwn(legacy.toJSON(), "privateKey"), false);
      legacy.privateKey = encodeWalletKeypair(Keypair.generate());
      assert.ok(legacy.validateSync().errors.privateKey);
    }
  }));

  it("recovers legacy and encrypted records without changing storage or prompting for legacy keys", async () => withCredentials(async ({ key, password }) => {
    const boss = fixture("boss", "a");
    const legacy = fixture("wallet", "b");
    const encrypted = fixture("wallet", "c", key);
    const wallets = readOnlyCollection([Object.freeze(legacy.row), Object.freeze(encrypted.row)]);
    const noPrompt = async () => assert.fail("Legacy key must not require an encryption password");
    assert.equal(await recover(readOnlyCollection([Object.freeze(boss.row)]), "boss", "bossAddress", boss.address, noPrompt), boss.row.privateKey);
    assert.equal(await recover(wallets, "wallet", "address", legacy.address, noPrompt), legacy.row.privateKey);
    assert.equal(await recover(wallets, "wallet", "address", encrypted.address, async () => password), encodeWalletKeypair(encrypted.signer));
    const history = readOnlyCollection([
      { address: legacy.address, privateKey: legacy.row.privateKey },
      { address: legacy.address },
      { address: legacy.address, privateKey: sealWalletKeypair("history", legacy.signer, key) },
      { address: legacy.address, privateKey: sealWalletKeypair("history", legacy.signer, key) },
    ]);
    let prompts = 0;
    assert.equal(await recover(history, "history", "address", legacy.address, async () => { prompts++; return password; }), legacy.row.privateKey);
    assert.equal(prompts, 1);
    await assert.rejects(() => recover(history, "history", "address", legacy.address, async () => generateWalletPassword()), { code: "WALLET_KEY_DECRYPT" });
  }));

  it("refuses bad records and wrong passwords in a read-only recovery", async () => withCredentials(async ({ key }) => {
    const legacy = fixture("wallet", "a");
    const encrypted = fixture("wallet", "b", key);
    const wrongPassword = async () => generateWalletPassword();
    const invalidRecord = readOnlyCollection([{ address: legacy.address, privateKey: "bad-value" }]);
    await assert.rejects(() => recover(invalidRecord, "wallet", "address", legacy.address, wrongPassword), { code: "WALLET_KEY_INVALID" });
    await assert.rejects(() => recover(readOnlyCollection([encrypted.row]), "wallet", "address", encrypted.address, wrongPassword), { code: "WALLET_KEY_DECRYPT" });
    await assert.rejects(() => recover(readOnlyCollection([legacy.row, legacy.row]), "wallet", "address", legacy.address, wrongPassword), /not unique/);
    await assert.rejects(() => recover(readOnlyCollection([]), "wallet", "address", legacy.address, wrongPassword), /not found/);
  }));

  it("uses encrypted Boss and wallet records on new and address-pool write paths", async () => withCredentials(async ({ key }) => {
    const BossLifecycle = require("../../../app/service/bossLifecycle");
    const ExecuteSwap = require("../../../app/service/executeSwap");
    const boss = Object.create(BossLifecycle.prototype);
    let savedBoss;
    boss.ctx = { model: { ExecuteData: { create: async ([row]) => { savedBoss = row; return [row]; } } },
      service: { executeSwap: { getNextEid: async () => 1 } } };
    await assert.rejects(() => boss.create(1, null, async () => {}), /created awaiting funds/);
    assert.equal(openWalletKeypair("boss", savedBoss.bossAddress, savedBoss.privateKey, { key, allowLegacy: false }).publicKey.toBase58(), savedBoss.bossAddress);

    const { row, address, signer } = fixture("pool", "p", key);
    const swap = Object.create(ExecuteSwap.prototype);
    const records = [];
    swap.ctx = { model: {
      ExecuteWalletAddress: {
        find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [row] }) }) }),
        findOneAndUpdate: () => ({ select: (fields) => {
          assert.equal(fields, "+privateKey");
          return { lean: async () => row };
        } }),
      },
      ExecuteWallet: { insertMany: async (rows) => records.push(...rows) },
    } };
    swap.fundExecuteWallets = async () => true;
    assert.equal(await swap.generateNewExecuteWallets({ eid: 1 }, signer, [0.1], async () => {}), true);
    assert.equal(await swap.generateWalletsFromAddressPool(1, { eid: 2 }, signer, [0.1], async () => {}), true);
    assert.equal(records.length, 2);
    assert.equal(openWalletKeypair("wallet", records[0].address, records[0].privateKey, { key, allowLegacy: false }).publicKey.toBase58(), records[0].address);
    assert.notEqual(records[1].privateKey, row.privateKey);
    assert.deepEqual(openWalletKeypair("wallet", address, records[1].privateKey, { key, allowLegacy: false }).secretKey, signer.secretKey);
  }));

  it("retains the two authorized export formats but rejects incorrect or storage credentials before querying", async () => withCredentials(async ({ key, password, exportKey }) => {
    const WalletAdmin = require("../../../app/service/walletAdmin");
    const service = Object.create(WalletAdmin.prototype);
    const first = fixture("wallet", "a", key);
    const second = fixture("wallet", "b");
    let queries = 0;
    service.ctx = {
      app: { config: { env: "prod" } },
      model: {
        ExecuteWallet: {
          findOne: (_filter, projection) => {
            queries++;
            assert.equal(projection.privateKey, 1);
            return { lean: async () => first.row };
          },
          find: () => ({ sort: () => ({ lean: async () => [first.row, second.row] }) }),
        },
        ExecuteData: { findOne: (filter) => {
          assert.deepEqual(filter, { line: 1, active: true });
          return { lean: async () => ({ eid: 1 }) };
        } },
      },
    };
    await assert.rejects(() => service.getWalletPrivateKey(first.address, "wrong"), /Invalid key/);
    await assert.rejects(() => service.getWalletPrivateKey(first.address, password), /Invalid key/);
    assert.equal(queries, 0);
    assert.deepEqual(await service.getWalletPrivateKey(first.address, exportKey), {
      address: first.address, privateKey: encodeWalletKeypair(first.signer),
    });
    assert.equal(await service.getWalletPrivateKeys("1", exportKey), `${encodeWalletKeypair(first.signer)}\n${second.row.privateKey}`);
    await assert.rejects(() => service.getWalletPrivateKeys({}, exportKey), /positive integer/);
    const appDataKey = generateWalletPassword();
    const { DEFAULT_WALLET_KEY } = require("../../../app/service/appData");
    let storedKey = appDataKey;
    let appDataReads = 0;
    service.ctx.service = { appData: { getWalletKey: async () => { appDataReads++; return storedKey; } } };
    await assert.rejects(() => service.getWalletPrivateKeys("1", appDataKey), /Invalid key/);
    assert.equal(appDataReads, 0);

    delete process.env[EXPORT_ENV];
    for (const env of ["prod", "local"]) {
      service.ctx.app.config.env = env;
      await assert.rejects(() => service.getWalletPrivateKeys("1", exportKey), /Invalid key/);
      assert.equal(await service.getWalletPrivateKeys("1", appDataKey), `${encodeWalletKeypair(first.signer)}\n${second.row.privateKey}`);
    }
    assert.equal(appDataReads, 4);
    for (const rejected of [DEFAULT_WALLET_KEY, password]) {
      storedKey = rejected;
      await assert.rejects(() => service.getWalletPrivateKey(first.address, rejected), /Invalid key/);
    }
  }));
});
