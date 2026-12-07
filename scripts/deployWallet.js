// scripts/deployWallet.js
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
require("dotenv").config();

/**
 * XAO Phase 2G deployment: what the wallet work added or changed, on top of the Phase 2
 * deployment that already exists (deployments/<network>-phase2.json).
 *
 * Reuses from that record: GraphRegistry, ShowFactory, MiniOrgGrant (unchanged).
 *
 * Deploys (normal CREATE, from the deployer):
 *   Mini-Org         MiniOrgWallet (with NFT support), MiniOrgFactory      new implementation, new factory
 *   Agreements       StandingAgreement (activatedAt, endedAt, wasInEffectAt), StandingAgreementFactory
 *   Sharing          EarningsSplitter (immutable, no admin)
 * Deploys (through the deterministic deployer 0x4e59b448...956C, so they get the same address on every chain):
 *   Wallet           XaoPasskeyVerifier, XaoWalletFactory (creates the XaoWallet implementation itself)
 *
 * The wallet contracts live in the wallet/ project (another compiler). This script builds both projects from
 * the source every time (a build left over from an experiment must never be deployed), and a real deployment
 * refuses to run while a contract has uncommitted changes.
 * The address depends on the exact bytes. To get the same address on another chain, deploy from the same
 * build: this script writes the hash of each init code, and warns when it differs from a record of another chain.
 *
 * Nothing is verified on an explorer. Nothing is sent to a live network unless CONFIRM_DEPLOY=yes.
 *
 * Env (not needed on the local network):
 *   PRIVATE_KEY         deployer key (there is no fallback key)
 *   CONFIRM_DEPLOY=yes  without it a live network gets a dry run: the plan, the sizes and the addresses, no transaction
 *   DRY_RUN=1           a dry run on any network, local included
 *   RESUME=1            keep what an interrupted run already deployed (only if the contracts have not changed)
 *
 * Usage:
 *   npx hardhat run scripts/deployWallet.js                                  (local rehearsal, deploys everything in-process)
 *   npx hardhat run scripts/deployWallet.js --network baseSepolia            (dry run)
 *   CONFIRM_DEPLOY=yes npx hardhat run scripts/deployWallet.js --network baseSepolia
 */

const DIR = "deployments";
const LOCAL = ["hardhat", "localhost"].includes(hre.network.name);
const MAX_CODE = 24_576;
const DETERMINISTIC_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const DEPLOYER_RUNTIME = "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
const SALT = hre.ethers.id("xao.wallet.v1");                   // part of every wallet address: do not change it after a mainnet deployment

const MAIN_CONTRACTS = ["MiniOrgWallet", "MiniOrgFactory", "StandingAgreement", "StandingAgreementFactory", "EarningsSplitter"];
const WALLET_ARTIFACTS = {
  XaoPasskeyVerifier: path.join("wallet", "artifacts", "contracts", "XaoPasskeyVerifier.sol", "XaoPasskeyVerifier.json"),
  XaoWalletFactory: path.join("wallet", "artifacts", "contracts", "XaoWalletFactory.sol", "XaoWalletFactory.json"),
};

const { ethers } = hre;
let record;
let outFile;
let gasUsed = 0n;

const DRY = process.env.DRY_RUN === "1" || (!LOCAL && process.env.CONFIRM_DEPLOY !== "yes");

function save() {
  if (!outFile || DRY) return;
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(record, null, 2));
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Add it to your .env file.`);
  return value;
}

function check(label, actual, expected) {
  if (String(actual).toLowerCase() !== String(expected).toLowerCase()) {
    throw new Error(`wiring check failed: ${label} is ${actual}, expected ${expected}`);
  }
  console.log(`✓ ${label}`);
}

// Build both projects again from the source on disk. The wallet project is read from its build output, so a
// stale or experimental build there would otherwise be deployed as it is.
async function freshBuild() {
  console.log("Building both projects from the source...");
  await hre.run("compile", { force: true, quiet: true });
  // without the parent's --network: the wallet project has no live networks
  const env = { ...process.env };
  delete env.HARDHAT_NETWORK;
  execSync("npx hardhat compile --force", { cwd: path.join(__dirname, "..", "wallet"), stdio: "pipe", env });
  console.log("✓ built");
}

// What gets deployed must be what is committed.
function checkCommitted() {
  const dirty = execSync("git status --porcelain -- contracts wallet/contracts hardhat.config.js wallet/hardhat.config.js wallet/package.json", {
    cwd: path.join(__dirname, ".."),
  }).toString().trim();
  if (!dirty) {
    const commit = execSync("git rev-parse HEAD", { cwd: path.join(__dirname, "..") }).toString().trim();
    console.log(`✓ the contracts are as committed (${commit.slice(0, 7)})`);
    return commit;
  }
  const message = `Contract files have uncommitted changes:
