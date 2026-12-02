const { encryptedPrivateKeyField, stripPrivateKey } = require("../utils/executeWalletCrypto");

module.exports = (app) => {
  const mongoose = app.mongoose;
  const Schema = mongoose.Schema;

  const WalletHistorySchema = new Schema(
    {
      address: { type: String, required: true, index: true },
      privateKey: encryptedPrivateKeyField(),
      sourceExecuteWalletId: { type: Schema.Types.ObjectId, required: true },
      eid: {
        type: Schema.Types.BigInt,
        get: (value) => (value == null ? value : Number(value)),
      },
      line: { type: Number, required: true, index: true },
      wid: { type: Number, required: true },
      active: { type: Boolean, default: false },
      hasTransaction: { type: Boolean, default: false },
      lastTradeAt: { type: Date },
      lastTradeSignature: { type: String },
      reuseCount: { type: Number, default: 0 },
      createTime: { type: Date, default: Date.now },
      recycledAt: { type: Date },
      reusedByEid: { type: Schema.Types.BigInt },
      reusedByWid: { type: Number },
      walletAddressId: { type: Schema.Types.ObjectId },
    },
    { toJSON: { getters: true, transform: stripPrivateKey }, toObject: { getters: true, transform: stripPrivateKey } },
  );

  WalletHistorySchema.index({ line: 1, active: 1, reusedByEid: 1, eid: -1, recycledAt: -1 });
  WalletHistorySchema.index({ active: 1, hasTransaction: 1, eid: 1, recycledAt: 1, wid: 1, _id: 1 });
  WalletHistorySchema.index({ active: 1, hasTransaction: 1, lastTradeAt: 1 });
  WalletHistorySchema.index({ sourceExecuteWalletId: 1 });

  return mongoose.model("ExecuteWalletHistory", WalletHistorySchema);
};
