// scripts/bundlerTest.js
//
// The open question from Step 3 (see docs/STEP3-SPEC.md, section 10): does a real bundler and a real USDC
// token paymaster accept this wallet's operations? Specifically
//   - a wallet that is not deployed yet pays its first operation in USDC, with the `approve` for the
//     paymaster inside the same operation (the "one-time address" case),
//   - a wallet is created and its first operation is signed with a passkey (the passkey check runs inside
//     the bundler's validation rules),
//   - a passkey cannot reach the owner-only functions.
//
// One flow, two transports:
//   LOCAL (default)  `npx hardhat run scripts/bundlerTest.js`
//       The bundler and the paymaster are stand-ins inside the local chain. It proves the operation building,
//       the gas steps, the signing and the checks. It cannot say anything about a real bundler.
//   LIVE             `LIVE=yes CONFIRM_LIVE=yes node scripts/bundlerTest.js`
//       Sends real operations on Base Sepolia through Pimlico's bundler and USDC paymaster (default: the public
//       endpoint, no API key; set BUNDLER_RPC to use a keyed one). It spends test ETH and test USDC of the
//       deployer, so it needs both of these and nothing is sent without CONFIRM_LIVE=yes:
//         - deployments/baseSepolia-wallet.json (written by scripts/deployWallet.js: wallet factory and passkey verifier)
//         - PRIVATE_KEY in ../.env (the deployer; there is no fallback key)
//       Run once on Base Sepolia against the contracts in docs/DEPLOYMENTS.md: 16 of 16 checks passed.
//
// Env: LIVE, CONFIRM_LIVE, BUNDLER_RPC, BASE_SEPOLIA_RPC, WALLET_FUND_USDC (default 0.3)
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const h = require("../test/helpers");

const LIVE = process.env.LIVE === "yes";
const CONFIRMED = process.env.CONFIRM_LIVE === "yes";
const CHAIN_ID = 84532;
const ENTRY_POINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108";
const USDC_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const BUNDLER_RPC = process.env.BUNDLER_RPC || `https://public.pimlico.io/v2/${CHAIN_ID}/rpc`;
const CHAIN_RPC = process.env.BASE_SEPOLIA_RPC || "https://sepolia.base.org";
const U = (n) => ethers.parseUnits(String(n), 6);
const hex = (v) => "0x" + BigInt(v).toString(16);
const coder = ethers.AbiCoder.defaultAbiCoder();

// ─── REPORTING ───────────────────────────────────────────────────────────────
const results = [];
function check(label, ok, detail = "") {
  results.push({ label, ok });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}
const eq = (label, actual, expected) => check(label, String(actual) === String(expected), `got ${actual}, want ${expected}`);
async function section(name, fn) {
  console.log(`\n== ${name} ==`);
  try {
    await fn();
  } catch (e) {
    check(`${name}: finished without an error`, false, String(e.shortMessage || e.message || e).slice(0, 400));
  }
}

// ─── USER OPERATIONS (unpacked, as the bundler RPC wants them) ───────────────
const pair = (high, low) => ethers.toBeHex((BigInt(high) << 128n) | BigInt(low), 32);

function pack(op) {
  const initCode = op.factory ? ethers.concat([op.factory, op.factoryData || "0x"]) : "0x";
  const paymasterAndData = op.paymaster
    ? ethers.concat([op.paymaster, ethers.toBeHex(op.paymasterVerificationGasLimit, 16), ethers.toBeHex(op.paymasterPostOpGasLimit, 16), op.paymasterData || "0x"])
    : "0x";
  return [
    op.sender, op.nonce, initCode, op.callData,
    pair(op.verificationGasLimit, op.callGasLimit), op.preVerificationGas,
    pair(op.maxPriorityFeePerGas, op.maxFeePerGas), paymasterAndData, op.signature || "0x",
  ];
}

function toRpc(op) {
  const out = { sender: op.sender, nonce: hex(op.nonce), callData: op.callData, signature: op.signature || "0x" };
  for (const k of ["callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas",
    "paymasterVerificationGasLimit", "paymasterPostOpGasLimit"]) if (op[k] !== undefined) out[k] = hex(op[k]);
  if (op.factory) { out.factory = op.factory; out.factoryData = op.factoryData || "0x"; }
  if (op.paymaster) { out.paymaster = op.paymaster; out.paymasterData = op.paymasterData || "0x"; }
  return out;
}

