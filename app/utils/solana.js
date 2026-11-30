const {
  TransactionMessage,
  VersionedTransaction,
  PublicKey,
  TransactionInstruction,
  Keypair,
  SystemProgram,
  LAMPORTS_PER_SOL,
  Connection,
  Transaction,
} = require("@solana/web3.js");
const chalk = require("chalk");
const bs58 = require("bs58");
const {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddress,
  getAccount,
  closeAccount,
  transfer,
  getMint,
  getMetadataPointerState,
  getTokenMetadata,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  createAssociatedTokenAccountInstruction,
} = require("@solana/spl-token");

const { WSOL_TOKEN_ACCOUNT, connection } = require("../constants/index");

const TRANSFER_CONFIRM_TIMEOUT_MS = 10_000;
const TRANSFER_STATUS_POLL_MS = 500;
const WALLET_SLOT_RETRY_DELAYS_MS = [0, 120, 300, 600];
const WALLET_RPC_READ_TIMEOUT_MS = 3000;
const SOL_SWEEP_FEE_LAMPORTS = 5000;
const isRpcSlot = (slot) => Number.isSafeInteger(slot) && slot >= 0;

function walletAssetReadError(message, code = "WALLET_RECYCLE_ASSET_READ_FAILED") {
  return Object.assign(new Error(message), { code, status: 503 });
}

async function readWalletRpcAtSlot(request, minContextSlot, label) {
  let lagDetail;
  for (const delay of WALLET_SLOT_RETRY_DELAYS_MS) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    let timer;
    let response;
    try {
      response = await Promise.race([
        Promise.resolve().then(request),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("RPC read timed out")), WALLET_RPC_READ_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (minContextSlot != null && (error?.code === -32016 ||
        /minimum context slot has not been reached/i.test(error?.message))) {
        lagDetail = "RPC node has not reached the minimum slot";
        continue;
      }
      throw walletAssetReadError(`Cannot verify ${label}: RPC read failed`);
    } finally {
      clearTimeout(timer);
    }
    const slot = response?.context?.slot;
    if (!isRpcSlot(slot)) throw walletAssetReadError(`Cannot verify ${label}: RPC returned no valid slot`);
    if (minContextSlot == null || slot >= minContextSlot) return response;
    lagDetail = `RPC returned slot ${slot}`;
  }
  throw walletAssetReadError(`Cannot verify ${label} at slot ${minContextSlot}: ${lagDetail}; retry when the RPC catches up`,
    "WALLET_RECYCLE_RPC_SLOT_LAG");
}

async function readWalletSolAtSlot(connection, owner, commitment, minContextSlot) {
  const label = `SOL balance for wallet ${owner.toBase58()}`;
  const response = await readWalletRpcAtSlot(() => connection.getBalanceAndContext(owner, {
    commitment, ...(minContextSlot == null ? {} : { minContextSlot }),
  }), minContextSlot, label);
  if (!Number.isSafeInteger(response.value) || response.value < 0) {
    throw walletAssetReadError(`Cannot verify ${label}: invalid balance`);
  }
  return response;
}

async function verifyRecycledWalletAssets(connection, owner, minContextSlot) {
  const address = owner.toBase58();
  if (!isRpcSlot(minContextSlot)) throw walletAssetReadError(`Cannot verify wallet ${address}: missing recycle slot`);
  const remaining = (detail) => Object.assign(
    new Error(`Wallet ${address} still contains assets (${detail}); it cannot be marked recycled`),
    { code: "WALLET_RECYCLE_ASSETS_REMAIN", status: 409 },
  );
  const commitment = "confirmed";
  const sol = await readWalletSolAtSlot(connection, owner, commitment, minContextSlot);
  if (sol.value > SOL_SWEEP_FEE_LAMPORTS) throw remaining(`${sol.value} lamports at slot ${sol.context.slot}`);
  await Promise.all([
    [TOKEN_PROGRAM_ID, "SPL Token"], [TOKEN_2022_PROGRAM_ID, "Token-2022"],
  ].map(async ([programId, name]) => {
    const label = `${name} balance for wallet ${address}`;
    // web3.js v1 only accepts a commitment for parsed token reads. Enforce the
    // same slot floor on the response locally, even when a node ignores it for SOL.
    const { value, context } = await readWalletRpcAtSlot(
      () => connection.getParsedTokenAccountsByOwner(owner, { programId }, commitment), minContextSlot, label,
    );
    if (!Array.isArray(value)) throw walletAssetReadError(`Cannot verify ${label}: invalid account list`);
    for (const entry of value) {
      const amount = entry?.account?.data?.parsed?.info?.tokenAmount?.amount;
      if (typeof amount !== "string" || !/^(0|[1-9]\d*)$/.test(amount)) {
        throw walletAssetReadError(`Cannot verify ${label}: unreadable token amount at slot ${context.slot}`);
      }
      if (amount !== "0") throw remaining(`${name} balance at slot ${context.slot}`);
    }
  }));
}

