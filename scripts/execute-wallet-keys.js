#!/usr/bin/env node
"use strict";

const { parseArgs } = require("node:util");
const {
  PASSWORD_ENV, deriveWalletKey, generateWalletPassword, isEncryptedWalletKey,
  openWalletKeypair, encodeWalletKeypair,
} = require("../app/utils/executeWalletCrypto");

const COLLECTIONS = {
  boss: ["executedatas", "bossAddress"],
  wallet: ["executewallets", "address"],
  pool: ["executewalletaddresses", "address"],
  history: ["executewallethistories", "address"],
};
const URI_ENV = "EXECUTE_WALLET_MONGO_URI";
const USAGE = `Usage:
  node scripts/execute-wallet-keys.js generate-password
  node scripts/execute-wallet-keys.js recover --db NAME --kind boss|wallet|pool|history --address PUBKEY

Recovery is read-only. Set ${URI_ENV} to an authorized read-only MongoDB connection.
Legacy Base58 records can be recovered without an encryption password. For encrypted
records, enter ${PASSWORD_ENV} at the hidden prompt. Do not put it in .env or command arguments.
Recover prints one private key to an interactive terminal only. Use a private terminal.`;

function safeError(message) {
  return Object.assign(new Error(message), { safeToShow: true });
}

function readHiddenPassword(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY || !process.stderr.isTTY) {
      reject(safeError("A private interactive terminal is required"));
      return;
    }
    const wasRaw = Boolean(input.isRaw);
    let password = "";
    const finish = (error, value) => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.setRawMode(wasRaw);
      input.pause();
      process.stderr.write("\n");
      password = "";
      if (error) reject(error);
      else resolve(value);
    };
    const onEnd = () => finish(safeError("Password entry cancelled"));
    const onData = (chunk) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\r" || char === "\n") return finish(null, password);
        if (char === "\x03" || char === "\x04") return onEnd();
        if (char === "\b" || char === "\x7f") password = password.slice(0, -1);
        else if (/[A-Za-z0-9_-]/.test(char) && password.length < 128) password += char;
        else return finish(safeError("Invalid input; paste only the generated password"));
      }
    };
    process.stderr.write(prompt);
    input.setRawMode(true);
    input.on("data", onData);
    input.once("end", onEnd);
    input.resume();
  });
}

async function recover(collection, scope, addressField, address, readPassword) {
  const rows = await collection.find({ [addressField]: address }, {
    projection: { _id: 0, privateKey: 1 },
  }).limit(scope === "history" ? 101 : 2).toArray();
  if (rows.length === 0) throw safeError("Address not found in the selected collection");
  if (scope === "history" && rows.length === 101) throw safeError("Too many history rows; recover from the canonical wallet collection");
  if (scope !== "history" && rows.length !== 1) throw safeError("Address is not unique in the selected collection");
  const keys = new Set();
  let key;
  try {
    for (const { privateKey } of rows) {
      if (scope === "history" && privateKey == null) continue;
      if (!key && isEncryptedWalletKey(privateKey)) key = deriveWalletKey(await readPassword());
      const keypair = openWalletKeypair(scope, address, privateKey, { key });
      keys.add(encodeWalletKeypair(keypair));
    }
    if (keys.size !== 1) throw safeError("No single private key was found for this address");
    return keys.values().next().value;
  } finally {
    key?.fill(0);
  }
}

async function main(args = process.argv.slice(2)) {
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
    console.log(USAGE);
    return;
  }
  const [command, ...flags] = args;
  if (command === "generate-password" && flags.length === 0) {
    if (!process.stdout.isTTY) throw safeError("Generate the password in a private interactive terminal");
    console.log(generateWalletPassword());
    return;
  }
  if (command !== "recover") throw safeError(USAGE);
  let values;
  try {
    ({ values } = parseArgs({ args: flags, options: {
      db: { type: "string" }, kind: { type: "string" }, address: { type: "string" },
    } }));
  } catch {
    throw safeError(USAGE);
  }
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(values.db || "")) throw safeError("Provide an explicit --db NAME");
  if (!Object.hasOwn(COLLECTIONS, values.kind || "") || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(values.address || "")) {
    throw safeError("Recover requires --kind and a valid --address");
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    throw safeError("Recovery requires a private interactive terminal");
  }
  const uri = process.env[URI_ENV];
  if (!uri) throw safeError(`Set ${URI_ENV} (no implicit database or .env fallback)`);
  let client;
  try {
    const { mongo: { MongoClient } } = require("mongoose");
    client = new MongoClient(uri, { readPreference: "primary", serverSelectionTimeoutMS: 5000, socketTimeoutMS: 30000 });
    await client.connect();
    const [name, addressField] = COLLECTIONS[values.kind];
    const privateKey = await recover(client.db(values.db).collection(name), values.kind, addressField, values.address,
      () => readHiddenPassword("Wallet encryption password (hidden): "));
    console.log(privateKey);
  } finally {
    await client?.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.safeToShow || /^WALLET_KEY_/.test(error.code || "") ? error.message
      : "Wallet key recovery failed; check database access and the selected record. No credentials or keys are logged.");
    process.exitCode = 1;
  });
}

module.exports = { recover };
