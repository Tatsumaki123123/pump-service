const walletConfig = require("./lineTest.json");

function main() {
  const scaleAmount = (amount) => parseFloat((amount / 10).toFixed(3));
  const testConfig = walletConfig.map((item) => ({
    ...item,
    transferAmount: item.transferAmount / 10,
    buyStages: (item.buyStages ?? []).map((entry) => ({
      ...entry,
      amount: Array.isArray(entry.amount) ? entry.amount.map(scaleAmount) : scaleAmount(entry.amount),
    })),
  }));

  console.log(JSON.stringify(testConfig));
}

main();
