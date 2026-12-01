const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { deploy, createWallet, signerFromPrivateKey, executeData, sendOp } = require("./helpers");
const { deriveKeys } = require("../lib/keys");
const stealth = require("../lib/stealth");

const PHRASE = "test test test test test test test test test test test junk";
const OTHER_PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const USDC = (n) => BigInt(Math.round(n * 1e6));
const AA24 = "AA24 signature error";

async function setup() {
  const sys = await deploy();
  const keys = deriveKeys(PHRASE);
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const walletAddressOf = (owner) => sys.factory.walletAddress(owner.toLowerCase(), 0);

  // Primary 0: a normal wallet with some ETH and 100 USDC.
  const primary = await createWallet(sys, signerFromPrivateKey(keys.primaryOwner(0).privateKey), { fund: "1" });
  await usdc.mint(primary.target, USDC(100));
  const primaryOwner = signerFromPrivateKey(keys.primaryOwner(0).privateKey);

  const metaOf = ({ spend, view }) =>
    stealth.encodeMetaAddress({
      spendPublicKey: stealth.publicKeyOf(spend.privateKey),
      viewPublicKey: stealth.publicKeyOf(view.privateKey),
    });

  // The token paymaster (test stand-in): pays ETH, takes USDC after the operation.
  const paymaster = await (await ethers.getContractFactory("MockTokenPaymaster")).deploy(
    sys.entryPoint.target,
    usdc.target,
    USDC(3000),
    { value: ethers.parseEther("1") }
  );
  const paymasterAndData = ethers.concat([paymaster.target, ethers.toBeHex(300_000, 16), ethers.toBeHex(200_000, 16)]);

  /** Primary pays `amount` USDC into a fresh one-time address of `meta`, and announces it. */
  async function pay(meta, amount, { from = primary, signer = primaryOwner, ephemeralPrivateKey, announce = true } = {}) {
    const one = await stealth.generate({ metaAddress: meta, walletAddressOf, ephemeralPrivateKey });
    const metadata = stealth.announcementMetadata({ viewTag: one.viewTag, token: usdc.target, amount });
    const calls = [{ to: usdc.target, data: usdc.interface.encodeFunctionData("transfer", [one.wallet, amount]) }];
    if (announce) {
      calls.push({ to: sys.announcer.target, data: sys.announcer.interface.encodeFunctionData("announce", [stealth.SCHEME_ID, one.wallet, one.ephemeralPublicKey, metadata]) });
    }
    const { success } = await sendOp(sys, from, signer, executeData(sys.Wallet, calls));
    expect(success).to.equal(true);
    return one;
  }

  const announcements = async () =>
    (await sys.announcer.queryFilter(sys.announcer.filters.Announcement(stealth.SCHEME_ID))).map((e) => ({
      stealthAddress: e.args.stealthAddress,
      ephemeralPubKey: e.args.ephemeralPubKey,
      metadata: e.args.metadata,
    }));

  const find = async (parts, all) =>
    stealth.scan({
      viewPrivateKey: parts.view.privateKey,
      spendPublicKey: stealth.publicKeyOf(parts.spend.privateKey),
      announcements: all ?? (await announcements()),
      walletAddressOf,
    });

  /** Moves everything a one-time wallet holds to `to`, fee in USDC, no ETH anywhere. */
  async function spendFrom(found, parts, calls, { deploy = true } = {}) {
    const signer = signerFromPrivateKey(stealth.recoverPrivateKey({ spendPrivateKey: parts.spend.privateKey, scalar: found.scalar }));
    const initCode = deploy
      ? ethers.concat([
          sys.factory.target,
          sys.factory.interface.encodeFunctionData("createWallet", [found.owner.toLowerCase(), 0, [], "0x"]),
        ])
      : "0x";
    const all = [{ to: usdc.target, data: usdc.interface.encodeFunctionData("approve", [paymaster.target, ethers.MaxUint256]) }, ...calls];
    return sendOp(sys, found.wallet, signer, executeData(sys.Wallet, all), { initCode, paymasterAndData });
  }

  return { sys, keys, usdc, paymasterAndData, primary, primaryOwner, walletAddressOf, metaOf, pay, announcements, find, spendFrom, paymaster };
}

