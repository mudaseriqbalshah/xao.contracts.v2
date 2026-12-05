// scripts/flowWallet.js
const hre = require("hardhat");

/**
 * Local rehearsal of the Phase 2G money flow, in one story. Everything is deployed in-process;
 * nothing touches a live network (the script refuses to run on one).
 *
 *   A venue and a band, each a Mini-Org, play a show. The band has a member with a standing
 *   agreement. The band's owner sets the plan, its treasurer lets the splitter move the band's
 *   USDC, and after each show anyone can share what the band earned.
 *
 * It checks: the share of a normal show; a member left out of one show; a member who leaves after
 * a show started (still paid for that show, not for the next); money moved in by the owner is never
 * shared; sharing twice pays nothing; who may change the plan; the plan limit; and a Mini-Org
 * receiving and sending an NFT.
 *
 * Usage:   npx hardhat run scripts/flowWallet.js
 */

const { ethers } = hre;
const LOCAL = ["hardhat", "localhost"].includes(hre.network.name);
if (!LOCAL) {
  console.error("flowWallet.js is a local rehearsal only. Run it without --network.");
  process.exit(1);
}

const { time } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6);
const Z32 = ethers.ZeroHash;
const ZA = ethers.ZeroAddress;
const MAX64 = (1n << 64n) - 1n;
const DAY = 86_400;

const ROLE = { OPERATOR: ethers.id("ROLE_OPERATOR"), TREASURER: ethers.id("ROLE_TREASURER"), OWNER: ethers.id("ROLE_OWNER") };
const GRANT = { OWNER: ethers.id("OWNER_GRANT"), OPERATOR: ethers.id("OPERATOR_GRANT"), TREASURER: ethers.id("TREASURER_GRANT") };
const Stream = { Guarantee: 0, TicketRevenue: 1, Other: 5 };

// ─── REPORTING ───────────────────────────────────────────────────────────────
const results = [];
let txCount = 0;

function check(label, ok, detail = "") {
  results.push({ label, ok });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}
const eq = (label, actual, expected) => check(label, String(actual) === String(expected), `got ${actual}, want ${expected}`);

async function send(promise) {
  const receipt = await (await promise).wait();
  txCount++;
  return receipt;
}

// `name` is the custom error the call must revert with, so a check cannot pass for the wrong reason.
// The error is matched by its name or by its 4-byte selector (the node shows only the selector for
// errors of contracts it has no ABI for).
const errorInterfaces = [];
function errorSelector(name) {
  for (const iface of errorInterfaces) {
    try { return iface.getError(name).selector; } catch { /* not in this contract */ }
  }
  throw new Error(`unknown error ${name}`);
}

