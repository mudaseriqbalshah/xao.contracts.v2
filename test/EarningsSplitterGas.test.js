// How much gas `distribute` uses as a plan grows. Not a correctness test: it measures the
// cost per payment and fails only if one payment starts costing much more than it does now.
"use strict";

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { USDC, ONE_DAY, deploySystem, showConfig, createShow } = require("./helpers/show");

const Stream = { Guarantee: 0, TicketRevenue: 1 };

describe("EarningsSplitter gas", function () {
  this.timeout(600_000);

  async function scenario(agreementCount, streamCount, recipientsPerSplit) {
    const [, promoter, artist, member, , , stranger] = await ethers.getSigners();
    const sys = await deploySystem();
    const usdc = sys.usdc;
    const impl = await (await ethers.getContractFactory("StandingAgreement")).deploy();
    const agrFactory = await (await ethers.getContractFactory("StandingAgreementFactory")).deploy(impl.target);
    const splitter = await (await ethers.getContractFactory("EarningsSplitter")).deploy(sys.factory.target, sys.registry.target);

    const t0 = await time.latest();
    const b = await createShow(sys.factory, promoter, showConfig(promoter, artist, t0, {
      anchors: { termsHash: ethers.id("gas") }, funding: [],
    }));
    await b.show.connect(promoter).signTerms();
    await b.show.connect(artist).signTerms();

    // Every recipient is a new address, so each payment writes a fresh balance (the costly case).
    for (let a = 0; a < agreementCount; a++) {
      const streams = [];
      for (let s = 0; s < streamCount; s++) {
        const splits = [];
        for (let r = 0; r < recipientsPerSplit; r++) splits.push({ recipient: ethers.Wallet.createRandom().address, bps: 1 });
        splits.push({ recipient: artist.address, bps: 10_000 - recipientsPerSplit });
        streams.push({ stream: s, splits });
      }
      const receipt = await (await agrFactory.connect(artist).createAgreement({
        partyA: artist.address, partyB: member.address, kind: 1, effectiveFrom: 0, effectiveTo: 0,
        termsHash: ethers.id("g" + a), termsCID: "", supersedes: ethers.ZeroAddress,
        streams, flatPayments: [], flags: [],
      })).wait();
      const addr = receipt.logs.map((l) => { try { return agrFactory.interface.parseLog(l); } catch { return null; } })
        .find((l) => l && l.name === "AgreementCreated").args.agreement;
      const ag = await ethers.getContractAt("StandingAgreement", addr);
      await ag.connect(artist).sign();
      await ag.connect(member).sign();
      await splitter.connect(artist).addAgreement(artist.address, addr);
    }
    await usdc.connect(artist).approve(splitter.target, ethers.MaxUint256);

    await usdc.mint(promoter.address, USDC(1_000));
    await usdc.connect(promoter).approve(b.escrow.target, USDC(1_000));
    await b.escrow.connect(promoter).deposit(USDC(1_000));
    await time.increaseTo(t0 + 30 * ONE_DAY + 7_200);
    await b.escrow.connect(stranger).executeFinalSweep();

    const tx = await splitter.connect(stranger).distribute(artist.address, b.escrow.target, { gasLimit: 16_700_000 });
    const rc = await tx.wait();
    const payments = agreementCount * streamCount * recipientsPerSplit;
    return { gas: rc.gasUsed, payments };
  }

  it("measures the cost of one payment, and a plan at its limit", async function () {
    // The earnings are in two streams (Guarantee, TicketRevenue), so a plan with 2 streams pays in both.
    const small = await scenario(1, 2, 5);        //  10 payments
    const mid = await scenario(2, 2, 18);         //  72 payments
    const big = await scenario(4, 2, 18);         // 144 payments, about the plan limit (150)
    const perPayment = (big.gas - mid.gas) / BigInt(big.payments - mid.payments);
    const base = mid.gas - perPayment * BigInt(mid.payments);
    console.log("      1 agreement,  10 payments:", small.gas.toString(), "gas");
    console.log("      2 agreements, 72 payments:", mid.gas.toString(), "gas");
    console.log("      4 agreements, 144 payments:", big.gas.toString(), "gas");
    console.log("      about", perPayment.toString(), "gas per payment, plus", base.toString(), "fixed");
    const cap = 16_777_216n;      // the per-transaction gas cap (EIP-7825)
    const mostPayments = 200n;    // the plan limit (150) plus the fill-in limit (50)
    const worst = base + perPayment * mostPayments;
    console.log("      the most payments one call can make (200):", worst.toString(), "gas, about", (worst * 100n / cap).toString() + "% of the cap");
    console.log("      room before the cap, in payments:", ((cap - base) / perPayment).toString());
    expect(worst).to.be.lt(cap / 2n);             // leaves room for a token that costs more than a plain one
    expect(big.gas).to.be.lt(cap);
  });
});
