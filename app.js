const { PASSWORD_ENV, deriveWalletKey } = require("./app/utils/executeWalletCrypto");

class AppBootHook {
  constructor(app) {
    this.app = app;
  }

  async didReady() {
    if (this.app.config.env === "prod" || process.env[PASSWORD_ENV] !== undefined) {
      deriveWalletKey(process.env[PASSWORD_ENV]).fill(0);
    }
    console.log("didReady");
    const { app } = this;
    app.messenger.on("initListener", (data) => {
      const ctx = app.createAnonymousContext();
      // await ctx.service.autoSwap.start(10000);
    });
  }

  async beforeClose() {
    console.log("beforeClose");

    const { app } = this;
    const ctx = app.createAnonymousContext();
    // await ctx.service.pumpfunMonitor.stopMonitor();
  }
}

module.exports = AppBootHook;