async function refused(label, promise, name) {
  try {
    await (await promise).wait();
    check(label, false, "did not revert");
  } catch (e) {
    const text = String(e.shortMessage || e.message || e);
    const matched = !name || text.includes(name) || text.includes(errorSelector(name));
    check(label, matched, name ? (matched ? `reverted with ${name}` : "reverted with something else: " + text.slice(0, 120)) : "reverted");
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

const at = (name, address) => ethers.getContractAt(name, address);

async function deploy(name, args = []) {
  const c = await (await ethers.getContractFactory(name)).deploy(...args);
  await c.waitForDeployment();
  txCount++;
  return c;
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

// ─── SHOWS ───────────────────────────────────────────────────────────────────
function showConfig(o) {
  const artistShare = o.sweep.recipients.reduce((s, r, i) => (r === o.partyB ? s + o.sweep.bps[i] : s), 0);
  return {
    showId: Z32,
    partyA: { wallet: o.partyA, role: 2, xaoUsername: "venue" },
    partyB: { wallet: o.partyB, role: 1, xaoUsername: "band" },
    dates: {
      announcementDate: o.t0, eventStartDate: o.start, eventEndDate: 0, loadInTime: o.start - 3600, doorsOpenTime: o.start - 1800,
      showStartTime: o.start, showEndTime: o.end, setTime: o.start, setLengthMinutes: 60, ticketsSaleDate: o.t0,
    },
    location: { venueName: "Rehearsal Hall", venueAddress: "1 Test St", radiusMiles: 50, radiusDays: 7 },
    tickets: {
      ticketsEnabled: true, totalCapacity: 100, salesTaxBPS: 0, taxReceiver: ZA, discountsEnabled: false,
      compTickets: 0, resalePartyABPS: 500, resalePartyBBPS: 500, resaleResellerBPS: 9_000,
    },
    financials: { guaranteeUSDC: U(1_000), guaranteePctBPS: 0, backendBPS: artistShare, barSplitBPS: 0, merchSplitBPS: 0 },
    promo: { eventName: o.name, flyerDNSLink: "ipns://flow", flyerCIDHash: ethers.id("flyer-" + o.name), riderIPFSCID: "ipfs://rider", ticketLegal: "ipfs://legal", genres: ["test"] },
    anchors: { legalTextHash: ethers.id("legal"), legalTextCID: "ipfs://legal", termsHash: ethers.id("terms-" + o.name), termsCID: "ipfs://t", showMetaHash: ethers.id("meta-" + o.name), showMetaCID: "ipfs://m" },
    reputation: { ticketPurchaseRepEnabled: false, attendanceRepEnabled: false, ticketPurchaseDomainId: 0, attendanceDomainId: 0, ticketPurchaseRepAmount: 0, attendanceRepAmount: 0 },
    arbitrationEnabled: false,
    tiers: [{
      ticketType: 2, customName: "General Admission", priceUSDC: U(20), quantity: 100, onSaleTimestamp: 0,
      partyAResaleBPS: 500, partyBResaleBPS: 500, resellerBPS: 9_000, image: "ipfs://ga", gateMode: 0, gateModule: ZA, gateId: 0, presaleFrom: 0,
    }],
    funding: [],
    payoutRules: [{ to: o.partyB, kind: 0, value: U(500), notBefore: o.t0 + DAY, isGuarantee: true }],
    sweep: o.sweep,
    cancelRules: [{ notAfter: MAX64, payBpsToPartyA: 10_000, payBpsToPartyB: 0, treasuryBps: 0 }],
    defaultCancelRefundBps: 10_000,
  };
}

// ─── MAIN ────────────────────────────────────────────────────────────────────
async function main() {
  const [, boss, venueOwner, venueOp, venueTreas, bandOwner, bandOp, bandTreas, member, outsider, partner] = await ethers.getSigners();
  console.log("\nXAO Phase 2G money flow, local rehearsal");

  // ── the system ──
  const registry = await deploy("GraphRegistry");
  const token = await deploy("MockERC20", ["Rehearsal USD", "rUSD", 6]);
  const showFactory = await deploy("ShowFactory", [
    boss.address, registry.target, token.target, boss.address,
    (await deploy("ShowInstance")).target, (await deploy("EventEscrow")).target,
    (await deploy("XAOTicketV2")).target, (await deploy("EntryValidator")).target,
  ]);
  const orgFactory = await deploy("MiniOrgFactory", [(await deploy("MiniOrgWallet")).target, (await deploy("MiniOrgGrant")).target, registry.target]);
  const agrFactory = await deploy("StandingAgreementFactory", [(await deploy("StandingAgreement")).target]);
  const splitter = await deploy("EarningsSplitter", [showFactory.target, registry.target]);
  const nft = await deploy("MockNFT721");
  errorInterfaces.push(splitter.interface, (await ethers.getContractFactory("MiniOrgWallet")).interface);

  // ── two Mini-Orgs ──
  async function buildOrg(salt, owner, operator, treasurer) {
    const receipt = await send(orgFactory.connect(boss).createMiniOrg(ethers.id(salt), ZA, [boss.address], Z32, ""));
    const wallet = await at("MiniOrgWallet", findEvent(receipt, orgFactory, "MiniOrgCreated").args.org);
    const attach = async (type, user, role) => {
      const r = await send(orgFactory.connect(boss).createGrant(wallet.target, type, 0, 0, Z32, "", [{ user: user.address, role, expiresAt: 0 }]));
      await send(wallet.connect(boss).addGrant(findEvent(r, orgFactory, "GrantCreated").args.grant));
    };
    await attach(GRANT.OPERATOR, operator, ROLE.OPERATOR);
    await attach(GRANT.TREASURER, treasurer, ROLE.TREASURER);
    await attach(GRANT.OWNER, owner, ROLE.OWNER);               // last: this ends the bootstrap
    return wallet;
  }
  const venue = await buildOrg("venue", venueOwner, venueOp, venueTreas);
  const band = await buildOrg("band", bandOwner, bandOp, bandTreas);
  const asParty = (org, who, target, fn, args = []) =>
    org.connect(who).executeAsParty(target.target, target.interface.encodeFunctionData(fn, args));

  // ── four shows, a day apart ──
  const t0 = (await ethers.provider.getBlock("latest")).timestamp;
  const shows = {};
  async function newShow(key, days) {
    const start = t0 + days * DAY;
    const cfg = showConfig({
      t0, name: key, partyA: venue.target, partyB: band.target, start, end: start + 7_200,
      sweep: { recipients: [venue.target, band.target], bps: [4_000, 6_000], notBefore: start + 7_200 },
    });
    const receipt = await send(showFactory.connect(venueOp).createShow(cfg));
    const ev = findEvent(receipt, showFactory, "ShowCreated");
    const b = { show: await at("ShowInstance", ev.args.showInstance), escrow: await at("EventEscrow", ev.args.escrow), start, end: start + 7_200 };
    await send(asParty(venue, venueOp, b.show, "signTerms"));
    await send(asParty(band, bandOwner, b.show, "signTerms"));
    // the venue funds the show: its treasurer allows the escrow, its operator deposits
    await send(token.mint(venue.target, U(1_000)));
    await send(venue.connect(venueTreas).approveERC20(token.target, b.escrow.target, U(1_000)));
    await send(asParty(venue, venueOp, b.escrow, "deposit", [U(1_000)]));
    shows[key] = b;
    return b;
  }
  await newShow("A", 30);       // a normal show
  await newShow("B", 31);       // the member is left out of this one
  await newShow("C", 32);       // the member leaves after it started
  await newShow("D", 33);       // after the member left

  // ── the band member's standing agreement, and the plan ──
  let agreement;
  await section("The band's plan", async () => {
    const init = {
      partyA: band.target, partyB: member.address, kind: 1, effectiveFrom: 0, effectiveTo: 0,
      termsHash: ethers.id("band-membership"), termsCID: "ipfs://m", supersedes: ZA,
      streams: [
        { stream: Stream.Guarantee, splits: [{ recipient: member.address, bps: 2_000 }, { recipient: band.target, bps: 8_000 }] },
        { stream: Stream.TicketRevenue, splits: [{ recipient: member.address, bps: 1_000 }, { recipient: band.target, bps: 9_000 }] },
      ],
      flatPayments: [], flags: [],
    };
    const receipt = await send(agrFactory.connect(member).createAgreement(init));
    agreement = await at("StandingAgreement", findEvent(receipt, agrFactory, "AgreementCreated").args.agreement);
    await send(asParty(band, bandOwner, agreement, "sign"));
    await send(agreement.connect(member).sign());
    eq("the agreement is active once the band and the member signed", await agreement.status(), 1);

    await refused("the band's operator cannot change the plan", splitter.connect(bandOp).addAgreement(band.target, agreement.target), "NotPlanAuthority");
    await refused("the band's treasurer cannot change the plan", splitter.connect(bandTreas).addAgreement(band.target, agreement.target), "NotPlanAuthority");
    await refused("a stranger cannot change the plan", splitter.connect(outsider).addAgreement(band.target, agreement.target), "NotPlanAuthority");
    await send(splitter.connect(bandOwner).addAgreement(band.target, agreement.target));
    eq("the band's owner adds the agreement: 2 payments in the plan", await splitter.activePayments(band.target), 2);

    await send(splitter.connect(bandOwner).excludeForShow(band.target, shows.B.escrow.target, agreement.target));
  });

  const sweepAndShare = async (key) => {
    const b = shows[key];
    await time.increaseTo(b.end + 1);
    await send(b.escrow.connect(outsider).executeFinalSweep());
    return splitter.connect(outsider).distribute(band.target, b.escrow.target);
  };
  const bal = (who) => token.balanceOf(who.address || who.target || who);

  await section("Show A: a normal show", async () => {
    await refused("sharing waits for the show to start", splitter.connect(outsider).distribute(band.target, shows.A.escrow.target), "ShowNotStarted");

    // the show is played and paid out, but the band's treasurer has not allowed the splitter yet
    await time.increaseTo(shows.A.end + 1);
    await send(shows.A.escrow.connect(outsider).executeFinalSweep());
    await refused("without the treasurer's allowance, sharing cannot take the band's money", splitter.connect(outsider).distribute(band.target, shows.A.escrow.target), "PullFailed");
    eq("and nothing is marked as shared", await splitter.distributed(band.target, shows.A.escrow.target, Stream.Guarantee), 0);
    await send(band.connect(bandTreas).approveERC20(token.target, splitter.target, ethers.MaxUint256));
    await send(splitter.connect(outsider).distribute(band.target, shows.A.escrow.target));
    eq("the band earned $800 ($500 guarantee + $300 of the sweep) and shared $130 with the member", await bal(member), U(130));
    eq("the band kept $670", await bal(band), U(670));
    eq("the splitter keeps nothing", await bal(splitter), 0);

    await send(splitter.connect(outsider).distribute(band.target, shows.A.escrow.target));
    eq("sharing the same show again pays nothing more", await bal(member), U(130));

    await send(token.mint(band.target, U(5_000)));
    await send(splitter.connect(outsider).distribute(band.target, shows.A.escrow.target));
    eq("money the band's owner moved in is never shared", await bal(member), U(130));
  });

  await section("Show B: the member is left out", async () => {
    await send(await sweepAndShare("B"));
    eq("the member got nothing from show B", await bal(member), U(130));
  });

  await section("Show C: the member leaves after the show started", async () => {
    await time.increaseTo(shows.C.start + 60);
    await send(asParty(band, bandOwner, agreement, "terminate", ["ipfs://left"]));
    await refused("the band cannot leave someone out of a show that has started", splitter.connect(bandOwner).excludeForShow(band.target, shows.C.escrow.target, agreement.target), "ShowAlreadyStarted");
    await send(await sweepAndShare("C"));
    eq("the member is still paid their share of show C", await bal(member), U(260));
  });

  await section("Show D: after the member left", async () => {
    await send(await sweepAndShare("D"));
    eq("nothing is shared with the member for show D", await bal(member), U(260));
  });

  await section("The plan limit", async () => {
    const heavy = (n) => [Stream.Guarantee, Stream.TicketRevenue].map((stream) => ({
      stream,
      splits: [...Array.from({ length: n }, () => ({ recipient: ethers.Wallet.createRandom().address, bps: 1 })), { recipient: band.target, bps: 10_000 - n }],
    }));
    const make = async (n) => {
      const receipt = await send(agrFactory.connect(partner).createAgreement({
        partyA: band.target, partyB: partner.address, kind: 1, effectiveFrom: 0, effectiveTo: 0,
        termsHash: ethers.id("heavy" + n + Math.random()), termsCID: "", supersedes: ZA, streams: heavy(n), flatPayments: [], flags: [],
      }));
      const ag = await at("StandingAgreement", findEvent(receipt, agrFactory, "AgreementCreated").args.agreement);
      await send(asParty(band, bandOwner, ag, "sign"));
      await send(ag.connect(partner).sign());
      return ag;
    };
    for (let i = 0; i < 3; i++) await send(splitter.connect(bandOwner).addAgreement(band.target, (await make(19)).target));   // 3 x 38 = 114, plus 2
    eq("114 + 2 payments are in the plan", await splitter.activePayments(band.target), 116);
    await refused("one more agreement that would pass 150 payments is refused", splitter.connect(bandOwner).addAgreement(band.target, (await make(19)).target), "PlanTooHeavy");
  });

  await section("The band holds and sends an NFT", async () => {
    await send(nft.safeMint(band.target, 1));
    eq("the band's wallet received the NFT with a safe transfer", await nft.ownerOf(1), band.target);
    await refused("the band's operator cannot send it out", band.connect(bandOp).transferERC721(nft.target, partner.address, 1), "NotAuthorized");
    await send(band.connect(bandTreas).transferERC721(nft.target, partner.address, 1));
    eq("the band's treasurer sends it out", await nft.ownerOf(1), partner.address);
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
