"use strict";

const assert = require("node:assert/strict");
const { PublicKey, ComputeBudgetProgram, TransactionMessage, VersionedTransaction } = require("@solana/web3.js");
const { ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } = require("@solana/spl-token");
const bs58 = require("bs58");
const { PumpFunSDK } = require("../../../app/libs/pumpfun/pumpfun");
const { isConfirmedSwap } = require("../../../app/utils/solanaRpc");

const accounts = [
  "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf",
  "CmfpcXKdJfKrHo7ZsyjHz9x4V8iwwiiw7vANqFyupump",
  "So11111111111111111111111111111111111111112",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "DMwnY7BmVEmBMDWU4dZqxYPRTetUmjGfHufx8q3qD1G8",
  "5QyHJfMedv2csGpGd6C8Py7TN3PXH77FwAZrJLLoLWHY",
  "AJkxVReVuoLXNwqahSNVYFe4HZKX8B44Lav4cyzQ6Pjj",
  "GoGqFegjm5b4RCpWzjRBfNsXaTC1VuGhBWiMvSWgqf3H",
  "CJkRa6xxMU5QZdNUdyz1fhZ7jvx2UU5BcK61kwLXhTHT",
  "H7VCv5yGaixWJtFqhDdQ6aCZzuctfw2Au81vyGfUUt8Z",
  "r1xTUi1TJBU1WJjKLibHnVYjx6V3fVwzzFezThGJhva",
  "8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt",
  "5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD",
  "11111111111111111111111111111111",
  "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
];
const keys = accounts.map((address) => new PublicKey(address));
const [globalKey, mint, , , , curveKey, , , user] = keys;
const buyData = "2ZvbPRgUdew93EmkhFLcvKiiKh6g2kMpEum";
const sellData = "3c5s1W8njd3FogZvn5yKas59x6YKV685M";
const creator = new PublicKey("2UJtHqiXGZAmdPcVVTpGDieyGDS8ztWhyPxnG1zD33HS");
const feeRecipient = new PublicKey("2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp");
const fees = { unitLimit: 250000, unitPrice: 250000 };
const supply = 1_000_000_000_000_000n;

function fixture({ selling = false, cashback = false, legacyToken = false, hasAta = false, quoteMint, complete = false, nearMigration = false, mayhem = false, rpcCommitment = "processed" } = {}) {
  const tokenProgram = legacyToken ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID;
  const mintData = Buffer.alloc(82);
  mintData.writeBigUInt64LE(supply, 36);
  mintData[44] = 6;
  mintData[45] = 1;
  const curve = Buffer.alloc(166);
  Buffer.from("17b7f83760d8ac60", "hex").copy(curve);
  curve.writeBigUInt64LE(selling ? 1_026_757_956_353_662n : 1_027_081_517_878_260n, 8);
  curve.writeBigUInt64LE(selling ? 31_351_109_297n : 31_341_232_755n, 16);
  curve.writeBigUInt64LE(nearMigration ? 1_000_000n : 747_181_517_878_260n, 24);
  curve.writeBigUInt64LE(nearMigration ? 85_000_000_000n : 1_341_232_755n, 32);
  curve.writeBigUInt64LE(supply, 40);
  curve[48] = Number(complete);
  creator.toBuffer().copy(curve, 49);
  curve[81] = Number(mayhem);
  curve[82] = Number(cashback);
  if (quoteMint) quoteMint.toBuffer().copy(curve, 83);
  const global = Buffer.alloc(1088);
  Buffer.from("a7e8e8b1c86c727f", "hex").copy(global);
  feeRecipient.toBuffer().copy(global, 41);
  const feeConfig = Buffer.alloc(4097);
  Buffer.from("8f3492bbdb7b4c9b", "hex").copy(feeConfig);
  feeConfig.writeUInt32LE(1, 65); // one market-cap tier with threshold 0
  feeConfig.writeBigUInt64LE(95n, 93);
  feeConfig.writeBigUInt64LE(30n, 101);
  const curveAta = getAssociatedTokenAddressSync(mint, curveKey, true, tokenProgram);
  const userAta = getAssociatedTokenAddressSync(mint, user, false, tokenProgram);
  const curveAtaData = Buffer.alloc(165);
  mint.toBuffer().copy(curveAtaData);
  curveKey.toBuffer().copy(curveAtaData, 32);
  curveAtaData.writeBigUInt64LE(supply, 64);
  curveAtaData[108] = 1;
  const infos = new Map([
    [mint.toBase58(), { data: mintData, owner: tokenProgram }],
    [curveKey.toBase58(), { data: curve, owner: keys[16] }],
    [globalKey.toBase58(), { data: global, owner: keys[16] }],
    [accounts[12], { data: feeConfig }],
    [curveAta.toBase58(), { data: curveAtaData, owner: tokenProgram }],
    ...(hasAta ? [[userAta.toBase58(), { owner: tokenProgram }]] : []),
  ]);
  const connection = {
    async getAccountInfo(key, commitment) {
      assert.equal(commitment, rpcCommitment);
      return infos.get(key.toBase58()) || null;
    },
    async getMultipleAccountsInfo(requested, commitment) {
      assert.equal(commitment, rpcCommitment);
      return requested.map((key) => infos.get(key.toBase58()) || null);
    },
  };
  return new PumpFunSDK({ connection });
}

