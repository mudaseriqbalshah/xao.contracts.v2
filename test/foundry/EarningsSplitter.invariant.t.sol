// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../../contracts/interfaces/IEarnings.sol";
import "../../contracts/agreements/EarningsSplitter.sol";
import "../../contracts/agreements/StandingAgreement.sol";
import "../../contracts/agreements/StandingAgreementFactory.sol";
import "../../contracts/mocks/MockBlockableERC20.sol";

// Stand-ins for the show side: just what the splitter asks.
contract FakeShowFactory {
    mapping(address => bool) public isEscrow;
    function add(address a) external { isEscrow[a] = true; }
}

contract FakeShow {
    uint64 public showStartTime;
    constructor(uint64 t) { showStartTime = t; }
}

contract FakeEscrow {
    address public show;
    address public payoutToken;
    mapping(address => mapping(uint8 => uint256)) public earned;

    constructor(address show_, address token_) { show = show_; payoutToken = token_; }

    function earnedBy(address r, Stream s) external view returns (uint256) { return earned[r][uint8(s)]; }
    function add(address r, uint8 s, uint256 a) external { earned[r][s] += a; }
}

/// Does random things to a splitter: new agreements, plan changes, earnings, extra money moved in,
/// token refusals, allowance on and off, time passing, and `distribute` and `claim` from anyone.
contract SplitterHandler is Test {
    EarningsSplitter public sp;
    MockBlockableERC20 public token;
    FakeEscrow public escrow;
    StandingAgreementFactory public agrFactory;

    address public payee = address(0xFA11);
    address[] public pool;                  // every address that can be paid
    address[] public agreements;
    uint64 public start;

    uint256 public ghostEarned;
    uint256 public ghostMinted;
    uint256[6] public lastDistributed;
    bool public allowanceOn;
    bool public unexpectedRevert;           // set if a funded, started show's distribute failed

    constructor(EarningsSplitter sp_, MockBlockableERC20 token_, FakeEscrow escrow_, StandingAgreementFactory f_, uint64 start_) {
        sp = sp_; token = token_; escrow = escrow_; agrFactory = f_; start = start_;
        for (uint160 i = 1; i <= 6; i++) pool.push(address(0xA000 + i));
    }

    function poolLength() external view returns (uint256) { return pool.length; }

    // ─── plan ───────────────────────────────────────────────────────────────

    function createAndAdd(uint256 seed) external {
        address member = pool[seed % pool.length];
        uint256 k = 1 + (seed >> 8) % 3;                         // streams in the agreement
        StandingAgreement.StreamConfig[] memory streams = new StandingAgreement.StreamConfig[](k);
        for (uint256 i = 0; i < k; i++) {
            uint256 m = 1 + uint256(keccak256(abi.encode(seed, i, "m"))) % 5;      // recipients besides the payee
            StandingAgreement.Split[] memory splits = new StandingAgreement.Split[](m + 1);
            uint256 left = 10_000;
            for (uint256 j = 0; j < m; j++) {
                uint256 r = uint256(keccak256(abi.encode(seed, i, j)));
                uint256 bps = 1 + r % (10_000 / (m + 1));
                splits[j] = StandingAgreement.Split(pool[(r >> 16) % pool.length], uint16(bps));
                left -= bps;
            }
            splits[m] = StandingAgreement.Split(payee, uint16(left));
            streams[i].stream = Stream(uint8((seed + i) % 6));
            streams[i].splits = splits;
        }

        StandingAgreement.AgreementInit memory init = StandingAgreement.AgreementInit({
            partyA: payee, partyB: member, kind: StandingAgreement.AgreementKind.Membership,
            effectiveFrom: 0, effectiveTo: 0, termsHash: keccak256(abi.encode(seed, agreements.length)),
            termsCID: "", supersedes: address(0), streams: streams,
            flatPayments: new StandingAgreement.FlatPayment[](0), flags: new bytes32[](0)
        });
        vm.prank(payee);
        address ag = agrFactory.createAgreement(init);
        vm.prank(payee); StandingAgreement(ag).sign();
        vm.prank(member); StandingAgreement(ag).sign();

        vm.prank(payee);
        try sp.addAgreement(payee, ag) { agreements.push(ag); } catch {}
    }

    function removeOne(uint256 seed) external {
        if (agreements.length == 0) return;
        vm.prank(payee);
        try sp.removeAgreement(payee, agreements[seed % agreements.length]) {} catch {}
    }

    function excludeOne(uint256 seed) external {
        if (agreements.length == 0) return;
        vm.prank(payee);
        try sp.excludeForShow(payee, address(escrow), agreements[seed % agreements.length]) {} catch {}
    }

    // ─── money ──────────────────────────────────────────────────────────────

    function earn(uint256 streamSeed, uint256 amount) external {
        amount = bound(amount, 0, 1e12);
        escrow.add(payee, uint8(streamSeed % 6), amount);
        token.mint(payee, amount);
        ghostEarned += amount;
        ghostMinted += amount;
    }

    function moveMoneyIn(uint256 amount) external {            // not an earning: nothing may share it
        amount = bound(amount, 0, 1e12);
        token.mint(payee, amount);
        ghostMinted += amount;
    }

    function allowance(bool on) external {
        allowanceOn = on;
        vm.prank(payee);
        token.approve(address(sp), on ? type(uint256).max : 0);
    }

    function block_(uint256 seed, bool on) external {
        token.setBlocked(pool[seed % pool.length], on);
    }

    function pass(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 2 days));
    }

    // ─── anyone ─────────────────────────────────────────────────────────────

    function distribute(uint256 callerSeed) external {
        // When the show has started, the payee allows it and holds more than is still to be shared,
        // nothing may stop the call.
        uint256 stillToShare;
        for (uint8 s = 0; s < 6; s++) {
            uint256 e = escrow.earned(payee, s);
            uint256 d = sp.distributed(payee, address(escrow), s);
            if (e > d) stillToShare += e - d;
        }
        bool funded = allowanceOn && block.timestamp >= start && token.balanceOf(payee) >= stillToShare;

        vm.prank(pool[callerSeed % pool.length]);
        try sp.distribute(payee, address(escrow)) {} catch { if (funded) unexpectedRevert = true; }
        for (uint8 s = 0; s < 6; s++) {
            uint256 d = sp.distributed(payee, address(escrow), s);
            assertGe(d, lastDistributed[s], "the shared-so-far ledger went down");
            lastDistributed[s] = d;
        }
    }

    function claim(uint256 seed) external {
        vm.prank(pool[seed % pool.length]);
        try sp.claim(address(token)) {} catch {}
    }
}