async function getSPLBalance(
  connection,
  tokenMint,
  owner,
) {
  try {
    const tokenAccounts = await connection.getParsedTokenAccountsByOwner(
      owner,
      { mint: tokenMint },
      "confirmed",
    );

    return tokenAccounts.value.reduce((total, { account }) => {
      const uiAmountString =
        account.data?.parsed?.info?.tokenAmount?.uiAmountString;
      const uiAmount = Number(uiAmountString);
      return Number.isFinite(uiAmount) ? total + uiAmount : total;
    }, 0);
  } catch (e) {
    // console.error(e);
  }
  return 0;
}

async function getSPLBalanceAmount(
  connection,
  tokenMint,
  owner,
) {
  try {
    const tokenAccounts = await connection.getParsedTokenAccountsByOwner(
      owner,
      { mint: tokenMint },
      "confirmed",
    );
    return tokenAccounts.value
      .reduce((total, { account }) => {
        const amount = account.data?.parsed?.info?.tokenAmount?.amount;
        return amount == null ? total : total + BigInt(amount);
      }, 0n)
      .toString();
  } catch (e) {
    console.error(e.message);
  }
  return "0";
}

async function closeAllTokenAccounts(connection, keypair, force = false, { returnContext = false } = {}) {
  let closeSlot;
  const confirmClose = async (signature) => {
    const result = await connection.confirmTransaction(signature, "confirmed");
    if (!returnContext) return;
    if (!isRpcSlot(result?.context?.slot)) {
      throw walletAssetReadError(`Cannot verify token account close ${signature}: missing confirmation slot`);
    }
    closeSlot = Math.max(closeSlot ?? 0, result.context.slot);
    if (result.value?.err !== null) {
      throw Object.assign(new Error(`Token account close ${signature} failed`), { code: "TOKEN_CLOSE_FAILED" });
    }
  };
  try {
    const wallet = keypair;

    const [tokenAccounts, token2022Accounts] = await Promise.all([
      connection.getTokenAccountsByOwner(wallet.publicKey, {
        programId: TOKEN_PROGRAM_ID,
      }),
      connection.getTokenAccountsByOwner(wallet.publicKey, {
        programId: TOKEN_2022_PROGRAM_ID,
      }),
    ]);
    tokenAccounts.value.push(...token2022Accounts.value);

    console.log(
      chalk.green(
        "Close account:",
        wallet.publicKey.toBase58(),
        tokenAccounts.value.length,
      ),
    );
    const volumeIxs = [];
    if (tokenAccounts.value.length === 0) {
      console.log("no token account");
      return returnContext ? { slot: closeSlot } : undefined;
    }
    let transaction = new Transaction();
    let len = 0;
    const minAmount = 100 * 10 ** 6;
    let skippedWithBalance = 0;
    for (const account of tokenAccounts.value) {
      const accountPubkey = account.pubkey;
      // 判断所属 program（Token 或 Token-2022）
      const ownerProgram = account.account.owner;
      const accountInfo = await getAccount(
        connection,
        accountPubkey,
        "confirmed",
        ownerProgram,
      );

      if (force && accountInfo.amount > 0) {
        skippedWithBalance++;
        console.log(
          chalk.yellow("Force recycle skip token account with balance:"),
          accountPubkey.toBase58(),
          accountInfo.amount.toString(),
        );
        continue;
      }

      if (accountInfo.amount >= minAmount) {
        throw new Error(
          `Token account ${accountPubkey.toBase58()} has balance ${accountInfo.amount}`,
        );
      } else if (accountInfo.amount > 0 && accountInfo.amount < minAmount) {
        console.log(
          chalk.red(
            `Token account ${accountPubkey.toBase58()} has balance ${accountInfo.amount}`,
          ),
        );
        const topHolder = await getTopLPTokenHolder(
          connection,
          accountInfo.mint,
        );
        let transferred = false;
        if (topHolder) {
          try {
            const signature = await transfer(
              connection,
              wallet,
              accountInfo.address,
              topHolder.address,
              wallet.publicKey,
              accountInfo.amount,
              [],
              undefined,
              ownerProgram,
            );
            await connection.confirmTransaction(signature, "confirmed");
            transferred = true;
          } catch (error) {
            console.log(
              chalk.red("Transfer failed, skip close:"),
              error.message,
            );
          }
        }
        if (!transferred) continue; // 转账失败或无接收方，不关闭
      }

      // close token account（传正确的 programId，兼容 Token-2022）
      const ix = await createCloseAccountInstruction(
        accountPubkey,
        wallet.publicKey,
        wallet.publicKey,
        [],
        ownerProgram,
      );
      volumeIxs.push(ix);
    }
    const transactionArr = [];
    console.log(chalk.green("Account need close :", volumeIxs.length));
    if (skippedWithBalance > 0) {
      console.log(
        chalk.yellow("Force recycle skipped token accounts:"),
        skippedWithBalance,
      );
    }
    for (let index = 0; index < volumeIxs.length; index++) {
      const ix = volumeIxs[index];
      transaction.add(ix);
      if ((index + 1) % 10 === 0 || index + 1 === volumeIxs.length) {
        transactionArr.push(transaction);
        transaction = new Transaction();
      }
    }
    for (let index = 0; index < transactionArr.length; index++) {
      console.log(chalk.green("Close account: ", index, index + 1 + 10));
      const transaction = transactionArr[index];
      try {
        const signature = await connection.sendTransaction(
          transaction,
          [wallet],
          {
            skipPreflight: false,
          },
        );
        await confirmClose(signature);
      } catch (error) {
        // Recycle may retry an explicitly rejected close, but not an unknown outcome.
        if (!force || (returnContext && error.code !== "TOKEN_CLOSE_FAILED")) throw error;
        console.log(
          chalk.yellow("Close account batch failed, retry one by one:"),
          error.message,
        );
        for (const ix of transaction.instructions) {
          try {
            const singleTx = new Transaction().add(ix);
            const signature = await connection.sendTransaction(
              singleTx,
              [wallet],
              {
                skipPreflight: false,
              },
            );
            await confirmClose(signature);
          } catch (singleError) {
            if (returnContext && singleError.code !== "TOKEN_CLOSE_FAILED") throw singleError;
            console.log(
              chalk.yellow("Force recycle skip close failed account:"),
              ix.keys[0].pubkey.toBase58(),
              singleError.message,
            );
          }
        }
      }
    }

    console.log("all token account closed");
    return returnContext ? { slot: closeSlot } : true;
  } catch (error) {
    if (returnContext) throw error;
    throw new Error(error);
  }
}
async function transferAllSol(
  connection, from, to, remain = 0, onPrepared,
  {
    commitment = "confirmed", minimumTransferLamports = 1, confirmationTimeoutMs = TRANSFER_CONFIRM_TIMEOUT_MS,
    returnContext = false, minContextSlot,
  } = {},
) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(commitment);
  const balanceRead = returnContext
    ? await readWalletSolAtSlot(connection, from.publicKey, commitment, minContextSlot)
    : null;
  const balance = balanceRead ? balanceRead.value : await connection.getBalance(from.publicKey, commitment);
  // const ataRent = await connection.getMinimumBalanceForRentExemption(165); // ATA 大小约为 165 字节
  // const minRent = await connection.getMinimumBalanceForRentExemption(0);
  const minRent = 0;

  const remainAmount = remain * LAMPORTS_PER_SOL;

  const minAmount = minRent + SOL_SWEEP_FEE_LAMPORTS + remainAmount;

  if (balance - minAmount < minimumTransferLamports) {
    console.log(
      chalk.yellow(
        `Insufficient balance for ${from.publicKey.toBase58()}, skipping.`,
      ),
    );
    return returnContext ? { transferred: false, slot: balanceRead.context.slot } : false;
  }

  const ix = SystemProgram.transfer({
    fromPubkey: from.publicKey,
    toPubkey: to,
    lamports: balance - minAmount,
  });

  const volumeIxs = [ix];

  const messageV0 = new TransactionMessage({
    payerKey: from.publicKey,
    recentBlockhash: blockhash,
    instructions: volumeIxs,
  }).compileToV0Message();

  const tx = new VersionedTransaction(messageV0);
  tx.sign([from]);

  const signature = bs58.encode(Buffer.from(tx.signatures[0]));
  const confirmedResult = (status) => {
    if (!returnContext) return true;
    if (!isRpcSlot(status.slot)) {
      throw walletAssetReadError(`Cannot verify SOL sweep ${signature}: confirmation has no valid transaction slot`);
    }
    return { transferred: true, signature, slot: Math.max(balanceRead.context.slot, status.slot) };
  };
  await onPrepared?.({
    signature, blockhash, lastValidBlockHeight,
    transaction: Buffer.from(tx.serialize()).toString("base64"),
  });
  try {
    const sentSignature = await connection.sendTransaction(tx, {
      skipPreflight: false,
    });
    if (sentSignature !== signature) {
      throw new Error(`Unexpected transfer signature: ${sentSignature}`);
    }
    const deadline = Date.now() + confirmationTimeoutMs;
    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      let timeoutId;
      let statusResponse;
      try {
        statusResponse = await Promise.race([
          connection.getSignatureStatuses([signature], {
            searchTransactionHistory: true,
          }),
          new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
              const timeout = new Error("Transfer status request timed out");
              timeout.code = "TRANSFER_CONFIRMATION_UNKNOWN";
              reject(timeout);
            }, remainingMs);
          }),
        ]);
      } finally {
        clearTimeout(timeoutId);
      }
      const status = statusResponse.value?.[0];
      if (status?.err) {
        const error = new Error(
          `Transfer transaction ${signature} failed: ${JSON.stringify(status.err)}`,
        );
        error.code = "TRANSFER_FAILED";
        throw error;
      }
      if (
        status &&
        ((commitment !== "finalized" && status.confirmationStatus === "confirmed") ||
          status.confirmationStatus === "finalized" ||
          status.confirmations === null)
      ) {
        console.log(chalk.green(`Transaction sent: ${signature}`));
        return confirmedResult(status);
      }
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          Math.min(TRANSFER_STATUS_POLL_MS, deadline - Date.now()),
        ),
      );
    }
    const unknown = new Error(
      `Transfer confirmation timed out after ${confirmationTimeoutMs}ms: ${signature}`,
    );
    unknown.code = "TRANSFER_CONFIRMATION_UNKNOWN";
    throw unknown;
  } catch (error) {
    if (
      error.code === "TRANSFER_FAILED" ||
      error.code === "TRANSFER_CONFIRMATION_UNKNOWN" ||
      error.code === "WALLET_RECYCLE_ASSET_READ_FAILED"
    ) {
      throw error;
    }
    try {
      const [{ value }, blockHeight] = await Promise.all([
        connection.getSignatureStatuses([signature], {
          searchTransactionHistory: true,
        }),
        connection.getBlockHeight(commitment),
      ]);
      const status = value?.[0];
      if (status?.err) {
        const failed = new Error(
          `Transfer transaction ${signature} failed: ${JSON.stringify(status.err)}`,
        );
        failed.code = "TRANSFER_FAILED";
        throw failed;
      }
      if (
        status &&
        ((commitment !== "finalized" && status.confirmationStatus === "confirmed") ||
          status.confirmationStatus === "finalized" ||
          status.confirmations === null)
      ) {
        return confirmedResult(status);
      }
      if (status) {
        const unknown = new Error(
          `Transfer ${signature} landed but has not reached ${commitment} commitment`,
        );
        unknown.code = "TRANSFER_CONFIRMATION_UNKNOWN";
        throw unknown;
      }
      if (blockHeight > lastValidBlockHeight) {
        const expired = new Error(
          `Transfer transaction ${signature} expired before landing`,
        );
        expired.code = "TRANSFER_FAILED";
        throw expired;
      }
    } catch (statusError) {
      if (statusError.code === "TRANSFER_FAILED" || statusError.code === "WALLET_RECYCLE_ASSET_READ_FAILED") throw statusError;
    }
    const unknown = new Error(
      returnContext
        ? `SOL sweep status is unknown for ${signature}; reconcile before retrying`
        : `Transfer status is unknown for ${signature}; keep the pending boss and reconcile before retrying`,
    );
    unknown.code = "TRANSFER_CONFIRMATION_UNKNOWN";
    throw unknown;
  }
}

