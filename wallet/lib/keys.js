// Key derivation for XAO wallets (Phase 2G, step 3). See docs/STEP3-SPEC.md.
//
// One seed phrase (the "Master") makes every key. Nothing below is stored on a
// server: the app can rebuild all of it from the seed phrase alone.
//
//   Primary i, owner key      m/44'/60'/0'/0/i         (same as MetaMask's account i)
//   Vault, spending key       m/44'/60'/1'/0'/0
//   Vault, viewing key        m/44'/60'/1'/0'/1
//   Primary i, inbox spending m/44'/60'/2'/i'/0
//   Primary i, inbox viewing  m/44'/60'/2'/i'/1
//   One-time key number n for the Vault          m/44'/60'/3'/0'/n
//   One-time key number n for Primary i's inbox  m/44'/60'/3'/(i+1)'/n
//
// The "inbox" keys let a Primary receive from the Vault through one-time
// addresses. They are separate from the owner key, so scanning for payments
// never needs the key that controls the wallet.
const { HDNodeWallet, Mnemonic } = require("ethers");

const PATHS = {
  primaryOwner: (i) => `m/44'/60'/0'/0/${i}`,
  vaultSpend: "m/44'/60'/1'/0'/0",
  vaultView: "m/44'/60'/1'/0'/1",
  inboxSpend: (i) => `m/44'/60'/2'/${i}'/0`,
  inboxView: (i) => `m/44'/60'/2'/${i}'/1`,
  // Sender-side keys, one per payment, counted from 0. Because the sender and the
  // receiver are the same person (one seed), the app can rebuild every one-time
  // address by counting, with no public notice needed.
  vaultEphemeral: (n) => `m/44'/60'/3'/0'/${n}`,
  inboxEphemeral: (i, n) => `m/44'/60'/3'/${i + 1}'/${n}`,
};

function root(mnemonicPhrase) {
  return HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(mnemonicPhrase), "m");
}

const keyAt = (master, path) => {
  const node = master.derivePath(path.replace(/^m\//, ""));
  return { privateKey: node.privateKey, publicKey: node.publicKey, address: node.address };
};

/** Everything the app needs from the seed phrase. */
function deriveKeys(mnemonicPhrase) {
  const master = root(mnemonicPhrase);
  return {
    /** The key that owns Primary wallet `i` (ordinary Ethereum key; signs as the wallet owner). */
    primaryOwner: (i) => keyAt(master, PATHS.primaryOwner(i)),
    /** The Vault has no wallet of its own: only these two keys. */
    vault: { spend: keyAt(master, PATHS.vaultSpend), view: keyAt(master, PATHS.vaultView) },
    /** Keys for receiving at one-time addresses on Primary `i`. */
    inbox: (i) => ({ spend: keyAt(master, PATHS.inboxSpend(i)), view: keyAt(master, PATHS.inboxView(i)) }),
    /** The n-th sender-side key for the Vault, or (with `inbox`) for Primary `inbox`'s inbox. */
    ephemeral: (n, { inbox } = {}) =>
      keyAt(master, inbox === undefined ? PATHS.vaultEphemeral(n) : PATHS.inboxEphemeral(inbox, n)),
  };
}

/**
 * Finds a user's Primary wallets again from the seed phrase alone, like a normal
 * wallet does: try index 0, 1, 2 ... and stop after `gap` unused ones in a row.
 * @param walletAddressOf async (ownerAddress) => the wallet address at index 0
 * @param isUsed async (walletAddress) => true if it was deployed or ever held money
 * @returns [{ index, owner, wallet }]
 */
async function discoverPrimaries({ keys, walletAddressOf, isUsed, gap = 5 }) {
  const found = [];
  let unusedInARow = 0;
  for (let index = 0; unusedInARow < gap; index++) {
    const owner = keys.primaryOwner(index).address;
    const wallet = await walletAddressOf(owner);
    if (await isUsed(wallet)) {
      found.push({ index, owner, wallet });
      unusedInARow = 0;
    } else {
      unusedInARow++;
    }
  }
  return found;
}

module.exports = { PATHS, deriveKeys, discoverPrimaries };