contract EarningsSplitterInvariants is Test {
    EarningsSplitter sp;
    MockBlockableERC20 token;
    FakeEscrow escrow;
    SplitterHandler handler;

    function setUp() public {
        vm.warp(1_000_000);
        uint64 start = uint64(block.timestamp + 1 days);

        FakeShowFactory factory = new FakeShowFactory();
        FakeShow show = new FakeShow(start);
        token = new MockBlockableERC20();
        escrow = new FakeEscrow(address(show), address(token));
        factory.add(address(escrow));

        sp = new EarningsSplitter(address(factory), address(0xBEEF));
        StandingAgreementFactory agrFactory = new StandingAgreementFactory(address(new StandingAgreement()));
        handler = new SplitterHandler(sp, token, escrow, agrFactory, start);

        targetContract(address(handler));
    }

    function _out() internal view returns (uint256) {
        return handler.ghostMinted() - token.balanceOf(handler.payee());     // only the splitter can pull from the payee
    }

    /// What left the payee never exceeds what the escrow said it earned.
    function invariant_nothingLeavesThePayeeBeyondItsEarnings() public view {
        assertLe(_out(), handler.ghostEarned());
    }

    /// ...and never exceeds what the splitter has marked as dealt with.
    function invariant_nothingLeavesBeyondTheLedger() public view {
        uint256 ledger;
        for (uint8 s = 0; s < 6; s++) ledger += sp.distributed(handler.payee(), address(escrow), s);
        assertLe(_out(), ledger);
    }

    /// The ledger never runs ahead of the escrow's own record.
    function invariant_ledgerNeverAheadOfTheEscrow() public view {
        for (uint8 s = 0; s < 6; s++) {
            assertLe(sp.distributed(handler.payee(), address(escrow), s), escrow.earned(handler.payee(), s));
        }
    }

    /// No token is created or lost: everyone's balances add up to what was minted.
    function invariant_everyUnitIsSomewhere() public view {
        uint256 sum = token.balanceOf(handler.payee()) + token.balanceOf(address(sp));
        for (uint256 i = 0; i < handler.poolLength(); i++) sum += token.balanceOf(handler.pool(i));
        assertEq(sum, handler.ghostMinted());
    }

    /// The splitter keeps only what it owes to recipients who could not be paid.
    function invariant_splitterHoldsExactlyWhatIsUnclaimed() public view {
        uint256 owed;
        for (uint256 i = 0; i < handler.poolLength(); i++) owed += sp.unclaimed(address(token), handler.pool(i));
        assertEq(token.balanceOf(address(sp)), owed);
    }

    /// A started show whose payee allows it and holds the money can always be shared.
    function invariant_distributeNeverFailsWhenFunded() public view {
        assertFalse(handler.unexpectedRevert());
    }

    /// The plan stays inside its limits, so one `distribute` always fits one transaction.
    function invariant_planStaysInsideItsLimits() public view {
        address p = handler.payee();
        assertLe(sp.activePayments(p), sp.MAX_PLAN_PAYMENTS());
        assertLe(sp.activeEntryCount(p), sp.MAX_ACTIVE_ENTRIES());
        assertLe(sp.getEntries(p).length, sp.MAX_ENTRIES());
    }
}