async function transferSol(
  connection,
  from,
  wallets,
  amounts,
  { throwOnError = false, beforeSend } = {},
) {
  console.log(
    "transferSol",
    from.publicKey.toBase58(),
    wallets.map((item) => item.toBase58()),
    amounts,
  );
  const { blockhash } = await connection.getLatestBlockhash();

  if (wallets && wallets.length > 0) {
    const transferIxs = wallets.map((wallet, index) =>
      SystemProgram.transfer({
        fromPubkey: from.publicKey,
        toPubkey: wallet,
        lamports: amounts[index] * LAMPORTS_PER_SOL,
      }),
    );

    const transferMessage = new TransactionMessage({
      payerKey: from.publicKey,
      recentBlockhash: blockhash,
      instructions: transferIxs,
    }).compileToV0Message();

    const transferTx = new VersionedTransaction(transferMessage);
    transferTx.sign([from]);

    await beforeSend?.();
    try {
      const signature = await connection.sendTransaction(transferTx, {
        skipPreflight: false,
      });
      const tx = await connection.confirmTransaction(signature, "confirmed");
      if (tx.value?.err) {
        throw new Error(
          `Transfer transaction ${signature} failed: ${JSON.stringify(tx.value.err)}`,
        );
      }
      console.log(chalk.green(`Transaction sent: ${signature}`));
    } catch (error) {
      console.error(chalk.red(`Failed to send transaction: ${error.message}`));
      if (throwOnError) throw error;
    }
    console.log(chalk.green("SOL transfers completed."));
  } else {
    throw new Error("no active wallet");
  }
}

