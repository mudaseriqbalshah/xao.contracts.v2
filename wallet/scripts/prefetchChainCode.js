// Reads the EntryPoint v0.8, its SenderCreator and the ERC-5564 Announcer from Base Sepolia, checks them against
// the pinned hashes and keeps them in wallet/.chain-cache so the tests can run offline. See test/chainCode.js.
//   node scripts/prefetchChainCode.js
const { loadChainCode } = require("../test/chainCode");

loadChainCode().then(
  (code) => {
    for (const [name, { address, code: c }] of Object.entries(code)) console.log(`${name}: ${address} (${(c.length - 2) / 2} bytes, hash checked)`);
  },
  (e) => {
    console.error(e.message);
    process.exit(1);
  }
);
