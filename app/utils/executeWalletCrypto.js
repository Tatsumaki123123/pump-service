"use strict";

const { createCipheriv, createDecipheriv, hkdfSync, randomBytes } = require("node:crypto");
const { Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");

const PASSWORD_ENV = "EXECUTE_WALLET_ENCRYPTION_PASSWORD";
const PREFIX = "enc:v1:";
const ENVELOPE = /^enc:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{86}$/;
const LEGACY = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const SCOPES = new Set(["boss", "wallet", "pool", "history"]);

function walletKeyError(code, message) {
  return Object.assign(new Error(message), { code });
}

function generateWalletPassword() {
  return randomBytes(32).toString("base64url");
}

// Only accepts the encoding produced by generateWalletPassword, not human-chosen passphrases.
function deriveWalletKey(password) {
  if (typeof password !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(password)) {
    throw walletKeyError("WALLET_KEY_CONFIG", `Set ${PASSWORD_ENV} to the 32-byte generated wallet password`);
  }
  const raw = Buffer.from(password, "base64url");
  try {
    if (raw.toString("base64url") !== password) {
      throw walletKeyError("WALLET_KEY_CONFIG", `Invalid ${PASSWORD_ENV} encoding`);
    }
    return Buffer.from(hkdfSync("sha256", raw, Buffer.alloc(0), "pump-service/execute-wallet/v1", 32));
  } finally {
    raw.fill(0);
  }
}

function aad(scope, address) {
  if (!SCOPES.has(scope) || typeof address !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    throw walletKeyError("WALLET_KEY_INVALID", "Wallet key record is missing a valid scope or address");
  }
  return Buffer.from(`${PREFIX}${scope}:${address}`);
}

function keypairForBytes(bytes, address) {
  let keypair;
  try {
    // web3.js retains the provided array; copy before the caller zeroes it.
    keypair = Keypair.fromSecretKey(Uint8Array.from(bytes));
  } catch {
    throw walletKeyError("WALLET_KEY_INVALID", "Wallet private key is invalid");
  }
  if (keypair.publicKey.toBase58() !== address) {
    throw walletKeyError("WALLET_KEY_INVALID", "Wallet private key does not match address");
  }
  return keypair;
}

function isEncryptedWalletKey(value) {
  return typeof value === "string" && ENVELOPE.test(value);
}

function sealWalletKeypair(scope, keypair, key) {
  const address = keypair.publicKey.toBase58();
  const context = aad(scope, address);
  const actualKey = key ?? deriveWalletKey(process.env[PASSWORD_ENV]);
  let plaintext;
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", actualKey, iv);
    cipher.setAAD(context);
    plaintext = keypair.secretKey;
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return `${PREFIX}${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${ciphertext.toString("base64url")}`;
  } finally {
    plaintext?.fill(0);
    if (!key) actualKey.fill(0);
  }
}

function openWalletKeypair(scope, address, value, { key, allowLegacy = true } = {}) {
  const context = aad(scope, address);
  if (typeof value !== "string") {
    throw walletKeyError("WALLET_KEY_INVALID", "Wallet private key is missing");
  }
  if (!value.startsWith("enc:")) {
    if (!allowLegacy || !LEGACY.test(value)) {
      throw walletKeyError("WALLET_KEY_INVALID", "Wallet private key is not a supported encrypted or legacy key");
    }
    const bytes = bs58.decode(value);
    try {
      return keypairForBytes(bytes, address);
    } finally {
      bytes.fill(0);
    }
  }
  if (!isEncryptedWalletKey(value)) {
    throw walletKeyError("WALLET_KEY_DECRYPT", "Wallet private key envelope is invalid or unsupported");
  }
  const actualKey = key ?? deriveWalletKey(process.env[PASSWORD_ENV]);
  const parts = value.slice(PREFIX.length).split(":");
  let plaintext;
  try {
    const decoded = parts.map((part) => Buffer.from(part, "base64url"));
    if (decoded.some((part, i) => part.toString("base64url") !== parts[i])) throw new Error();
    const [iv, tag, ciphertext] = decoded;
    const decipher = createDecipheriv("aes-256-gcm", actualKey, iv);
    decipher.setAAD(context);
    decipher.setAuthTag(tag);
    plaintext = decipher.update(ciphertext);
    decipher.final();
    return keypairForBytes(plaintext, address);
  } catch {
    throw walletKeyError("WALLET_KEY_DECRYPT", "Wallet private key could not be authenticated (check password and record)");
  } finally {
    plaintext?.fill(0);
    if (!key) actualKey.fill(0);
  }
}

function encodeWalletKeypair(keypair) {
  const bytes = keypair.secretKey;
  try {
    return bs58.encode(bytes);
  } finally {
    bytes.fill(0);
  }
}

// Do not decrypt in a Mongoose getter: lean queries do not run getters and
// serialization must never turn an encrypted database value into cleartext.
function encryptedPrivateKeyField(options) {
  return {
    type: String,
    ...options,
    select: false,
    validate: {
      validator(value) {
        if (isEncryptedWalletKey(value)) return true;
        // Hydrated legacy documents can save other fields without rewriting the key.
        return this?.$isNew === false && typeof this.isModified === "function" &&
          !this.isModified("privateKey") && typeof value === "string" && LEGACY.test(value);
      },
      message: "New or changed wallet private keys must be encrypted",
    },
  };
}

function stripPrivateKey(_doc, result) {
  delete result.privateKey;
  return result;
}

module.exports = {
  PASSWORD_ENV, deriveWalletKey, generateWalletPassword, isEncryptedWalletKey,
  openWalletKeypair, sealWalletKeypair, encodeWalletKeypair, encryptedPrivateKeyField,
  stripPrivateKey,
};