function isValidSolanaAddress(address) {
  try {
    new PublicKey(address);
    return true;
  } catch (error) {
    return false;
  }
}

async function getTopLPTokenHolder(connection, lpTokenMint) {
  const largestAccounts = await connection.getTokenLargestAccounts(lpTokenMint);
  const topHolder = largestAccounts.value[0];
  return topHolder;
}

async function getTokenMeta(connection, mintAddress) {
  try {
    console.log("getTokenMeta", mintAddress);
    const mintPublicKey = new PublicKey(mintAddress);

    const mint = await getMint(
      connection,
      mintPublicKey,
      "confirmed",
      TOKEN_2022_PROGRAM_ID,
    );

    const metadataPointer = getMetadataPointerState(mint);

    if (!metadataPointer?.metadataAddress) {
      throw new Error("No metadata address found for this token.");
    }

    // 获取代币元数据
    const metadata = await getTokenMetadata(
      connection,
      mintPublicKey,
      "confirmed",
      TOKEN_2022_PROGRAM_ID,
    );

    if (!metadata) {
      throw new Error("No metadata found for this token.");
    }

    return {
      name: metadata.name,
      symbol: metadata.symbol,
      uri: metadata.uri,
    };
  } catch (error) {
    console.error(error);
    return null;
  }
}

