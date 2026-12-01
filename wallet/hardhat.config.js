// The XAO wallet has its own Hardhat project: it needs OpenZeppelin 5.7 and a
// newer compiler, while the contracts in the parent folder stay as deployed.
// Hardhat and its plugins come from the parent folder's node_modules.
require("@nomicfoundation/hardhat-toolbox");

module.exports = {
  solidity: {
    version: "0.8.26",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" },
  },
  networks: {
    // "osaka" gives the local chain the passkey (P-256) precompile that Base has.
    hardhat: { hardfork: "osaka" },
  },
};