describe("one-time addresses (the Vault and Primary inboxes)", () => {
  it("keeps its scheme id fixed: announcements already on chain use it", () => {
    expect(stealth.SCHEME_ID).to.equal(0x58414f01n);
  });

  it("writes a meta-address as the spending key then the viewing key, 66 bytes", () => {
    const keys = deriveKeys(PHRASE);
    const parts = {
      spendPublicKey: stealth.publicKeyOf(keys.vault.spend.privateKey),
      viewPublicKey: stealth.publicKeyOf(keys.vault.view.privateKey),
    };
    expect(parts.spendPublicKey).to.equal(keys.vault.spend.publicKey); // the same compressed key ethers gives
    const meta = stealth.encodeMetaAddress(parts);
    expect(ethers.dataLength(meta)).to.equal(66);
    expect(stealth.decodeMetaAddress(meta)).to.deep.equal(parts);
    expect(() => stealth.decodeMetaAddress(ethers.dataSlice(meta, 1))).to.throw("66 bytes");
  });

  describe("sending and finding", () => {
    it("makes a new address for every payment, and only the receiver can find them", async () => {
      const t = await loadFixture(setup);
      const vaultMeta = t.metaOf(t.keys.vault);
      const first = await t.pay(vaultMeta, USDC(10));
      const second = await t.pay(vaultMeta, USDC(15));
      expect(first.wallet).to.not.equal(second.wallet);
      expect(first.owner).to.not.equal(second.owner);
      expect(await t.usdc.balanceOf(first.wallet)).to.equal(USDC(10));
      expect(await ethers.provider.getCode(first.wallet)).to.equal("0x"); // not deployed, nothing on chain but a balance

      const mine = await t.find(t.keys.vault);
      expect(mine.map((m) => m.wallet).sort()).to.deep.equal([first.wallet, second.wallet].sort());

      // someone else's keys, or the wrong role of the same seed, find nothing
      expect(await t.find(deriveKeys(OTHER_PHRASE).vault)).to.deep.equal([]);
      expect(await t.find(t.keys.inbox(0))).to.deep.equal([]);
    });

    it("lets the Vault's balance be counted from the seed phrase alone", async () => {
      const t = await loadFixture(setup);
      const vaultMeta = t.metaOf(t.keys.vault);
      for (const n of [10, 20, 5]) await t.pay(vaultMeta, USDC(n));
      let total = 0n;
      for (const m of await t.find(t.keys.vault)) total += await t.usdc.balanceOf(m.wallet);
      expect(total).to.equal(USDC(35));
    });

    it("needs only the viewing key to find a payment, and that key cannot move it", async () => {
      const t = await loadFixture(setup);
      await t.pay(t.metaOf(t.keys.vault), USDC(10));
      const [found] = await t.find(t.keys.vault); // used the viewing key and the spending PUBLIC key only

      // the viewing key's own guess at the private key is wrong
      const wrong = signerFromPrivateKey(stealth.recoverPrivateKey({ spendPrivateKey: t.keys.vault.view.privateKey, scalar: found.scalar }));
      expect(wrong.address).to.not.equal(found.owner);
      await expect(
        t.spendFrom({ ...found }, { spend: t.keys.vault.view }, [{ to: t.primary.target, value: 0n }])
      ).to.be.revertedWithCustomError(t.sys.entryPoint, "FailedOp").withArgs(0, AA24);

      // the right key opens it
      const right = stealth.recoverPrivateKey({ spendPrivateKey: t.keys.vault.spend.privateKey, scalar: found.scalar });
      expect(new ethers.Wallet(right).address).to.equal(found.owner);
    });

    it("ignores false announcements", async () => {
      const t = await loadFixture(setup);
      const real = await t.pay(t.metaOf(t.keys.vault), USDC(10));
      const all = await t.announcements();
      const attacker = ethers.Wallet.createRandom().address;
      const fakes = [
        { ...all[0], stealthAddress: attacker }, // a real notice pointing at the wrong address
        { stealthAddress: real.wallet, ephemeralPubKey: stealth.publicKeyOf(ethers.hexlify(ethers.randomBytes(32))), metadata: all[0].metadata },
        { ...all[0], ephemeralPubKey: "0x1234" }, // not a key
        { ...all[0], metadata: "0x" + "00".repeat(5) }, // wrong view tag
      ];
      expect(await t.find(t.keys.vault, fakes)).to.deep.equal([]);
      expect((await t.find(t.keys.vault, [...fakes, ...all])).map((m) => m.wallet)).to.deep.equal([real.wallet]);
    });

    it("gives the same address only for the same ephemeral key", async () => {
      const t = await loadFixture(setup);
      const meta = t.metaOf(t.keys.vault);
      const r = ethers.hexlify(ethers.randomBytes(32));
      const a = await stealth.generate({ metaAddress: meta, walletAddressOf: t.walletAddressOf, ephemeralPrivateKey: r });
      const b = await stealth.generate({ metaAddress: meta, walletAddressOf: t.walletAddressOf, ephemeralPrivateKey: r });
      const c = await stealth.generate({ metaAddress: meta, walletAddressOf: t.walletAddressOf });
      expect(a.wallet).to.equal(b.wallet);
      expect(a.wallet).to.not.equal(c.wallet);
    });

    it("announces on the real ERC-5564 Announcer, in its format", async () => {
      const t = await loadFixture(setup);
      const one = await t.pay(t.metaOf(t.keys.vault), USDC(7));
      const [event] = await t.sys.announcer.queryFilter(t.sys.announcer.filters.Announcement());
      expect(event.args.schemeId).to.equal(stealth.SCHEME_ID);
      expect(event.args.stealthAddress).to.equal(one.wallet);
      expect(event.args.caller).to.equal(t.primary.target); // the payer's wallet, which is public anyway
      const metadata = ethers.getBytes(event.args.metadata);
      expect(metadata.length).to.equal(57);
      expect(ethers.hexlify(metadata.slice(0, 1))).to.equal(one.viewTag);
      expect(ethers.hexlify(metadata.slice(1, 5))).to.equal("0xa9059cbb"); // ERC-20 transfer
      expect(ethers.getAddress(ethers.hexlify(metadata.slice(5, 25)))).to.equal(t.usdc.target);
      expect(BigInt(ethers.hexlify(metadata.slice(25)))).to.equal(USDC(7));
    });
  });

  describe("your own one-time addresses, with no announcement at all", () => {
    const isUsed = (usdc) => async (address) =>
      (await usdc.balanceOf(address)) > 0n || (await ethers.provider.getCode(address)) !== "0x";

    it("rebuilds every address from the seed phrase by counting, and nothing is announced", async () => {
      const t = await loadFixture(setup);
      const meta = t.metaOf(t.keys.vault);
      // payment 2 never happened: a gap, as when a payment is cancelled
      for (const [n, amount] of [[0, 10], [1, 20], [3, 5]]) {
        await t.pay(meta, USDC(amount), { ephemeralPrivateKey: t.keys.ephemeral(n).privateKey, announce: false });
      }
      expect(await t.announcements()).to.deep.equal([]);

      const found = await stealth.discover({
        metaAddress: meta,
        ephemeralKeyOf: (n) => t.keys.ephemeral(n).privateKey,
        walletAddressOf: t.walletAddressOf,
        isUsed: isUsed(t.usdc),
        gap: 2,
      });
      expect(found.map((f) => f.n)).to.deep.equal([0, 1, 3]);
      let total = 0n;
      for (const f of found) total += await t.usdc.balanceOf(f.wallet);
      expect(total).to.equal(USDC(35));

      // and they can be spent, like any other one-time address
      const key = stealth.recoverPrivateKey({ spendPrivateKey: t.keys.vault.spend.privateKey, scalar: found[0].scalar });
      expect(new ethers.Wallet(key).address).to.equal(found[0].owner);
    });

    it("stops counting after the gap", async () => {
      const t = await loadFixture(setup);
      const meta = t.metaOf(t.keys.vault);
      for (const n of [0, 3]) {
        await t.pay(meta, USDC(1), { ephemeralPrivateKey: t.keys.ephemeral(n).privateKey, announce: false });
      }
      const run = (gap) =>
        stealth.discover({
          metaAddress: meta,
          ephemeralKeyOf: (n) => t.keys.ephemeral(n).privateKey,
          walletAddressOf: t.walletAddressOf,
          isUsed: isUsed(t.usdc),
          gap,
        });
      expect((await run(2)).map((f) => f.n)).to.deep.equal([0]); // 1 and 2 unused: stops before 3
      expect((await run(3)).map((f) => f.n)).to.deep.equal([0, 3]);
    });

    it("starts the count again after each used address", async () => {
      const t = await loadFixture(setup);
      const meta = t.metaOf(t.keys.vault);
      for (const n of [0, 2, 4]) {
        await t.pay(meta, USDC(1), { ephemeralPrivateKey: t.keys.ephemeral(n).privateKey, announce: false });
      }
      // never two unused in a row, so a gap of 2 must reach 4, however many there are in total
      const found = await stealth.discover({
        metaAddress: meta,
        ephemeralKeyOf: (n) => t.keys.ephemeral(n).privateKey,
        walletAddressOf: t.walletAddressOf,
        isUsed: isUsed(t.usdc),
        gap: 2,
      });
      expect(found.map((f) => f.n)).to.deep.equal([0, 2, 4]);
    });

    it("gives the Vault and each Primary inbox their own counters, so addresses never collide", async () => {
      const t = await loadFixture(setup);
      const make = (parts, key) =>
        stealth.generate({ metaAddress: t.metaOf(parts), walletAddressOf: t.walletAddressOf, ephemeralPrivateKey: key.privateKey });
      const vault = await make(t.keys.vault, t.keys.ephemeral(0));
      const inbox0 = await make(t.keys.inbox(0), t.keys.ephemeral(0, { inbox: 0 }));
      const inbox1 = await make(t.keys.inbox(1), t.keys.ephemeral(0, { inbox: 1 }));
      expect(new Set([vault.wallet, inbox0.wallet, inbox1.wallet]).size).to.equal(3);
      expect(t.keys.ephemeral(0).privateKey).to.not.equal(t.keys.ephemeral(0, { inbox: 0 }).privateKey);
      expect(t.keys.ephemeral(0, { inbox: 0 }).privateKey).to.not.equal(t.keys.ephemeral(0, { inbox: 1 }).privateKey);
    });
  });

  describe("moving the money, with no ETH in the one-time address", () => {
    it("pays the fee in USDC and sends on to a Primary's inbox; the first move creates the wallet", async () => {
      const t = await loadFixture(setup);
      await t.pay(t.metaOf(t.keys.vault), USDC(30));
      const [vault] = await t.find(t.keys.vault);
      expect(await ethers.provider.getBalance(vault.wallet)).to.equal(0n);

      const inboxMeta = t.metaOf(t.keys.inbox(0));
      const toInbox = await stealth.generate({ metaAddress: inboxMeta, walletAddressOf: t.walletAddressOf });
      const metadata = stealth.announcementMetadata({ viewTag: toInbox.viewTag, token: t.usdc.target, amount: USDC(20) });
      const { success } = await t.spendFrom(vault, t.keys.vault, [
        { to: t.usdc.target, data: t.usdc.interface.encodeFunctionData("transfer", [toInbox.wallet, USDC(20)]) },
        { to: t.sys.announcer.target, data: t.sys.announcer.interface.encodeFunctionData("announce", [stealth.SCHEME_ID, toInbox.wallet, toInbox.ephemeralPublicKey, metadata]) },
      ]);
      expect(success).to.equal(true);

      // it never held ETH, yet it moved money, and the fee came out of its USDC
      expect(await ethers.provider.getBalance(vault.wallet)).to.equal(0n);
      expect(await ethers.provider.getCode(vault.wallet)).to.not.equal("0x");
      const fee = USDC(30) - USDC(20) - (await t.usdc.balanceOf(vault.wallet));
      expect(fee).to.be.greaterThan(0n);
      expect(fee).to.be.lessThan(USDC(0.05)); // at 0.006 gwei and ETH = 3000 USDC, under 5 cents
      expect(await t.usdc.balanceOf(t.paymaster.target)).to.equal(fee);
      expect(await t.usdc.balanceOf(toInbox.wallet)).to.equal(USDC(20));
    });

    it("then the Primary finds it with its inbox keys and sweeps it into the Primary wallet", async () => {
      const t = await loadFixture(setup);
      await t.pay(t.metaOf(t.keys.vault), USDC(30));
      const [vault] = await t.find(t.keys.vault);
      const toInbox = await stealth.generate({ metaAddress: t.metaOf(t.keys.inbox(0)), walletAddressOf: t.walletAddressOf });
      const metadata = stealth.announcementMetadata({ viewTag: toInbox.viewTag, token: t.usdc.target, amount: USDC(20) });
      await t.spendFrom(vault, t.keys.vault, [
        { to: t.usdc.target, data: t.usdc.interface.encodeFunctionData("transfer", [toInbox.wallet, USDC(20)]) },
        { to: t.sys.announcer.target, data: t.sys.announcer.interface.encodeFunctionData("announce", [stealth.SCHEME_ID, toInbox.wallet, toInbox.ephemeralPublicKey, metadata]) },
      ]);

      const [inbox] = await t.find(t.keys.inbox(0));
      expect(inbox.wallet).to.equal(toInbox.wallet);
      const before = await t.usdc.balanceOf(t.primary.target);
      const { success } = await t.spendFrom(inbox, t.keys.inbox(0), [
        { to: t.usdc.target, data: t.usdc.interface.encodeFunctionData("transfer", [t.primary.target, USDC(19)]) },
      ]);
      expect(success).to.equal(true);
      expect(await t.usdc.balanceOf(t.primary.target)).to.equal(before + USDC(19));
      expect(await ethers.provider.getBalance(inbox.wallet)).to.equal(0n);
    });

    it("keeps working after someone else deploys the one-time wallet first", async () => {
      const t = await loadFixture(setup);
      await t.pay(t.metaOf(t.keys.vault), USDC(30));
      const [vault] = await t.find(t.keys.vault);
      // anyone may create it; the owner is fixed by its address, so nothing changes for the owner
      await t.sys.factory.connect(t.sys.stranger).createWallet(vault.owner.toLowerCase(), 0, [], "0x");
      const wallet = t.sys.Wallet.attach(vault.wallet);
      expect(await wallet.owner()).to.equal(vault.owner.toLowerCase());
      expect(await wallet.passkeys()).to.deep.equal([]);

      const { success } = await t.spendFrom(vault, t.keys.vault, [
        { to: t.usdc.target, data: t.usdc.interface.encodeFunctionData("transfer", [t.primary.target, USDC(10)]) },
      ], { deploy: false });
      expect(success).to.equal(true);
    });

    it("lets nobody else spend it, and the sender cannot take it back", async () => {
      const t = await loadFixture(setup);
      const one = await t.pay(t.metaOf(t.keys.vault), USDC(30));
      const [vault] = await t.find(t.keys.vault);
      const thief = signerFromPrivateKey(ethers.hexlify(ethers.randomBytes(32)));
      const initCode = ethers.concat([t.sys.factory.target, t.sys.factory.interface.encodeFunctionData("createWallet", [vault.owner.toLowerCase(), 0, [], "0x"])]);
      const call = executeData(t.sys.Wallet, [{ to: t.usdc.target, data: t.usdc.interface.encodeFunctionData("transfer", [thief.address, USDC(30)]) }]);
      await expect(sendOp(t.sys, one.wallet, thief, call, { initCode, paymasterAndData: t.paymasterAndData })).to.be.revertedWithCustomError(t.sys.entryPoint, "FailedOp").withArgs(0, AA24);
      // the payer's own owner key is not the one-time wallet's owner either
      await expect(sendOp(t.sys, one.wallet, t.primaryOwner, call, { initCode, paymasterAndData: t.paymasterAndData })).to.be.revertedWithCustomError(t.sys.entryPoint, "FailedOp").withArgs(0, AA24);
      expect(await t.usdc.balanceOf(one.wallet)).to.equal(USDC(30));
    });
  });
});