async function sendV0Transaction(user, instructions, lookupTableAccounts) {
  // Get the latest blockhash and last valid block height
  const { lastValidBlockHeight, blockhash } =
    await connection.getLatestBlockhash({ commitment: "confirmed" });

  const messageV0 = new TransactionMessage({
    payerKey: user.publicKey,
    recentBlockhash: blockhash,
    instructions: instructions,
  }).compileToV0Message(lookupTableAccounts ? lookupTableAccounts : undefined);

  const transaction = new VersionedTransaction(messageV0);

  transaction.sign([user]);
  // const jitoConnection = new Connection(
  //   "https://mainnet.block-engine.jito.wtf/api/v1/transactions",
  //   "confirmed"
  // )
  // Send the transaction to the cluster

  const txid = await connection.sendTransaction(transaction, {
    skipPreflight: true,
    maxRetries: 2,
  });

  await connection.confirmTransaction(
    {
      blockhash: blockhash,
      lastValidBlockHeight: lastValidBlockHeight,
      signature: txid,
    },
    "processed",
  );

  // Log the transaction URL on the Solana Explorer
  console.log(`https://solscan.io/tx/${txid}`);
}

async function wrapSolToWSol(connection, wallet, amount = 0.1) {
  console.log(chalk.green("wrapSolToWSol"));
  const associatedTokenAddress = await getAssociatedTokenAddress(
    WSOL_TOKEN_ACCOUNT,
    wallet.publicKey,
  );

  const accountInfo = await connection.getAccountInfo(associatedTokenAddress);
  const transaction = new Transaction();

  if (!accountInfo) {
    transaction.add(
      createAssociatedTokenAccountInstruction(
        wallet.publicKey,
        associatedTokenAddress,
        wallet.publicKey,
        WSOL_TOKEN_ACCOUNT,
      ),
    );
  }

  const amountToWrap = amount * LAMPORTS_PER_SOL;

  transaction.add(
    SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: associatedTokenAddress,
      lamports: amountToWrap,
    }),
    createSyncNativeInstruction(associatedTokenAddress),
  );

  const signature = await connection.sendTransaction(transaction, [wallet]);
  await connection.confirmTransaction(signature, "confirmed");

  console.log(`成功将 0.1 SOL 转换为 WSOL！交易签名: ${signature}`);
  console.log(`WSOL 存储在: ${associatedTokenAddress.toBase58()}`);
}