function assertSample(ix, data) {
  assert(ix.programId.equals(keys[16]));
  assert.equal(bs58.encode(ix.data), data);
  assert.deepEqual(ix.keys.map((key) => key.pubkey.toBase58()), accounts);
  assert.deepEqual(ix.keys.map((key) => key.isSigner), accounts.map((_, i) => i === 8));
  assert.deepEqual(ix.keys.map((key) => key.isWritable), accounts.map((_, i) => i >= 5 && i <= 11 || i === 13));
}

describe("Pump.fun SOL curve V3", () => {
  it("builds the exact quote-in buy sample with compute budgets and a missing base ATA", async () => {
    const tx = await fixture().buy(user, mint, 10_000_000n, 4000n, fees, "processed");
    const [limit, price, ata, trade] = tx.instructions;
    assert.equal(tx.instructions.length, 4);
    assert(limit.programId.equals(ComputeBudgetProgram.programId));
    assert(price.programId.equals(ComputeBudgetProgram.programId));
    assert(ata.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID));
    assert(ata.keys[1].pubkey.equals(keys[9]));
    assert(ata.keys[5].pubkey.equals(TOKEN_2022_PROGRAM_ID));
    assert.deepEqual([...ata.data], [1]);
    assertSample(trade, buyData);
    const unsigned = new VersionedTransaction(new TransactionMessage({
      payerKey: user, recentBlockhash: accounts[14], instructions: tx.instructions,
    }).compileToV0Message());
    assert(unsigned.serialize().length <= 1232);
  });

  it("builds the exact sell sample with the post-fee slippage floor", async () => {
    const tx = await fixture({ selling: true }).sell(user, mint, 323_561_524_598n, 4000n, undefined, "processed");
    assert.equal(tx.instructions.length, 1);
    assertSample(tx.instructions[0], sellData);
  });

  it("uses the mint's real token program and does not recreate an existing base ATA", async () => {
    const tx = await fixture({ legacyToken: true, hasAta: true }).getQuickBuyInstructions(
      user, mint, creator, 10_000_000n, 4000n, fees, "processed",
    );
    assert.equal(tx.instructions.length, 3);
    const trade = tx.instructions.at(-1);
    assert(trade.keys[3].pubkey.equals(TOKEN_PROGRAM_ID));
    assert(trade.keys[4].pubkey.equals(TOKEN_PROGRAM_ID));
    assert(trade.keys[9].pubkey.equals(getAssociatedTokenAddressSync(mint, user)));
    assert.equal(bs58.encode(trade.data), buyData);
  });

  it("applies wallet slippage at exact basis-point precision without a second SDK discount", async () => {
    const bps = 123n;
    const buy = (slippage) => fixture({ hasAta: true }).buy(user, mint, 10_000_000n, slippage, undefined, "processed");
    const undiscountedBuy = (await buy(0n)).instructions[0].data.readBigUInt64LE(16);
    const discountedBuy = (await buy(bps)).instructions[0];
    assert.equal(discountedBuy.data.readBigUInt64LE(8), 10_000_000n);
    assert.equal(discountedBuy.data.readBigUInt64LE(16), undiscountedBuy * (10_000n - bps) / 10_000n);
    const sell = await fixture({ selling: true }).sell(user, mint, 323_561_524_598n, bps, undefined, "processed");
    assert.equal(sell.instructions[0].data.readBigUInt64LE(16), 9_753_083n * (10_000n - bps) / 10_000n);
  });

  it("uses the SDK's minimum of one base unit for buys at 100% slippage", async () => {
    const tx = await fixture({ hasAta: true, rpcCommitment: "finalized" }).buy(user, mint, 10_000_000n, 10_000n);
    assert.equal(tx.instructions[0].data.readBigUInt64LE(16), 1n);
  });

  it("preserves an explicit sell minimum on a WSOL-mint SOL curve without creating a quote ATA", async () => {
    const sdk = fixture({ selling: true, legacyToken: true, quoteMint: NATIVE_MINT, rpcCommitment: "confirmed" });
    const tx = await sdk.getSellInstructions(user, mint, feeRecipient, 323_561_524_598n, 5_851_849n);
    assert.equal(tx.instructions.length, 1);
    const [trade] = tx.instructions;
    assert.equal(bs58.encode(trade.data), sellData);
    assert(trade.keys[2].pubkey.equals(NATIVE_MINT));
    assert(trade.keys[3].pubkey.equals(TOKEN_PROGRAM_ID));
    assert(trade.keys[4].pubkey.equals(TOKEN_PROGRAM_ID));
    assert(trade.keys[9].pubkey.equals(getAssociatedTokenAddressSync(mint, user)));
  });

  it("preserves the legacy fixed-output buy layout for wrapper routes", async () => {
    const trade = (await fixture().buyLegacy(user, mint, 10_000_000n, 4000n, fees, "processed")).instructions.at(-1);
    assert.equal(trade.data.subarray(0, 8).toString("hex"), "66063d1201daebea");
    assert.equal(trade.data.readBigUInt64LE(16), 14_000_000n);
    assert.equal(trade.keys.length, 18);
    assert(trade.keys[3].pubkey.equals(curveKey));
    assert(trade.keys[6].pubkey.equals(user));
  });

  it("quotes both legs of a completing non-Mayhem V3 buy", async () => {
    const tx = await fixture({ nearMigration: true, hasAta: true }).buy(user, mint, 10_000_000n, 4000n, undefined, "processed");
    const trade = tx.instructions[0];
    assert(trade.data.readBigUInt64LE(16) > 1_000_000n);
    assert.equal(trade.data[24], 0);
  });

  it("keeps cashback coins on V2, and rejects non-SOL or graduated curves on the direct route", async () => {
    const sdk = fixture({ cashback: true, hasAta: true });
    const buy = await sdk.buy(user, mint, 10_000_000n, 4000n, undefined, "processed");
    const sell = await sdk.sell(user, mint, 323_561_524_598n, 4000n, undefined, "processed");
    assert.equal(buy.instructions[0].data.subarray(0, 8).toString("hex"), "b817ee6167c5d33d");
    assert.equal(sell.instructions[0].data.subarray(0, 8).toString("hex"), "5df6823ce7e940b2");
    assert(buy.instructions[0].keys[13].pubkey.equals(user));
    assert(sell.instructions[0].keys[13].pubkey.equals(user));
    assert(buy.instructions[0].keys[6].pubkey.equals(feeRecipient));
    assert.equal(buy.instructions[0].data.readBigUInt64LE(16), 10_000_000n);
    const directBuy = (options, amount = 10_000_000n) => fixture(options).buy(user, mint, amount, 4000n, undefined, "processed");
    await assert.rejects(directBuy({ quoteMint: mint }), /cannot trade quote mint/);
    await assert.rejects(directBuy({ complete: true }), /Curve is complete/);
    await assert.rejects(directBuy({}, 0n), /positive u64/);
  });

  it("recognizes direct and CPI V3 swaps only for the trader at account index 8", () => {
    const transaction = (data, swapAccounts, inner, err = null) => {
      const ix = { programId: accounts[16], data, accounts: swapAccounts };
      return {
        meta: { err, innerInstructions: inner ? [{ instructions: [ix] }] : [] },
        transaction: { message: { accountKeys: [{ pubkey: accounts[8], signer: true }], instructions: inner ? [] : [ix] } },
      };
    };
    assert(isConfirmedSwap(transaction(buyData, accounts, true), accounts[8]));
    assert(isConfirmedSwap(transaction(sellData, accounts, false), accounts[8]));
    const wrongTrader = [...accounts];
    [wrongTrader[6], wrongTrader[8]] = [wrongTrader[8], wrongTrader[6]];
    assert(!isConfirmedSwap(transaction(buyData, wrongTrader, false), accounts[8]));
    assert(!isConfirmedSwap(transaction(sellData, accounts, true, { InstructionError: [0, 1] }), accounts[8]));
  });
});
