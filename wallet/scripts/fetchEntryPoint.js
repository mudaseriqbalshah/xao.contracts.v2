// Saves the runtime code of EntryPoint v0.8 (and its SenderCreator helper) and of
// the ERC-5564 Announcer from Base Sepolia, so the tests can run offline against
// the real contracts.
//   node scripts/fetchEntryPoint.js
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ENTRY_POINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108";
const ANNOUNCER = "0x55649E01B5Df198D18D95b5cc5051630cfD45564";

(async () => {
  const provider = new ethers.JsonRpcProvider("https://sepolia.base.org");
  const entryPoint = new ethers.Contract(ENTRY_POINT, ["function senderCreator() view returns (address)"], provider);
  const senderCreator = await entryPoint.senderCreator();
  const out = {
    source: "Base Sepolia, eth-infinitism EntryPoint v0.8",
    entryPoint: { address: ENTRY_POINT, code: await provider.getCode(ENTRY_POINT) },
    senderCreator: { address: senderCreator, code: await provider.getCode(senderCreator) },
  };
  fs.writeFileSync(path.join(__dirname, "../test/fixtures/entrypoint-v08.json"), JSON.stringify(out) + "\n");
  console.log("saved; code bytes:", (out.entryPoint.code.length - 2) / 2, (out.senderCreator.code.length - 2) / 2);

  const announcer = { address: ANNOUNCER, code: await provider.getCode(ANNOUNCER) };
  fs.writeFileSync(
    path.join(__dirname, "../test/fixtures/announcer-5564.json"),
    JSON.stringify({ source: "Base Sepolia, ERC-5564 Announcer", ...announcer }) + "\n"
  );
  console.log("saved announcer; code bytes:", (announcer.code.length - 2) / 2);
})();
