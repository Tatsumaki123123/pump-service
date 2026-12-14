"use strict";

/**
 * Pump App（pump-stables-router）内盘买入构造。
 *
 * program 6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB 的 `bonding_curve_jupiter`
 * 指令干的事是：先把用户的「denomination」代币换成池子的 quote 代币（默认走 Jupiter
 * 的 RouteV2 CPI），再用 quote 去 pump.fun 内盘买币。
 *
 * 指令数据布局（已按链上交易逐字节验证）：
 *   +0   8  bytes  discriminator            = 17ed2e2eafa82fe3
 *   +8   u64       in_amount                （denomination 的输入数量）
 *   +16  u64       min_tokens_out           （内盘买入的最小产出）
 *   +24  u8        side                     1 = 买，0 = 卖
 *   +25  u8        denomination_differs     0 = 直接买（denomination 就是池子 quote），
 *                                           1 = 需要内嵌 swap 指令数据
 *   +26  u32       swap_data_len            内嵌 swap 指令数据长度（直接买时为 0）
 *   +30  bytes     swap_data                内嵌 swap 指令原始数据（这里不用）
 *
 * 账户布局（20 个，顺序固定）：
 *   0..16  pump.fun buy_exact_quote_in_v3 的账户表
 *   17     user_denomination_ata  用户的 denomination 代币 ATA（直买 SOL 时是 WSOL ATA）
 *   18     token_program          denomination 的 token program
 *   19     jupiter_program        Jupiter program（直买时不会用到，但 anchor 账户表要求存在）
 *
 * 因此「直接用 SOL 买入」的做法是：把 SOL 包成 WSOL 放进用户自己的 WSOL ATA，
 * 再把 denomination_differs 置 0 调 router，router 直接拿 WSOL ATA 里的钱打内盘，
 * 最后我们再关掉 WSOL ATA 把剩下的 WSOL（含租金）退还给用户。
 *
 * 关键验证（mainnet simulateTransaction，sigVerify=false）：
 *   20 个账户 + side=1 + denomination_differs=0 + swap_data_len=0
 *   → Program log: Instruction: BondingCurveJupiter / BuyExactQuoteInV3 → 成功
 */

const {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  createCloseAccountInstruction,
} = require("@solana/spl-token");

const PUMP_APP_PROGRAM_ID = new PublicKey(
  "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB",
);
const PUMP_FUN_PROGRAM_ID = new PublicKey(
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
);
const PUMP_FUN_GLOBAL = new PublicKey(
  "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf",
);
const PUMP_FUN_EVENT_AUTHORITY = new PublicKey(
  "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1",
);
const PUMP_FUN_FEE_CONFIG = new PublicKey(
  "8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt",
);
// pump.fun 内盘的 buyback 手续费接收方（router 与外盘一样原样透传）
const PUMP_FUN_BUYBACK_RECIPIENT = new PublicKey(
  process.env.PUMP_APP_BUYBACK_FEE_RECIPIENT ||
    "5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD",
);
const JUPITER_PROGRAM_ID = new PublicKey(
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
);

const BONDING_CURVE_DATA_LEN = 30;
const BONDING_CURVE_JUPITER_DISCRIMINATOR = Buffer.from(
  "17ed2e2eafa82fe3",
  "hex",
);
const SIDE_BUY = 1;
const DENOMINATION_IS_QUOTE = 0;