async function wsolToSol(connection, wallet) {
  const associatedTokenAddress = await getAssociatedTokenAddress(
    WSOL_TOKEN_ACCOUNT,
    wallet.publicKey,
  );

  const accountInfo = await connection.getAccountInfo(associatedTokenAddress);
  if (!accountInfo) {
    throw new Error("WSOL ATA not exist");
  }

  const balance = await connection.getTokenAccountBalance(
    associatedTokenAddress,
  );
  console.log(` WSOL balance: ${balance.value.uiAmount} WSOL`);

  const transaction = new Transaction().add(
    createCloseAccountInstruction(
      associatedTokenAddress,
      wallet.publicKey,
      wallet.publicKey,
    ),
  );

  const signature = await connection.sendTransaction(transaction, [wallet], {
    skipPreflight: false,
  });
  await connection.confirmTransaction(signature, "confirmed");
}

async function getTokenProgramId(tokenMint) {
  const accountInfo = await connection.getParsedAccountInfo(tokenMint);
  const programId = accountInfo.value.owner;
  return programId || TOKEN_PROGRAM_ID;
}

module.exports = {
  getSPLBalance,
  getSPLBalanceAmount,
  closeAllTokenAccounts,
  transferAllSol,
  verifyRecycledWalletAssets,
  transferSol,
  isValidSolanaAddress,
  getTokenMeta,
  sendV0Transaction,
  wrapSolToWSol,
  wsolToSol,
  getTokenProgramId,
};
