const walletConfig = require("./lineTest.json");

function main() {
  const scaleAmount = (amount) => parseFloat((amount / 10).toFixed(3));
  const scaleStage = (entry) => ({
    ...entry,
    amount: Array.isArray(entry.amount) ? entry.amount.map(scaleAmount) : scaleAmount(entry.amount),
  });
  const testConfig = walletConfig.map((item) => {
    const stages = item.buyStages ?? [];
    return {
      ...item,
      transferAmount: item.transferAmount / 10,
      buyStages: Array.isArray(stages) ? stages.map(scaleStage) : scaleStage(stages),
    };
  });

  console.log(JSON.stringify(testConfig));
}

main();