function toLamports(buyAmount) {
  const amount = Number(buyAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Pump App buy amount must be a positive number: ${buyAmount}`);
  }
  return BigInt(Math.trunc(amount * LAMPORTS_PER_SOL));
}

function getMinTokensOut(expectedTokensOut, slippageBasisPoints) {
  const bps = BigInt(slippageBasisPoints ?? 0n);
  if (bps < 0n || bps > 10000n) {
    throw new Error("slippage must be between 0 and 1");
  }
  const minTokensOut = (expectedTokensOut * (10000n - bps)) / 10000n;
  return minTokensOut > 0n ? minTokensOut : 1n;
}

/** pump.fun 内盘 buy_exact_quote_in_v3 的账户表（router 前 17 个账户按此顺序透传） */
function getBondingCurveBuyKeys({
  tokenMint,
  user,
  tokenProgramId,
  quoteMint = NATIVE_MINT,
  quoteTokenProgram = TOKEN_PROGRAM_ID,
}) {
  const bondingCurve = PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), tokenMint.toBuffer()],
    PUMP_FUN_PROGRAM_ID,
  )[0];
  const associatedBaseBondingCurve = getAssociatedTokenAddressSync(
    tokenMint,
    bondingCurve,
    true,
    tokenProgramId,
  );
  const associatedQuoteBondingCurve = getAssociatedTokenAddressSync(
    quoteMint,
    bondingCurve,
    true,
    quoteTokenProgram,
  );
  const associatedBaseUser = getAssociatedTokenAddressSync(
    tokenMint,
    user,
    false,
    tokenProgramId,
  );
  const associatedQuoteUser = getAssociatedTokenAddressSync(
    quoteMint,
    user,
    false,
    quoteTokenProgram,
  );
  // pump.fun 与 Pump AMM 用同名 seed，但 PDA 归属的 program 不同，这里必须用内盘 program
  const userVolumeAccumulator = PublicKey.findProgramAddressSync(
    [Buffer.from("user_volume_accumulator"), user.toBuffer()],
    PUMP_FUN_PROGRAM_ID,
  )[0];

  return {
    bondingCurve,
    associatedQuoteUser,
    keys: [
      { pubkey: PUMP_FUN_GLOBAL, isSigner: false, isWritable: false },
      { pubkey: tokenMint, isSigner: false, isWritable: false },
      { pubkey: quoteMint, isSigner: false, isWritable: false },
      { pubkey: tokenProgramId, isSigner: false, isWritable: false },
      { pubkey: quoteTokenProgram, isSigner: false, isWritable: false },
      { pubkey: bondingCurve, isSigner: false, isWritable: true },
      {
        pubkey: associatedBaseBondingCurve,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: associatedQuoteBondingCurve,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: associatedBaseUser, isSigner: false, isWritable: true },
      { pubkey: associatedQuoteUser, isSigner: false, isWritable: true },
      { pubkey: userVolumeAccumulator, isSigner: false, isWritable: true },
      { pubkey: PUMP_FUN_FEE_CONFIG, isSigner: false, isWritable: false },
      {
        pubkey: PUMP_FUN_BUYBACK_RECIPIENT,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      {
        pubkey: PUMP_FUN_EVENT_AUTHORITY,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: PUMP_FUN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
  };
}

function encodeBondingCurveData(inAmount, minTokensOut) {
  const data = Buffer.alloc(BONDING_CURVE_DATA_LEN);
  BONDING_CURVE_JUPITER_DISCRIMINATOR.copy(data, 0);
  data.writeBigUInt64LE(BigInt(inAmount), 8);
  data.writeBigUInt64LE(BigInt(minTokensOut), 16);
  data.writeUInt8(SIDE_BUY, 24);
  data.writeUInt8(DENOMINATION_IS_QUOTE, 25);
  data.writeUInt32LE(0, 26); // 直接买，没有内嵌 swap 指令数据
  return data;
}

/**
 * 通过 pump app router 用 SOL 直接买内盘。
 *
 * @param {object} params
 * @param {PublicKey} params.tokenMint        内盘代币 mint
 * @param {PublicKey} params.user             出钱的钱包
 * @param {number|string} params.buyAmount    买入的 SOL 数量（不是 lamports）
 * @param {object} params.curveAccount        内盘曲线账户（需要 getBuyPrice）
 * @param {bigint} [params.slippageBasisPoints]
 * @param {PublicKey} [params.tokenProgramId]
 * @param {bigint} [params.expectedTokensOut] 同一 bundle 内多笔按顺序成交时，用预算好的阶梯报价
 * @returns {{instructions: TransactionInstruction[], inLamports: bigint,
 *            expectedTokensOut: bigint, minTokensOut: bigint,
 *            wsolTokenAccount: PublicKey}}
 */
function createPumpAppBondingCurveBuyInstructions({
  tokenMint,
  user,
  buyAmount,
  curveAccount,
  slippageBasisPoints = 0n,
  tokenProgramId = TOKEN_PROGRAM_ID,
  expectedTokensOut: expectedOverride,
}) {
  if (!curveAccount) {
    throw new Error(`Pump App buy requires the bonding curve account: ${tokenMint.toBase58()}`);
  }
  if (curveAccount.complete) {
    throw new Error(
      `Pump App bonding-curve buy is not available for graduated token ${tokenMint.toBase58()}`,
    );
  }

  const inLamports = toLamports(buyAmount);
  const expectedTokensOut =
    expectedOverride === undefined || expectedOverride === null
      ? BigInt(curveAccount.getBuyPrice(inLamports))
      : BigInt(expectedOverride);
  const minTokensOut = getMinTokensOut(expectedTokensOut, slippageBasisPoints);

  const { associatedQuoteUser: userWsolTokenAccount, keys } =
    getBondingCurveBuyKeys({
      tokenMint,
      user,
      tokenProgramId,
    });
  // 内盘买入要求用户的 base ATA 已存在，钱包是新的就得先建
  const userBaseTokenAccount = getAssociatedTokenAddressSync(
    tokenMint,
    user,
    false,
    tokenProgramId,
  );

  const routerInstruction = new TransactionInstruction({
    programId: PUMP_APP_PROGRAM_ID,
    data: encodeBondingCurveData(inLamports, minTokensOut),
    keys: [
      ...keys,
      // 17：denomination ATA。这里 denomination 就是池子 quote（WSOL）
      { pubkey: userWsolTokenAccount, isSigner: false, isWritable: true },
      // 18：denomination 的 token program
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      // 19：jupiter program。直买不会走 swap，但账户表缺了会报 AccountNotEnoughKeys
      { pubkey: JUPITER_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
  });

  return {
    instructions: [
      createAssociatedTokenAccountIdempotentInstruction(
        user,
        userBaseTokenAccount,
        user,
        tokenMint,
        tokenProgramId,
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        user,
        userWsolTokenAccount,
        user,
        NATIVE_MINT,
        TOKEN_PROGRAM_ID,
      ),
      // 把原生 SOL 包进自己的 WSOL ATA，router 直接从这里扣钱
      SystemProgram.transfer({
        fromPubkey: user,
        toPubkey: userWsolTokenAccount,
        lamports: Number(inLamports),
      }),
      createSyncNativeInstruction(userWsolTokenAccount),
      routerInstruction,
      // router 不会替直买关账户，这里自己关，把剩余 WSOL 和租金退回给用户
      createCloseAccountInstruction(userWsolTokenAccount, user, user),
    ],
    inLamports,
    expectedTokensOut,
    minTokensOut,
    wsolTokenAccount: userWsolTokenAccount,
  };
}

module.exports = {
  PUMP_APP_PROGRAM_ID,
  BONDING_CURVE_JUPITER_DISCRIMINATOR,
  getBondingCurveBuyKeys,
  encodeBondingCurveData,
  createPumpAppBondingCurveBuyInstructions,
};
