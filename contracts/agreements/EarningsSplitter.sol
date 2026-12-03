// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../interfaces/IEarnings.sol";
import "../interfaces/IShowBundle.sol";
import "../interfaces/IGraphRegistry.sol";
import "../interfaces/IMiniOrg.sol";
import "../libraries/XaoRoles.sol";
import "./StandingAgreement.sol";

/// @title EarningsSplitter — shares what a wallet earned from a show, by its standing agreements (Phase 2G)
/// @notice A band, venue or person (the "payee" W) is paid by a show's escrow. This
///         contract takes the part that belongs to other people out of W's wallet
///         and sends it to them, following the splits written in W's standing
///         agreements. W keeps the rest. Nobody has to press a button for each
///         payment: anyone may call `distribute`, and it can only do what the
///         plan says.
///
/// @dev How it works
///        1. W approves this contract to move the payout token (once).
///        2. W's plan lists its default agreements. For one show the plan can drop
///           an agreement (`excludeForShow`) or add a fill-in (`addFillIn`).
///        3. After the show starts, `distribute(W, escrow)` reads what the escrow
///           says W has earned (IEarningsSource), subtracts what was already shared,
///           and shares the new part. Money W received from anywhere else (moved in
///           by its owner, sent by a stranger) is never in that count, so it is
///           never shared.
///
///      Everything is judged at the show's start time: an agreement counts if it was
///      in effect then (see StandingAgreement.wasInEffectAt) and was in the plan then.
///      So a member who leaves after the show still gets their share, nobody can be
///      added to a show that already started, and changing the plan only affects
///      shows that have not started.
///
///      Each agreement gives every recipient (except W) `bps` of the new earnings of
///      its stream. If the agreements together would give out more than the earnings,
///      later ones in the plan are cut down, so W is never asked for more than it
///      earned. Whatever is left, including rounding dust, stays with W.
///
///      Immutable, no admin, no upgrade. It holds tokens only while it sends them,
///      and for a recipient whose token transfer fails (until that recipient claims).
contract EarningsSplitter is ReentrancyGuard {

    error ZeroAddress();
    error NotPlanAuthority();
    error NotAnOfficialEscrow();
    error NotAPartyOfAgreement();
    error AlreadyInPlan();
    error NotInPlan();
    error PlanFull();
    error TooManyActiveAgreements();
    error TooManyFillIns();
    error PlanTooHeavy();
    error ShowAlreadyStarted();
    error ShowNotStarted();
    error NoStartTime();
    error AlreadyAdded();
    error EdgeNotActive();
    error PullFailed();
    error NothingToClaim();

    uint256 public constant MAX_ENTRIES          = 50;   // every agreement ever put in a plan (removed ones stay for history)
    uint256 public constant MAX_ACTIVE_ENTRIES   = 20;   // in the plan right now
    uint256 public constant MAX_FILL_INS_PER_SHOW = 10;
    uint256 public constant STREAM_COUNT         = 6;
    /// @notice The most payments one `distribute` call can ever have to make for a payee's plan
    ///         (defaults) and for one show's fill-ins. A payment is one split to one recipient in
    ///         one stream. The limits keep `distribute` far inside one transaction's gas, even
    ///         with a token that costs more than a plain one (measured: about 40,000 gas each
    ///         with a plain token, so 200 payments are about 8,000,000 of the 16,777,216 cap).
    uint256 public constant MAX_PLAN_PAYMENTS    = 150;
    uint256 public constant MAX_FILL_IN_PAYMENTS = 50;
    uint256 internal constant MAX_SPLITS         = 20;   // StandingAgreement.MAX_SPLITS_PER_STREAM

    struct Entry {
        address agreement;
        uint64  addedAt;
        uint64  removedAt;      // 0 = still in the plan
        uint16  payments;       // splits to other recipients, over all streams
    }

    IShowFactoryLike public immutable showFactory;
    IGraphRegistry   public immutable registry;

    mapping(address => Entry[]) internal _entries;                          // payee => default agreements
    mapping(address => uint256) public activeEntryCount;                    // payee => entries with removedAt == 0
    mapping(address => uint256) public activePayments;                      // payee => payments of the entries with removedAt == 0
    mapping(address => mapping(address => uint256)) public fillInPayments;  // payee => escrow => payments of its fill-ins
    mapping(address => mapping(address => mapping(address => bool))) public excluded;   // payee => escrow => agreement
    mapping(address => mapping(address => address[])) internal _fillIns;    // payee => escrow => agreements

    /// @notice How much of each stream's earnings from an escrow has been dealt with.
    mapping(address => mapping(address => mapping(uint8 => uint256))) public distributed;   // payee => escrow => stream

    mapping(address => mapping(address => uint256)) public unclaimed;       // token => recipient => amount

    event AgreementAdded(address indexed payee, address indexed agreement);
    event AgreementRemoved(address indexed payee, address indexed agreement);
    /// @dev Names the other party of the agreement (the member), so an app can tell them.
    event AgreementExcluded(
        address indexed payee, address indexed escrow, address indexed agreement, address otherParty
    );
    event FillInAdded(
        address indexed payee, address indexed escrow, address indexed agreement, address otherParty
    );
    event Shared(
        address indexed payee, address indexed escrow, uint8 stream, address indexed recipient, uint256 amount
    );
    event Distributed(
        address indexed payee, address indexed escrow, uint8 stream, uint256 earnedNow, uint256 sharedOut
    );
    event PaymentHeld(address indexed token, address indexed recipient, uint256 amount);
    event Claimed(address indexed token, address indexed recipient, uint256 amount);

    constructor(address showFactory_, address registry_) {
        if (showFactory_ == address(0) || registry_ == address(0)) revert ZeroAddress();
        showFactory = IShowFactoryLike(showFactory_);
        registry    = IGraphRegistry(registry_);
    }

    // ─── WHO MAY CHANGE A PLAN ────────────────────────────────────────────

    /// @notice The payee itself, or, if the payee is a Mini-Org, anyone it gives the
    ///         owner or admin role. Treasurers and operators cannot change the plan.
    function isPlanAuthority(address payee, address who) public view returns (bool) {
        if (who == payee) return true;
        if (payee.code.length == 0) return false;
        return _hasRole(payee, who, XaoRoles.ROLE_OWNER) || _hasRole(payee, who, XaoRoles.ROLE_ADMIN);
    }

    modifier onlyPlanAuthority(address payee) {
        if (!isPlanAuthority(payee, msg.sender)) revert NotPlanAuthority();
        _;
    }

    // ─── THE PLAN ─────────────────────────────────────────────────────────

    /// @notice Put an agreement in the payee's plan. It applies to every show that
    ///         starts after this moment. The payee must be a party of the agreement.
    function addAgreement(address payee, address agreement) external onlyPlanAuthority(payee) {
        _requirePartyOf(payee, agreement);
        Entry[] storage list = _entries[payee];
        uint256 n = list.length;
        for (uint256 i = 0; i < n; i++) {
            if (list[i].agreement == agreement && list[i].removedAt == 0) revert AlreadyInPlan();
        }
        if (n >= MAX_ENTRIES) revert PlanFull();
        if (activeEntryCount[payee] >= MAX_ACTIVE_ENTRIES) revert TooManyActiveAgreements();

        uint256 payments = _paymentCount(agreement, payee);
        if (activePayments[payee] + payments > MAX_PLAN_PAYMENTS) revert PlanTooHeavy();

        list.push(Entry(agreement, uint64(block.timestamp), 0, uint16(payments)));
        activeEntryCount[payee]++;
        activePayments[payee] += payments;
        emit AgreementAdded(payee, agreement);
    }

    /// @notice Take an agreement out of the plan. Shows that already started still
    ///         use it; shows that start later do not.
    function removeAgreement(address payee, address agreement) external onlyPlanAuthority(payee) {
        Entry[] storage list = _entries[payee];
        uint256 n = list.length;
        for (uint256 i = 0; i < n; i++) {
            if (list[i].agreement == agreement && list[i].removedAt == 0) {
                list[i].removedAt = uint64(block.timestamp);
                activeEntryCount[payee]--;
                activePayments[payee] -= list[i].payments;
                emit AgreementRemoved(payee, agreement);
                return;
            }
        }
        revert NotInPlan();
    }

    /// @notice Leave a plan agreement out of one show that has not started. The
    ///         other party of the agreement does not need to agree; the event names them.
    function excludeForShow(address payee, address escrow, address agreement) external onlyPlanAuthority(payee) {
        _requireNotStarted(escrow);
        if (!_inPlanNow(payee, agreement)) revert NotInPlan();
        excluded[payee][escrow][agreement] = true;
        emit AgreementExcluded(payee, escrow, agreement, _otherParty(agreement, payee));
    }

    /// @notice Add an agreement to one show that has not started, for example a
    ///         fill-in for a member who is leaving that show out. The agreement must
    ///         already be linked to the show (APPLIES_TO) in the graph and confirmed
    ///         by every party, so the show's parties agreed to it too.
    /// @param edgeMetaHash the metaHash the APPLIES_TO link was registered with
    function addFillIn(address payee, address escrow, address agreement, bytes32 edgeMetaHash)
        external
        onlyPlanAuthority(payee)
    {
        address show = _requireNotStarted(escrow);
        _requirePartyOf(payee, agreement);

        bytes32 edgeId = registry.computeEdgeId(agreement, show, IGraphRegistry.EdgeType.APPLIES_TO, edgeMetaHash);
        if (!registry.isEdgeActive(edgeId)) revert EdgeNotActive();

        address[] storage list = _fillIns[payee][escrow];
        uint256 n = list.length;
        for (uint256 i = 0; i < n; i++) {
            if (list[i] == agreement) revert AlreadyAdded();
        }
        if (n >= MAX_FILL_INS_PER_SHOW) revert TooManyFillIns();
        uint256 payments = _paymentCount(agreement, payee);
        if (fillInPayments[payee][escrow] + payments > MAX_FILL_IN_PAYMENTS) revert PlanTooHeavy();
        fillInPayments[payee][escrow] += payments;
        list.push(agreement);
        emit FillInAdded(payee, escrow, agreement, _otherParty(agreement, payee));
    }

    // ─── SHARING ──────────────────────────────────────────────────────────

    /// @notice Share what `payee` has earned from `escrow` since the last time.
    ///         Anyone can call it. Only works once the show has started, because the
    ///         plan is read as it was at the start. Reverts, and changes nothing,
    ///         if the payee's wallet cannot cover the shares (no allowance or not
    ///         enough tokens); it can be called again later.
    function distribute(address payee, address escrow) external nonReentrant {
        if (!showFactory.isEscrow(escrow)) revert NotAnOfficialEscrow();
        address show = IAgreementEscrowLike(escrow).show();
        uint64 start = IShowInstanceLike(show).showStartTime();
        if (start == 0) revert NoStartTime();
        if (block.timestamp < start) revert ShowNotStarted();
        address token = IAgreementEscrowLike(escrow).payoutToken();

        address[] memory agreements = _agreementsAt(payee, escrow, start);

        // Worst case every agreement has 20 splits in each of 6 streams.
        uint256 cap = agreements.length * MAX_SPLITS * STREAM_COUNT;
        address[] memory to  = new address[](cap);
        uint256[] memory amt = new uint256[](cap);
        uint8[]   memory str = new uint8[](cap);
        uint256 count;
        uint256 total;

        for (uint8 s = 0; s < STREAM_COUNT; s++) {
            uint256 earned = IEarningsSource(escrow).earnedBy(payee, Stream(s));
            uint256 done   = distributed[payee][escrow][s];
            if (earned <= done) continue;
            uint256 fresh = earned - done;
            distributed[payee][escrow][s] = earned;

            uint256 left = fresh;
            for (uint256 a = 0; a < agreements.length && left != 0; a++) {
                StandingAgreement.Split[] memory splits = StandingAgreement(agreements[a]).getStreamSplits(Stream(s));
                for (uint256 j = 0; j < splits.length && left != 0; j++) {
                    if (splits[j].recipient == payee) continue;     // W keeps its own share
                    uint256 part = fresh * splits[j].bps / 10_000;
                    if (part > left) part = left;
                    if (part == 0) continue;
                    left -= part;
                    to[count] = splits[j].recipient; amt[count] = part; str[count] = s;
                    count++;
                    total += part;
                }
            }
            emit Distributed(payee, escrow, s, fresh, fresh - left);
        }

        if (total == 0) return;

        _pull(token, payee, total);
        for (uint256 i = 0; i < count; i++) {
            emit Shared(payee, escrow, str[i], to[i], amt[i]);
            if (!_tryTransfer(token, to[i], amt[i])) {
                unclaimed[token][to[i]] += amt[i];
                emit PaymentHeld(token, to[i], amt[i]);
            }
        }
    }

    /// @notice Take what was held for you because the token refused a transfer.
    function claim(address token) external nonReentrant {
        uint256 amount = unclaimed[token][msg.sender];
        if (amount == 0) revert NothingToClaim();
        unclaimed[token][msg.sender] = 0;
        if (!_tryTransfer(token, msg.sender, amount)) {
            unclaimed[token][msg.sender] = amount;
            revert NothingToClaim();
        }
        emit Claimed(token, msg.sender, amount);
    }

    // ─── VIEWS ────────────────────────────────────────────────────────────

    function getEntries(address payee) external view returns (Entry[] memory) {
        return _entries[payee];
    }

    function getFillIns(address payee, address escrow) external view returns (address[] memory) {
        return _fillIns[payee][escrow];
    }

    /// @notice The agreements `distribute` would use for this payee and show: the plan
    ///         as it was at the show's start, minus exclusions, plus fill-ins, keeping
    ///         only agreements that were in effect then.
    function agreementsFor(address payee, address escrow) external view returns (address[] memory) {
        address show = IAgreementEscrowLike(escrow).show();
        uint64 start = IShowInstanceLike(show).showStartTime();
        return _agreementsAt(payee, escrow, start);
    }

    // ─── INTERNAL ─────────────────────────────────────────────────────────

    function _agreementsAt(address payee, address escrow, uint64 start) internal view returns (address[] memory out) {
        Entry[] storage list = _entries[payee];
        address[] storage fills = _fillIns[payee][escrow];
        address[] memory tmp = new address[](list.length + fills.length);
        uint256 n;

        for (uint256 i = 0; i < list.length; i++) {
            Entry storage e = list[i];
            if (e.addedAt > start) continue;
            if (e.removedAt != 0 && e.removedAt <= start) continue;
            if (excluded[payee][escrow][e.agreement]) continue;
            if (!_wasInEffectAt(e.agreement, start)) continue;
            tmp[n++] = e.agreement;
        }
        for (uint256 i = 0; i < fills.length; i++) {
            address f = fills[i];
            bool dup;
            for (uint256 j = 0; j < n; j++) {
                if (tmp[j] == f) { dup = true; break; }
            }
            if (dup || !_wasInEffectAt(f, start)) continue;
            tmp[n++] = f;
        }

        out = new address[](n);
        for (uint256 i = 0; i < n; i++) out[i] = tmp[i];
    }

    /// @dev How many payments an agreement can make for `payee` in one `distribute`: its splits to
    ///      anyone but the payee, over all streams. An agreement's splits never change.
    function _paymentCount(address agreement, address payee) internal view returns (uint256 count) {
        for (uint8 s = 0; s < STREAM_COUNT; s++) {
            StandingAgreement.Split[] memory splits = StandingAgreement(agreement).getStreamSplits(Stream(s));
            for (uint256 j = 0; j < splits.length; j++) {
                if (splits[j].recipient != payee) count++;
            }
        }
    }

    function _inPlanNow(address payee, address agreement) internal view returns (bool) {
        Entry[] storage list = _entries[payee];
        for (uint256 i = 0; i < list.length; i++) {
            if (list[i].agreement == agreement && list[i].removedAt == 0) return true;
        }
        return false;
    }

    /// @dev An agreement that cannot answer (an older version, or not an agreement) is skipped.
    function _wasInEffectAt(address agreement, uint64 t) internal view returns (bool) {
        if (agreement.code.length == 0) return false;
        (bool ok, bytes memory data) = agreement.staticcall(
            abi.encodeCall(StandingAgreement.wasInEffectAt, (t))
        );
        return ok && data.length >= 32 && abi.decode(data, (bool));
    }

    function _requireNotStarted(address escrow) internal view returns (address show) {
        if (!showFactory.isEscrow(escrow)) revert NotAnOfficialEscrow();
        show = IAgreementEscrowLike(escrow).show();
        uint64 start = IShowInstanceLike(show).showStartTime();
        if (start == 0) revert NoStartTime();
        if (block.timestamp >= start) revert ShowAlreadyStarted();
    }

    function _requirePartyOf(address payee, address agreement) internal view {
        if (agreement.code.length == 0) revert NotAPartyOfAgreement();
        StandingAgreement a = StandingAgreement(agreement);
        if (a.partyA() != payee && a.partyB() != payee) revert NotAPartyOfAgreement();
    }

    function _otherParty(address agreement, address payee) internal view returns (address) {
        StandingAgreement a = StandingAgreement(agreement);
        return a.partyA() == payee ? a.partyB() : a.partyA();
    }

    function _hasRole(address payee, address who, bytes32 role) internal view returns (bool) {
        (bool ok, bytes memory data) = payee.staticcall(
            abi.encodeCall(IMiniOrgWallet.hasRole, (who, role))
        );
        return ok && data.length >= 32 && abi.decode(data, (bool));
    }

    function _pull(address token, address from, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeCall(IERC20.transferFrom, (from, address(this), amount))
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert PullFailed();
    }

    function _tryTransfer(address token, address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (data.length == 0 || abi.decode(data, (bool)));
    }
}
