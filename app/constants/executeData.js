const multiConfig = {
  transferAmount: 0.3,
  buyStages: [
    { stage: 2, amount: [0.02, 0.03, 0.04] },
    { stage: 3, amount: [0.02, 0.03, 0.04] },
  ],
  limit: 136396,
  price: 146632,
  fee: 0.0002,
};
const WALLET_CONFIGS = [
  {
    transferAmount: 0.3,
    buyStages: [{ stage: 1, amount: [0.13] }, { stage: 3, amount: [0.13] }],
    limit: 200000,
    price: 250000,
    fee: 0.00005,
  },
  {
    transferAmount: 1.5,
    buyStages: [{ stage: 1, amount: [1.33] }],
    limit: 150000,
    price: 333333,
    fee: 0.00005,
  },
  { ...multiConfig },
  { ...multiConfig },
  { ...multiConfig },
];

const testMultiConfig = {
  transferAmount: 0.03,
  buyStages: [
    { stage: 2, amount: [0.002, 0.003, 0.004] },
    { stage: 3, amount: [0.002, 0.003, 0.004] },
  ],
  limit: 136396,
  price: 146632,
  fee: 0.00002,
};

const TEST_WALLET_CONFIGS = [
  {
    transferAmount: 0.03,
    buyStages: [{ stage: 1, amount: [0.013] }, { stage: 3, amount: [0.013] }],
    limit: 200000,
    price: 250000,
    fee: 0.00005,
  },
  {
    transferAmount: 0.15,
    buyStages: [{ stage: 1, amount: [0.13] }],
    limit: 150000,
    price: 333333,
    fee: 0.00005,
  },
  { ...testMultiConfig },
  { ...testMultiConfig },
  { ...testMultiConfig },
];

console.log(JSON.stringify(TEST_WALLET_CONFIGS));
