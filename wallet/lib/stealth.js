// One-time addresses for XAO (Phase 2G, step 3). See docs/STEP3-SPEC.md.
//
// Same idea as ERC-5564 (stealth addresses on secp256k1 with a view tag), with two
// changes that fit the XAO wallet:
//   - the one-time address is a XaoWallet that is not deployed yet (so the money can
//     be moved later with the fee paid in USDC, with no ETH sent to the address);
//   - it has its own scheme id, so a plain ERC-5564 scanner will not read it wrongly.
//
// The receiver publishes a "meta-address" (a spending public key and a viewing public
// key). The sender makes a fresh address from it for each payment. Only the viewing
// key is needed to FIND payments; the spending key is needed to MOVE them.
const { secp256k1 } = require("@noble/curves/secp256k1");
const { ethers } = require("ethers");

const N = secp256k1.CURVE.n;
const G = secp256k1.ProjectivePoint.BASE;
const SCHEME_ID = 0x58414f01n; // "XAO" 0x01
const DOMAIN = ethers.toUtf8Bytes("XAO.stealth.v1");

const ETH_SELECTOR = "0xeeeeeeee";
const ETH_TOKEN = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ERC20_TRANSFER_SELECTOR = "0xa9059cbb";

const hex = (bytes) => ethers.hexlify(bytes);
const bytesOf = (value) => ethers.getBytes(value);
const toBig = (value) => BigInt(hex(bytesOf(value)));

const compressed = (point) => point.toRawBytes(true);
const pointOf = (publicKey) => secp256k1.ProjectivePoint.fromHex(bytesOf(publicKey));

function publicKeyOf(privateKey) {
  return hex(compressed(G.multiply(toBig(privateKey))));
}

/** 66 bytes: spending public key (33) then viewing public key (33). */
function encodeMetaAddress({ spendPublicKey, viewPublicKey }) {
  return ethers.concat([spendPublicKey, viewPublicKey]);
}

function decodeMetaAddress(meta) {
  const bytes = bytesOf(meta);
  if (bytes.length !== 66) throw new Error("a meta-address is 66 bytes");
  return { spendPublicKey: hex(bytes.slice(0, 33)), viewPublicKey: hex(bytes.slice(33)) };
}

/** The scalar both sides compute from the shared secret. */
function secretScalar(sharedSecretPoint) {
  const scalar = toBig(ethers.keccak256(ethers.concat([DOMAIN, compressed(sharedSecretPoint)]))) ;
  if (scalar === 0n || scalar >= N) throw new Error("unlucky ephemeral key, use another");
  return scalar;
}

const viewTagOf = (scalar) => ethers.toBeHex(scalar >> 248n, 1);

function ownerAddressOf(point) {
  const uncompressed = point.toRawBytes(false).slice(1);
  return ethers.getAddress(ethers.dataSlice(ethers.keccak256(uncompressed), 12));
}

/**
 * Sender side: a fresh one-time address for `metaAddress`.
 * @param walletAddressOf async (ownerAddress) => the wallet address the factory
 *        gives that owner at index 0 (`factory.walletAddress(owner, 0)`).
 * @param ephemeralPrivateKey only for tests; leave out to use a random key.
 */
async function generate({ metaAddress, walletAddressOf, ephemeralPrivateKey }) {
  const { spendPublicKey, viewPublicKey } = decodeMetaAddress(metaAddress);
  const r = ephemeralPrivateKey ? toBig(ephemeralPrivateKey) : toBig(secp256k1.utils.randomPrivateKey());
  const scalar = secretScalar(pointOf(viewPublicKey).multiply(r));
  const ownerPoint = pointOf(spendPublicKey).add(G.multiply(scalar));
  const owner = ownerAddressOf(ownerPoint);
  return {
    owner,
    wallet: await walletAddressOf(owner),
    ephemeralPublicKey: hex(compressed(G.multiply(r))),
    viewTag: viewTagOf(scalar),
    scalar, // with the spending private key it gives the key that owns `wallet`; keep it private
  };
}

/** What the sender announces on the Announcer, as ERC-5564 describes: tag, then what was sent. */
function announcementMetadata({ viewTag, token, amount }) {
  const isEth = !token;
  return ethers.concat([
    viewTag,
    isEth ? ETH_SELECTOR : ERC20_TRANSFER_SELECTOR,
    isEth ? ETH_TOKEN : token,
    ethers.toBeHex(amount, 32),
  ]);
}

/**
 * Receiver side: which announcements are mine? Needs only the VIEWING key and the
 * spending PUBLIC key, so a scanning service can run without any key that moves money.
 * @param announcements [{ stealthAddress, ephemeralPubKey, metadata }]
 * @returns [{ wallet, owner, scalar }] for the ones that are really mine
 */
async function scan({ viewPrivateKey, spendPublicKey, announcements, walletAddressOf }) {
  const v = toBig(viewPrivateKey);
  const spendPoint = pointOf(spendPublicKey);
  const found = [];
  for (const announcement of announcements) {
    let scalar;
    try {
      scalar = secretScalar(pointOf(announcement.ephemeralPubKey).multiply(v));
    } catch {
      continue; // not a valid key, or an unusable one
    }
    const metadata = bytesOf(announcement.metadata);
    if (metadata.length > 0 && hex(metadata.slice(0, 1)) !== viewTagOf(scalar)) continue; // cheap filter
    const owner = ownerAddressOf(spendPoint.add(G.multiply(scalar)));
    const wallet = await walletAddressOf(owner);
    // Anyone can announce anything: only an address that really derives from our keys counts.
    if (wallet.toLowerCase() === announcement.stealthAddress.toLowerCase()) found.push({ wallet, owner, scalar });
  }
  return found;
}

/**
 * Finds one-time addresses a person made for themselves, with no announcement: the
 * sender-side key for payment n comes from the seed, so the address can be made again.
 * Counts n = 0, 1, 2 ... and stops after `gap` unused addresses in a row.
 * @param metaAddress the person's own meta-address for that role
 * @param ephemeralKeyOf (n) => the n-th sender-side private key (keys.ephemeral)
 * @param isUsed async (walletAddress) => true if it was deployed or ever held money
 * @returns [{ n, wallet, owner, scalar }]
 */
async function discover({ metaAddress, ephemeralKeyOf, walletAddressOf, isUsed, gap = 5 }) {
  const found = [];
  let unusedInARow = 0;
  for (let n = 0; unusedInARow < gap; n++) {
    const one = await generate({ metaAddress, walletAddressOf, ephemeralPrivateKey: ephemeralKeyOf(n) });
    if (await isUsed(one.wallet)) {
      found.push({ n, wallet: one.wallet, owner: one.owner, scalar: one.scalar });
      unusedInARow = 0;
    } else {
      unusedInARow++;
    }
  }
  return found;
}

/** The private key that owns a one-time address. Needs the SPENDING private key. */
function recoverPrivateKey({ spendPrivateKey, scalar }) {
  return ethers.toBeHex((toBig(spendPrivateKey) + scalar) % N, 32);
}

module.exports = {
  SCHEME_ID,
  publicKeyOf,
  encodeMetaAddress,
  decodeMetaAddress,
  generate,
  announcementMetadata,
  scan,
  discover,
  recoverPrivateKey,
};
