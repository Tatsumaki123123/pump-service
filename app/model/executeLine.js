module.exports = (app) => {
  const mongoose = app.mongoose;
  const Schema = mongoose.Schema;

  const schema = new Schema({
    lineId: { type: Number, unique: true },
    lineName: { type: String },
    // Positional wallet settings; token sweeps require exactly one mainWallet: true.
    walletConfig: { type: Array },
    // Line-level trade settings. Top-level slippage and batchPlatform are legacy fallbacks.
    tradeConfig: { type: Object },
    withdrawAddress: { type: String },
    groupId: { type: Number },
    groupSort: { type: Object },
    autoStep: { type: Array },
    sourceWeb: { type: String },
    lineBots: { type: Array },
    tokenIndex: { type: Number },
    autoSwap: { type: Boolean },
    firstWallet: { type: Object },
    needFirstWallet: { type: Boolean, default: false },
    minFollowStates: { type: Number, default: 0 },
    maxBuyTax: { type: Number },
    slippage: { type: Number },
    batchPlatform: { type: String },
  });

  return mongoose.model("ExecuteLine", schema);
};
