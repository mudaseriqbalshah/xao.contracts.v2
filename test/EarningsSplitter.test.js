// test/EarningsSplitter.test.js
"use strict";

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time }   = require("@nomicfoundation/hardhat-network-helpers");
const {
  USDC, ONE_DAY, deploySystem, showConfig, createShow,
} = require("./helpers/show");

const Stream = { Guarantee: 0, TicketRevenue: 1, MerchRevenue: 2, BarRevenue: 3, SponsorshipRevenue: 4, Other: 5 };
const Kind   = { Membership: 1, Representation: 2 };
const APPLIES_TO = 3;
const ZERO_HASH  = ethers.ZeroHash;

const ROLE_OWNER     = ethers.id("ROLE_OWNER");
const ROLE_ADMIN     = ethers.id("ROLE_ADMIN");
const ROLE_TREASURER = ethers.id("ROLE_TREASURER");
const ROLE_OPERATOR  = ethers.id("ROLE_OPERATOR");

describe("EarningsSplitter", function () {
  let sys, usdc, registry, agrFactory, splitter;
  let promoter, artist, member, agent, fillIn, stranger, treasury, outsider;
  let t0, showStart, showEnd;

  // ─── helpers ────────────────────────────────────────────────────────────────

  function agreementInit(partyA, partyB, streams, extra = {}) {
    return {
      partyA, partyB,
      kind: Kind.Membership,
      effectiveFrom: 0,
      effectiveTo: 0,
      termsHash: ethers.id("terms" + Math.random()),
      termsCID: "ipfs://terms",
      supersedes: ethers.ZeroAddress,
      streams,
      flatPayments: [],
      flags: [],
      ...extra,
    };
  }

  // A standing agreement between `a` (the payee) and `b`, signed by both.
  async function makeAgreement(a, b, streams, extra) {
    const receipt = await (await agrFactory.connect(a).createAgreement(agreementInit(a.address, b.address, streams, extra))).wait();
    const log = receipt.logs
      .map((l) => { try { return agrFactory.interface.parseLog(l); } catch { return null; } })
      .find((l) => l && l.name === "AgreementCreated");
    const ag = await ethers.getContractAt("StandingAgreement", log.args.agreement);
    await ag.connect(a).sign();
    await ag.connect(b).sign();
    return ag;
  }

  // 20% of the guarantee and 10% of ticket money go to `b`; the payee keeps the rest.
  function memberStreams(b, payee, gBps = 2_000, tBps = 1_000) {
    return [
      { stream: Stream.Guarantee,     splits: [{ recipient: b.address, bps: gBps }, { recipient: payee.address, bps: 10_000 - gBps }] },
      { stream: Stream.TicketRevenue, splits: [{ recipient: b.address, bps: tBps }, { recipient: payee.address, bps: 10_000 - tBps }] },
    ];
  }

  async function signBoth(b) {
    await b.show.connect(promoter).signTerms();
    await b.show.connect(artist).signTerms();
  }

  async function newShow(name, system = sys) {
    const b = await createShow(system.factory, promoter, showConfig(promoter, artist, t0, {
      anchors: { termsHash: ethers.id(name) },
      funding: [],
    }));
    await signBoth(b);
    return b;
  }

  // Pays the show out. The artist earns $500 (Guarantee) + $300 (TicketRevenue) of a $1,000 deposit.
  async function payOut(b, token = usdc, amount = USDC(1_000)) {
    await token.mint(promoter.address, amount);
    await token.connect(promoter).approve(b.escrow.target, amount);
    await b.escrow.connect(promoter).deposit(amount);
    await time.increaseTo(showEnd);
    await b.escrow.connect(stranger).executeFinalSweep();
  }

  async function approveSplitter(token = usdc, who = artist) {
    await token.connect(who).approve(splitter.target, ethers.MaxUint256);
  }

  async function edge(from, to, confirmers) {
    const id = ethers.solidityPackedKeccak256(["address", "address", "uint8", "bytes32"], [from, to, APPLIES_TO, ZERO_HASH]);
    await registry.connect(confirmers[0]).registerEdge(from, to, APPLIES_TO, ZERO_HASH, "");
    for (const c of confirmers.slice(1)) await registry.connect(c).confirmEdge(id);
    return id;
  }

  beforeEach(async function () {
    [, promoter, artist, member, agent, fillIn, stranger, treasury, outsider] = await ethers.getSigners();
    sys = await deploySystem();
    usdc = sys.usdc;
    registry = sys.registry;

    const impl = await (await ethers.getContractFactory("StandingAgreement")).deploy();
    agrFactory = await (await ethers.getContractFactory("StandingAgreementFactory")).deploy(impl.target);
    splitter = await (await ethers.getContractFactory("EarningsSplitter")).deploy(sys.factory.target, registry.target);

    t0 = await time.latest();
    showStart = t0 + 30 * ONE_DAY;
    showEnd = showStart + 7_200;
  });

  // ─── sharing ────────────────────────────────────────────────────────────────

  describe("sharing", function () {
    it("sends each member's share of each stream and the payee keeps the rest", async function () {
      const b = await newShow("basic");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await payOut(b);
      expect(await usdc.balanceOf(artist.address)).to.equal(USDC(800));

      await expect(splitter.connect(stranger).distribute(artist.address, b.escrow.target))
        .to.emit(splitter, "Shared").withArgs(artist.address, b.escrow.target, Stream.Guarantee, member.address, USDC(100))
        .and.to.emit(splitter, "Shared").withArgs(artist.address, b.escrow.target, Stream.TicketRevenue, member.address, USDC(30));

      expect(await usdc.balanceOf(member.address)).to.equal(USDC(130));
      expect(await usdc.balanceOf(artist.address)).to.equal(USDC(670));
      expect(await usdc.balanceOf(splitter.target)).to.equal(0);
    });

    it("does nothing a second time, and shares only what is new after that", async function () {
      const b = await newShow("twice");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await payOut(b);
      await splitter.distribute(artist.address, b.escrow.target);
      const after = await usdc.balanceOf(member.address);

      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(after);

      // Late money (resale royalties) is a new stream with no split: nothing leaves the payee.
      await usdc.mint(b.escrow.target, USDC(10));
      await b.escrow.connect(stranger).distributeLateFunds();
      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(after);
      expect(await splitter.distributed(artist.address, b.escrow.target, Stream.Other)).to.equal(USDC(6));
    });

    it("shares only the new part when more arrives in the same stream later", async function () {
      const b = await newShow("same-stream-twice");
      const ag = await makeAgreement(artist, member, [
        { stream: Stream.Other, splits: [{ recipient: member.address, bps: 1_000 }, { recipient: artist.address, bps: 9_000 }] },
      ]);
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await payOut(b);                                                    // the sweep: nothing in Other yet

      for (const round of [1, 2, 3]) {
        await usdc.mint(b.escrow.target, USDC(100));
        await b.escrow.connect(stranger).distributeLateFunds();           // the artist earns $60 in Other each time
        await splitter.distribute(artist.address, b.escrow.target);
        expect(await usdc.balanceOf(member.address)).to.equal(USDC(6) * BigInt(round));   // 10% of the new $60 only
        expect(await splitter.distributed(artist.address, b.escrow.target, Stream.Other)).to.equal(USDC(60) * BigInt(round));
      }
    });

    it("never shares money that did not come from the escrow", async function () {
      const b = await newShow("moved-in");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await payOut(b);
      await usdc.mint(artist.address, USDC(5_000));            // the owner moves money in
      await usdc.mint(artist.address, USDC(77));               // anyone sends money

      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(USDC(130));
    });

    it("keeps the payee's own split and dust, and conserves every unit", async function () {
      const b = await newShow("dust");
      const streams = [
        { stream: Stream.Guarantee, splits: [{ recipient: member.address, bps: 3_333 }, { recipient: artist.address, bps: 6_667 }] },
        { stream: Stream.TicketRevenue, splits: [{ recipient: member.address, bps: 3_333 }, { recipient: agent.address, bps: 3_333 }, { recipient: artist.address, bps: 3_334 }] },
      ];
      const ag = await makeAgreement(artist, member, streams);
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await payOut(b, usdc, ethers.parseUnits("1000.000007", 6));

      const before = await usdc.balanceOf(artist.address);
      await splitter.distribute(artist.address, b.escrow.target);
      const after = await usdc.balanceOf(artist.address);
      const out = (await usdc.balanceOf(member.address)) + (await usdc.balanceOf(agent.address));
      expect(before - after).to.equal(out);                    // what the payee lost is what others got
      expect(await usdc.balanceOf(splitter.target)).to.equal(0);
      const g = USDC(500);
      expect(await usdc.balanceOf(member.address)).to.be.gte(g * 3_333n / 10_000n);
    });

    it("cuts later agreements down so the payee is never asked for more than it earned", async function () {
      const b = await newShow("cap");
      const agA = await makeAgreement(artist, member, memberStreams(member, artist, 7_000, 7_000));
      const agB = await makeAgreement(artist, agent,  memberStreams(agent, artist, 7_000, 7_000));
      await splitter.connect(artist).addAgreement(artist.address, agA.target);
      await splitter.connect(artist).addAgreement(artist.address, agB.target);
      await approveSplitter();
      await payOut(b);

      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(USDC(350) + USDC(210));   // 70% of 500 and of 300
      expect(await usdc.balanceOf(agent.address)).to.equal(USDC(150) + USDC(90));     // what is left: 30%
      expect(await usdc.balanceOf(artist.address)).to.equal(0);
    });

    it("lets only an official escrow be named", async function () {
      const fake = await (await ethers.getContractFactory("MockRoleWallet")).deploy();
      await expect(splitter.distribute(artist.address, fake.target)).to.be.revertedWithCustomError(splitter, "NotAnOfficialEscrow");
      await expect(splitter.distribute(artist.address, stranger.address)).to.be.revertedWithCustomError(splitter, "NotAnOfficialEscrow");
    });

    it("waits for the show to start", async function () {
      const b = await newShow("early");
      await expect(splitter.distribute(artist.address, b.escrow.target)).to.be.revertedWithCustomError(splitter, "ShowNotStarted");
    });

    it("changes nothing when the payee's wallet cannot cover it, and works when retried", async function () {
      const b = await newShow("no-allowance");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await payOut(b);                                         // no approval yet

      await expect(splitter.distribute(artist.address, b.escrow.target)).to.be.revertedWithCustomError(splitter, "PullFailed");
      expect(await splitter.distributed(artist.address, b.escrow.target, Stream.Guarantee)).to.equal(0);

      await approveSplitter();
      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(USDC(130));
    });

    it("holds a share the token refuses, pays everyone else, and lets the recipient claim it", async function () {
      const bsys = await deploySystem("MockBlockableERC20");
      const token = bsys.usdc;
      const b = await newShow("held", bsys);
      const ag = await makeAgreement(artist, member, [
        { stream: Stream.Guarantee, splits: [{ recipient: member.address, bps: 1_000 }, { recipient: agent.address, bps: 2_000 }, { recipient: artist.address, bps: 7_000 }] },
      ]);
      const sp = await (await ethers.getContractFactory("EarningsSplitter")).deploy(bsys.factory.target, bsys.registry.target);
      await sp.connect(artist).addAgreement(artist.address, ag.target);
      await token.connect(artist).approve(sp.target, ethers.MaxUint256);
      await token.setBlocked(member.address, true);
      await token.setBlocked(agent.address, true);
      await payOut(b, token);

      await expect(sp.distribute(artist.address, b.escrow.target))
        .to.emit(sp, "PaymentHeld").withArgs(token.target, member.address, USDC(50));
      expect(await sp.unclaimed(token.target, agent.address)).to.equal(USDC(100));
      expect(await sp.unclaimed(token.target, member.address)).to.equal(USDC(50));

      await expect(sp.connect(member).claim(token.target)).to.be.reverted;           // still blocked
      expect(await sp.unclaimed(token.target, member.address)).to.equal(USDC(50));  // nothing lost
      await token.setBlocked(member.address, false);
      await sp.connect(member).claim(token.target);
      expect(await token.balanceOf(member.address)).to.equal(USDC(50));
      await expect(sp.connect(member).claim(token.target)).to.be.revertedWithCustomError(sp, "NothingToClaim");
      // Claiming twice must not reach into what is held for somebody else.
      expect(await token.balanceOf(sp.target)).to.equal(USDC(100));
      await token.setBlocked(agent.address, false);
      await sp.connect(agent).claim(token.target);
      expect(await token.balanceOf(agent.address)).to.equal(USDC(100));
      expect(await token.balanceOf(sp.target)).to.equal(0);
    });
  });

  // ─── judged at the show's start ─────────────────────────────────────────────

  describe("who counts, judged at the show's start", function () {
    it("still pays a member whose agreement ends after the show started", async function () {
      const b = await newShow("leaves-after");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await time.increaseTo(showStart + 10);
      await ag.connect(member).terminate("ipfs://left");
      await payOut(b);

      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(USDC(130));
    });

    it("does not pay a member whose agreement ended before the show started", async function () {
      const b = await newShow("left-before");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await ag.connect(member).terminate("ipfs://left");
      await payOut(b);

      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(0);
      expect(await usdc.balanceOf(artist.address)).to.equal(USDC(800));
    });

    it("does not pay an agreement that was not active yet, or whose window had closed", async function () {
      const b = await newShow("window");
      const draft = await agrFactory.connect(artist).createAgreement(agreementInit(artist.address, member.address, memberStreams(member, artist)));
      const r = await draft.wait();
      const addr = agrFactory.interface.parseLog(r.logs.find((l) => { try { return agrFactory.interface.parseLog(l).name === "AgreementCreated"; } catch { return false; } })).args.agreement;
      const closed = await makeAgreement(artist, agent, memberStreams(agent, artist), { effectiveTo: t0 + ONE_DAY });
      await splitter.connect(artist).addAgreement(artist.address, addr);       // never signed by both
      await splitter.connect(artist).addAgreement(artist.address, closed.target);
      await approveSplitter();
      await payOut(b);

      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(0);
      expect(await usdc.balanceOf(agent.address)).to.equal(0);
    });

    it("an agreement removed from the plan after the show started still pays; removed before does not", async function () {
      const b1 = await newShow("removed-1");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();
      await time.increaseTo(showStart + 10);
      await splitter.connect(artist).removeAgreement(artist.address, ag.target);
      await payOut(b1);
      await splitter.distribute(artist.address, b1.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(USDC(130));
      expect(await splitter.activeEntryCount(artist.address)).to.equal(0);
    });

    it("an agreement removed before the show starts does not pay", async function () {
      const b = await newShow("removed-before");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await splitter.connect(artist).removeAgreement(artist.address, ag.target);
      await approveSplitter();
      await payOut(b);
      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(0);
    });

    it("an agreement added after the show started does not apply to it", async function () {
      const b = await newShow("added-late");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await approveSplitter();
      await time.increaseTo(showStart + 10);
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await payOut(b);
      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(0);
    });

    it("an agreement that was replaced by an amendment stops with the replacement", async function () {
      const b = await newShow("amended");
      const oldAg = await makeAgreement(artist, member, memberStreams(member, artist));
      const newAg = await makeAgreement(artist, member, memberStreams(member, artist, 3_000, 0), { supersedes: oldAg.target });
      await oldAg.connect(artist).supersedeWith(newAg.target);
      await oldAg.connect(member).supersedeWith(newAg.target);
      expect(await oldAg.endedAt()).to.be.gt(0);
      await splitter.connect(artist).addAgreement(artist.address, newAg.target);
      await approveSplitter();
      await payOut(b);
      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(USDC(150));
    });
  });

  // ─── per-show changes ───────────────────────────────────────────────────────

  describe("changing one show", function () {
    it("leaves a member out of a show that has not started, and names the member", async function () {
      const b = await newShow("exclude");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await approveSplitter();

      await expect(splitter.connect(artist).excludeForShow(artist.address, b.escrow.target, ag.target))
        .to.emit(splitter, "AgreementExcluded").withArgs(artist.address, b.escrow.target, ag.target, member.address);

      await payOut(b);
      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(member.address)).to.equal(0);

      // The member is still paid for another show.
      const b2 = await newShow("not-excluded");
      expect(await splitter.agreementsFor(artist.address, b2.escrow.target)).to.deep.equal([ag.target]);
    });

    it("cannot leave a member out once the show has started", async function () {
      const b = await newShow("exclude-late");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await time.increaseTo(showStart);
      await expect(splitter.connect(artist).excludeForShow(artist.address, b.escrow.target, ag.target))
        .to.be.revertedWithCustomError(splitter, "ShowAlreadyStarted");
    });

    it("cannot exclude something that is not in the plan", async function () {
      const b = await newShow("exclude-none");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await expect(splitter.connect(artist).excludeForShow(artist.address, b.escrow.target, ag.target))
        .to.be.revertedWithCustomError(splitter, "NotInPlan");
    });

    it("adds a fill-in that is linked to the show and confirmed by everyone", async function () {
      const b = await newShow("fill-in");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      const fill = await makeAgreement(artist, fillIn, memberStreams(fillIn, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await splitter.connect(artist).excludeForShow(artist.address, b.escrow.target, ag.target);
      await edge(fill.target, b.show.target, [artist, fillIn, promoter]);

      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, fill.target, ZERO_HASH))
        .to.emit(splitter, "FillInAdded").withArgs(artist.address, b.escrow.target, fill.target, fillIn.address);
      await approveSplitter();
      await payOut(b);
      await splitter.distribute(artist.address, b.escrow.target);

      expect(await usdc.balanceOf(fillIn.address)).to.equal(USDC(130));
      expect(await usdc.balanceOf(member.address)).to.equal(0);
    });

    it("refuses a fill-in with no confirmed link, a repeat, one after the start, or one the payee is not a party of", async function () {
      const b = await newShow("fill-bad");
      const fill = await makeAgreement(artist, fillIn, memberStreams(fillIn, artist));
      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, fill.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "EdgeNotActive");

      // Registered but not yet confirmed by the show's promoter.
      await edge(fill.target, b.show.target, [artist, fillIn]);
      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, fill.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "EdgeNotActive");
      const id = ethers.solidityPackedKeccak256(["address", "address", "uint8", "bytes32"], [fill.target, b.show.target, APPLIES_TO, ZERO_HASH]);
      await registry.connect(promoter).confirmEdge(id);

      await splitter.connect(artist).addFillIn(artist.address, b.escrow.target, fill.target, ZERO_HASH);
      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, fill.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "AlreadyAdded");

      const other = await makeAgreement(agent, fillIn, memberStreams(fillIn, agent));
      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, other.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "NotAPartyOfAgreement");

      await time.increaseTo(showStart);
      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, fill.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "ShowAlreadyStarted");
    });

    it("counts an agreement once when it is both in the plan and a fill-in", async function () {
      const b = await newShow("dup");
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await edge(ag.target, b.show.target, [artist, member, promoter]);
      await splitter.connect(artist).addFillIn(artist.address, b.escrow.target, ag.target, ZERO_HASH);
      expect(await splitter.agreementsFor(artist.address, b.escrow.target)).to.deep.equal([ag.target]);
    });

    it("limits the fill-ins of one show to 10", async function () {
      const b = await newShow("fill-cap");
      for (let i = 0; i < 10; i++) {
        const f = await makeAgreement(artist, member, memberStreams(member, artist));
        await edge(f.target, b.show.target, [artist, member, promoter]);
        await splitter.connect(artist).addFillIn(artist.address, b.escrow.target, f.target, ZERO_HASH);
      }
      const f = await makeAgreement(artist, member, memberStreams(member, artist));
      await edge(f.target, b.show.target, [artist, member, promoter]);
      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, f.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "TooManyFillIns");
    });
  });

  // ─── the plan and who may change it ─────────────────────────────────────────

  describe("the plan", function () {
    it("holds at most 20 active agreements, and 50 entries over its life", async function () {
      const first = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, first.target);
      for (let i = 1; i < 20; i++) {
        const ag = await makeAgreement(artist, member, memberStreams(member, artist));
        await splitter.connect(artist).addAgreement(artist.address, ag.target);
      }
      const extra = await makeAgreement(artist, member, memberStreams(member, artist));
      await expect(splitter.connect(artist).addAgreement(artist.address, extra.target))
        .to.be.revertedWithCustomError(splitter, "TooManyActiveAgreements");

      // 50 entries ever: adding and removing the same one uses a slot each time.
      await splitter.connect(artist).removeAgreement(artist.address, first.target);
      for (let i = 21; i <= 50; i++) {
        await splitter.connect(artist).addAgreement(artist.address, first.target);
        await splitter.connect(artist).removeAgreement(artist.address, first.target);
      }
      await expect(splitter.connect(artist).addAgreement(artist.address, first.target))
        .to.be.revertedWithCustomError(splitter, "PlanFull");
    });

    it("refuses repeats, missing removals and agreements the payee is not a party of", async function () {
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await expect(splitter.connect(artist).addAgreement(artist.address, ag.target))
        .to.be.revertedWithCustomError(splitter, "AlreadyInPlan");
      await splitter.connect(artist).removeAgreement(artist.address, ag.target);
      await expect(splitter.connect(artist).removeAgreement(artist.address, ag.target))
        .to.be.revertedWithCustomError(splitter, "NotInPlan");

      const other = await makeAgreement(agent, member, memberStreams(member, agent));
      await expect(splitter.connect(artist).addAgreement(artist.address, other.target))
        .to.be.revertedWithCustomError(splitter, "NotAPartyOfAgreement");
      await expect(splitter.connect(artist).addAgreement(artist.address, stranger.address))
        .to.be.revertedWithCustomError(splitter, "NotAPartyOfAgreement");
    });

    it("lets only the payee change its own plan when the payee is a plain wallet", async function () {
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await expect(splitter.connect(stranger).addAgreement(artist.address, ag.target))
        .to.be.revertedWithCustomError(splitter, "NotPlanAuthority");
      await expect(splitter.connect(member).removeAgreement(artist.address, ag.target))
        .to.be.revertedWithCustomError(splitter, "NotPlanAuthority");
      await expect(splitter.connect(stranger).excludeForShow(artist.address, stranger.address, ag.target))
        .to.be.revertedWithCustomError(splitter, "NotPlanAuthority");
      await expect(splitter.connect(stranger).addFillIn(artist.address, stranger.address, ag.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "NotPlanAuthority");
    });

    describe("when the payee is a Mini-Org", function () {
      let org, ag;
      beforeEach(async function () {
        org = await (await ethers.getContractFactory("MockRoleWallet")).deploy();
        const init = agreementInit(org.target, member.address, [
          { stream: Stream.Guarantee, splits: [{ recipient: member.address, bps: 2_000 }, { recipient: org.target, bps: 8_000 }] },
        ]);
        const data = agrFactory.interface.encodeFunctionData("createAgreement", [init]);
        const receipt = await (await org.exec(agrFactory.target, data)).wait();
        const log = receipt.logs
          .map((l) => { try { return agrFactory.interface.parseLog(l); } catch { return null; } })
          .find((l) => l && l.name === "AgreementCreated");
        ag = await ethers.getContractAt("StandingAgreement", log.args.agreement);
      });

      it("lets an owner and an admin change the plan", async function () {
        await org.setRole(stranger.address, ROLE_OWNER, true);
        await org.setRole(agent.address, ROLE_ADMIN, true);
        await splitter.connect(stranger).addAgreement(org.target, ag.target);
        await splitter.connect(agent).removeAgreement(org.target, ag.target);
        await splitter.connect(agent).addAgreement(org.target, ag.target);
        expect(await splitter.activeEntryCount(org.target)).to.equal(1);
      });

      it("does not let a treasurer, an operator or anyone else change the plan", async function () {
        await org.setRole(treasury.address, ROLE_TREASURER, true);
        await org.setRole(fillIn.address, ROLE_OPERATOR, true);
        for (const who of [treasury, fillIn, outsider]) {
          await expect(splitter.connect(who).addAgreement(org.target, ag.target))
            .to.be.revertedWithCustomError(splitter, "NotPlanAuthority");
        }
      });

      it("stops the moment the role is taken away", async function () {
        await org.setRole(stranger.address, ROLE_ADMIN, true);
        await splitter.connect(stranger).addAgreement(org.target, ag.target);
        await org.setRole(stranger.address, ROLE_ADMIN, false);
        await expect(splitter.connect(stranger).removeAgreement(org.target, ag.target))
          .to.be.revertedWithCustomError(splitter, "NotPlanAuthority");
      });
    });
  });

  // ─── odd tokens, edges and views ────────────────────────────────────────────

  describe("edges", function () {
    it("treats a token that answers false (instead of reverting) as a failed pull or a failed send", async function () {
      const hsys = await deploySystem("MockHostileERC20");
      const token = hsys.usdc;
      const b = await newShow("false-answers", hsys);
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      const sp = await (await ethers.getContractFactory("EarningsSplitter")).deploy(hsys.factory.target, hsys.registry.target);
      await sp.connect(artist).addAgreement(artist.address, ag.target);
      await token.connect(artist).approve(sp.target, ethers.MaxUint256);
      await payOut(b, token);

      await token.setFalseOnTransferFrom(true);
      await expect(sp.distribute(artist.address, b.escrow.target)).to.be.revertedWithCustomError(sp, "PullFailed");
      expect(await sp.distributed(artist.address, b.escrow.target, Stream.Guarantee)).to.equal(0);
      await token.setFalseOnTransferFrom(false);

      await token.setFalseOnTransfer(true);
      await expect(sp.distribute(artist.address, b.escrow.target))
        .to.emit(sp, "PaymentHeld").withArgs(token.target, member.address, USDC(100));
      expect(await sp.unclaimed(token.target, member.address)).to.equal(USDC(100) + USDC(30));
      await expect(sp.connect(member).claim(token.target)).to.be.revertedWithCustomError(sp, "NothingToClaim");
      expect(await sp.unclaimed(token.target, member.address)).to.equal(USDC(130));    // still there
    });

    it("cannot be re-entered by a token while it is sharing", async function () {
      const hsys = await deploySystem("MockHostileERC20");
      const token = hsys.usdc;
      const b = await newShow("reenter", hsys);
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      const sp = await (await ethers.getContractFactory("EarningsSplitter")).deploy(hsys.factory.target, hsys.registry.target);
      await sp.connect(artist).addAgreement(artist.address, ag.target);
      await token.connect(artist).approve(sp.target, ethers.MaxUint256);
      await payOut(b, token);
      await token.setReenter(sp.target, sp.interface.encodeFunctionData("distribute", [artist.address, b.escrow.target]));

      await sp.distribute(artist.address, b.escrow.target);
      expect(await token.reenterRan()).to.equal(true);
      expect(await token.reenterSucceeded()).to.equal(false);       // the guard refused it
      expect(await token.balanceOf(member.address)).to.equal(USDC(130));
    });

    it("skips a fill-in that was not in effect when the show started", async function () {
      const b = await newShow("fill-ended");
      const fill = await makeAgreement(artist, fillIn, memberStreams(fillIn, artist));
      await edge(fill.target, b.show.target, [artist, fillIn, promoter]);
      await splitter.connect(artist).addFillIn(artist.address, b.escrow.target, fill.target, ZERO_HASH);
      await fill.connect(fillIn).terminate("ipfs://gone");          // ends before the show starts
      await approveSplitter();
      await payOut(b);
      await splitter.distribute(artist.address, b.escrow.target);
      expect(await usdc.balanceOf(fillIn.address)).to.equal(0);
      expect(await splitter.agreementsFor(artist.address, b.escrow.target)).to.deep.equal([]);
    });

    it("works when the payee is the second party of the agreement, and names the first party", async function () {
      const b = await newShow("payee-b");
      const ag = await makeAgreement(member, artist, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await expect(splitter.connect(artist).excludeForShow(artist.address, b.escrow.target, ag.target))
        .to.emit(splitter, "AgreementExcluded").withArgs(artist.address, b.escrow.target, ag.target, member.address);
    });

    it("refuses to change a show that is not an official escrow", async function () {
      const ag = await makeAgreement(artist, member, memberStreams(member, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag.target);
      await expect(splitter.connect(artist).excludeForShow(artist.address, stranger.address, ag.target))
        .to.be.revertedWithCustomError(splitter, "NotAnOfficialEscrow");
      await expect(splitter.connect(artist).addFillIn(artist.address, stranger.address, ag.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "NotAnOfficialEscrow");
    });

    it("keeps exclusions apart by agreement, and lists the plan and the fill-ins", async function () {
      const b = await newShow("lists");
      const ag1 = await makeAgreement(artist, member, memberStreams(member, artist));
      const ag2 = await makeAgreement(artist, agent, memberStreams(agent, artist));
      await splitter.connect(artist).addAgreement(artist.address, ag1.target);
      await splitter.connect(artist).addAgreement(artist.address, ag2.target);
      await splitter.connect(artist).excludeForShow(artist.address, b.escrow.target, ag2.target);   // the second one in the list
      expect(await splitter.agreementsFor(artist.address, b.escrow.target)).to.deep.equal([ag1.target]);

      const entries = await splitter.getEntries(artist.address);
      expect(entries.map((e) => e.agreement)).to.deep.equal([ag1.target, ag2.target]);
      expect(entries.every((e) => e.removedAt === 0n)).to.equal(true);

      await edge(ag1.target, b.show.target, [artist, member, promoter]);
      await splitter.connect(artist).addFillIn(artist.address, b.escrow.target, ag1.target, ZERO_HASH);
      expect(await splitter.getFillIns(artist.address, b.escrow.target)).to.deep.equal([ag1.target]);
    });
  });

  // ─── limits on how much one call has to pay ─────────────────────────────────

  describe("payment limits", function () {
    // 19 other recipients in each of 2 streams = 38 payments (the payee's own split is not counted).
    function heavyStreams(payee, recipientsPerStream = 19) {
      return [Stream.Guarantee, Stream.TicketRevenue].map((stream) => ({
        stream,
        splits: [
          ...Array.from({ length: recipientsPerStream }, () => ({ recipient: ethers.Wallet.createRandom().address, bps: 1 })),
          { recipient: payee.address, bps: 10_000 - recipientsPerStream },
        ],
      }));
    }

    it("refuses an agreement that would make the plan heavier than 150 payments, and frees room when one is removed", async function () {
      const heavy = [];
      for (let i = 0; i < 4; i++) heavy.push(await makeAgreement(artist, member, heavyStreams(artist)));
      for (let i = 0; i < 3; i++) await splitter.connect(artist).addAgreement(artist.address, heavy[i].target);
      expect(await splitter.activePayments(artist.address)).to.equal(114);                      // 3 x 38
      await expect(splitter.connect(artist).addAgreement(artist.address, heavy[3].target))
        .to.be.revertedWithCustomError(splitter, "PlanTooHeavy");                               // 114 + 38 = 152

      const light = await makeAgreement(artist, member, memberStreams(member, artist));         // 2 payments
      await splitter.connect(artist).addAgreement(artist.address, light.target);
      expect(await splitter.activePayments(artist.address)).to.equal(116);

      await splitter.connect(artist).removeAgreement(artist.address, heavy[0].target);
      expect(await splitter.activePayments(artist.address)).to.equal(78);
      await splitter.connect(artist).addAgreement(artist.address, heavy[3].target);
      expect(await splitter.activePayments(artist.address)).to.equal(116);
      expect((await splitter.getEntries(artist.address))[0].payments).to.equal(38);
    });

    it("allows exactly 150 payments", async function () {
      const a = await makeAgreement(artist, member, heavyStreams(artist));                      // 38
      const b = await makeAgreement(artist, member, heavyStreams(artist));                      // 38
      const c = await makeAgreement(artist, member, heavyStreams(artist));                      // 38
      const d = await makeAgreement(artist, member, [                                           // 36 more = 150
        { stream: Stream.Guarantee, splits: [...Array.from({ length: 18 }, () => ({ recipient: ethers.Wallet.createRandom().address, bps: 1 })), { recipient: artist.address, bps: 9_982 }] },
        { stream: Stream.TicketRevenue, splits: [...Array.from({ length: 18 }, () => ({ recipient: ethers.Wallet.createRandom().address, bps: 1 })), { recipient: artist.address, bps: 9_982 }] },
      ]);
      for (const x of [a, b, c, d]) await splitter.connect(artist).addAgreement(artist.address, x.target);
      expect(await splitter.activePayments(artist.address)).to.equal(150);
      // One more payment is already too many.
      const extra = await makeAgreement(artist, member, [
        { stream: Stream.Guarantee, splits: [{ recipient: member.address, bps: 2_000 }, { recipient: artist.address, bps: 8_000 }] },
      ]);
      await expect(splitter.connect(artist).addAgreement(artist.address, extra.target))
        .to.be.revertedWithCustomError(splitter, "PlanTooHeavy");
    });

    it("limits one show's fill-ins to 50 payments", async function () {
      const b = await newShow("fill-weight");
      const f1 = await makeAgreement(artist, member, heavyStreams(artist));                     // 38
      const f2 = await makeAgreement(artist, member, heavyStreams(artist));                     // 38 -> 76, over 50
      for (const f of [f1, f2]) await edge(f.target, b.show.target, [artist, member, promoter]);
      await splitter.connect(artist).addFillIn(artist.address, b.escrow.target, f1.target, ZERO_HASH);
      expect(await splitter.fillInPayments(artist.address, b.escrow.target)).to.equal(38);
      await expect(splitter.connect(artist).addFillIn(artist.address, b.escrow.target, f2.target, ZERO_HASH))
        .to.be.revertedWithCustomError(splitter, "PlanTooHeavy");

      // The limit is per show: the same agreement fits on another show.
      const b2 = await newShow("fill-weight-2");
      await edge(f2.target, b2.show.target, [artist, member, promoter]);
      await splitter.connect(artist).addFillIn(artist.address, b2.escrow.target, f2.target, ZERO_HASH);
    });
  });

  it("refuses a zero address at deployment", async function () {
    const F = await ethers.getContractFactory("EarningsSplitter");
    await expect(F.deploy(ethers.ZeroAddress, registry.target)).to.be.revertedWithCustomError(F, "ZeroAddress");
    await expect(F.deploy(sys.factory.target, ethers.ZeroAddress)).to.be.revertedWithCustomError(F, "ZeroAddress");
  });
});