// ─── THE FLOW, THE SAME FOR BOTH TRANSPORTS ──────────────────────────────────
// env = { entryPoint (view), bundler, token, tokenAddress, factory, funder, fund(address, amount), ... }
async function submit(env, { signer, sender, calls, create, label, directCall }) {
  const token = env.token;
  const nonce = await env.entryPoint.getNonce(sender, 0);
  const fees = await env.bundler.gasPrice();
  const quote = await env.bundler.quote(token.target);

  const approveData = (amount) => token.interface.encodeFunctionData("approve", [quote.paymaster, amount]);
  // directCall: the operation's call data is the call itself (not wrapped in execute), to try the owner-only functions
  const build = (approveAmount) => directCall || h.executeData(env.Wallet, [{ to: token.target, data: approveData(approveAmount) }, ...calls]);

  const base = { sender, nonce, callData: build(U(10)), maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
  if (create) { base.factory = create.factory; base.factoryData = create.factoryData; }

  // a signature of the right shape for the estimate: a real signature over a fixed hash (the passkey check still runs in full)
  const dummy = await h.signWith(signer, ethers.id("xao dummy"));
  let op = { ...base, signature: dummy, callGasLimit: 0, verificationGasLimit: 0, preVerificationGas: 0 };

  Object.assign(op, await env.bundler.paymasterStub(op, token.target));
  const est = await env.bundler.estimate(op);
  op = { ...op,
    callGasLimit: BigInt(est.callGasLimit),
    verificationGasLimit: (BigInt(est.verificationGasLimit) * 13n) / 10n,   // 30% extra: the dummy signature is not the real one
    preVerificationGas: BigInt(est.preVerificationGas) };
  if (est.paymasterVerificationGasLimit !== undefined) op.paymasterVerificationGasLimit = BigInt(est.paymasterVerificationGasLimit);
  if (est.paymasterPostOpGasLimit !== undefined) op.paymasterPostOpGasLimit = BigInt(est.paymasterPostOpGasLimit);

  // the allowance the paymaster needs: what the operation can cost at most, in tokens, twice over
  const maxGas = op.callGasLimit + op.verificationGasLimit + op.preVerificationGas + BigInt(op.paymasterVerificationGasLimit) + BigInt(op.paymasterPostOpGasLimit);
  const maxCostWei = maxGas * op.maxFeePerGas;
  const approveAmount = ((maxCostWei * quote.exchangeRate) / 10n ** 18n + 1n) * 2n;
  op.callData = build(approveAmount);

  Object.assign(op, await env.bundler.paymasterData(op, token.target));
  const hash = await env.entryPoint.getUserOpHash(pack(op));
  op.signature = await h.signWith(signer, hash);

  const before = await token.balanceOf(sender);
  const sent = await env.bundler.send(op);
  const receipt = await env.bundler.receipt(sent);
  const after = await token.balanceOf(sender);
  console.log(`    ${label}: success=${receipt.success} gasCost=${ethers.formatEther(receipt.actualGasCost)} ETH, approve ${ethers.formatUnits(approveAmount, 6)} USDC`);
  return { ...receipt, tokenSpent: before - after, approveAmount, op };
}

// `reason` is what the refusal must say, so a check cannot pass because of an unrelated error
async function expectRejected(label, promise, reason) {
  try {
    await promise;
    check(label, false, "was accepted");
  } catch (e) {
    const text = String(e.shortMessage || e.message || e).replace(/\s+/g, " ");
    check(label, !reason || text.includes(reason), text.slice(0, 110));
  }
}

async function runCases(env) {
  const { factory, verifier } = env;
  const recipient = ethers.Wallet.createRandom().address;
  const fundEach = U(process.env.WALLET_FUND_USDC || "0.3");
  const sendAmount = U("0.05");
  const transfer = (amount) => ({ to: env.token.target, data: env.token.interface.encodeFunctionData("transfer", [recipient, amount]) });
  const createData = async (owner, passkeys, approvedBy = owner) => {
    const address = await factory.walletAddress(owner.bytes, 0);
    const keys = passkeys.map((p) => p.bytes);
    const approval = keys.length ? await approvedBy.sign(await factory.approvalDigest(address, keys)) : "0x";
    return { address, create: { factory: factory.target, factoryData: factory.interface.encodeFunctionData("createWallet", [owner.bytes, 0, keys, approval]) } };
  };

  let primary;
  await section("A. A one-time wallet that is not deployed yet pays its first operation in USDC (approve inside the same operation)", async () => {
    const owner = h.seedKey();
    const { address, create } = await createData(owner, []);
    await env.fund(address, fundEach);
    eq("the wallet has no code and no ETH", `${(await env.provider.getCode(address)) === "0x"} ${await env.provider.getBalance(address)}`, "true 0");

    const r = await submit(env, { signer: owner, sender: address, calls: [transfer(sendAmount)], create, label: "operation A" });
    check("the bundler took it and it succeeded", r.success === true);
    check("the wallet exists now", (await env.provider.getCode(address)) !== "0x");
    eq("the recipient got the transfer", await env.token.balanceOf(recipient), sendAmount);
    const fee = r.tokenSpent - sendAmount;
    check("the fee was paid in USDC, a few cents at most", fee > 0n && fee < U("0.05"), `${ethers.formatUnits(fee, 6)} USDC`);
    eq("the wallet still has no ETH", await env.provider.getBalance(address), 0);
  });

  await section("B. A Primary is created with a passkey and its first operation is signed with that passkey", async () => {
    const owner = h.seedKey();
    const phone = h.passkey(verifier);
    const { address, create } = await createData(owner, [phone]);
    await env.fund(address, fundEach);
    const r = await submit(env, { signer: phone, sender: address, calls: [transfer(sendAmount)], create, label: "operation B" });
    check("the passkey-signed first operation succeeded", r.success === true);
    const wallet = env.Wallet.attach(address);
    eq("the passkey is installed", await wallet.isPasskey(phone.bytes), true);
    primary = { owner, phone, address };
  });

  await section("C. The same Primary, already deployed, signs another operation with its passkey", async () => {
    const r = await submit(env, { signer: primary.phone, sender: primary.address, calls: [transfer(sendAmount)], label: "operation C" });
    check("it succeeded", r.success === true);
    eq("the recipient has three transfers' worth in total (A, B and C)", await env.token.balanceOf(recipient), sendAmount * 3n);
  });

  await section("D. A passkey cannot reach the owner-only functions", async () => {
    const wallet = env.Wallet.attach(primary.address);
    const newOwner = h.seedKey();
    const call = wallet.interface.encodeFunctionData("setOwner", [newOwner.bytes]);   // signed directly, not through execute
    await expectRejected("the passkey-signed setOwner is rejected before it runs", submit(env, { signer: primary.phone, sender: primary.address, calls: [], label: "operation D", directCall: call }), "AA24");
    eq("the owner is unchanged", await wallet.owner(), primary.owner.bytes);
  });

  await section("E. A passkey cannot get there through `execute` by having the wallet call itself", async () => {
    const wallet = env.Wallet.attach(primary.address);
    const newOwner = h.seedKey();
    const self = { to: primary.address, data: wallet.interface.encodeFunctionData("setOwner", [newOwner.bytes]) };
    let outcome;
    try {
      const r = await submit(env, { signer: primary.phone, sender: primary.address, calls: [self], label: "operation E" });
      outcome = r.success === false ? "the operation ran and its call failed" : "the call went through";
    } catch (e) {
      // a real bundler may stop it while estimating, but only a refusal about the call counts, not a network error
      const text = String(e.shortMessage || e.message || e);
      outcome = /revert|AA23|AA95|execution|simulation/i.test(text) ? `the bundler refused it: ${text.replace(/\s+/g, " ").slice(0, 100)}` : `error: ${text.slice(0, 200)}`;
    }
    check("the wallet's call to itself does not change anything",
      outcome === "the operation ran and its call failed" || outcome.startsWith("the bundler refused it"), outcome);
    eq("the owner is unchanged", await wallet.owner(), primary.owner.bytes);
  });

  await section("F. Nobody can create a wallet for an owner with their own passkey", async () => {
    const owner = h.seedKey();
    const thief = h.seedKey();
    const thiefPhone = h.passkey(verifier);
    const { address, create } = await createData(owner, [thiefPhone], thief);      // the approval is signed by the wrong key
    await expectRejected("an approval not signed by the owner is refused at creation",
      submit(env, { signer: thiefPhone, sender: address, calls: [transfer(sendAmount)], create, label: "operation F" }), "AA13");
    eq("no wallet was created", await env.provider.getCode(address), "0x");
  });
}

// ─── LOCAL TRANSPORT: stand-ins on the local chain ───────────────────────────
async function localEnv() {
  const hre = require("hardhat");
  const sys = await h.deploy();
  const [bundlerSigner] = await hre.ethers.getSigners();
  const token = await (await hre.ethers.getContractFactory("MockUSDC")).deploy();
  const paymaster = await (await hre.ethers.getContractFactory("MockTokenPaymaster")).deploy(sys.entryPoint.target, token.target, U(3000), { value: ethers.parseEther("1") });
  const entryPoint = sys.entryPoint;
  const gas = { callGasLimit: 600_000n, verificationGasLimit: 2_000_000n, preVerificationGas: 60_000n, paymasterVerificationGasLimit: 300_000n, paymasterPostOpGasLimit: 200_000n };
  const results_ = new Map();

  const bundler = {
    async gasPrice() { return { maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n }; },   // about what Base charges
    async quote() { return { paymaster: paymaster.target, exchangeRate: U(3000), postOpGas: 200_000n }; },
    async paymasterStub() { return { paymaster: paymaster.target, paymasterData: "0x", paymasterVerificationGasLimit: gas.paymasterVerificationGasLimit, paymasterPostOpGasLimit: gas.paymasterPostOpGasLimit }; },
    async estimate() { return gas; },
    async paymasterData() { return { paymaster: paymaster.target, paymasterData: "0x", paymasterVerificationGasLimit: gas.paymasterVerificationGasLimit, paymasterPostOpGasLimit: gas.paymasterPostOpGasLimit }; },
    async send(op) {
      let tx;
      try {
        tx = await entryPoint.handleOps([pack(op)], bundlerSigner.address, { gasLimit: 6_000_000 });
      } catch (e) {
        // the EntryPoint refuses an operation with FailedOp(index, "AA24 signature error"): say it the way a bundler does
        const data = e.data || (e.info && e.info.error && e.info.error.data) || "";
        const parsed = data ? entryPoint.interface.parseError(data) : null;
        throw new Error(parsed ? `${parsed.name}: ${parsed.args[1]}` : e.message);
      }
      const receipt = await tx.wait();
      const event = receipt.logs.map((l) => { try { return entryPoint.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "UserOperationEvent");
      const id = event.args[0];
      results_.set(id, { success: event.args[4], actualGasCost: event.args[5], actualGasUsed: event.args[6], txHash: receipt.hash });
      return id;
    },
    async receipt(id) { return results_.get(id); },
  };
  return {
    transport: "local", provider: hre.ethers.provider, entryPoint, bundler, token,
    factory: sys.factory, verifier: sys.verifier.target, Wallet: sys.Wallet,
    fund: async (to, amount) => (await token.mint(to, amount)).wait(),
  };
}

// ─── LIVE TRANSPORT: Pimlico's bundler and USDC paymaster on Base Sepolia ───
async function liveEnv() {
  require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env") });
  if (!process.env.PRIVATE_KEY) throw new Error("PRIVATE_KEY is not set in the parent folder's .env (there is no fallback key).");
  const record = path.join(__dirname, "..", "..", "deployments", "baseSepolia-wallet.json");
  if (!fs.existsSync(record)) throw new Error(`${record} not found: deploy the wallet contracts first (scripts/deployWallet.js).`);
  const deployed = JSON.parse(fs.readFileSync(record, "utf8")).contracts;
  if (!deployed.XaoWalletFactory || !deployed.XaoPasskeyVerifier) throw new Error("The record has no XaoWalletFactory or XaoPasskeyVerifier.");

  const provider = new ethers.JsonRpcProvider(CHAIN_RPC, CHAIN_ID, { staticNetwork: true });
  const funder = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const factoryAbi = [
    "function walletAddress(bytes,uint256) view returns (address)",
    "function approvalDigest(address,bytes[]) view returns (bytes32)",
    "function createWallet(bytes,uint256,bytes[],bytes) returns (address)",
  ];
  const factory = new ethers.Contract(deployed.XaoWalletFactory, factoryAbi, provider);
  const token = new ethers.Contract(USDC_SEPOLIA, [
    "function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)",
  ], funder);
  const entryPoint = new ethers.Contract(ENTRY_POINT, [
    "function getNonce(address,uint192) view returns (uint256)",
    "function getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)) view returns (bytes32)",
  ], provider);
  const Wallet = { interface: new ethers.Interface(["function execute(bytes32,bytes)", "function setOwner(bytes)"]), attach: (a) => new ethers.Contract(a, ["function owner() view returns (bytes)", "function isPasskey(bytes) view returns (bool)", "function setOwner(bytes)"], provider) };
  // helpers.executeData needs the Wallet ABI of the real contract
  Wallet.interface = new ethers.Interface(["function execute(bytes32 mode, bytes executionData)", "function setOwner(bytes)"]);

  let id = 0;
  // The public endpoint limits how often it answers: wait and try again for that, and show every other answer in full.
  async function rpc(method, params) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(BUNDLER_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (json && json.result !== undefined && !json.error) return json.result;
      const limited = res.status === 429 || /rate.?limit|too many requests/i.test(text);
      if (limited && attempt <= 6) {
        console.log(`    (the endpoint is limiting requests: waiting ${attempt * 10}s)`);
        await new Promise((r) => setTimeout(r, attempt * 10_000));
        continue;
      }
      throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
  }
  const chainHex = hex(CHAIN_ID);
  const context = (tokenAddress) => ({ token: tokenAddress });
  const paymasterFields = (r) => ({
    paymaster: r.paymaster, paymasterData: r.paymasterData,
    ...(r.paymasterVerificationGasLimit !== undefined ? { paymasterVerificationGasLimit: BigInt(r.paymasterVerificationGasLimit) } : {}),
    ...(r.paymasterPostOpGasLimit !== undefined ? { paymasterPostOpGasLimit: BigInt(r.paymasterPostOpGasLimit) } : {}),
  });

  const bundler = {
    async gasPrice() { const p = (await rpc("pimlico_getUserOperationGasPrice", [])).standard; return { maxFeePerGas: BigInt(p.maxFeePerGas), maxPriorityFeePerGas: BigInt(p.maxPriorityFeePerGas) }; },
    async quote(tokenAddress) {
      const q = (await rpc("pimlico_getTokenQuotes", [{ tokens: [tokenAddress] }, ENTRY_POINT, chainHex])).quotes[0];
      return { paymaster: q.paymaster, exchangeRate: BigInt(q.exchangeRate), postOpGas: BigInt(q.postOpGas) };
    },
    async paymasterStub(op, tokenAddress) { return paymasterFields(await rpc("pm_getPaymasterStubData", [toRpc(op), ENTRY_POINT, chainHex, context(tokenAddress)])); },
    async estimate(op) { return rpc("eth_estimateUserOperationGas", [toRpc(op), ENTRY_POINT]); },
    async paymasterData(op, tokenAddress) { return paymasterFields(await rpc("pm_getPaymasterData", [toRpc(op), ENTRY_POINT, chainHex, context(tokenAddress)])); },
    async send(op) { return rpc("eth_sendUserOperation", [toRpc(op), ENTRY_POINT]); },
    async receipt(hash) {
      for (let i = 0; i < 30; i++) {
        const r = await rpc("eth_getUserOperationReceipt", [hash]);
        if (r) {
          await provider.waitForTransaction(r.receipt.transactionHash, 2);   // the public node can lag a block behind
          return { success: r.success, actualGasCost: BigInt(r.actualGasCost), actualGasUsed: BigInt(r.actualGasUsed), txHash: r.receipt.transactionHash };
        }
        await new Promise((res) => setTimeout(res, 6000));
      }
      throw new Error(`no receipt for ${hash} after 2 minutes`);
    },
  };
  return {
    transport: "live", provider, entryPoint, bundler, token, factory, verifier: deployed.XaoPasskeyVerifier, Wallet,
    fund: async (to, amount) => (await (await token.transfer(to, amount)).wait(2)),
  };
}

// ─── MAIN ────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`\nBundler and paymaster test, ${LIVE ? "LIVE on Base Sepolia" : "local rehearsal"}`);
  if (LIVE && !CONFIRMED) {
    console.log("\nLIVE needs CONFIRM_LIVE=yes. Nothing was sent.");
    console.log(`It would use the bundler ${BUNDLER_RPC}, the deployer's test ETH and test USDC, and the contracts in deployments/baseSepolia-wallet.json.`);
    return;
  }
  const env = LIVE ? await liveEnv() : await localEnv();
  await runCases(env);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed.`);
  if (failed.length) {
    console.log("Failed:\n" + failed.map((f) => `  - ${f.label}`).join("\n"));
    process.exitCode = 1;
  }
}

main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1); });
