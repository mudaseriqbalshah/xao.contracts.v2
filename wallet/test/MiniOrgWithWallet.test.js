// A person's real XAO wallet (ERC-4337, signed with a passkey) acting for a Mini-Org.
//
// The Mini-Org contracts live in the main contracts project (different compiler), so
// this test loads their compiled output. Run `npx hardhat compile` in the parent
// folder first.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { deploy, createWallet, seedKey, passkey, executeData, sendOp } = require("./helpers");

const MAIN = path.join(__dirname, "..", "..", "artifacts", "contracts");

function mainFactory(file, name, signer) {
  const full = path.join(MAIN, file, `${name}.json`);
  if (!fs.existsSync(full)) throw new Error(`Compile the main project first (npx hardhat compile in the parent folder): ${full}`);
  const artifact = JSON.parse(fs.readFileSync(full, "utf8"));
  return new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
}

const ROLE = {
  OPERATOR: ethers.id("ROLE_OPERATOR"),
  TREASURER: ethers.id("ROLE_TREASURER"),
  OWNER: ethers.id("ROLE_OWNER"),
};
const GRANT = {
  OPERATOR: ethers.id("OPERATOR_GRANT"),
  TREASURER: ethers.id("TREASURER_GRANT"),
  OWNER: ethers.id("OWNER_GRANT"),
};
const as = (user, role) => ({ user, role, expiresAt: 0 });

async function setup() {
  const sys = await deploy();
  const [deployer, , boss, partner] = await ethers.getSigners();

  // Two people, each with a real wallet and a passkey on a phone.
  const operatorKey = seedKey();
  const operatorPhone = passkey(sys.verifier.target);
  const treasurerKey = seedKey();
  const treasurerPhone = passkey(sys.verifier.target);
  const operatorWallet = await createWallet(sys, operatorKey, { passkeys: [operatorPhone] });
  const treasurerWallet = await createWallet(sys, treasurerKey, { passkeys: [treasurerPhone] });

  const registry = await mainFactory("graph/GraphRegistry.sol", "GraphRegistry", deployer).deploy();
  const orgImpl = await mainFactory("miniorg/MiniOrgWallet.sol", "MiniOrgWallet", deployer).deploy();
  const grantImpl = await mainFactory("miniorg/MiniOrgGrant.sol", "MiniOrgGrant", deployer).deploy();
  const orgFactory = await mainFactory("miniorg/MiniOrgFactory.sol", "MiniOrgFactory", deployer).deploy(orgImpl.target, grantImpl.target, registry.target);

  // The org starts with the boss as bootstrap admin, who attaches the first grants.
  const receipt = await (await orgFactory.connect(boss).createMiniOrg(
    ethers.id("band"), ethers.ZeroAddress, [boss.address], ethers.ZeroHash, ""
  )).wait();
  const orgAddress = receipt.logs
    .map((l) => { try { return orgFactory.interface.parseLog(l); } catch { return null; } })
    .find((l) => l && l.name === "MiniOrgCreated").args.org;
  const org = new ethers.Contract(orgAddress, orgImpl.interface, deployer);

  const attach = async (type, assignments) => {
    const r = await (await orgFactory.connect(boss).createGrant(org.target, type, 0, 0, ethers.ZeroHash, "", assignments)).wait();
    const grant = r.logs
      .map((l) => { try { return orgFactory.interface.parseLog(l); } catch { return null; } })
      .find((l) => l && l.name === "GrantCreated").args.grant;
    await org.connect(boss).addGrant(grant);
    return grant;
  };
  // The grants name the people's wallet addresses, not any key.
  const operatorGrant = await attach(GRANT.OPERATOR, [as(operatorWallet.target, ROLE.OPERATOR)]);
  const treasurerGrant = await attach(GRANT.TREASURER, [as(treasurerWallet.target, ROLE.TREASURER)]);
  await attach(GRANT.OWNER, [as(boss.address, ROLE.OWNER)]);          // ends bootstrap

  // A standing agreement the org is a party of; the partner proposes it and the org signs.
  const impl = await mainFactory("agreements/StandingAgreement.sol", "StandingAgreement", deployer).deploy();
  const agrFactory = await mainFactory("agreements/StandingAgreementFactory.sol", "StandingAgreementFactory", deployer).deploy(impl.target);
  const agrReceipt = await (await agrFactory.connect(partner).createAgreement({
    partyA: org.target, partyB: partner.address, kind: 0, effectiveFrom: 0, effectiveTo: 0,
    termsHash: ethers.id("terms"), termsCID: "", supersedes: ethers.ZeroAddress,
    streams: [], flatPayments: [], flags: [],
  })).wait();
  const agreement = new ethers.Contract(
    agrReceipt.logs
      .map((l) => { try { return agrFactory.interface.parseLog(l); } catch { return null; } })
      .find((l) => l && l.name === "AgreementCreated").args.agreement,
    impl.interface,
    deployer
  );

  const usdc = await mainFactory("MockERC20.sol", "MockERC20", deployer).deploy("USD Coin", "USDC", 6);
  const nft = await mainFactory("mocks/MockNFT.sol", "MockNFT721", deployer).deploy();

  return {
    ...sys, boss, partner, org, agreement, usdc, nft, orgFactory,
    operatorWallet, operatorPhone, operatorKey, operatorGrant,
    treasurerWallet, treasurerPhone, treasurerKey, treasurerGrant,
  };
}

