const { isObject } = require("lodash");

const BN = require("bn.js");
const { PublicKey } = require("@solana/web3.js");

function retrieveEnvVariable(variableName) {
  const variable = process.env[variableName] || "";
  if (!variable) {
    console.error(`${variableName} is not set`);
    process.exit(1);
  }
  return variable;
}

function sleep(s) {
  return new Promise((resolve) => setTimeout(resolve, s * 1000));
}

function splitIntoBundles(items, maxSize = 5) {
  if (!Array.isArray(items)) {
    throw new TypeError("items must be an array");
  }
  if (!Number.isInteger(maxSize) || maxSize < 2) {
    throw new RangeError("maxSize must be an integer greater than 1");
  }

  const bundles = [];
  let index = 0;
  while (index < items.length) {
    const remaining = items.length - index;
    let size = Math.min(maxSize, remaining);
    if (remaining - size === 1) {
      size -= 1;
    }
    bundles.push(items.slice(index, index + size));
    index += size;
  }
  return bundles;
}

function retry(func, maxAttempts = 3) {
  let attempts = 0;
  while (attempts < maxAttempts) {
    try {
      attempts++;
      return func();
    } catch (error) {
      if (attempts === maxAttempts) {
        throw error;
      }
      console.log(`Attempt ${attempts} failed: ${error.message}`);
    }
  }
}

async function retryAsync(func, maxAttempts = 3, onError = false) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await func();
    } catch (error) {
      lastError = error;
      console.log(`Attempt ${attempt} failed: ${error.message}`);
      if (attempt === maxAttempts) {
        onError && (await onError());
        console.error(lastError);
        return false;
      }
    }
  }
}

function bnLayoutFormatter(obj) {
  const newObj = {};
  for (const key in obj) {
    if (obj[key]?.constructor?.name === "PublicKey") {
      newObj[key] = obj[key].toBase58();
    } else if (obj[key]?.constructor?.name === "BN") {
      newObj[key] = Number(obj[key].toString());
    } else if (obj[key]?.constructor?.name === "BigInt") {
      newObj[key] = Number(obj[key].toString());
    } else if (obj[key]?.constructor?.name === "Buffer") {
      newObj[key] = obj[key].toString("base64");
    } else if (isObject(obj[key])) {
      newObj[key] = { ...obj[key] };
      bnLayoutFormatter(newObj[key]);
    } else {
      newObj[key] = obj[key];
    }
  }
  return newObj;
}

function reverseBnLayoutFormatter(obj, options = {}) {
  const newObj = {};
  for (const key in obj) {
    try {
      if (typeof obj[key] === "string") {
        newObj[key] = new PublicKey(obj[key]);
      } else if (typeof obj[key] === "number" || typeof obj[key] === "string") {
        newObj[key] = new BN(obj[key].toString());
      } else if (isObject(obj[key])) {
        newObj[key] = { ...obj[key] };
        reverseBnLayoutFormatter(newObj[key]);
      } else {
        newObj[key] = obj[key];
      }
    } catch (error) {
      console.warn(`Failed to convert ${key}: ${error.message}`);
      newObj[key] = obj[key];
    }
  }
  return newObj;
}

const DEFAULT_WALLET_REUSE_BEFORE_DAYS = 5;
const WALLET_REUSE_TRADE_EVIDENCE = {
  lastTradeAt: { $type: "date" },
  lastTradeSignature: { $type: "string", $gt: "" },
};
const WALLET_REUSE_BATCH_FIELDS = { line: 1, active: 1, bossStatus: 1, bossPending: 1, bossAddress: 1 };
const WALLET_REUSE_POOL_FIELDS = { address: 1, status: 1, useLine: 1, useEid: 1, useTime: 1, endTime: 1 };

function getWalletReuseCriteria(now, targetEid, options = {}) {
  const { reuseBeforeTime: exclusiveCutoff, reuseBeforeEid } = options;
  const days = exclusiveCutoff != null || reuseBeforeEid != null
    ? null : options.reuseBeforeDays ?? DEFAULT_WALLET_REUSE_BEFORE_DAYS;
  const cutoff = days == null ? now : new Date(now.getTime() - days * 86400000);
  const filter = {
    isActive: false,
    hasTransaction: true,
    reusedFromEid: { $exists: false },
    reusedFromWid: { $exists: false },
    $or: [{ reuseCount: 0 }, { reuseCount: { $exists: false } }],
    eid: { $gt: 0, ...(targetEid != null && { $ne: targetEid }), ...(reuseBeforeEid != null && { $lt: reuseBeforeEid }) },
    lastTradeAt: { $type: "date", $lte: cutoff, ...(exclusiveCutoff && { $lt: exclusiveCutoff }) },
    lastTradeSignature: WALLET_REUSE_TRADE_EVIDENCE.lastTradeSignature,
  };
  return { filter, days, cutoff, exclusiveCutoff };
}

function isValidWalletDate(value) {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function hasWalletReuseEvidence(wallet, now, { cutoff, exclusiveCutoff }) {
  const { lastTradeAt, lastTradeSignature, recycledAt } = wallet;
  return isValidWalletDate(lastTradeAt) && lastTradeAt <= cutoff &&
    (!exclusiveCutoff || lastTradeAt < exclusiveCutoff) &&
    typeof lastTradeSignature === "string" && Boolean(lastTradeSignature.trim()) &&
    (!Object.hasOwn(wallet, "recycledAt") || (isValidWalletDate(recycledAt) && recycledAt <= now && lastTradeAt <= recycledAt));
}

function getWalletReuseBatchRejection(wallet, batch, targetBossAddress) {
  if (wallet.address === targetBossAddress) return "bossAddress";
  if (!batch || !Number.isSafeInteger(batch.line) || batch.line < 1 || batch.bossPending === true) return "sourceBatchMismatch";
  if (wallet.address === batch.bossAddress) return "bossAddress";
  if (!Object.hasOwn(wallet, "recycledAt") &&
      (batch.active !== false || (Object.hasOwn(batch, "bossStatus") && batch.bossStatus !== "retired"))) {
    return "legacyBatchNotRetired";
  }
  return null;
}

function matchesWalletReusePool(wallet, pool, sourceLine, now) {
  if (wallet.walletAddressId != null && String(wallet.walletAddressId) !== String(pool?._id)) return false;
  return !pool || (pool.status === "ended" && pool.useLine === sourceLine && String(pool.useEid) === String(wallet.eid) &&
    isValidWalletDate(pool.endTime) && pool.endTime <= now && wallet.lastTradeAt <= pool.endTime);
}

module.exports = {
  DEFAULT_WALLET_REUSE_BEFORE_DAYS,
  WALLET_REUSE_TRADE_EVIDENCE,
  WALLET_REUSE_BATCH_FIELDS,
  WALLET_REUSE_POOL_FIELDS,
  getWalletReuseCriteria,
  hasWalletReuseEvidence,
  getWalletReuseBatchRejection,
  matchesWalletReusePool,
  retrieveEnvVariable,
  sleep,
  splitIntoBundles,
  retry,
  retryAsync,
  bnLayoutFormatter,
  reverseBnLayoutFormatter,
};
