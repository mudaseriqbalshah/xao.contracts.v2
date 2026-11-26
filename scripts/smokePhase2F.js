// scripts/smokePhase2F.js
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

/**
 * Smoke test of the Phase 2F features on a deployment made by scripts/deployPhase2.js:
 * membership and data discounts, the data module (early access, two-node release,
 * top-up, compensation on cancel), perks and member-only tickets, and a small tour
 * (coverage, lifecycle, per-show minimum shortfall, whole-tour pay, closing).
 *
 * It uses the deployed implementations, with its own test token and its own
 * ShowFactory, tour settlement factory and coverage factory, so no real USDC is
 * spent and nothing on the real ShowFactory changes. Throwaway wallets get a little
 * ETH for gas, which is not recovered.
 *
 * Usage:
 *   npx hardhat run scripts/smokePhase2F.js                          (local rehearsal)
 *   npx hardhat run scripts/smokePhase2F.js --network baseSepolia    (about 20-25 minutes)
 *
 * Env: SMOKE_ETH_PER_WALLET (default 0.001), SMOKE_RUN_SECONDS (default 1200)
 */

const { ethers } = hre;
const LOCAL = ["hardhat", "localhost"].includes(hre.network.name);
const U = (n) => ethers.parseUnits(String(n), 6);
const Z32 = ethers.ZeroHash;
const ZA = ethers.ZeroAddress;
const MAX64 = (1n << 64n) - 1n;
const ETH_PER_WALLET = process.env.SMOKE_ETH_PER_WALLET || "0.001";
const RUN_SECONDS = Number(process.env.SMOKE_RUN_SECONDS || 1200);

// ─── REPORTING AND CHAIN HELPERS ─────────────────────────────────────────────
const results = [];
let txCount = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(label, ok, detail = "") {
  results.push({ label, ok });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}
const eq = (label, actual, expected) => check(label, String(actual) === String(expected), `got ${actual}, want ${expected}`);

async function send(makePromise, retries = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      const sent = await makePromise();
      const receipt = await sent.wait(LOCAL ? 1 : 2);      // public RPCs can lag one block behind
      txCount++;
      return receipt;
    } catch (e) {
      const text = String(e.shortMessage || e.message || e);
      if (!/429|timeout|ETIMEDOUT|ECONNRESET|rate limit|nonce|replacement|network|socket/i.test(text) || attempt >= retries) throw e;
      console.log(`  (retrying after: ${text.slice(0, 80)})`);
      await sleep(3000 * attempt);
    }
  }
}

async function expectRevert(label, call) {
  try {
    await call();
    check(label, false, "did not revert");
  } catch {
    check(label, true, "reverted");
  }
}

async function section(name, fn) {
  console.log(`\n== ${name} ==`);
  try {
    await fn();
  } catch (e) {
    check(`${name}: finished without an error`, false, String(e.shortMessage || e.message || e).slice(0, 300));
  }
}

const chainNow = async () => (await ethers.provider.getBlock("latest")).timestamp;

async function waitUntil(ts, label) {
  if ((await chainNow()) > ts) return;
  if (LOCAL) {
    const { time } = require("@nomicfoundation/hardhat-network-helpers");
    await time.increaseTo(ts + 1);
    return;
  }
  console.log(`  ...waiting for ${label} (${ts - (await chainNow())}s)`);
  while ((await chainNow()) <= ts) await sleep(5000);
}

function findEvent(receipt, contract, name) {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== contract.target.toLowerCase()) continue;
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed && parsed.name === name) return parsed;
    } catch { /* not an event of this contract */ }
  }
  throw new Error(`event ${name} not found`);
}

const at = (name, address) => ethers.getContractAt(name, address);
async function deploy(name, args = []) {
  const c = await (await ethers.getContractFactory(name)).deploy(...args);
  await c.waitForDeployment();
  await c.deploymentTransaction().wait();
  txCount++;
  return c;
}

