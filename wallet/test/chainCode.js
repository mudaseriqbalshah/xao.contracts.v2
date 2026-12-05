// The real runtime code of three contracts the tests need at their real addresses: the ERC-4337
// EntryPoint v0.8, its SenderCreator helper, and the ERC-5564 Announcer.
//
// The code is NOT kept in this repository (the EntryPoint is GPL code). It is read from Base Sepolia
// the first time, checked against the hash pinned below, and kept in `.chain-cache/` (not committed),
// so later runs work offline. A wrong hash is an error: the tests never run against code that is not
// the code we pinned.
//
//   node scripts/prefetchChainCode.js                 fill the cache ahead of time
//   CHAIN_CODE_RPC=https://...  node ...              read from another node (same chain, same hashes)
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const RPC = process.env.CHAIN_CODE_RPC || "https://sepolia.base.org";
const CACHE_FILE = path.join(__dirname, "..", ".chain-cache", "base-sepolia-code.json");

// keccak256 of each runtime code, taken from Base Sepolia (eth-infinitism EntryPoint v0.8, ERC-5564 Announcer)
const PINNED = {
  entryPoint: {
    address: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
    codeHash: "0xa06a3208a3f27999ffae96d26acf86a40a16e582c5467513cbf2c7e96e68029c",
  },
  senderCreator: {
    address: "0x449ED7C3e6Fee6a97311d4b55475DF59C44AdD33",
    codeHash: "0xc69a1b3a000d570bc86eb096ee63a9014a17951ad616d720882ec61432b00fcf",
  },
  announcer: {
    address: "0x55649E01B5Df198D18D95b5cc5051630cfD45564",
    codeHash: "0x80ed491c57edc6d92b5a85cc7db2dfeb40bbab52476b5b09b9b21c5c907b77c4",
  },
};

function verified(name, code) {
  if (typeof code !== "string" || ethers.keccak256(code) !== PINNED[name].codeHash) return null;
  return { address: PINNED[name].address, code };
}

let loading;

/** @returns {Promise<{entryPoint, senderCreator, announcer}>} each `{ address, code }`, hash-checked */
function loadChainCode() {
  if (!loading) loading = load();
  return loading;
}

async function load() {
  const cached = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")) : {};
  const out = {};
  const missing = [];
  for (const name of Object.keys(PINNED)) {
    out[name] = verified(name, cached[name]);
    if (!out[name]) missing.push(name);
  }
  if (missing.length === 0) return out;

  let provider;
  try {
    provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true });
    for (const name of missing) {
      const code = await provider.getCode(PINNED[name].address);
      out[name] = verified(name, code);
      if (!out[name]) {
        throw new Error(
          `${name} at ${PINNED[name].address} on ${RPC} is not the code we pinned (hash ${ethers.keccak256(code)}, expected ${PINNED[name].codeHash}).`
        );
      }
      cached[name] = code;
    }
  } catch (e) {
    if (String(e.message).includes("is not the code we pinned")) throw e;
    throw new Error(
      `Cannot read the EntryPoint code from ${RPC} (${e.shortMessage || e.message}). ` +
        `Run once with network access, or set CHAIN_CODE_RPC to a Base Sepolia node. It is kept in wallet/.chain-cache afterwards.`
    );
  } finally {
    if (provider) provider.destroy();
  }
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cached));
  return out;
}

module.exports = { loadChainCode, PINNED };
