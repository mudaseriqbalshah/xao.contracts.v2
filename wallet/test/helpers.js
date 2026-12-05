const { ethers, network } = require("hardhat");
const crypto = require("crypto");
const { loadChainCode } = require("./chainCode");

const coder = ethers.AbiCoder.defaultAbiCoder();
const P256_N = BigInt("0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551");
const BATCH_MODE = "0x01" + "00".repeat(31);

const OP = "(address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)";
const ENTRY_POINT_ABI = [
  `function getUserOpHash(${OP}) view returns (bytes32)`,
  `function handleOps(${OP}[],address)`,
  "function getNonce(address,uint192) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function delegateAndRevert(address,bytes)",
  "function depositTo(address) payable",
  "error FailedOp(uint256 opIndex, string reason)",
  "event UserOperationEvent(bytes32 indexed,address indexed,address indexed,uint256,bool,uint256,uint256)",
];

async function installEntryPoint() {
  const chain = await loadChainCode();
  for (const { address, code } of [chain.entryPoint, chain.senderCreator]) {
    await network.provider.send("hardhat_setCode", [address, code]);
  }
  const [bundler] = await ethers.getSigners();
  return new ethers.Contract(chain.entryPoint.address, ENTRY_POINT_ABI, bundler);
}

// ─── signers ────────────────────────────────────────────────────────────

/** An owner (or one-time) signer made from a private key. */
function signerFromPrivateKey(privateKey) {
  const wallet = new ethers.Wallet(privateKey, ethers.provider);
  return {
    wallet,
    address: wallet.address,
    bytes: wallet.address.toLowerCase(),
    sign: async (hash) => wallet.signingKey.sign(hash).serialized,
  };
}

/** The seed-derived owner: an ordinary Ethereum key. */
function seedKey() {
  const wallet = ethers.Wallet.createRandom().connect(ethers.provider);
  return {
    wallet,
    address: wallet.address,
    bytes: wallet.address.toLowerCase(),
    sign: async (hash) => wallet.signingKey.sign(hash).serialized,
  };
}

/** A device passkey, signing the way a browser's WebAuthn does. */
function passkey(verifier) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const bytes = ethers.concat([verifier, Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toLowerCase();

  const sign = async (hash, { flags = 0x05 } = {}) => {
    const authData = Buffer.concat([
      crypto.createHash("sha256").update("app.xao.fun").digest(),
      Buffer.from([flags, 0, 0, 0, 1]),
    ]);
    const challenge = Buffer.from(ethers.getBytes(hash)).toString("base64url");
    const client = `{"type":"webauthn.get","challenge":"${challenge}","origin":"https://app.xao.fun"}`;
    const message = Buffer.concat([authData, crypto.createHash("sha256").update(client).digest()]);
    const raw = crypto.sign("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" });
    let s = BigInt("0x" + raw.subarray(32).toString("hex"));
    if (s > P256_N / 2n) s = P256_N - s;
    return coder.encode(
      ["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"],
      [raw.subarray(0, 32), ethers.toBeHex(s, 32), client.indexOf('"challenge"'), client.indexOf('"type"'), authData, client]
    );
  };
  return { bytes, sign };
}

/** `uint16(signer length) || signer || signature`, the wallet's signature format. */
function pack(signerBytes, signature) {
  return ethers.concat([ethers.toBeHex(ethers.dataLength(signerBytes), 2), signerBytes, signature]);
}

async function signWith(signer, hash, options) {
  return pack(signer.bytes, await signer.sign(hash, options));
}

// ─── deployment and operations ──────────────────────────────────────────

async function deploy() {
  const entryPoint = await installEntryPoint();
  const [bundler, stranger] = await ethers.getSigners();
  const verifier = await (await ethers.getContractFactory("XaoPasskeyVerifier")).deploy();
  const factory = await (await ethers.getContractFactory("XaoWalletFactory")).deploy();
  const Wallet = await ethers.getContractFactory("XaoWallet");
  const { announcer: announcerCode } = await loadChainCode();
  await network.provider.send("hardhat_setCode", [announcerCode.address, announcerCode.code]);
  const announcer = new ethers.Contract(
    announcerCode.address,
    [
      "function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)",
      "event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)",
    ],
    bundler
  );
  return { entryPoint, bundler, stranger, verifier, factory, Wallet, announcer };
}

/** Creates a wallet with the owner's approval of its first passkeys. */
async function createWallet(sys, owner, { passkeys = [], index = 0, fund = "1" } = {}) {
  const keys = passkeys.map((p) => p.bytes);
  const address = await sys.factory.walletAddress(owner.bytes, index);
  const approval = keys.length ? await owner.sign(await sys.factory.approvalDigest(address, keys)) : "0x";
  await sys.factory.createWallet(owner.bytes, index, keys, approval);
  if (fund) await sys.bundler.sendTransaction({ to: address, value: ethers.parseEther(fund) });
  return sys.Wallet.attach(address);
}

const executeData = (Wallet, calls) =>
  Wallet.interface.encodeFunctionData("execute", [
    BATCH_MODE,
    coder.encode(["tuple(address,uint256,bytes)[]"], [calls.map((c) => [c.to, c.value ?? 0n, c.data ?? "0x"])]),
  ]);

const pair = (high, low) => ethers.toBeHex((BigInt(high) << 128n) | BigInt(low), 32);

/** Builds, signs and submits one user operation; returns whether its call succeeded. */
async function sendOp(sys, sender, signer, callData, { initCode = "0x", options, paymasterAndData = "0x" } = {}) {
  const address = typeof sender === "string" ? sender : sender.target;
  const op = [
    address,
    await sys.entryPoint.getNonce(address, 0),
    initCode,
    callData,
    pair(2_000_000, 600_000),
    60_000n,
    pair(1_000_000, 6_000_000), // max fee 0.006 gwei, about what Base charges
    paymasterAndData,
    "0x",
  ];
  op[8] = await signWith(signer, await sys.entryPoint.getUserOpHash(op), options);
  const receipt = await (await sys.entryPoint.handleOps([op], sys.bundler.address, { gasLimit: 6_000_000 })).wait();
  const event = receipt.logs
    .map((log) => {
      try {
        return sys.entryPoint.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((parsed) => parsed && parsed.name === "UserOperationEvent");
  return { success: event.args[4], gasUsed: receipt.gasUsed };
}

module.exports = {
  BATCH_MODE,
  coder,
  deploy,
  createWallet,
  seedKey,
  signerFromPrivateKey,
  passkey,
  pack,
  signWith,
  executeData,
  sendOp,
};
