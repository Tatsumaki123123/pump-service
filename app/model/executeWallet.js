const { encryptedPrivateKeyField, stripPrivateKey } = require("../utils/executeWalletCrypto");

module.exports = (app) => {
  const mongoose = app.mongoose;
  const Schema = mongoose.Schema;

  const WalletSchema = new Schema(
    {
      address: { type: String, unique: true, required: true },
      privateKey: encryptedPrivateKeyField(),
      walletAddressId: { type: Schema.Types.ObjectId, index: true },
      wid: { type: Number },
      eid: {
        type: Schema.Types.BigInt,
        get: (value) => (value == null ? value : Number(value)),
      },
      isActive: { type: Boolean, default: true },
      hasTransaction: { type: Boolean, default: false },
      lastTradeAt: { type: Date },
      lastTradeSignature: { type: String },
      reuseCount: { type: Number, default: 0 },
      createTime: { type: Date, default: Date.now },
      recycledAt: { type: Date },
      reusedFromEid: {
        type: Schema.Types.BigInt,
        get: (value) => (value == null ? value : Number(value)),
      },
      reusedFromWid: { type: Number },
    },
    { toJSON: { getters: true, transform: stripPrivateKey }, toObject: { getters: true, transform: stripPrivateKey } },
  );

  WalletSchema.index({ eid: 1 });
  WalletSchema.index({ reusedFromEid: 1 }, { sparse: true });
  WalletSchema.index({ isActive: 1, hasTransaction: 1, lastTradeAt: 1 });

  return mongoose.model("ExecuteWallet", WalletSchema);
};