${dirty}`;
  if (!LOCAL && !DRY) throw new Error(`${message}
Commit them (or throw them away) before deploying.`);
  console.log(`! ${message}
  (a real deployment would refuse)`);
  return null;
}

// The local network allows any size, so check against the real limit ourselves.
async function checkSizes(walletArtifacts) {
  const sizes = {};
  for (const name of MAIN_CONTRACTS) sizes[name] = ((await hre.artifacts.readArtifact(name)).deployedBytecode.length - 2) / 2;
  for (const [name, a] of Object.entries(walletArtifacts)) sizes[name] = (a.deployedBytecode.length - 2) / 2;
  const tooBig = Object.entries(sizes).filter(([, size]) => size > MAX_CODE).map(([n, s]) => `${n} (${s} bytes)`);
  if (tooBig.length) throw new Error(`Over the ${MAX_CODE}-byte contract limit: ${tooBig.join(", ")}`);
  console.log(`✓ all ${Object.keys(sizes).length} contracts are within the size limit`);
  for (const [n, s] of Object.entries(sizes)) console.log(`    ${n.padEnd(26)} ${s} bytes`);
  console.log();
}

function loadWalletArtifacts() {
  const out = {};
  for (const [name, file] of Object.entries(WALLET_ARTIFACTS)) {
    if (!fs.existsSync(file)) throw new Error(`${file} not found. Compile the wallet project first: cd wallet && npx hardhat compile`);
    const a = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!a.bytecode || a.bytecode === "0x") throw new Error(`${file} has no bytecode.`);
    out[name] = a;
  }
  return out;
}

// Normal deployment from the deployer.
async function deploy(name, args = []) {
  const known = record.contracts[name];
  if (known && (await ethers.provider.getCode(known)) !== "0x") {
    console.log(`• ${name}: ${known} (already deployed)`);
    return ethers.getContractAt(name, known);
  }
  if (DRY) {
    console.log(`○ ${name}: would be deployed${args.length ? ` with ${args.length} constructor argument(s)` : ""}`);
    return null;
  }
  const factory = await ethers.getContractFactory(name);
  const contract = await factory.deploy(...args);
  const receipt = await contract.deploymentTransaction().wait(LOCAL ? 1 : 2);
  gasUsed += receipt.gasUsed;
  const address = await contract.getAddress();
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error(`${name}: no code at ${address}`);
  record.contracts[name] = address;
  record.constructorArgs[name] = args;
  record.txHashes[name] = receipt.hash;
  save();
  console.log(`✓ ${name}: ${address}`);
  return contract;
}

// Deployment through the deterministic deployer: the address depends only on the salt and the init code.
async function deployDeterministic(name, artifact, signer) {
  const initcode = artifact.bytecode;
  const initcodeHash = ethers.keccak256(initcode);
  const address = ethers.getCreate2Address(DETERMINISTIC_DEPLOYER, SALT, initcodeHash);
  record.initcodeHashes[name] = initcodeHash;

  if ((await ethers.provider.getCode(address)) !== "0x") {
    console.log(`• ${name}: ${address} (already deployed)`);
    record.contracts[name] = address;
    save();
    return address;
  }
  if (DRY) {
    console.log(`○ ${name}: would be deployed at ${address}`);
    return address;
  }
  const tx = await signer.sendTransaction({ to: DETERMINISTIC_DEPLOYER, data: ethers.concat([SALT, initcode]) });
  const receipt = await tx.wait(LOCAL ? 1 : 2);
  gasUsed += receipt.gasUsed;
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error(`${name}: no code at the expected address ${address}`);
  record.contracts[name] = address;
  record.txHashes[name] = receipt.hash;
  save();
  console.log(`✓ ${name}: ${address}`);
  return address;
}

// A record of another chain with different init code means the same address cannot be reached from this build.
function compareWithOtherChains(network) {
  if (!fs.existsSync(DIR)) return;
  for (const file of fs.readdirSync(DIR)) {
    if (!file.endsWith("-wallet.json") || file === `${network}-wallet.json`) continue;
    const other = JSON.parse(fs.readFileSync(path.join(DIR, file), "utf8"));
    for (const [name, hash] of Object.entries(record.initcodeHashes)) {
      const theirs = other.initcodeHashes && other.initcodeHashes[name];
      if (theirs && theirs !== hash) {
        console.log(`! ${name}: the init code differs from the one deployed on ${other.network} (${file}).`);
        console.log("  It would get another address here than there. Deploy from the same build to keep the same address.");
      }
    }
  }
}

async function main() {
  const network = hre.network.name;
  const [deployer] = await ethers.getSigners();
  if (!LOCAL) required("PRIVATE_KEY");
  if (!deployer) throw new Error("No deployer account: set PRIVATE_KEY in your .env file.");

  console.log(`\n═══ XAO Phase 2G deployment${DRY ? " (DRY RUN: nothing is sent)" : ""} ═══\n`);
  console.log(`Network:   ${network} (chain ${hre.network.config.chainId ?? "local"})`);
  console.log(`Deployer:  ${deployer.address}`);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Balance:   ${ethers.formatEther(balance)} ETH\n`);
  if (!LOCAL && !DRY && balance === 0n) throw new Error("The deployer has no ETH for gas.");

  const commit = checkCommitted();
  await freshBuild();
  const walletArtifacts = loadWalletArtifacts();
  await checkSizes(walletArtifacts);

  // ── what is reused ──
  let registry, showFactory, orgGrant, escrowImpl;
  if (LOCAL) {
    // a small stand-in for the Phase 2 deployment, so the whole script can be rehearsed in-process
    const dep = async (name, args = []) => (await (await (await ethers.getContractFactory(name)).deploy(...args)).waitForDeployment()).getAddress();
    registry = await dep("GraphRegistry");
    const usdc = await dep("MockERC20", ["USD Coin", "USDC", 6]);
    escrowImpl = await dep("EventEscrow");
    showFactory = await dep("ShowFactory", [deployer.address, registry, usdc, deployer.address, await dep("ShowInstance"), escrowImpl, await dep("XAOTicketV2"), await dep("EntryValidator")]);
    orgGrant = await dep("MiniOrgGrant");
    if ((await ethers.provider.getCode(DETERMINISTIC_DEPLOYER)) === "0x") {
      await hre.network.provider.send("hardhat_setCode", [DETERMINISTIC_DEPLOYER, DEPLOYER_RUNTIME]);
      console.log("(local network: the deterministic deployer was put in place)\n");
    }
  } else {
    const file = path.join(DIR, `${network}-phase2.json`);
    if (!fs.existsSync(file)) throw new Error(`${file} not found: this script builds on the Phase 2 deployment.`);
    const phase2 = JSON.parse(fs.readFileSync(file, "utf8"));
    registry = phase2.graphRegistry;
    showFactory = phase2.contracts.ShowFactory;
    orgGrant = phase2.contracts.MiniOrgGrant;
    escrowImpl = phase2.contracts.EventEscrow;
    for (const [label, address] of [["GraphRegistry", registry], ["ShowFactory", showFactory], ["MiniOrgGrant", orgGrant], ["EventEscrow", escrowImpl]]) {
      if (!address || (await ethers.provider.getCode(address)) === "0x") throw new Error(`No contract at the recorded ${label} address (${address}).`);
    }
    if ((await ethers.provider.getCode(DETERMINISTIC_DEPLOYER)) === "0x") {
      throw new Error(`The deterministic deployer (${DETERMINISTIC_DEPLOYER}) does not exist on ${network}.`);
    }
  }

  // The splitter believes the escrow's ledger: the deployed escrow code must have it.
  const escrow = new ethers.Contract(escrowImpl, ["function earnedBy(address,uint8) view returns (uint256)"], ethers.provider);
  try {
    await escrow.earnedBy(ethers.ZeroAddress, 0);
    console.log("✓ the deployed EventEscrow has the earnings ledger (earnedBy)");
  } catch {
    throw new Error(`The EventEscrow at ${escrowImpl} has no earnedBy: the splitter cannot work with it. A new ShowFactory is needed first.`);
  }

  outFile = LOCAL ? null : path.join(DIR, `${network}-wallet.json`);
  const previous = outFile && process.env.RESUME === "1" && fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : null;
  record = previous || {
    network,
    chainId: hre.network.config.chainId,
    deployer: deployer.address,
    startedAt: new Date().toISOString(),
    graphRegistry: registry,
    showFactory,
    miniOrgGrant: orgGrant,
    deterministicDeployer: DETERMINISTIC_DEPLOYER,
    salt: SALT,
    commit,
    contracts: {},
    constructorArgs: {},
    txHashes: {},
    initcodeHashes: {},
  };
  console.log(`Registry:     ${registry}`);
  console.log(`ShowFactory:  ${showFactory}`);
  console.log(`MiniOrgGrant: ${orgGrant} (reused)\n`);

  // ── Mini-Org, agreements, sharing ──
  const orgWallet = await deploy("MiniOrgWallet");
  const miniOrgFactory = await deploy("MiniOrgFactory", [orgWallet?.target, orgGrant, registry]);
  const agreement = await deploy("StandingAgreement");
  const agreementFactory = await deploy("StandingAgreementFactory", [agreement?.target]);
  const splitter = await deploy("EarningsSplitter", [showFactory, registry]);

  // ── the wallet, at addresses that do not depend on the chain ──
  console.log();
  const verifier = await deployDeterministic("XaoPasskeyVerifier", walletArtifacts.XaoPasskeyVerifier, deployer);
  const walletFactory = await deployDeterministic("XaoWalletFactory", walletArtifacts.XaoWalletFactory, deployer);
  compareWithOtherChains(network);

  if (DRY) {
    console.log("\nDry run only: nothing was sent. To deploy: CONFIRM_DEPLOY=yes (and PRIVATE_KEY in .env).");
    return;
  }

  // ── wiring ──
  console.log("\nWiring:");
  check("MiniOrgFactory.walletImplementation", await miniOrgFactory.walletImplementation(), orgWallet.target);
  check("MiniOrgFactory.graphRegistry", await miniOrgFactory.graphRegistry(), registry);
  check("StandingAgreementFactory.implementation", await agreementFactory.implementation(), agreement.target);
  check("EarningsSplitter.showFactory", await splitter.showFactory(), showFactory);
  check("EarningsSplitter.registry", await splitter.registry(), registry);
  const wf = new ethers.Contract(walletFactory, ["function implementation() view returns (address)", "function walletAddress(bytes,uint256) view returns (address)"], ethers.provider);
  const wfImpl = await wf.implementation();
  if ((await ethers.provider.getCode(wfImpl)) === "0x") throw new Error(`The wallet factory's implementation has no code (${wfImpl}).`);
  console.log(`✓ XaoWalletFactory.implementation has code (${wfImpl})`);
  if ((await ethers.provider.getCode(verifier)) === "0x") throw new Error("The passkey verifier has no code.");
  console.log("✓ XaoPasskeyVerifier has code");
  const sample = await wf.walletAddress(deployer.address, 0);
  console.log(`✓ the wallet factory answers: wallet (owner ${deployer.address}, index 0) = ${sample}`);
  record.contracts.XaoWalletImplementation = wfImpl;
  record.finishedAt = new Date().toISOString();
  save();

  const feeData = await ethers.provider.getFeeData();
  console.log(`\nGas used:  ${gasUsed.toString()}`);
  if (!LOCAL && feeData.gasPrice) console.log(`Cost at the current gas price: about ${ethers.formatEther(gasUsed * feeData.gasPrice)} ETH`);
  if (outFile) console.log(`Saved:     ${outFile}`);
  else console.log("Local network: nothing saved.");
  console.log("\nNothing was verified on an explorer. The app must use the new MiniOrgFactory and StandingAgreementFactory; orgs and agreements made by the old ones keep the old code.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("✗ Deployment failed!");
    console.error(err.message || err);
    process.exit(1);
  });
