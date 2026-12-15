"use strict";

const { Controller } = require("egg");
const BaseController = require("./base");
const { Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");
const { connection, WALLET_SOURCES } = require("../constants");
const { closeAllTokenAccounts } = require("../utils/solana");

class ExecuteSwap extends BaseController {
  async start() {
    const { ctx } = this;
    const { line, times } = ctx.request.body;
    if (line) {
      const res = await ctx.service.executeSwap.start(line, times);
      this.success(true);
    } else {
      throw new Error("Params error");
    }
  }

  async generateWallets() {
    const { ctx } = this;
    const body = ctx.request.body ?? {};
    const {
      line,
      walletSource = WALLET_SOURCES.NEW,
      reuseBeforeDays,
      reuseBeforeTime,
      reuseBeforeEid,
    } = body;
    if (Object.hasOwn(body, "isOld") || Object.hasOwn(body, "reuseLineWallets")) {
      ctx.throw(400, "isOld and reuseLineWallets are no longer supported; use walletSource");
    }
    if (!Object.values(WALLET_SOURCES).includes(walletSource)) {
      ctx.throw(400, "walletSource must be new, addressPool, or lineHistory");
    }
    if (reuseBeforeDays != null && (!Number.isSafeInteger(reuseBeforeDays) || reuseBeforeDays < 1 || reuseBeforeDays > 3650)) {
      ctx.throw(400, "reuseBeforeDays must be an integer between 1 and 3650");
    }
    if (
      reuseBeforeTime != null &&
      (typeof reuseBeforeTime !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(reuseBeforeTime) ||
        Number.isNaN(Date.parse(reuseBeforeTime)))
    ) {
      ctx.throw(400, "reuseBeforeTime must be an ISO-8601 datetime with timezone");
    }
    if (reuseBeforeEid != null && (!Number.isSafeInteger(reuseBeforeEid) || reuseBeforeEid < 1)) {
      ctx.throw(400, "reuseBeforeEid must be a positive safe integer");
    }
    const cutoffCount = [reuseBeforeDays, reuseBeforeTime, reuseBeforeEid].filter((value) => value != null).length;
    if (cutoffCount > 1) {
      ctx.throw(400, "Only one of reuseBeforeDays, reuseBeforeTime, or reuseBeforeEid may be set");
    }
    if (cutoffCount > 0 && walletSource !== WALLET_SOURCES.LINE_HISTORY) {
      ctx.throw(400, "reuse cutoff options require walletSource=lineHistory");
    }
    if (!line) {
      ctx.throw(400, "Params error");
    }
    const res = await ctx.service.executeSwap.generateWallets(line, walletSource, {
      ...(reuseBeforeDays == null ? {} : { reuseBeforeDays }),
      ...(reuseBeforeTime == null ? {} : { reuseBeforeTime: new Date(reuseBeforeTime) }),
      ...(reuseBeforeEid == null ? {} : { reuseBeforeEid }),
    });
    this.success(res);
  }

  async generateWalletAddresses() {
    const { num } = this.ctx.request.body;
    this.success(await this.ctx.service.executeSwap.generateWalletAddresses(num));
  }

  async getWalletAddresses() {
    const { status, lineId, page, pageSize, sortOrder } = this.ctx.request.body;
    this.success(
      await this.ctx.service.executeSwap.getWalletAddresses({
        status,
        lineId,
        page,
        pageSize,
        sortOrder,
      }),
    );
  }

  async deleteWalletAddresses() {
    const { ids } = this.ctx.request.body;
    this.success(await this.ctx.service.executeSwap.deleteWalletAddresses(ids));
  }

  async getWalletAddressBalances() {
    const { addresses } = this.ctx.request.body;
    this.success(await this.ctx.service.walletAdmin.getWalletBalances(addresses));
  }

  async end() {
    const { ctx } = this;
    const { line, force = false } = ctx.request.body;
    if (line) {
      const res = await ctx.service.executeSwap.end(line, force);
      this.success(res);
    } else {
      throw new Error("Params error");
    }
  }

  async buyToken() {
    const { ctx } = this;
    const body = ctx.request.body ?? {};
    const { tid, stage, walletAddress } = body;
    if (Object.hasOwn(body, "type")) {
      throw Object.assign(new Error("Buy requests must use stage instead of type"), { status: 400 });
    }
    if (!tid) {
      throw Object.assign(new Error("tid is required"), { status: 400 });
    }

    const { executeSwap } = ctx.service;
    if (walletAddress !== undefined) {
      if (stage !== undefined && stage !== 1) {
        throw Object.assign(new Error("Single-wallet buy only supports stage: 1"), { status: 400 });
      }
      return this.success(await executeSwap.buyTokenByWallet(tid, walletAddress));
    }

    if (stage === "all") {
      return this.success(await executeSwap.buyToken(tid, "all"));
    }
    const stages = Array.isArray(stage) ? Array.from(stage) : [stage];
    if (!stages.length || stages.length > 10 ||
        !stages.every((value) => Number.isInteger(value) && value >= 1 && value <= 10)) {
      throw Object.assign(new Error("stage must be an integer from 1 to 10, an array of those integers, or all"), { status: 400 });
    }
    const types = stages.map((value) => `stage${value}`);
    const result = Array.isArray(stage)
      ? await executeSwap.buyTokenArr(tid, types)
      : await executeSwap.buyToken(tid, types[0]);
    this.success(result);
  }

  async sellToken() {
    const { ctx } = this;
    const { tid, type, walletAddress, percent } = ctx.request.body;
    if (tid && (walletAddress !== undefined || type)) {
      let res;
      if (walletAddress !== undefined) {
        res = await ctx.service.executeSwap.sellTokenByWallet(
          tid,
          walletAddress,
          percent,
        );
      } else if (Array.isArray(type)) {
        res = await ctx.service.executeSwap.sellTokenArr(tid, type, percent);
      } else {
        res = await ctx.service.executeSwap.sellToken(tid, type, percent);
      }
      this.success(res);
    } else {
      this.fail("params error");
    }
  }
  async sweepToken() {
    const { ctx } = this;
    ctx.set("Cache-Control", "no-store");
    const body = ctx.request.body ?? {};
    const fields = ["line", "token", "sourceWalletAddresses", "targetWalletAddress"];
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !fields.includes(key))) {
      ctx.throw(400, "Use only line, token, sourceWalletAddresses and targetWalletAddress");
    }
    const { line, token, sourceWalletAddresses, targetWalletAddress } = body;
    this.success(await ctx.service.walletAdmin.sweepToken(line, token, { sourceWalletAddresses, targetWalletAddress }));
  }

  async getWallets() {
    const { ctx } = this;
    const { line } = ctx.request.body;
    if (line) {
      const res = await ctx.service.executeSwap.getWalletsWithBalance(line, { summary: true });
      this.success(res);
    } else {
      this.fail("params error");
    }
  }

  async getWalletBalances() {
    const { ctx } = this;
    const { wallets } = ctx.request.body;
    const res = await ctx.service.walletAdmin.getWalletBalances(wallets);
    this.success(res);
  }

  async getAxiomWallets() {
    const { ctx } = this;
    const { startTime, endTime, eid } = ctx.request.body;
    const res = await ctx.service.axiomWallet.getAxiomWallets({
      startTime,
      endTime,
      eid,
    });
    ctx.logger.info(`[Axiom] response preparing: total=${res.total}`);
    this.success(res);
    ctx.logger.info(`[Axiom] response written: total=${res.total}`);
  }

  async getPumpWallets() {
    const { ctx } = this;
    const { startTime, endTime, eid } = ctx.request.body;
    const res = await ctx.service.axiomWallet.getPumpWallets({
      startTime,
      endTime,
      eid,
    });
    ctx.logger.info(`[Pump] response preparing: total=${res.total}`);
    this.success(res);
    ctx.logger.info(`[Pump] response written: total=${res.total}`);
  }

  async getWalletPrivateKey() {
    const { ctx } = this;
    const { address, key } = ctx.request.body;
    ctx.set("Cache-Control", "no-store");
    const res = await ctx.service.walletAdmin.getWalletPrivateKey(address, key);
    this.success(res);
  }

  async getWalletPrivateKeys() {
    const { ctx } = this;
    const { line, key, password } = ctx.request.body;
    ctx.set("Cache-Control", "no-store");
    const res = await ctx.service.walletAdmin.getWalletPrivateKeys(
      line,
      key ?? password,
    );
    this.success(res);
  }

  async transferWalletBalance() {
    const { ctx } = this;
    const { wallets } = ctx.request.body;
    const res = await ctx.service.walletAdmin.transferWalletBalance(wallets);
    this.success(res);
  }

  async transferFromReceiveAddress() {
    const { ctx } = this;
    const { address, targetAddress, amount = 0.01 } = ctx.request.body;
    const res = await ctx.service.walletAdmin.transferFromReceiveAddress(
      targetAddress || address,
      amount,
    );
    this.success(res);
  }

  async claimCashback() {
    const { ctx } = this;
    const { wallets } = ctx.request.body;
    const res = await ctx.service.walletAdmin.claimCashback(wallets);
    this.success(res);
  }

  async getBoss() {
    const { ctx } = this;
    const { line } = ctx.request.body;
    if (line) {
      const res = await ctx.service.executeSwap.getBossWithBalance(line);
      this.success(res);
    } else {
      this.fail("params error");
    }
  }

  async repairBoss() {
    const { line } = this.ctx.request.body;
    this.success(await this.ctx.service.bossLifecycle.repairActive(line));
  }

  async getLines() {
    const { ctx } = this;
    const res = await ctx.model.ExecuteLine.find().sort({ lineId: "asc" });
    this.success(res);
  }

  async addLine() {
    const { ctx } = this;
    const res = await ctx.service.executeSwap.addLine();
    this.success(res);
  }

  async checkToken() {
    const { ctx } = this;

    const { tokenData, eid, forceCheck = false } = ctx.request.body;
    if (tokenData && eid) {
      const res = await ctx.service.executeSwap.checkToken(
        tokenData,
        eid,
        forceCheck,
      );
      this.success(res);
    } else {
      throw new Error("Params error");
    }
  }

  async closeAllAccounts() {
    const { ctx } = this;

    const { line, isFirst = false, force = false } = ctx.request.body;
    if (line) {
      let res;
      if (isFirst) {
        const lineData = await ctx.model.ExecuteLine.findOne({
          lineId: line,
        }).lean();
        const { firstWallet } = lineData;
        const secretKey = bs58.decode(firstWallet.privateKey);
        const keypair = Keypair.fromSecretKey(secretKey);
        res = await closeAllTokenAccounts(connection, keypair, force);
      } else {
        res = await ctx.service.executeSwap.closeAllAccounts(line, force);
      }
      this.success(res);
    } else {
      throw new Error("Params error");
    }
  }

  async withdraw() {
    const { ctx } = this;

    const { line, amount } = ctx.request.body;
    if (line) {
      const res = await ctx.service.executeSwap.withdraw(line, amount);
      this.success(res);
    } else {
      throw new Error("Params error");
    }
  }

  async getBuyTokes() {
    const { ctx } = this;

    const { eid, tid } = ctx.request.body;
    if (eid || tid) {
      if (tid) {
        const res = await ctx.model.ExecuteToken.findOne({
          tid,
        }).lean();
        if (!res) {
          throw new Error("Token not found");
        }
        const [reserveData, iconMap] = await Promise.all([
          ctx.model.ReserveToken.findOne({
            token: res.token,
            line: res.line,
          }).lean(),
          ctx.service.pumpData.getIconMap([res.token]),
        ]);
        this.success({
          ...res,
          // 老数据里没有 icon，这里从 pumpfundata 的索引补上
          icon: res.icon || iconMap.get(res.token) || "",
          reserveType: reserveData?.type || "",
        });
      } else {
        const count = await ctx.model.ExecuteToken.count({ eid: eid });
        const res = await ctx.model.ExecuteToken.find({
          eid,
          status: { $in: ["pending", "buy"] },
        }).sort({
          createTime: -1,
        });

        const docs = res.map((item) =>
          typeof item.toObject === "function" ? item.toObject() : item,
        );
        const missing = docs
          .filter((item) => !item.icon)
          .map((item) => item.token);
        const iconMap = await ctx.service.pumpData.getIconMap(missing);
        const list = docs.map((item) => ({
          ...item,
          icon: item.icon || iconMap.get(item.token) || "",
        }));

        this.success({ list, total: count });
      }
    } else {
      throw new Error("Params error");
    }
  }

  async getTokenAccounts() {
    const { ctx } = this;
    const { token, tokenEid, botLine } = ctx.request.body;
    if (token) {
      const data = { tokenAccounts: [], lineBotsAccounts: [] };
      if (tokenEid) {
        data.tokenAccounts =
          await ctx.service.executeSwap.getWalletTokenBalance(tokenEid, token);
      }
      if (botLine) {
        const res = await ctx.service.executeSwap.getLineBotTokenBalance(
          botLine,
          token,
        );
        data.lineBotsAccounts = res.list;
      }
      this.success(data);
    } else {
      throw new Error("params error");
    }
  }

  async deleteToken() {
    const { ctx } = this;
    const { tid } = ctx.request.body;
    if (tid) {
      const dbData = await ctx.model.ExecuteToken.findOne({
        tid: tid,
        status: "pending",
      });
      if (dbData) {
        await ctx.model.ExecuteToken.deleteOne({ tid: tid });
        this.success(true);
      } else {
        throw new Error("Your can only delete Pending token");
      }
    } else {
      throw new Error("params error");
    }
  }

  async autoSwap() {
    const { ctx } = this;
    const { status, line } = ctx.request.body;
    if (line) {
      if (typeof status === "undefined") {
        const data = await ctx.model.ExecuteLine.findOne({ lineId: line });
        this.success(data.autoSwap);
      } else {
        await ctx.model.ExecuteLine.updateOne(
          { lineId: line },
          { autoSwap: status },
        );
        if (status) {
          // ctx.service.autoSwap.start(line);
        }
        this.success(status);
      }
    } else {
      throw new Error("Params error");
    }
  }

  async nextWallet() {
    const { ctx } = this;
    const { line, force = false } = ctx.request.body;

    if (line) {
      const res = await ctx.service.executeSwap.nextWallet(line, force === true);
      this.success(res);
    } else {
      throw new Error("params");
    }
  }

  async updateLineData() {
    const { ctx } = this;
    const { data, line } = ctx.request.body;
    if (!line) {
      throw new Error("Params error");
    }
    if (data) {
      let parseData;
      try {
        parseData = JSON.parse(data);
      } catch {
        ctx.throw(400, "Invalid line configuration JSON");
      }
      if (!parseData || Array.isArray(parseData) || typeof parseData !== "object" ||
          Object.keys(parseData).some((key) => key.startsWith("$") || key.includes("."))) {
        ctx.throw(400, "Invalid line configuration fields");
      }
      const { _id, __v, lineId, ...updateData } = parseData;
      const { walletAdmin, executeSwap } = ctx.service;
      const updatesWalletConfig = Object.hasOwn(updateData, "walletConfig");
      const updatesTradeConfig = Object.hasOwn(updateData, "tradeConfig");
      const updatesLegacyTrade = Object.hasOwn(updateData, "slippage") || Object.hasOwn(updateData, "batchPlatform");
      const updatesFirstWallet = Object.hasOwn(updateData, "firstWallet");
      if (updatesWalletConfig) walletAdmin.getMainWalletIndex(updateData.walletConfig, 400);
      try {
        executeSwap.validateLineTradePlacement(updateData, updatesTradeConfig);
        if (updatesTradeConfig) executeSwap.validateTradeConfig(updateData.tradeConfig);
        if (updatesWalletConfig) executeSwap.validateWalletBuyStages(updateData.walletConfig);
        if (updatesFirstWallet) executeSwap.readFirstWalletBuyStages(updateData.firstWallet);
      } catch (error) {
        ctx.throw(400, error.message);
      }
      const update = async (assertLock) => {
        const res = await ctx.model.ExecuteLine.findOne({ lineId: line }).read("primary").lean();
        if (!res) ctx.throw(404, "Line not found");
        const hasTradeConfig = res.tradeConfig !== undefined;
        const changes = { $set: updateData };
        try {
          if (hasTradeConfig && updatesLegacyTrade) executeSwap.validateLineTradePlacement(updateData, true);
          if (updatesTradeConfig || (hasTradeConfig && updatesWalletConfig)) {
            executeSwap.validateWalletTradePlacement(updatesWalletConfig ? updateData.walletConfig : res.walletConfig);
          }
          if (updatesTradeConfig) {
            if (!hasTradeConfig) {
              // Preserve existing optional settings on first migration, unless explicitly replaced.
              const config = updateData.tradeConfig;
              if (!Object.hasOwn(config, "slippage")) {
                const slippage = executeSwap.normalizeLineSlippage(res.slippage);
                if (slippage !== undefined) config.slippage = slippage;
              }
              if (!Object.hasOwn(config, "batchPlatform") && res.batchPlatform?.trim()) {
                config.batchPlatform = res.batchPlatform;
              }
            }
            executeSwap.validateTradeConfig(updateData.tradeConfig);
            changes.$unset = { slippage: 1, batchPlatform: 1 };
          }
        } catch (error) {
          ctx.throw(400, error.message);
        }
        if (updatesFirstWallet) {
          const firstWallet = { ...(updateData.firstWallet || {}) };
          if (res.firstWallet?.privateKey && !firstWallet.privateKey) firstWallet.privateKey = res.firstWallet.privateKey;
          updateData.firstWallet = firstWallet;
        }
        if (assertLock) await assertLock();
        await ctx.model.ExecuteLine.updateOne({ lineId: line }, changes);
      };
      if (updatesWalletConfig || updatesTradeConfig || updatesLegacyTrade) {
        try {
          await executeSwap.withBossGenerationLock(line, update, { waitMs: 0 });
        } catch (error) {
          if (error.code === "LINE_OPERATION_LOCKED") ctx.throw(409, "A wallet operation is already running for this line");
          throw error;
        }
      } else {
        await update();
      }
      this.success(true);
    } else {
      const res = await ctx.model.ExecuteLine.findOne({ lineId: line }).lean();
      if (!res) ctx.throw(404, "Line not found");
      const { privateKey, ...firstWallet } = res.firstWallet || {};
      const data = {
        lineName: res.lineName,
        walletConfig: res.walletConfig,
        tradeConfig: res.tradeConfig,
        firstWallet: firstWallet,
        needFirstWallet: res.needFirstWallet,
        minFollowStates: Number(res.minFollowStates || 0),
        maxBuyTax: res.maxBuyTax,
        ...(res.tradeConfig === undefined ? { slippage: res.slippage, batchPlatform: res.batchPlatform } : {}),
        sourceWeb: res.sourceWeb,
        groupSort: res.groupSort,
        autoStep: res.autoStep,
        lineBots: res.lineBots,
      };
      this.success(JSON.stringify(data));
    }
  }
}

module.exports = ExecuteSwap;
