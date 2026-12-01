const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const {
  BATCH_MODE,
  coder,
  deploy,
  createWallet,
  seedKey,
  passkey,
  pack,
  signWith,
  executeData,
  sendOp,
} = require("./helpers");

const AA24 = "AA24 signature error";

async function base() {
  const sys = await deploy();
  const owner = seedKey();
  const phone = passkey(sys.verifier.target);
  return { ...sys, owner, phone };
}

async function withWallet() {
  const sys = await base();
  const wallet = await createWallet(sys, sys.owner, { passkeys: [sys.phone] });
  return { ...sys, wallet };
}

const randomAddress = () => ethers.Wallet.createRandom().address;

const refused = async (sys, promise) =>
  expect(promise).to.be.revertedWithCustomError(sys.entryPoint, "FailedOp").withArgs(0, AA24);

describe("XaoWallet", () => {
  describe("creation", () => {
    it("has its address before it exists, and can receive money there", async () => {
      const sys = await loadFixture(base);
      const address = await sys.factory.walletAddress(sys.owner.bytes, 0);
      expect(await ethers.provider.getCode(address)).to.equal("0x");
      await sys.bundler.sendTransaction({ to: address, value: 5n });

      await sys.factory.createWallet(sys.owner.bytes, 0, [], "0x");
      const wallet = sys.Wallet.attach(address);
      expect(await ethers.provider.getCode(address)).to.not.equal("0x");
      expect(await ethers.provider.getBalance(address)).to.equal(5n);
      expect(await wallet.owner()).to.equal(sys.owner.bytes);
      expect(await wallet.passkeys()).to.deep.equal([]);
      expect(await wallet.factory()).to.equal(sys.factory.target);
    });

    it("gives each owner and index its own address, whatever the passkeys", async () => {
      const sys = await loadFixture(base);
      const first = await sys.factory.walletAddress(sys.owner.bytes, 0);
      expect(await sys.factory.walletAddress(sys.owner.bytes, 1)).to.not.equal(first);
      expect(await sys.factory.walletAddress(seedKey().bytes, 0)).to.not.equal(first);
      const wallet = await createWallet(sys, sys.owner, { passkeys: [sys.phone] });
      expect(wallet.target).to.equal(first);
    });

    it("installs passkeys only with the owner's approval of that exact list", async () => {
      const sys = await loadFixture(base);
      const address = await sys.factory.walletAddress(sys.owner.bytes, 0);
      const thief = passkey(sys.verifier.target);
      const approved = await sys.owner.sign(await sys.factory.approvalDigest(address, [sys.phone.bytes]));

      for (const [keys, approval] of [
        [[thief.bytes], "0x"],
        [[thief.bytes], approved],
        [[sys.phone.bytes, thief.bytes], approved],
        [[thief.bytes], await seedKey().sign(await sys.factory.approvalDigest(address, [thief.bytes]))],
      ]) {
        await expect(
          sys.factory.connect(sys.stranger).createWallet(sys.owner.bytes, 0, keys, approval)
        ).to.be.revertedWithCustomError(sys.factory, "PasskeysNotApproved");
      }

      // anyone may send the transaction once the owner has approved
      await sys.factory.connect(sys.stranger).createWallet(sys.owner.bytes, 0, [sys.phone.bytes], approved);
      expect(await sys.Wallet.attach(address).isPasskey(sys.phone.bytes)).to.equal(true);
    });

    it("does not let an approval be used for another of the owner's wallets", async () => {
      const sys = await loadFixture(base);
      const first = await sys.factory.walletAddress(sys.owner.bytes, 0);
      const approval = await sys.owner.sign(await sys.factory.approvalDigest(first, [sys.phone.bytes]));
      await expect(
        sys.factory.createWallet(sys.owner.bytes, 1, [sys.phone.bytes], approval)
      ).to.be.revertedWithCustomError(sys.factory, "PasskeysNotApproved");
    });

    it("returns the existing wallet unchanged when asked again", async () => {
      const sys = await loadFixture(withWallet);
      const again = await sys.factory.createWallet.staticCall(sys.owner.bytes, 0, [], "0x");
      expect(again).to.equal(sys.wallet.target);
      const other = passkey(sys.verifier.target);
      await sys.factory.createWallet(sys.owner.bytes, 0, [other.bytes], "0x");
      expect(await sys.wallet.isPasskey(other.bytes)).to.equal(false);
    });

    it("cannot be initialized twice, and only the factory installs first passkeys", async () => {
      const sys = await loadFixture(withWallet);
      await expect(sys.wallet.initialize(seedKey().bytes)).to.be.revertedWithCustomError(
        sys.wallet,
        "InvalidInitialization"
      );
      await expect(sys.wallet.addInitialPasskeys([passkey(sys.verifier.target).bytes])).to.be.revertedWithCustomError(
        sys.wallet,
        "NotFactory"
      );
      const implementation = sys.Wallet.attach(await sys.factory.implementation());
      await expect(implementation.initialize(seedKey().bytes)).to.be.revertedWithCustomError(
        implementation,
        "InvalidInitialization"
      );
    });

    it("refuses signers that could never sign", async () => {
      const sys = await loadFixture(base);
      for (const bad of ["0x", "0x1234", ethers.ZeroAddress, ethers.concat([randomAddress(), "0x11"])]) {
        await expect(sys.factory.createWallet(bad, 0, [], "0x")).to.be.reverted;
      }
    });

    it("deploys on the first operation, signed with a passkey", async () => {
      const sys = await loadFixture(base);
      const address = await sys.factory.walletAddress(sys.owner.bytes, 0);
      await sys.bundler.sendTransaction({ to: address, value: ethers.parseEther("1") });
      const approval = await sys.owner.sign(await sys.factory.approvalDigest(address, [sys.phone.bytes]));
      const initCode = ethers.concat([
        sys.factory.target,
        sys.factory.interface.encodeFunctionData("createWallet", [sys.owner.bytes, 0, [sys.phone.bytes], approval]),
      ]);
      const friend = randomAddress();

      const { success } = await sendOp(sys, address, sys.phone, executeData(sys.Wallet, [{ to: friend, value: 7n }]), {
        initCode,
      });
      expect(success).to.equal(true);
      expect(await ethers.provider.getBalance(friend)).to.equal(7n);
      expect(await sys.Wallet.attach(address).isPasskey(sys.phone.bytes)).to.equal(true);
    });
  });

  describe("daily use", () => {
    it("lets a passkey and the owner send, in batches", async () => {
      const sys = await loadFixture(withWallet);
      const [a, b] = [randomAddress(), randomAddress()];
      for (const signer of [sys.phone, sys.owner]) {
        const { success } = await sendOp(
          sys,
          sys.wallet,
          signer,
          executeData(sys.Wallet, [{ to: a, value: 1n }, { to: b, value: 2n }])
        );
        expect(success).to.equal(true);
      }
      expect(await ethers.provider.getBalance(a)).to.equal(2n);
      expect(await ethers.provider.getBalance(b)).to.equal(4n);
    });

    it("refuses a signer the wallet does not know", async () => {
      const sys = await loadFixture(withWallet);
      const data = executeData(sys.Wallet, [{ to: randomAddress(), value: 1n }]);
      await refused(sys, sendOp(sys, sys.wallet, seedKey(), data));
      await refused(sys, sendOp(sys, sys.wallet, passkey(sys.verifier.target), data));
    });

    it("refuses a known signer's name on someone else's signature", async () => {
      const sys = await loadFixture(withWallet);
      const data = executeData(sys.Wallet, [{ to: randomAddress(), value: 1n }]);
      const forger = passkey(sys.verifier.target);
      await refused(sys, sendOp(sys, sys.wallet, { bytes: sys.phone.bytes, sign: forger.sign }, data));
      await refused(sys, sendOp(sys, sys.wallet, { bytes: sys.owner.bytes, sign: seedKey().sign }, data));
    });

    it("refuses a passkey used without Face ID, fingerprint or passcode", async () => {
      const sys = await loadFixture(withWallet);
      const data = executeData(sys.Wallet, [{ to: randomAddress(), value: 1n }]);
      await refused(sys, sendOp(sys, sys.wallet, sys.phone, data, { options: { flags: 0x01 } }));
    });

    it("answers a malformed signature with 'invalid', not a revert", async () => {
      const sys = await loadFixture(withWallet);
      await impersonateAccount(await sys.wallet.entryPoint());
      await setBalance(await sys.wallet.entryPoint(), ethers.parseEther("1"));
      const entryPoint = await ethers.getSigner(await sys.wallet.entryPoint());
      const op = [sys.wallet.target, 0, "0x", "0x", ethers.ZeroHash, 0, ethers.ZeroHash, "0x", "0x"];
      for (const signature of ["0x", "0x00", "0xffff", pack(sys.owner.bytes, "0x"), pack(sys.phone.bytes, "0x12")]) {
        op[8] = signature;
        expect(await sys.wallet.connect(entryPoint).validateUserOp.staticCall(op, ethers.id("h"), 0)).to.equal(1n);
      }
    });

    it("only runs for the EntryPoint or the owner's own address", async () => {
      const sys = await loadFixture(withWallet);
      const friend = randomAddress();
      const execution = coder.encode(["tuple(address,uint256,bytes)[]"], [[[friend, 3n, "0x"]]]);
      await expect(sys.wallet.connect(sys.stranger).execute(BATCH_MODE, execution)).to.be.revertedWithCustomError(
        sys.wallet,
        "AccountUnauthorized"
      );
      await expect(sys.wallet.validateUserOp([sys.wallet.target, 0, "0x", "0x", ethers.ZeroHash, 0, ethers.ZeroHash, "0x", "0x"], ethers.ZeroHash, 0))
        .to.be.revertedWithCustomError(sys.wallet, "AccountUnauthorized");

      await sys.bundler.sendTransaction({ to: sys.owner.address, value: ethers.parseEther("1") });
      await sys.wallet.connect(sys.owner.wallet).execute(BATCH_MODE, execution);
      expect(await ethers.provider.getBalance(friend)).to.equal(3n);
    });

    it("receives tickets and membership tokens", async () => {
      const sys = await loadFixture(withWallet);
      const ticket = await (await ethers.getContractFactory("MockTicket")).deploy();
      const membership = await (await ethers.getContractFactory("MockMembership")).deploy();
      await ticket.safeMint(sys.wallet.target, 1);
      await membership.mint(sys.wallet.target, 7, 1);
      await membership.mintBatch(sys.wallet.target, [8, 9], [1, 1]);
      expect(await ticket.ownerOf(1)).to.equal(sys.wallet.target);
      expect(await membership.balanceOf(sys.wallet.target, 9)).to.equal(1n);
      // and a passkey can send one on
      const data = ticket.interface.encodeFunctionData("transferFrom", [sys.wallet.target, sys.stranger.address, 1]);
      await sendOp(sys, sys.wallet, sys.phone, executeData(sys.Wallet, [{ to: ticket.target, data }]));
      expect(await ticket.ownerOf(1)).to.equal(sys.stranger.address);
    });
  });

  describe("a passkey cannot change who controls the wallet", () => {
    const attempts = (sys) => {
      const other = passkey(sys.verifier.target);
      return [
        ["setOwner", [other.bytes]],
        ["addPasskey", [other.bytes]],
        ["removePasskey", [sys.phone.bytes]],
        ["upgradeToAndCall", [sys.factory.target, "0x"]],
      ].map(([name, args]) => sys.Wallet.interface.encodeFunctionData(name, args));
    };

    async function unchanged(sys) {
      expect(await sys.wallet.owner()).to.equal(sys.owner.bytes);
      expect(await sys.wallet.passkeys()).to.deep.equal([sys.phone.bytes]);
    }

    it("not by signing the call directly", async () => {
      const sys = await loadFixture(withWallet);
      for (const callData of attempts(sys)) {
        await refused(sys, sendOp(sys, sys.wallet, sys.phone, callData));
      }
      await refused(sys, sendOp(sys, sys.wallet, sys.phone, "0x"));
      await unchanged(sys);
    });

    it("not by having the wallet call itself", async () => {
      const sys = await loadFixture(withWallet);
      for (const data of attempts(sys)) {
        const { success } = await sendOp(
          sys,
          sys.wallet,
          sys.phone,
          executeData(sys.Wallet, [{ to: sys.wallet.target, data }])
        );
        expect(success).to.equal(false);
      }
      await unchanged(sys);
    });

    it("not by nesting execute inside execute", async () => {
      const sys = await loadFixture(withWallet);
      const inner = executeData(sys.Wallet, [{ to: sys.wallet.target, data: attempts(sys)[1] }]);
      const { success } = await sendOp(
        sys,
        sys.wallet,
        sys.phone,
        executeData(sys.Wallet, [{ to: sys.wallet.target, data: inner }])
      );
      expect(success).to.equal(false);
      await unchanged(sys);
    });

    it("not through the EntryPoint's delegateAndRevert", async () => {
      const sys = await loadFixture(withWallet);
      // delegateAndRevert runs foreign code as the EntryPoint, but always reverts.
      const data = sys.entryPoint.interface.encodeFunctionData("delegateAndRevert", [sys.wallet.target, attempts(sys)[1]]);
      const { success } = await sendOp(
        sys,
        sys.wallet,
        sys.phone,
        executeData(sys.Wallet, [{ to: sys.entryPoint.target, data }])
      );
      expect(success).to.equal(false);
      await unchanged(sys);
    });

    it("and neither can a stranger", async () => {
      const sys = await loadFixture(withWallet);
      for (const data of attempts(sys)) {
        await expect(
          sys.stranger.sendTransaction({ to: sys.wallet.target, data })
        ).to.be.revertedWithCustomError(sys.wallet, "NotOwner");
      }
    });
  });

  describe("what the owner (seed key) can do", () => {
    const call = (sys, name, args) => sys.Wallet.interface.encodeFunctionData(name, args);

    it("adds a new phone and removes a lost one", async () => {
      const sys = await loadFixture(withWallet);
      const newPhone = passkey(sys.verifier.target);
      expect((await sendOp(sys, sys.wallet, sys.owner, call(sys, "addPasskey", [newPhone.bytes]))).success).to.equal(true);
      expect((await sendOp(sys, sys.wallet, sys.owner, call(sys, "removePasskey", [sys.phone.bytes]))).success).to.equal(true);
      expect(await sys.wallet.passkeys()).to.deep.equal([newPhone.bytes]);

      const data = executeData(sys.Wallet, [{ to: randomAddress(), value: 1n }]);
      await refused(sys, sendOp(sys, sys.wallet, sys.phone, data));
      expect((await sendOp(sys, sys.wallet, newPhone, data)).success).to.equal(true);
    });

    it("can also act from its own address, paying its own gas", async () => {
      const sys = await loadFixture(withWallet);
      await sys.bundler.sendTransaction({ to: sys.owner.address, value: ethers.parseEther("1") });
      const newPhone = passkey(sys.verifier.target);
      await sys.wallet.connect(sys.owner.wallet).addPasskey(newPhone.bytes);
      await sys.wallet.connect(sys.owner.wallet).removePasskey(newPhone.bytes);
      expect(await sys.wallet.passkeys()).to.deep.equal([sys.phone.bytes]);
    });

    it("moves the wallet's own USDC, tickets and ETH from the owner's address, with no bundler", async () => {
      const sys = await loadFixture(withWallet);
      const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
      const ticket = await (await ethers.getContractFactory("MockTicket")).deploy();
      const membership = await (await ethers.getContractFactory("MockMembership")).deploy();
      await usdc.mint(sys.wallet.target, 50_000_000n);
      await ticket.safeMint(sys.wallet.target, 1);
      await membership.mint(sys.wallet.target, 7, 3);

      // the owner's address pays the gas; it holds ETH, the wallet's money stays in the wallet
      await sys.bundler.sendTransaction({ to: sys.owner.address, value: ethers.parseEther("1") });
      const to = randomAddress();
      const calls = [
        { to: usdc.target, data: usdc.interface.encodeFunctionData("transfer", [to, 20_000_000n]) },
        { to: ticket.target, data: ticket.interface.encodeFunctionData("transferFrom", [sys.wallet.target, to, 1]) },
        { to: membership.target, data: membership.interface.encodeFunctionData("safeTransferFrom", [sys.wallet.target, to, 7, 3, "0x"]) },
        { to: to, value: ethers.parseEther("0.25") },
      ];
      const execution = coder.encode(["tuple(address,uint256,bytes)[]"], [calls.map((c) => [c.to, c.value ?? 0n, c.data ?? "0x"])]);
      await sys.wallet.connect(sys.owner.wallet).execute(BATCH_MODE, execution);

      expect(await usdc.balanceOf(to)).to.equal(20_000_000n);
      expect(await usdc.balanceOf(sys.wallet.target)).to.equal(30_000_000n);
      expect(await ticket.ownerOf(1)).to.equal(to);
      expect(await membership.balanceOf(to, 7)).to.equal(3n);
      expect(await ethers.provider.getBalance(to)).to.equal(ethers.parseEther("0.25"));
      // and a passkey, which can only sign inside a bundler request, has no such path
      await expect(sys.stranger.sendTransaction({ to: sys.wallet.target, data: sys.Wallet.interface.encodeFunctionData("execute", [BATCH_MODE, execution]) }))
        .to.be.revertedWithCustomError(sys.wallet, "AccountUnauthorized");
    });

    it("hands the wallet to a new owner key; the old one loses all power", async () => {
      const sys = await loadFixture(withWallet);
      const next = seedKey();
      await sendOp(sys, sys.wallet, sys.owner, call(sys, "setOwner", [next.bytes]));
      expect(await sys.wallet.owner()).to.equal(next.bytes);

      const data = executeData(sys.Wallet, [{ to: randomAddress(), value: 1n }]);
      await refused(sys, sendOp(sys, sys.wallet, sys.owner, data));
      expect((await sendOp(sys, sys.wallet, next, data)).success).to.equal(true);
      await sys.bundler.sendTransaction({ to: sys.owner.address, value: ethers.parseEther("1") });
      await expect(sys.wallet.connect(sys.owner.wallet).addPasskey(sys.owner.bytes)).to.be.revertedWithCustomError(
        sys.wallet,
        "NotOwner"
      );
    });

    it("keeps passkeys sensible: no duplicates, no unknown removals, no owner twice, at most ten", async () => {
      const sys = await loadFixture(withWallet);
      await sys.bundler.sendTransaction({ to: sys.owner.address, value: ethers.parseEther("1") });
      const wallet = sys.wallet.connect(sys.owner.wallet);
      await expect(wallet.addPasskey(sys.phone.bytes)).to.be.revertedWithCustomError(wallet, "PasskeyExists");
      await expect(wallet.addPasskey(sys.owner.bytes)).to.be.revertedWithCustomError(wallet, "PasskeyExists");
      await expect(wallet.setOwner(sys.phone.bytes)).to.be.revertedWithCustomError(wallet, "PasskeyExists");
      await expect(wallet.removePasskey(randomAddress())).to.be.revertedWithCustomError(wallet, "UnknownPasskey");
      for (const bad of ["0x12", ethers.ZeroAddress, sys.wallet.target, ethers.concat([randomAddress(), "0x11"])]) {
        await expect(wallet.addPasskey(bad)).to.be.revertedWithCustomError(wallet, "InvalidSigner");
        await expect(wallet.setOwner(bad)).to.be.revertedWithCustomError(wallet, "InvalidSigner");
      }
      expect(await sys.wallet.MAX_PASSKEYS()).to.equal(10n);
      for (let i = 1; i < 10; i++) await wallet.addPasskey(passkey(sys.verifier.target).bytes);
      await expect(wallet.addPasskey(passkey(sys.verifier.target).bytes)).to.be.revertedWithCustomError(
        wallet,
        "TooManyPasskeys"
      );
    });

    it("upgrades the wallet, keeping its address, money and signers", async () => {
      const sys = await loadFixture(withWallet);
      const next = await (await ethers.getContractFactory("MockWalletV2")).deploy();
      const before = await ethers.provider.getStorage(sys.wallet.target, "0xfeb18fb0b3f850a5e5a6a680ae51b7e3f9f2c0c215c03ec0ed03648aa0dc2400");
      const { success } = await sendOp(sys, sys.wallet, sys.owner, call(sys, "upgradeToAndCall", [next.target, "0x"]));
      expect(success).to.equal(true);
      const upgraded = await ethers.getContractAt("MockWalletV2", sys.wallet.target);
      expect(await upgraded.version()).to.equal(2n);
      expect(await ethers.provider.getBalance(sys.wallet.target)).to.be.greaterThan(0n);
      expect(await ethers.provider.getStorage(sys.wallet.target, "0xfeb18fb0b3f850a5e5a6a680ae51b7e3f9f2c0c215c03ec0ed03648aa0dc2400")).to.equal(before);
      expect(before).to.not.equal(ethers.ZeroHash);
    });

    it("keeps its signers where the documented storage namespace says", async () => {
      const v = BigInt(ethers.id("xao.storage.XaoWallet")) - 1n;
      const slot = BigInt(ethers.keccak256(ethers.toBeHex(v, 32))) & ~0xffn;
      expect(ethers.toBeHex(slot, 32)).to.equal("0xfeb18fb0b3f850a5e5a6a680ae51b7e3f9f2c0c215c03ec0ed03648aa0dc2400");
    });
  });

  describe("signing messages (ERC-1271 with ERC-7739)", () => {
    const MAGIC = "0x1626ba7e";
    const INVALID = "0xffffffff";

    /**
     * The ERC-7739 "personal sign" form: what a wallet app signs when a site asks
     * for a message signature. The signature names this one wallet, and the site
     * checks it against `ethers.hashMessage(message)`.
     */
    async function signMessage(sys, wallet, signer, message) {
      const { chainId } = await ethers.provider.getNetwork();
      const bytes = ethers.toUtf8Bytes(message);
      const prefixed = ethers.concat([
        ethers.toUtf8Bytes(`Ethereum Signed Message:
${bytes.length}`),
        bytes,
      ]);
      const digest = ethers.TypedDataEncoder.hash(
        { name: "XaoWallet", version: "1", chainId, verifyingContract: wallet.target },
        { PersonalSign: [{ name: "prefixed", type: "bytes" }] },
        { prefixed }
      );
      return signWith(signer, digest);
    }

    it("accepts the owner and passkeys, for this wallet only", async () => {
      const sys = await loadFixture(withWallet);
      const second = await createWallet(sys, sys.owner, { passkeys: [sys.phone], index: 1 });
      const message = "login to some app";
      const hash = ethers.hashMessage(message);
      for (const signer of [sys.owner, sys.phone]) {
        const signature = await signMessage(sys, sys.wallet, signer, message);
        expect(await sys.wallet.isValidSignature(hash, signature)).to.equal(MAGIC);
        // the same signature means nothing to the owner's other wallet
        expect(await second.isValidSignature(hash, signature)).to.equal(INVALID);
        // nor for another message
        expect(await sys.wallet.isValidSignature(ethers.hashMessage("other"), signature)).to.equal(INVALID);
      }
    });

    it("refuses strangers, raw signatures and removed passkeys", async () => {
      const sys = await loadFixture(withWallet);
      const message = "pay me";
      const hash = ethers.hashMessage(message);
      expect(await sys.wallet.isValidSignature(hash, await signMessage(sys, sys.wallet, seedKey(), message))).to.equal(INVALID);
      expect(await sys.wallet.isValidSignature(hash, await signWith(sys.owner, hash))).to.equal(INVALID);
      const signature = await signMessage(sys, sys.wallet, sys.phone, message);
      expect(await sys.wallet.isValidSignature(hash, signature)).to.equal(MAGIC);
      await sendOp(sys, sys.wallet, sys.owner, sys.Wallet.interface.encodeFunctionData("removePasskey", [sys.phone.bytes]));
      expect(await sys.wallet.isValidSignature(hash, signature)).to.equal(INVALID);
    });
  });
});
