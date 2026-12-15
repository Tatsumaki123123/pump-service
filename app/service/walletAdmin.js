"use strict";

const { Service } = require("egg");
const { timingSafeEqual } = require("node:crypto");
const { PASSWORD_ENV, openWalletKeypair, encodeWalletKeypair } = require("../utils/executeWalletCrypto");
const AppData = require("./appData");
const bs58 = require("bs58");
const {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} = require("@solana/web3.js");
const {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getNonTransferable,
  getTransferHook,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  unpackAccount,
  unpackMint,
} = require("@solana/spl-token");
const { connection } = require("../constants");
const { WSOL_TOKEN_ACCOUNT } = require("../constants");
const PumpSwapSDK = require("../libs/pumpSwap");

const MULTIPLE_ACCOUNTS_LIMIT = 100;
const CLAIM_CASHBACK_FUNDING_AMOUNT = 0.01;
const SIGNATURE_STATUS_POLL_MS = 500;
const SIGNATURE_CONFIRM_TIMEOUT_MS = 30000;
const pumpSwap = new PumpSwapSDK();

function normalizeAddress(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} is required`);
  }

  try {
    return new PublicKey(value.trim()).toBase58();
  } catch (error) {
    throw new Error(`${name} is invalid`);
  }
}

function getWalletAddress(wallet, index) {
  if (typeof wallet === "string") return wallet;
  if (wallet && typeof wallet === "object") {
    return wallet.address || wallet.publicKey;
  }
  throw new Error(`wallets[${index}] is invalid`);
}

function keypairFromWallet(wallet) {
  let keypair;
  try {
    keypair = Keypair.fromSecretKey(bs58.decode(wallet.privateKey));
  } catch (error) {
    throw new Error("wallet privateKey is invalid");
  }

  if (keypair.publicKey.toBase58() !== wallet.address) {
    throw new Error("wallet privateKey does not match address");
  }

  return keypair;
}

function matchesExportKey(key, accessKey) {
  if (typeof key !== "string" || typeof accessKey !== "string" || !accessKey) return false;
  const a = Buffer.from(key);
  const b = Buffer.from(accessKey);
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeAmount(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("amount must be a positive number");
  }

  const lamports = Math.round(value * LAMPORTS_PER_SOL);
  if (lamports <= 0) {
    throw new Error("amount is too small");
  }
  if (!Number.isSafeInteger(lamports)) {
    throw new Error("amount is too large");
  }

  return { amount: lamports / LAMPORTS_PER_SOL, lamports };
}

async function waitForSignatureConfirmation(signature, rpc = connection) {
  const deadline = Date.now() + SIGNATURE_CONFIRM_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const response = await rpc.getSignatureStatuses(
      [signature],
      { searchTransactionHistory: true },
    );
    const status = response?.value?.[0];

    if (status?.err) {
      const error = new Error(`Transaction failed: ${JSON.stringify(status.err)}`);
      error.code = "TRANSACTION_FAILED";
      throw error;
    }

    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    ) {
      return status;
    }

    await new Promise((resolve) =>
      setTimeout(resolve, SIGNATURE_STATUS_POLL_MS),
    );
  }

  throw new Error(
    `Transaction sent but confirmation timed out: ${signature}`,
  );
}

class WalletAdmin extends Service {
  async getWalletBalances(wallets) {
    if (!Array.isArray(wallets) || wallets.length === 0) {
      throw new Error("wallets must be a non-empty array");
    }

    const addresses = [];
    for (let index = 0; index < wallets.length; index++) {
      const address = normalizeAddress(
        getWalletAddress(wallets[index], index),
        `wallets[${index}]`,
      );
      if (!addresses.includes(address)) addresses.push(address);
    }

    const list = [];
    for (
      let index = 0;
      index < addresses.length;
      index += MULTIPLE_ACCOUNTS_LIMIT
    ) {
      const batch = addresses.slice(index, index + MULTIPLE_ACCOUNTS_LIMIT);
      const accountInfos = await connection.getMultipleAccountsInfo(
        batch.map((address) => new PublicKey(address)),
        "confirmed",
      );

      accountInfos.forEach((accountInfo, batchIndex) => {
        const lamports = accountInfo?.lamports || 0;
        list.push({
          address: batch[batchIndex],
          exists: Boolean(accountInfo),
          balanceLamports: lamports,
          balance: lamports / LAMPORTS_PER_SOL,
          sol: lamports / LAMPORTS_PER_SOL,
        });
      });
    }

    const totalBalanceLamports = list.reduce(
      (total, item) => total + item.balanceLamports,
      0,
    );
    return {
      total: list.length,
      totalBalanceLamports,
      totalBalance: totalBalanceLamports / LAMPORTS_PER_SOL,
      totalSol: totalBalanceLamports / LAMPORTS_PER_SOL,
      list,
    };
  }

  async assertWalletExportKey(key) {
    const configured = process.env.EXECUTE_WALLET_EXPORT_KEY;
    // Use the existing AppData export key in either environment unless explicitly overridden.
    const accessKey = configured || await this.ctx.service.appData.getWalletKey();
    if (!matchesExportKey(key, accessKey) || accessKey === AppData.DEFAULT_WALLET_KEY ||
        accessKey === process.env[PASSWORD_ENV]) {
      throw new Error("Invalid key");
    }
  }

  async getWalletPrivateKey(address, key) {
    const walletAddress = normalizeAddress(address, "address");
    await this.assertWalletExportKey(key);

    const wallet = await this.ctx.model.ExecuteWallet.findOne(
      { address: walletAddress },
      { address: 1, privateKey: 1 },
    ).lean();
    if (!wallet) {
      throw new Error("Wallet not found");
    }

    return {
      address: wallet.address,
      privateKey: encodeWalletKeypair(openWalletKeypair("wallet", wallet.address, wallet.privateKey)),
    };
  }

  async getWalletPrivateKeys(line, key) {
    await this.assertWalletExportKey(key);

    const lineId = typeof line === "string" && /^\d+$/.test(line) ? Number(line) : line;
    if (!Number.isSafeInteger(lineId) || lineId < 1) throw new Error("line must be a positive integer");

    const executeData = await this.ctx.model.ExecuteData.findOne(
      { line: lineId, active: true },
      { eid: 1 },
    ).lean();
    if (!executeData) {
      throw new Error("Active execute data not found");
    }

    const wallets = await this.ctx.model.ExecuteWallet.find(
      { eid: executeData.eid, isActive: true },
      { address: 1, privateKey: 1 },
    )
      .sort({ _id: 1 })
      .lean();

    return wallets
      .map((wallet) => {
        return encodeWalletKeypair(openWalletKeypair("wallet", wallet.address, wallet.privateKey));
      })
      .join("\n");
  }

  getMainWalletIndex(config, status = 409) {
    if (!Array.isArray(config)) this.ctx.throw(status, "walletConfig must be an array");
    let mainIndex = -1;
    for (const [index, item] of config.entries()) {
      if (!item || !Object.hasOwn(item, "mainWallet")) continue;
      if (typeof item.mainWallet !== "boolean") this.ctx.throw(status, "mainWallet must be a boolean");
      if (item.mainWallet) {
        if (mainIndex !== -1) this.ctx.throw(status, "walletConfig cannot have multiple mainWallet: true entries");
        mainIndex = index;
      }
    }
    return mainIndex;
  }

  async sweepToken(line, token, { sourceWalletAddresses, targetWalletAddress } = {}) {
    const { ctx } = this;
    const lineId = typeof line === "string" && /^\d+$/.test(line) ? Number(line) : line;
    if (!Number.isSafeInteger(lineId) || lineId < 1) ctx.throw(400, "line must be a positive integer");
    let mint;
    let selection;
    try {
      mint = new PublicKey(normalizeAddress(token, "token"));
      if (sourceWalletAddresses !== undefined || targetWalletAddress !== undefined) {
        if (!Array.isArray(sourceWalletAddresses) || sourceWalletAddresses.length === 0) {
          throw new Error("sourceWalletAddresses must be a non-empty array");
        }
        const target = normalizeAddress(targetWalletAddress, "targetWalletAddress");
        const sources = Array.from(sourceWalletAddresses, (address, index) =>
          normalizeAddress(address, `sourceWalletAddresses[${index}]`),
        );
        if (new Set(sources).size !== sources.length) {
          throw new Error("sourceWalletAddresses must not contain duplicate addresses");
        }
        if (sources.includes(target)) {
          throw new Error("sourceWalletAddresses must not contain targetWalletAddress");
        }
        selection = { sources, target };
      }
    } catch (error) {
      ctx.throw(400, error.message);
    }

    try {
      return await ctx.service.executeSwap.withBossFundsLock(lineId, (assertLock) =>
        this.sweepTokenUnderLock(lineId, mint, assertLock, { selection }), { waitMs: 0 },
      );
    } catch (error) {
      if (error.code === "LINE_OPERATION_LOCKED") ctx.throw(409, "A wallet operation is already running for this line");
      throw error;
    }
  }

  async sweepTokenUnderLock(line, mint, assertLock, { rpc = connection, selection } = {}) {
    const { ctx } = this;
    const { ExecuteLine, ExecuteWallet } = ctx.model;
    const lineData = await ExecuteLine.findOne({ lineId: line })
      .select(selection ? "_id" : "walletConfig").read("primary").lean();
    if (!lineData) ctx.throw(404, "Line not found");
    let mainIndex;
    if (!selection) {
      mainIndex = this.getMainWalletIndex(lineData.walletConfig ?? []);
      if (mainIndex < 0) ctx.throw(409, "walletConfig requires exactly one mainWallet: true");
    }

    const batch = await ctx.service.executeSwap.getExecuteData(line);
    if (!batch?.walletsExist) ctx.throw(409, "No initialized active wallet batch for this line");
    const filter = { eid: batch.eid };
    if (selection) filter.address = { $in: [...selection.sources, selection.target] };
    const wallets = await ExecuteWallet.find(filter)
      .select("address wid isActive +privateKey").sort({ wid: 1, _id: 1 }).read("primary").lean();
    let targetWallet;
    let sourceWallets;
    if (selection) {
      const byAddress = new Map(wallets.map((wallet) => [wallet.address, wallet]));
      targetWallet = byAddress.get(selection.target);
      if (targetWallet?.isActive !== true) {
        ctx.throw(409, "targetWalletAddress must be an active execution wallet in the current batch");
      }
      sourceWallets = selection.sources.map((address) => {
        const wallet = byAddress.get(address);
        if (!wallet) ctx.throw(409, `Source wallet ${address} is not in the current batch`);
        return wallet;
      });
    } else {
      // Inactive wallets must not shift the walletConfig positions in a full sweep.
      const activeWallets = wallets.filter((wallet) => wallet.isActive === true);
      if (activeWallets.length !== (lineData.walletConfig ?? []).length) {
        ctx.throw(409, "Active wallet count does not match walletConfig");
      }
      targetWallet = activeWallets[mainIndex];
      sourceWallets = wallets.filter((wallet) => wallet.address !== targetWallet.address);
    }
    let recipient;
    try {
      recipient = openWalletKeypair("wallet", targetWallet.address, targetWallet.privateKey).publicKey;
    } catch {
      const label = selection ? "Target wallet" : "Main wallet";
      ctx.throw(409, `${label} key is missing, invalid, or does not match its address`);
    }

    let mintAccount;
    try {
      mintAccount = await rpc.getAccountInfo(mint, "confirmed");
    } catch {
      ctx.throw(502, "Unable to read mint from Solana RPC");
    }
    const programId = mintAccount?.owner;
    if (!programId?.equals(TOKEN_PROGRAM_ID) && !programId?.equals(TOKEN_2022_PROGRAM_ID)) {
      ctx.throw(400, "token must be an existing SPL Token or Token-2022 mint");
    }
    let mintData;
    try {
      mintData = unpackMint(mint, mintAccount, programId);
    } catch {
      ctx.throw(400, "token is not a valid mint account");
    }
    if (!mintData.isInitialized) ctx.throw(400, "token mint is not initialized");
    const transferHook = getTransferHook(mintData);
    if (getNonTransferable(mintData) || (transferHook?.programId && !transferHook.programId.equals(PublicKey.default))) {
      ctx.throw(422, "Token sweeps do not support non-transferable mints or active transfer hooks");
    }
    const destination = getAssociatedTokenAddressSync(mint, recipient, false, programId);
    const list = [];
    for (const wallet of sourceWallets) {
      list.push(await this.sweepTokenWallet(wallet, {
        rpc, mint, recipient, destination, programId, decimals: mintData.decimals, assertLock,
      }));
    }

    const counts = { success: 0, skipped: 0, failed: 0, partial: 0, unconfirmed: 0 };
    let totalDebitedRaw = 0n;
    for (const item of list) {
      counts[item.status]++;
      totalDebitedRaw += BigInt(item.debitedRaw);
    }
    return {
      line,
      eid: String(batch.eid),
      token: mint.toBase58(),
      ...(selection ? { targetWalletAddress: recipient.toBase58() } : { mainWallet: recipient.toBase58() }),
      destinationTokenAccount: destination.toBase58(),
      decimals: mintData.decimals,
      total: list.length,
      ...counts,
      totalDebitedRaw: totalDebitedRaw.toString(),
      list,
    };
  }

  async sweepTokenWallet(wallet, { rpc, mint, recipient, destination, programId, decimals, assertLock }) {
    const { address } = wallet;
    const base = { address, debitedRaw: "0", accounts: [] };
    let sources;
    try {
      const owner = new PublicKey(address);
      const { value } = await rpc.getTokenAccountsByOwner(owner, { mint }, "confirmed");
      sources = value.map(({ pubkey, account }) => {
        const source = unpackAccount(pubkey, account, programId);
        if (!source.isInitialized || !source.owner.equals(owner) || !source.mint.equals(mint)) {
          throw new Error("Unexpected source token account");
        }
        return source;
      }).filter((source) => source.amount > 0n);
    } catch {
      return { ...base, status: "failed", message: "Unable to read or verify wallet token accounts" };
    }
    if (!sources.length) return { ...base, status: "skipped", message: "No token balance" };
    let keypair;
    try {
      keypair = openWalletKeypair("wallet", address, wallet.privateKey);
    } catch {
      return { ...base, status: "failed", message: "Wallet key is missing, invalid, or does not match its address" };
    }

    let debited = 0n;
    for (const source of sources) {
      const result = { tokenAccount: source.address.toBase58(), amountRaw: source.amount.toString() };
      try {
        if (source.isFrozen) throw new Error("Source token account is frozen");
        const { blockhash } = await rpc.getLatestBlockhash("confirmed").catch(() => {
          throw new Error("Unable to get a recent blockhash");
        });
        const instructions = [
          createAssociatedTokenAccountIdempotentInstruction(
            keypair.publicKey, destination, recipient, mint, programId,
          ),
          createTransferCheckedInstruction(
            source.address, mint, destination, keypair.publicKey, source.amount, decimals, [], programId,
          ),
        ];
        const message = new TransactionMessage({
          payerKey: keypair.publicKey, recentBlockhash: blockhash, instructions,
        }).compileToV0Message();
        const transaction = new VersionedTransaction(message);
        transaction.sign([keypair]);
        await assertLock();
        // Save the locally derived signature even if the send response is lost.
        result.signature = bs58.encode(transaction.signatures[0]);
        const signature = await rpc.sendTransaction(transaction, {
          skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 2,
        });
        if (signature !== result.signature) throw new Error("Unexpected transaction signature from RPC");
        await waitForSignatureConfirmation(signature, rpc);
        result.status = "success";
        debited += source.amount;
      } catch (error) {
        const rejected = error instanceof SendTransactionError;
        const unknown = result.signature && !rejected && error.code !== "TRANSACTION_FAILED";
        result.status = unknown ? "unconfirmed" : "failed";
        result.message = unknown ? "Transaction outcome is unknown; check the signature before retrying"
          : rejected ? error.transactionError.message : error.message;
      }
      base.accounts.push(result);
    }

    const status = base.accounts.some((item) => item.status === "unconfirmed") ? "unconfirmed"
      : debited === 0n ? "failed"
      : base.accounts.some((item) => item.status === "failed") ? "partial" : "success";
    return { ...base, debitedRaw: debited.toString(), status };
  }

  async transferWalletBalance(wallets) {
    const receiveAddress = await this.ctx.service.appData.getReceiveAddress();
    const recipient = new PublicKey(
      normalizeAddress(receiveAddress, "AppData.receiveAddress"),
    );
    if (!Array.isArray(wallets) || wallets.length === 0) {
      throw new Error("wallets must be a non-empty array");
    }

    const addresses = [];
    for (let index = 0; index < wallets.length; index++) {
      const address = normalizeAddress(
        getWalletAddress(wallets[index], index),
        `wallets[${index}]`,
      );
      if (!addresses.includes(address)) addresses.push(address);
    }

    const walletData = await this.ctx.model.ExecuteWallet.find(
      { address: { $in: addresses } },
      { address: 1, privateKey: 1 },
    ).lean();
    const walletMap = new Map(
      walletData.map((wallet) => [wallet.address, wallet]),
    );

    const list = [];
    for (const address of addresses) {
      if (address === recipient.toBase58()) {
        list.push({
          address,
          status: "skipped",
          message: "Source wallet is the recipient",
        });
        continue;
      }

      const wallet = walletMap.get(address);
      if (!wallet) {
        list.push({
          address,
          status: "not_found",
          message: "Wallet not found",
        });
        continue;
      }

      try {
        const keypair = openWalletKeypair("wallet", wallet.address, wallet.privateKey);
        const balanceLamports = await connection.getBalance(
          keypair.publicKey,
          "confirmed",
        );
        const { blockhash } =
          await connection.getLatestBlockhash("confirmed");
        const feeInstruction = SystemProgram.transfer({
          fromPubkey: keypair.publicKey,
          toPubkey: recipient,
          lamports: 1,
        });
        const feeMessage = new TransactionMessage({
          payerKey: keypair.publicKey,
          recentBlockhash: blockhash,
          instructions: [feeInstruction],
        }).compileToV0Message();
        const feeResponse = await connection.getFeeForMessage(
          feeMessage,
          "confirmed",
        );
        if (!Number.isFinite(feeResponse.value)) {
          throw new Error("Unable to calculate transaction fee");
        }
        const feeLamports = feeResponse.value;
        const transferLamports = balanceLamports - feeLamports;

        if (transferLamports <= 0) {
          list.push({
            address,
            status: "skipped",
            balanceLamports,
            feeLamports,
            transferLamports: 0,
            message: "Balance is not enough to cover the transaction fee",
          });
          continue;
        }

        const instruction = SystemProgram.transfer({
          fromPubkey: keypair.publicKey,
          toPubkey: recipient,
          lamports: transferLamports,
        });
        const message = new TransactionMessage({
          payerKey: keypair.publicKey,
          recentBlockhash: blockhash,
          instructions: [instruction],
        }).compileToV0Message();
        const transaction = new VersionedTransaction(message);
        transaction.sign([keypair]);
        const signature = await connection.sendTransaction(transaction, {
          skipPreflight: false,
          maxRetries: 2,
        });
        await waitForSignatureConfirmation(signature);

        list.push({
          address,
          status: "success",
          balanceLamports,
          feeLamports,
          transferLamports,
          signature,
        });
      } catch (error) {
        list.push({
          address,
          status: "failed",
          message: error.message,
        });
      }
    }

    return {
      receiveAddress: recipient.toBase58(),
      total: list.length,
      success: list.filter((item) => item.status === "success").length,
      skipped: list.filter((item) => item.status === "skipped").length,
      failed: list.filter(
        (item) => item.status === "failed" || item.status === "not_found",
      ).length,
      list,
    };
  }

  async transferFromReceiveAddress(targetAddress, amount = 0.01) {
    if (Array.isArray(targetAddress)) {
      if (targetAddress.length === 0) {
        throw new Error("address must be a non-empty array");
      }

      const list = [];
      for (const address of targetAddress) {
        try {
          const result = await this.transferFromReceiveAddress(address, amount);
          list.push({
            address: result.targetAddress,
            status: "success",
            ...result,
          });
        } catch (error) {
          list.push({
            address,
            status: "failed",
            message: error.message,
          });
        }
      }

      return {
        total: list.length,
        success: list.filter((item) => item.status === "success").length,
        failed: list.filter((item) => item.status === "failed").length,
        list,
      };
    }

    const receiveWallet = await this.ctx.service.appData.getReceiveWallet();
    const configuredSourceAddress = normalizeAddress(
      receiveWallet.address,
      "AppData.receiveAddress",
    );
    const sourceKeypair = keypairFromWallet({
      ...receiveWallet,
      address: configuredSourceAddress,
    });
    const sourceAddress = sourceKeypair.publicKey.toBase58();
    const recipient = new PublicKey(normalizeAddress(targetAddress, "address"));
    const normalizedAmount = normalizeAmount(amount);

    if (sourceAddress === recipient.toBase58()) {
      throw new Error("Source wallet is the recipient");
    }

    const balanceLamports = await connection.getBalance(
      sourceKeypair.publicKey,
      "confirmed",
    );
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const feeInstruction = SystemProgram.transfer({
      fromPubkey: sourceKeypair.publicKey,
      toPubkey: recipient,
      lamports: 1,
    });
    const feeMessage = new TransactionMessage({
      payerKey: sourceKeypair.publicKey,
      recentBlockhash: blockhash,
      instructions: [feeInstruction],
    }).compileToV0Message();
    const feeResponse = await connection.getFeeForMessage(
      feeMessage,
      "confirmed",
    );
    if (!Number.isFinite(feeResponse.value)) {
      throw new Error("Unable to calculate transaction fee");
    }

    const feeLamports = feeResponse.value;
    if (balanceLamports < normalizedAmount.lamports + feeLamports) {
      throw new Error(
        `Insufficient balance: ${balanceLamports} lamports available, ${
          normalizedAmount.lamports + feeLamports
        } required`,
      );
    }

    const instruction = SystemProgram.transfer({
      fromPubkey: sourceKeypair.publicKey,
      toPubkey: recipient,
      lamports: normalizedAmount.lamports,
    });
    const message = new TransactionMessage({
      payerKey: sourceKeypair.publicKey,
      recentBlockhash: blockhash,
      instructions: [instruction],
    }).compileToV0Message();
    const transaction = new VersionedTransaction(message);
    transaction.sign([sourceKeypair]);
    const signature = await connection.sendTransaction(transaction, {
      skipPreflight: false,
      maxRetries: 2,
    });
    await waitForSignatureConfirmation(signature);

    return {
      sourceAddress,
      targetAddress: recipient.toBase58(),
      amount: normalizedAmount.amount,
      amountLamports: normalizedAmount.lamports,
      feeLamports,
      signature,
    };
  }

  async claimCashback(wallets) {
    if (!Array.isArray(wallets) || wallets.length === 0) {
      throw new Error("wallets must be a non-empty array");
    }

    const addresses = [];
    for (let index = 0; index < wallets.length; index++) {
      const address = normalizeAddress(
        getWalletAddress(wallets[index], index),
        `wallets[${index}]`,
      );
      if (!addresses.includes(address)) addresses.push(address);
    }

    const walletData = await this.ctx.model.ExecuteWallet.find(
      { address: { $in: addresses } },
      { address: 1, privateKey: 1 },
    ).lean();
    const walletMap = new Map(
      walletData.map((wallet) => [wallet.address, wallet]),
    );

    const list = [];
    for (const address of addresses) {
      const wallet = walletMap.get(address);
      if (!wallet) {
        list.push({
          address,
          status: "not_found",
          message: "Wallet not found",
        });
        continue;
      }

      let funding;
      try {
        const keypair = openWalletKeypair("wallet", wallet.address, wallet.privateKey);
        const claim = pumpSwap.createClaimCashbackInstruction(
          keypair.publicKey,
        );
        const [
          userWsolAccountInfo,
          userVolumeAccumulatorWsolAccountInfo,
          userVolumeAccumulatorAccountInfo,
        ] = await connection.getMultipleAccountsInfo(
          [
            claim.userWsolTokenAccount,
            claim.userVolumeAccumulatorWsolTokenAccount,
            claim.userVolumeAccumulator,
          ],
          "confirmed",
        );

        // The accumulator ATA is the source of the cashback transfer. It must
        // have been funded by prior cashback-enabled Pump AMM swaps; creating
        // an empty one here only spends rent and cannot produce a claim.
        if (!userVolumeAccumulatorWsolAccountInfo) {
          list.push({
            address,
            status: "skipped",
            message: "No Pump AMM cashback account found",
            userVolumeAccumulator: claim.userVolumeAccumulator.toBase58(),
            userVolumeAccumulatorWsolTokenAccount:
              claim.userVolumeAccumulatorWsolTokenAccount.toBase58(),
          });
          continue;
        }

        if (!userVolumeAccumulatorAccountInfo) {
          list.push({
            address,
            status: "skipped",
            message: "No Pump AMM volume accumulator found",
            userVolumeAccumulator: claim.userVolumeAccumulator.toBase58(),
            userVolumeAccumulatorWsolTokenAccount:
              claim.userVolumeAccumulatorWsolTokenAccount.toBase58(),
          });
          continue;
        }

        const accumulatorBalance = await connection.getTokenAccountBalance(
          claim.userVolumeAccumulatorWsolTokenAccount,
          "confirmed",
        );
        const claimableLamports = BigInt(accumulatorBalance.value.amount);
        if (claimableLamports === 0n) {
          list.push({
            address,
            status: "skipped",
            message: "No Pump AMM cashback available",
            userVolumeAccumulator: claim.userVolumeAccumulator.toBase58(),
            userVolumeAccumulatorWsolTokenAccount:
              claim.userVolumeAccumulatorWsolTokenAccount.toBase58(),
            claimableLamports: "0",
            claimableSol: "0",
          });
          continue;
        }

        const createWsolAccount = !userWsolAccountInfo;
        const rentLamports = createWsolAccount
          ? await connection.getMinimumBalanceForRentExemption(
              165,
              "confirmed",
            )
          : 0;
        const transactionReserveLamports = rentLamports + 10_000;
        const balanceLamports = await connection.getBalance(
          keypair.publicKey,
          "confirmed",
        );
        if (balanceLamports < transactionReserveLamports) {
          funding = await this.transferFromReceiveAddress(
            address,
            CLAIM_CASHBACK_FUNDING_AMOUNT,
          );
        }

        const instructions = [];

        if (createWsolAccount) {
          instructions.push(
            createAssociatedTokenAccountIdempotentInstruction(
              keypair.publicKey,
              claim.userWsolTokenAccount,
              keypair.publicKey,
              WSOL_TOKEN_ACCOUNT,
              TOKEN_PROGRAM_ID,
            ),
          );
        }

        instructions.push(claim.instruction);

        if (createWsolAccount) {
          instructions.push(
            createCloseAccountInstruction(
              claim.userWsolTokenAccount,
              keypair.publicKey,
              keypair.publicKey,
              [],
              TOKEN_PROGRAM_ID,
            ),
          );
        }

        const { blockhash } = await connection.getLatestBlockhash("confirmed");
        const message = new TransactionMessage({
          payerKey: keypair.publicKey,
          recentBlockhash: blockhash,
          instructions,
        }).compileToV0Message();
        const transaction = new VersionedTransaction(message);
        transaction.sign([keypair]);

        console.log(
          `[Pump AMM] claim_cashback sending: address=${address}, claimableLamports=${claimableLamports}, createWsolAccount=${createWsolAccount}`,
        );
        const signature = await connection.sendTransaction(transaction, {
          skipPreflight: false,
          maxRetries: 2,
        });
        await waitForSignatureConfirmation(signature);
        console.log(
          `[Pump AMM] claim_cashback confirmed: address=${address}, signature=${signature}`,
        );

        list.push({
          address,
          status: "success",
          signature,
          userWsolTokenAccount: claim.userWsolTokenAccount.toBase58(),
          userVolumeAccumulator: claim.userVolumeAccumulator.toBase58(),
          userVolumeAccumulatorWsolTokenAccount:
            claim.userVolumeAccumulatorWsolTokenAccount.toBase58(),
          claimableLamports: claimableLamports.toString(),
          claimableSol: accumulatorBalance.value.uiAmountString,
          createdWsolAccount: createWsolAccount,
          closedWsolAccount: createWsolAccount,
          ...(funding ? { funding } : {}),
        });
      } catch (error) {
        console.log(
          `[Pump AMM] claim_cashback failed: address=${address}, error=${error.message}`,
        );
        list.push({
          address,
          status: "failed",
          message: error.message,
          ...(funding ? { funding } : {}),
        });
      }
    }

    return {
      total: list.length,
      success: list.filter((item) => item.status === "success").length,
      skipped: list.filter((item) => item.status === "skipped").length,
      failed: list.filter(
        (item) => item.status === "failed" || item.status === "not_found",
      ).length,
      list,
    };
  }
}

module.exports = WalletAdmin;
