const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { deploy, createWallet, signerFromPrivateKey } = require("./helpers");
const { PATHS, deriveKeys, discoverPrimaries } = require("../lib/keys");

// The well-known test phrase every Ethereum tool knows.
const PHRASE = "test test test test test test test test test test test junk";

describe("key derivation", () => {
  it("matches the standard: Primary 0's owner is the usual first account", () => {
    const keys = deriveKeys(PHRASE);
    expect(keys.primaryOwner(0).address).to.equal("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(keys.primaryOwner(1).address).to.equal("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    expect(keys.primaryOwner(0).privateKey).to.equal(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
    );
  });

  it("is the same every time, and different for every role and index", () => {
    const a = deriveKeys(PHRASE);
    const b = deriveKeys(PHRASE);
    const all = [
      a.primaryOwner(0), a.primaryOwner(1), a.primaryOwner(2),
      a.vault.spend, a.vault.view,
      a.inbox(0).spend, a.inbox(0).view, a.inbox(1).spend, a.inbox(1).view,
      a.ephemeral(0), a.ephemeral(1), a.ephemeral(0, { inbox: 0 }), a.ephemeral(0, { inbox: 1 }),
    ].map((k) => k.privateKey);
    expect(new Set(all).size).to.equal(all.length);
    expect(b.vault.view.privateKey).to.equal(a.vault.view.privateKey);
    expect(b.inbox(1).spend.privateKey).to.equal(a.inbox(1).spend.privateKey);
    expect(deriveKeys(ethers.Mnemonic.entropyToPhrase(ethers.randomBytes(16))).primaryOwner(0).address).to.not.equal(
      a.primaryOwner(0).address
    );
  });

  it("documents its paths", () => {
    expect(PATHS.primaryOwner(7)).to.equal("m/44'/60'/0'/0/7");
    expect(PATHS.inboxView(3)).to.equal("m/44'/60'/2'/3'/1");
    expect(PATHS.vaultEphemeral(5)).to.equal("m/44'/60'/3'/0'/5");
    expect(PATHS.inboxEphemeral(2, 5)).to.equal("m/44'/60'/3'/3'/5");
  });

  describe("finding Primaries again from the seed phrase", () => {
    async function twoPrimaries() {
      const sys = await deploy();
      const keys = deriveKeys(PHRASE);
      const owners = [0, 1, 2, 3].map((i) => signerFromPrivateKey(keys.primaryOwner(i).privateKey));
      const wallets = [];
      for (const i of [0, 2]) wallets[i] = await createWallet(sys, owners[i], { fund: "0" });
      return { sys, keys, wallets };
    }
    const walletAddressOf = (sys) => (owner) => sys.factory.walletAddress(owner.toLowerCase(), 0);
    const isUsed = async (address) => (await ethers.provider.getCode(address)) !== "0x" || (await ethers.provider.getBalance(address)) > 0n;

    it("finds every used Primary within the gap, and gives each its own address", async () => {
      const { sys, keys, wallets } = await loadFixture(twoPrimaries);
      const found = await discoverPrimaries({ keys, walletAddressOf: walletAddressOf(sys), isUsed, gap: 3 });
      expect(found.map((f) => f.index)).to.deep.equal([0, 2]);
      expect(found[0].wallet).to.equal(wallets[0].target);
      expect(found[1].wallet).to.equal(wallets[2].target);
      expect(found[0].wallet).to.not.equal(found[1].wallet);
    });

    it("stops after the gap, and counts money sent to a wallet that is not deployed yet", async () => {
      const { sys, keys } = await loadFixture(twoPrimaries);
      const short = await discoverPrimaries({ keys, walletAddressOf: walletAddressOf(sys), isUsed, gap: 1 });
      expect(short.map((f) => f.index)).to.deep.equal([0]); // index 1 is unused, so it stops there

      const undeployed = await sys.factory.walletAddress(keys.primaryOwner(4).address.toLowerCase(), 0);
      await sys.bundler.sendTransaction({ to: undeployed, value: 1n });
      // gap 2 is enough only because the count starts again after each used wallet (1 unused, 2 used, 3 unused, 4 used)
      const wide = await discoverPrimaries({ keys, walletAddressOf: walletAddressOf(sys), isUsed, gap: 2 });
      expect(wide.map((f) => f.index)).to.deep.equal([0, 2, 4]);
    });
  });
});
