"use strict";

const { createHash } = require("node:crypto");
const { PublicKey } = require("@solana/web3.js");
const bs58 = require("bs58");
const pump = require("../libs/pumpfun/IDL/pump-fun.json");
const pumpAmm = require("../libs/pumpfun/IDL/pumpswap.json");
const { RAYDIUM_CPMM_PROGRAM_ID, RAYDIUM_LAUNCHPAD_PROGRAM_ID } = require("../constants/raydium");

const discriminator = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");
const swapProgram = (position, names) => new Map(names.map((name) => [discriminator(name), position]));
const SWAP_PROGRAMS = new Map([
  [pump.address, new Map([
    ...swapProgram(6, ["buy", "sell", "buy_exact_sol_in"]),
    ...swapProgram(13, ["buy_v2", "sell_v2", "buy_exact_quote_in_v2"]),
    ...swapProgram(8, ["buy_v3", "sell_v3", "buy_exact_quote_in_v3"]),
  ])],
  [pumpAmm.address, swapProgram(1, ["buy", "sell", "buy_exact_quote_in"])],
  [RAYDIUM_CPMM_PROGRAM_ID.toBase58(), swapProgram(0, ["swap_base_input", "swap_base_output"])],
  [RAYDIUM_LAUNCHPAD_PROGRAM_ID.toBase58(), swapProgram(0, ["buy_exact_in", "buy_exact_out", "sell_exact_in", "sell_exact_out"])],
]);

/**
 * The current RPC can return transaction version 1, while the 1.x web3.js
 * response schema only accepts `legacy` and version 0. Use the connection's
 * raw JSON-RPC methods so newer transaction versions are not rejected by the
 * client-side superstruct validator.
 */
function assertRpcResponse(response, methodName) {
  if (response?.error) {
    const error = new Error(
      response.error.message || `Solana RPC ${methodName} failed`,
    );
    error.code = response.error.code;
    error.data = response.error.data;
    throw error;
  }
  return response?.result ?? null;
}

async function getParsedTransactions(connection, signatures, config = {}) {
  if (!signatures || signatures.length === 0) return [];

  const rpcConfig = {
    ...config,
    encoding: "jsonParsed",
  };
  const batch = signatures.map((signature) => ({
    methodName: "getTransaction",
    args: [signature, rpcConfig],
  }));

  if (typeof connection._rpcBatchRequest !== "function") {
    if (typeof connection._rpcRequest === "function") {
      const responses = await Promise.all(
        batch.map(({ args }) => connection._rpcRequest("getTransaction", args)),
      );
      return responses.map((response) =>
        assertRpcResponse(response, "getParsedTransactions"),
      );
    }
    // Keep compatibility with alternate Connection implementations.
    return connection.getParsedTransactions(signatures, config);
  }

  const responses = await connection._rpcBatchRequest(batch);
  return responses.map((response) =>
    assertRpcResponse(response, "getParsedTransactions"),
  );
}

async function getTransaction(connection, signature, config = {}) {
  const rpcConfig = { ...config };

  if (typeof connection._rpcRequest !== "function") {
    return connection.getTransaction(signature, config);
  }

  const response = await connection._rpcRequest("getTransaction", [
    signature,
    rpcConfig,
  ]);
  return assertRpcResponse(response, "getTransaction");
}

function isConfirmedSwap(transaction, address) {
  if (transaction?.meta?.err !== null) return false;
  const message = transaction.transaction?.message;
  if (!message?.accountKeys?.some((key) => key.signer === true && key.pubkey?.toString() === address)) {
    return false;
  }
  const instructions = [
    ...(message.instructions || []),
    ...(transaction.meta.innerInstructions || []).flatMap(({ instructions }) => instructions || []),
  ];
  return instructions.some((ix) => {
    const program = SWAP_PROGRAMS.get(ix.programId?.toString());
    if (!program || !ix.data) return false;
    try {
      const tag = Buffer.from(bs58.decode(ix.data).subarray(0, 8)).toString("hex");
      const position = program.get(tag);
      return position !== undefined && ix.accounts?.[position]?.toString() === address;
    } catch {
      return false;
    }
  });
}

async function findLatestTrade({ connection, rpc, address, start, end, maxPages = 10, signatureCommitment = "finalized" }) {
  const key = new PublicKey(address);
  const after = Math.floor(start.getTime() / 1000);
  const beforeTime = end ? Math.floor(end.getTime() / 1000) : Infinity;
  const pageSize = 20;
  const batchSize = 8;
  let before;
  let sawWindowSignature = false;
  let sawSuccessfulSignature = false;
  let sawUndatedSignature = false;
  for (let page = 0; page < maxPages; page++) {
    const signatures = await rpc(() => connection.getSignaturesForAddress(key, {
      limit: pageSize,
      ...(before ? { before } : {}),
    }, signatureCommitment));
    const eligible = [];
    let reachedStart = false;
    for (const item of signatures) {
      if (Number.isFinite(item.blockTime) && item.blockTime < after) {
        reachedStart = true;
        break;
      }
      if (Number.isFinite(item.blockTime) && item.blockTime > beforeTime) continue;
      if (Number.isFinite(item.blockTime)) sawWindowSignature = true;
      else if (item.err) sawUndatedSignature = true;
      if (!item.err) eligible.push(item);
    }
    for (let i = 0; i < eligible.length; i += batchSize) {
      const items = eligible.slice(i, i + batchSize);
      const transactions = await rpc(() => getParsedTransactions(connection, items.map((item) => item.signature), {
        commitment: signatureCommitment, maxSupportedTransactionVersion: 1,
      }));
      const bySignature = new Map(transactions.filter(Boolean).map((tx) => [tx.transaction?.signatures?.[0], tx]));
      for (const item of items) {
        const transaction = bySignature.get(item.signature);
        if (!transaction?.meta) return { status: "incomplete" };
        const blockTime = transaction.blockTime ?? item.blockTime;
        if (Number.isFinite(blockTime)) {
          if (blockTime < after || blockTime > beforeTime) continue;
          sawWindowSignature = true;
          if (transaction.meta.err === null) sawSuccessfulSignature = true;
        } else {
          sawUndatedSignature = true;
        }
        if (!isConfirmedSwap(transaction, address)) continue;
        if (!Number.isFinite(blockTime) || (signatureCommitment === "confirmed" && item.confirmationStatus !== "finalized")) {
          return { status: "incomplete" };
        }
        return { status: "found", lastTradeAt: new Date(blockTime * 1000), lastTradeSignature: item.signature };
      }
    }
    if (reachedStart || signatures.length < pageSize) {
      if (sawUndatedSignature && !sawSuccessfulSignature) return { status: "incomplete" };
      const reason = sawSuccessfulSignature ? "no_recognized_swap" : sawWindowSignature ? "only_failed_signatures" : "no_window_signatures";
      return { status: "not_found", reason };
    }
    const next = signatures.at(-1)?.signature;
    if (!next || next === before) return { status: "incomplete" };
    before = next;
  }
  return { status: "incomplete" };
}

module.exports = {
  findLatestTrade,
  getParsedTransactions,
  getTransaction,
  isConfirmedSwap,
};