// ─── INFRASTRUCTURE ──────────────────────────────────────────────────────────
// Addresses of the deployed pieces; on the local network they are deployed here.
async function loadPieces() {
  if (!LOCAL) {
    const file = path.join("deployments", `${hre.network.name}-phase2.json`);
    if (!fs.existsSync(file)) throw new Error(`${file} not found: run scripts/deployPhase2.js first.`);
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...record.contracts, GraphRegistry: record.graphRegistry };
  }
  const p = {};
  const one = async (name, args) => (p[name] = (await deploy(name, args)).target);
  for (const n of ["GraphRegistry", "ShowInstance", "EventEscrow", "XAOTicketV2", "EntryValidator", "DataModule", "FanMembership",
    "PerkModule", "TourParticipationAgreement", "TourShell", "TourSettlementEscrow", "TourCoverage"]) await one(n);
  await one("DataModuleFactory", [p.DataModule]);
  await one("DiscountCoordinator", [p.DataModuleFactory]);
  await one("FanMembershipFactory", [p.FanMembership]);
  await one("PerkModuleFactory", [p.PerkModule]);
  await one("TourFactory", [p.TourShell, p.TourParticipationAgreement, p.GraphRegistry]);
  return p;
}

async function makeWallets(deployer) {
  const names = ["venue", "artist", "band", "bandTwo", "fan", "fanTwo", "outsider", "agent", "nodeOne", "nodeTwo", "nodeThree"];
  if (LOCAL) {
    const signers = await ethers.getSigners();
    return Object.fromEntries(names.map((n, i) => [n, signers[i + 1]]));
  }
  const wallets = {};
  for (const n of names) {
    wallets[n] = ethers.Wallet.createRandom().connect(ethers.provider);
    if (n === "nodeThree") continue;                          // the third node is only named, it sends nothing
    await send(() => deployer.sendTransaction({ to: wallets[n].address, value: ethers.parseEther(ETH_PER_WALLET) }));
  }
  return wallets;
}

// ─── SHOWS ───────────────────────────────────────────────────────────────────
function showConfig(o) {
  return {
    showId: Z32,
    partyA: { wallet: o.partyA.address, role: 0, xaoUsername: "venue" },
    partyB: { wallet: o.partyB.address, role: 1, xaoUsername: "" },
    dates: {
      announcementDate: o.t0, eventStartDate: o.start, eventEndDate: 0, loadInTime: o.start - 120, doorsOpenTime: o.start - 60,
      showStartTime: o.start, showEndTime: o.end, setTime: o.start, setLengthMinutes: 60, ticketsSaleDate: o.t0,
    },
    location: { venueName: "Smoke Venue", venueAddress: "1 Test St", radiusMiles: 50, radiusDays: 7 },
    tickets: {
      ticketsEnabled: true, totalCapacity: 100, salesTaxBPS: 0, taxReceiver: ZA, discountsEnabled: !!o.discounts,
      compTickets: 0, resalePartyABPS: 500, resalePartyBBPS: 500, resaleResellerBPS: 9_000,
    },
    financials: { guaranteeUSDC: 0, guaranteePctBPS: 0, backendBPS: o.sweep.recipients.reduce((s, r, i) => (r === o.partyB.address ? s + o.sweep.bps[i] : s), 0), barSplitBPS: 0, merchSplitBPS: 0 },
    promo: { eventName: o.name, flyerDNSLink: "ipns://smoke", flyerCIDHash: ethers.id("flyer-" + o.name), riderIPFSCID: "ipfs://rider", ticketLegal: "ipfs://legal", genres: ["test"] },
    anchors: { legalTextHash: ethers.id("legal"), legalTextCID: "ipfs://legal", termsHash: ethers.id("terms-" + o.name), termsCID: "ipfs://t", showMetaHash: ethers.id("meta-" + o.name), showMetaCID: "ipfs://m" },
    reputation: { ticketPurchaseRepEnabled: false, attendanceRepEnabled: false, ticketPurchaseDomainId: 0, attendanceDomainId: 0, ticketPurchaseRepAmount: 0, attendanceRepAmount: 0 },
    arbitrationEnabled: false,
    tiers: [{
      ticketType: 2, customName: "General Admission", priceUSDC: U(20), quantity: 100, onSaleTimestamp: 0,
      partyAResaleBPS: 500, partyBResaleBPS: 500, resellerBPS: 9_000, image: "ipfs://ga",
      gateMode: o.gate ? 2 : 0, gateModule: o.gate ? o.gate.module : ZA, gateId: o.gate ? o.gate.perkId : 0, presaleFrom: 0,
    }],
    funding: [],
    payoutRules: o.payoutRules || [],
    sweep: { recipients: o.sweep.recipients, bps: o.sweep.bps, notBefore: o.end },
    cancelRules: [{ notAfter: MAX64, payBpsToPartyA: 10_000, payBpsToPartyB: 0, treasuryBps: 0 }],
    defaultCancelRefundBps: 10_000,
  };
}