// What a wallet sends to the org: one call inside the wallet's own `execute`.
const viaOrg = (sys, wallet, org, fn, args) =>
  executeData(sys.Wallet, [{ to: org.target, data: org.interface.encodeFunctionData(fn, args) }]);

describe("a person's XAO wallet acting for a Mini-Org", () => {
  it("signs for the org with a passkey, because the grant names the person's wallet", async () => {
    const sys = await loadFixture(setup);
    const sign = sys.agreement.interface.encodeFunctionData("sign");
    expect(await sys.org.isOperator(sys.operatorWallet.target)).to.equal(true);
    expect(await sys.agreement.hasSigned(sys.org.target)).to.equal(false);

    const { success } = await sendOp(
      sys, sys.operatorWallet, sys.operatorPhone,
      viaOrg(sys, sys.operatorWallet, sys.org, "executeAsParty", [sys.agreement.target, sign])
    );
    expect(success).to.equal(true);
    expect(await sys.agreement.hasSigned(sys.org.target)).to.equal(true);
  });

  it("signs the same way with the wallet's owner key", async () => {
    const sys = await loadFixture(setup);
    const sign = sys.agreement.interface.encodeFunctionData("sign");
    const { success } = await sendOp(
      sys, sys.operatorWallet, sys.operatorKey,
      viaOrg(sys, sys.operatorWallet, sys.org, "executeAsParty", [sys.agreement.target, sign])
    );
    expect(success).to.equal(true);
    expect(await sys.agreement.hasSigned(sys.org.target)).to.equal(true);
  });

  it("does not let an operator's wallet move the org's tokens or NFTs, even with its passkey", async () => {
    const sys = await loadFixture(setup);
    await sys.usdc.mint(sys.org.target, 1_000_000n);
    await sys.nft.mint(sys.org.target, 1);

    for (const call of [
      ["transferERC20", [sys.usdc.target, sys.partner.address, 1n]],
      ["transferERC721", [sys.nft.target, sys.partner.address, 1n]],
    ]) {
      const { success } = await sendOp(
        sys, sys.operatorWallet, sys.operatorPhone, viaOrg(sys, sys.operatorWallet, sys.org, call[0], call[1])
      );
      expect(success).to.equal(false);
    }
    expect(await sys.usdc.balanceOf(sys.org.target)).to.equal(1_000_000n);
    expect(await sys.nft.ownerOf(1)).to.equal(sys.org.target);
  });

  it("lets a treasurer's wallet pay tokens and send an NFT out of the org with its passkey", async () => {
    const sys = await loadFixture(setup);
    await sys.usdc.mint(sys.org.target, 1_000_000n);
    await sys.nft.safeMint(sys.org.target, 1);          // the org can receive it, with a safe transfer

    const pay = await sendOp(
      sys, sys.treasurerWallet, sys.treasurerPhone,
      viaOrg(sys, sys.treasurerWallet, sys.org, "transferERC20", [sys.usdc.target, sys.partner.address, 400_000n])
    );
    const send = await sendOp(
      sys, sys.treasurerWallet, sys.treasurerPhone,
      viaOrg(sys, sys.treasurerWallet, sys.org, "transferERC721", [sys.nft.target, sys.partner.address, 1n])
    );
    expect(pay.success).to.equal(true);
    expect(send.success).to.equal(true);
    expect(await sys.usdc.balanceOf(sys.partner.address)).to.equal(400_000n);
    expect(await sys.nft.ownerOf(1)).to.equal(sys.partner.address);
  });

  it("stops the moment the org ends the person's grant, whatever key signs", async () => {
    const sys = await loadFixture(setup);
    const sign = sys.agreement.interface.encodeFunctionData("sign");
    await sys.org.connect(sys.boss).disableGrant(sys.operatorGrant);

    for (const signer of [sys.operatorPhone, sys.operatorKey]) {
      const { success } = await sendOp(
        sys, sys.operatorWallet, signer,
        viaOrg(sys, sys.operatorWallet, sys.org, "executeAsParty", [sys.agreement.target, sign])
      );
      expect(success).to.equal(false);
    }
    expect(await sys.agreement.hasSigned(sys.org.target)).to.equal(false);
  });

  it("keeps the person's role when the wallet's owner key is replaced, because the role belongs to the wallet", async () => {
    const sys = await loadFixture(setup);
    const newKey = seedKey();
    // Management functions go straight in the operation, signed by the owner key (not through `execute`).
    const change = sys.Wallet.interface.encodeFunctionData("setOwner", [newKey.bytes]);
    expect((await sendOp(sys, sys.operatorWallet, sys.operatorKey, change)).success).to.equal(true);
    expect(await sys.org.isOperator(sys.operatorWallet.target)).to.equal(true);

    const sign = sys.agreement.interface.encodeFunctionData("sign");
    const { success } = await sendOp(
      sys, sys.operatorWallet, newKey,
      viaOrg(sys, sys.operatorWallet, sys.org, "executeAsParty", [sys.agreement.target, sign])
    );
    expect(success).to.equal(true);
    expect(await sys.agreement.hasSigned(sys.org.target)).to.equal(true);
  });
});