async function createShow(factory, signer, o) {
  const receipt = await send(() => factory.connect(signer).createShow(showConfig(o)));
  const ev = findEvent(receipt, factory, "ShowCreated");
  return {
    show: await at("ShowInstance", ev.args.showInstance),
    escrow: await at("EventEscrow", ev.args.escrow),
    ticket: await at("XAOTicketV2", ev.args.ticketContract),
    discounts: ev.args.discountCoordinator === ZA ? null : await at("DiscountCoordinator", ev.args.discountCoordinator),
  };
}

async function sign(b, a, c) {
  await send(() => b.show.connect(a).signTerms());
  await send(() => b.show.connect(c).signTerms());
}

// ─── MAIN ────────────────────────────────────────────────────────────────────
async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`\nXAO Phase 2F smoke test on ${hre.network.name}${LOCAL ? " (local rehearsal)" : ""}`);
  console.log(`Deployer: ${deployer.address}`);

  const P = await loadPieces();
  const W = await makeWallets(deployer);
  const { venue, artist, band, bandTwo, fan, fanTwo, outsider, agent, nodeOne, nodeTwo, nodeThree } = W;

  const token = await deploy("MockERC20", ["Smoke USD", "sUSD", 6]);
  const registry = await at("GraphRegistry", P.GraphRegistry);
  const showFactory = await deploy("ShowFactory", [deployer.address, registry.target, token.target, deployer.address, P.ShowInstance, P.EventEscrow, P.XAOTicketV2, P.EntryValidator]);
  await send(() => showFactory.setDiscountCoordinatorImplementation(P.DiscountCoordinator));
  const settlementFactory = await deploy("TourSettlementEscrowFactory", [P.TourSettlementEscrow, showFactory.target]);
  const coverageFactory = await deploy("TourCoverageFactory", [P.TourCoverage, showFactory.target]);
  const dataFactory = await at("DataModuleFactory", P.DataModuleFactory);
  const membershipFactory = await at("FanMembershipFactory", P.FanMembershipFactory);
  const perkFactory = await at("PerkModuleFactory", P.PerkModuleFactory);
  const tourFactory = await at("TourFactory", P.TourFactory);
  console.log(`Test token: ${token.target}\nTest show factory: ${showFactory.target}`);

  const mint = (who, amount) => send(() => token.mint(who.address, amount));
  const approve = (who, spender, amount) => send(() => token.connect(who).approve(spender, amount));
  const bal = (who) => token.balanceOf(who.address || who);

  const t0 = await chainNow();
  const T = { start: t0 + RUN_SECONDS - 60, end: t0 + RUN_SECONDS, reserveBy: t0 + RUN_SECONDS - 100, later: t0 + RUN_SECONDS + 3600 };

  // ── membership ──
  let membership;
  await section("Fan membership", async () => {
    const receipt = await send(() => membershipFactory.connect(venue).createProgram({
      issuer: venue.address, scopeType: 0, scopeRef: artist.address, name: "Smoke Fans", symbol: "SF", baseURI: "ipfs://m/",
      renewable: true, maxSupply: 0, paymentToken: ZA, paymentReceiver: ZA, saleStart: 0, saleEnd: 0,
    }));
    membership = await at("FanMembership", findEvent(receipt, membershipFactory, "FanMembershipProgramDeployed").args.program);
    await send(() => membership.connect(venue).createTier("Member", "", 1, 30 * 86_400, 0, 0, 0, false));
    await send(() => membership.connect(venue).grantMembership(1, fan.address, Z32, Z32));
    eq("the fan holds a membership", await membership.hasActiveTier(fan.address, 0), true);
  });

  const consent = { availableMask: 1, grantedMasks: [1], commitment: ethers.id("consent") };
  const noData = { availableMask: 0, grantedMasks: [], commitment: Z32 };
  const quote = async (b, who, c) => b.discounts.quote(who.address, [0], [U(20)], 0, 200, U(1), c);
  async function buyDiscounted(b, who, c) {
    const [q, h] = await quote(b, who, c);
    await mint(who, q.checkoutTotal);
    await approve(who, b.ticket.target, q.checkoutTotal);
    await send(() => b.ticket.connect(who).buyTickets([0], c, h, q.checkoutTotal));
    return q.discounts.totalDiscount;
  }

  // a show with a membership discount and a data discount, both funded by `band`, with its data module
  async function discountShow(name, end) {
    const b = await createShow(showFactory, venue, {
      t0, name, partyA: venue, partyB: artist, start: end - 60, end, discounts: true,
      sweep: { recipients: [venue.address, artist.address, band.address], bps: [4000, 4000, 2000] },
    });
    await send(() => b.discounts.connect(venue).configureDataProgram({ maxDiscount: U(1), categoryCount: 1, allowedTypeMask: 1, budget: 0, redemptionCap: 0, effectiveFrom: 0, effectiveTo: 0 }));
    await send(() => b.discounts.connect(venue).proposeFunder(1, band.address, 1));
    await send(() => b.discounts.connect(band).authorizeFunding(1, U(1.5)));
    await send(() => b.discounts.connect(venue).configureMembershipProgram({ membership: membership.target, minTierPriority: 0, isPercent: false, amount: U(2), priority: 1, allowedTypeMask: 1, budget: 0, redemptionCap: 0, effectiveFrom: 0, effectiveTo: 0 }));
    await send(() => b.discounts.connect(venue).proposeFunder(2, band.address, 0));
    await send(() => b.discounts.connect(band).authorizeFunding(2, U(20)));
    await send(() => dataFactory.connect(venue).createModule(b.show.target, b.discounts.target, [nodeOne.address, nodeTwo.address, nodeThree.address], T.reserveBy));
    b.data = await at("DataModule", await dataFactory.moduleOf(b.show.target));
    await send(() => b.discounts.connect(venue).setDataGuard(b.data.target));
    await sign(b, venue, artist);
    await send(() => b.data.connect(band).setMode(2));                         // EARLY
    await mint(band, U(1.5));
    await approve(band, b.data.target, U(1.5));
    await send(() => b.data.connect(band).depositReserve(U(1.5)));
    return b;
  }
  async function release(b, who, id) {
    await send(() => b.data.connect(nodeOne).confirmRelease(band.address, ethers.id(id), [who.address]));
    await send(() => b.data.connect(nodeTwo).confirmRelease(band.address, ethers.id(id), [who.address]));
  }

  let main_;
  await section("Discounts, data module and top-up", async () => {
    main_ = await discountShow("smoke-main-" + t0, T.end);
    eq("an EARLY funder with its reserve in is backed", await main_.data.funderBacked(band.address), true);
    eq("a member who shares data gets both discounts", await buyDiscounted(main_, fan, consent), U(3));
    eq("one node alone releases nothing", await main_.data.released(band.address, fan.address), false);
    await release(main_, fan, "report-1");
    eq("two nodes record the release", await main_.data.released(band.address, fan.address), true);
    eq("the data cap is used up", (await quote(main_, fanTwo, consent))[0].discounts.totalDiscount, 0);

    await mint(band, U(1));
    await approve(band, main_.data.target, U(1));
    await send(() => main_.data.connect(band).topUp(U(1)));
    eq("after a top-up the data discount is back", await buyDiscounted(main_, fanTwo, consent), U(1));
    eq("what is beyond the signed cap is owed from the top-up", await main_.discounts.topUpDebt(band.address), U(0.5));
    eq("and only the signed part from the band's payout", await main_.discounts.funderDebit(band.address), U(3.5));
  });

  await section("Data compensation when a show is cancelled", async () => {
    const b = await discountShow("smoke-cancel-" + t0, T.later);
    await buyDiscounted(b, fan, consent);
    await release(b, fan, "report-cancel");
    await send(() => b.escrow.connect(venue).cancel());
    await send(() => b.escrow.connect(venue).continueRefunds(5));
    await send(() => b.escrow.connect(venue).finalizeCancellationPayout());
    const before = await bal(fan);
    await send(() => b.data.compensate(band.address, fan.address));
    eq("the buyer gets the data discount back from the reserve", (await bal(fan)) - before, U(1));
    const bandBefore = await bal(band);
    await send(() => b.data.connect(band).withdrawReserve());
    eq("the band takes back the rest of its reserve", (await bal(band)) - bandBefore, U(0.5));
  });

  await section("Perks and member-only tickets", async () => {
    const receipt = await send(() => perkFactory.connect(venue).createModule({ issuer: venue.address, scopeType: 2, scopeRef: venue.address, metadataURI: "ipfs://perks" }));
    const perks = await at("PerkModule", findEvent(receipt, perkFactory, "PerkModuleDeployed").args.module);
    const perk = (o) => ({ perkType: 1, eligibilityType: 0, eligibilityRef: membership.target, minTierPriority: 0, windowFrom: 0, windowTo: 0, benefitValue: 0, isPercent: false, benefitTarget: Z32, startTime: 0, endTime: 0, mode: 0, maxUsesGlobal: 0, metadataURI: "ipfs://p", ...o });
    await send(() => perks.connect(venue).createPerk(perk({})));                                   // 1: members' access
    await send(() => perks.connect(venue).createPerk(perk({ eligibilityType: 3 })));              // 2: NFT holders (the membership NFT)
    const none = { ticketTokenId: 0, eventRef: Z32 };
    eq("a member qualifies", await perks.isEligible(fan.address, 1, none), true);
    eq("a non-member does not", await perks.isEligible(outsider.address, 1, none), false);
    eq("holding the NFT qualifies too", await perks.isEligible(fan.address, 2, none), true);

    const gated = await createShow(showFactory, venue, {
      t0, name: "smoke-gated-" + t0, partyA: venue, partyB: artist, start: T.later - 60, end: T.later,
      gate: { module: perks.target, perkId: 1 }, sweep: { recipients: [venue.address, artist.address], bps: [5000, 5000] },
    });
    await sign(gated, venue, artist);
    for (const who of [fan, outsider]) { await mint(who, U(20)); await approve(who, gated.ticket.target, U(20)); }
    await expectRevert("a non-member cannot buy a member-only ticket", () => gated.ticket.connect(outsider).buyTicket.staticCall(0));
    await send(() => gated.ticket.connect(fan).buyTicket(0));
    eq("a member can", await gated.ticket.ownerOf(1), fan.address);
  });

  // ── tour ──
  const tour = {};
  await section("Tour: terms, coverage and start", async () => {
    const receipt = await send(() => tourFactory.connect(agent).createTourShell(ethers.id("smoke-tour-" + t0), "ipfs://tour", ethers.id("tour")));
    tour.shell = await at("TourShell", findEvent(receipt, tourFactory, "TourShellCreated").args.tourShell);
    await send(() => settlementFactory.connect(agent).createModule(tour.shell.target, token.target, agent.address));
    tour.money = await at("TourSettlementEscrow", await settlementFactory.moduleOf(tour.shell.target));
    await send(() => coverageFactory.connect(agent).createCoverage(tour.shell.target, token.target));
    tour.cover = await at("TourCoverage", await coverageFactory.coverageOf(tour.shell.target));
    await send(() => tour.shell.connect(agent).registerSettlementModule(tour.money.target));
    await send(() => tour.shell.connect(agent).registerCoverageModule(tour.cover.target));

    async function tpa(who, name) {
      const r = await send(() => tour.shell.connect(agent).createTourParticipationAgreement({
        partyB: who.address, termsHash: ethers.id(name + t0), termsCID: "ipfs://" + name, effectiveFrom: 0, effectiveTo: 0, metaHash: Z32, metaCID: "", supersedes: ZA,
      }));
      const agreement = await at("TourParticipationAgreement", findEvent(r, tour.shell, "TPACreated").args.tpa);
      await send(() => agreement.connect(agent).sign());
      await send(() => agreement.connect(who).sign());
      return agreement;
    }
    tour.perShow = await tpa(band, "per-show");
    tour.wholeTour = await tpa(bandTwo, "whole-tour");

    await send(() => tour.cover.connect(agent).registerGuarantee(tour.wholeTour.target, U(30), T.later, ZA));
    await send(() => tour.cover.connect(bandTwo).signGuarantee(1));
    await send(() => tour.cover.connect(agent).signGuarantee(1));

    const terms = async (agreement, who, o) => ({
      artistMiniOrg: who.address, tourObligor: agent.address, model: 0, timing: 0, fixedAmount: U(20), percentageBps: 0, guaranteedFloor: 0,
      revenueBaseHash: ethers.id("base"), cancellationTermsHash: Z32, reserveRulesHash: Z32, showEligibilityHash: Z32, coverageDeadline: 0,
      termsVersionHash: await agreement.termsHash(), installmentAmount: 0, scheduleKind: 0, scheduleValue: 0, scheduleStart: 0, ...o,
    });
    for (const [agreement, who, o] of [[tour.perShow, band, {}], [tour.wholeTour, bandTwo, { model: 1, timing: 2, fixedAmount: U(30) }]]) {
      const t = await terms(agreement, who, o);
      await send(() => tour.money.connect(agent).registerArtistTPA(agreement.target, t));
      await send(() => tour.money.connect(who).signArtistTerms(agreement.target));
      await send(() => tour.money.connect(agent).signArtistTerms(agreement.target));
    }

    // a show that pays the tour $10
    tour.show = await createShow(showFactory, venue, {
      t0, name: "smoke-tour-show-" + t0, partyA: venue, partyB: agent, start: T.start, end: T.end,
      payoutRules: [{ to: tour.money.target, kind: 0, value: U(10), notBefore: T.end, isGuarantee: true }],
      sweep: { recipients: [venue.address, tour.money.target], bps: [10_000, 0] },
    });
    await sign(tour.show, venue, agent);
    await send(() => tour.money.connect(agent).registerShow(tour.show.show.target));
    for (const agreement of [tour.perShow, tour.wholeTour]) {
      const r = await send(() => tour.shell.connect(agent).linkShowToTPA(agreement.target, tour.show.show.target, Z32, ""));
      const edge = findEvent(r, tour.shell, "ShowLinkedPending").args.edgeIdParents;
      await send(() => registry.connect(venue).confirmEdge(edge));
      if (!(await registry.isEdgeActive(edge))) await send(() => registry.connect(agent).confirmEdge(edge));
      await send(() => tour.money.connect(agent).applyShow(agreement.target, tour.show.show.target, edge));
    }
    await mint(venue, U(10));
    await approve(venue, tour.show.escrow.target, U(10));
    await send(() => tour.show.escrow.connect(venue).deposit(U(10)));

    await expectRevert("the tour cannot start while its guarantee is uncovered", () => tour.shell.connect(agent).requestTourStart.staticCall());
    await mint(agent, U(30));
    await approve(agent, tour.cover.target, U(30));
    await send(() => tour.cover.connect(agent).depositCoverage(1, U(30)));
    await send(() => tour.shell.connect(agent).requestTourStart());
    eq("the covered tour starts", await tour.shell.state(), 1);
  });

  // ── everything that needs the shows to be over ──
  await waitUntil(T.end, "the shows to end");

  await section("Top-up money reaches the show", async () => {
    const before = await bal(band);
    await send(() => main_.escrow.connect(outsider).executeFinalSweep());
    eq("the band's top-up paid its discount beyond the cap", await main_.data.reserveOf(band.address), U(2.5) - U(0.5));
    check("the band was paid its share less what it funded", (await bal(band)) > before, `+${ethers.formatUnits((await bal(band)) - before, 6)}`);
    await send(() => main_.data.connect(band).withdrawReserve());
    eq("and takes back what was not needed", await main_.data.reserveOf(band.address), 0);
  });

  await section("Tour: settlement, shortfall, whole-tour pay and closing", async () => {
    const show = tour.show.show.target;
    await send(() => tour.show.escrow.connect(outsider).executeFinalSweep());
    await send(() => tour.money.settleShow(show));
    eq("the show paid $10 of the band's $20 minimum: $10 is owed", await tour.money.shortfallOwed(show, tour.perShow.target), U(10));
    await mint(agent, U(40));
    await approve(agent, tour.money.target, U(40));
    await send(() => tour.money.connect(outsider).collectShortfall(show, tour.perShow.target));
    await send(() => tour.money.releaseBandPayout(show, tour.perShow.target));
    eq("the band has its whole minimum", await tour.money.paid(show, tour.perShow.target), U(20));

    await send(() => tour.shell.connect(agent).beginSettlement());
    eq("whole-tour pay falls due when the tour settles", await tour.money.tourOwedNow(tour.wholeTour.target), U(30));
    const before = await bal(bandTwo);
    await send(() => tour.money.connect(outsider).releaseTourPay(tour.wholeTour.target));
    eq("and is paid", (await bal(bandTwo)) - before, U(30));
    await send(() => tour.shell.connect(outsider).closeTour());
    eq("anyone can close a tour that owes nothing", await tour.shell.state(), 3);
    await send(() => tour.cover.connect(agent).withdrawCoverage(1, U(30)));
    eq("the cover is returned", await bal(tour.cover.target), 0);
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed, ${txCount} transactions.`);
  if (failed.length) {
    console.log("Failed:\n" + failed.map((f) => `  - ${f.label}`).join("\n"));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
