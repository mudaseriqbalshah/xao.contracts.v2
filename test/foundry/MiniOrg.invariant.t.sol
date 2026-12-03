// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "../../contracts/libraries/XaoRoles.sol";
import "../../contracts/miniorg/MiniOrgWallet.sol";
import "../../contracts/miniorg/MiniOrgGrant.sol";
import "../../contracts/miniorg/MiniOrgFactory.sol";

/// Random people create, attach and end grants of every kind on one Mini-Org.
contract OrgHandler is Test {
    MiniOrgWallet public org;
    MiniOrgFactory public factory;

    address public boot = address(0xB007);          // the bootstrap admin
    address[] public actors;                        // people who can be given roles (not the bootstrap admin)
    address[] public made;                          // every grant created, attached or not

    bool public ownerRuleBroken;                    // an owner grant was added or ended against the rules

    bytes32[5] internal TYPES = [
        XaoRoles.OWNER_GRANT, XaoRoles.ADMIN_GRANT, XaoRoles.TREASURER_GRANT, XaoRoles.OPERATOR_GRANT, XaoRoles.MEMBER_GRANT
    ];
    bytes32[5] internal ROLES = [
        XaoRoles.ROLE_OWNER, XaoRoles.ROLE_ADMIN, XaoRoles.ROLE_TREASURER, XaoRoles.ROLE_OPERATOR, XaoRoles.ROLE_MEMBER
    ];

    constructor(MiniOrgWallet org_, MiniOrgFactory factory_) {
        org = org_; factory = factory_;
        for (uint160 i = 1; i <= 6; i++) actors.push(address(0xC000 + i));
    }

    function actorsLength() external view returns (uint256) { return actors.length; }
    function madeLength() external view returns (uint256) { return made.length; }

    function _caller(uint256 seed) internal view returns (address) {
        uint256 i = seed % (actors.length + 1);
        return i == actors.length ? boot : actors[i];
    }

    function make(uint256 callerSeed, uint256 kind, uint256 assigneeSeed) external {
        uint256 k = kind % 5;
        MiniOrgGrant.RoleAssignment[] memory a = new MiniOrgGrant.RoleAssignment[](1);
        a[0] = MiniOrgGrant.RoleAssignment(actors[assigneeSeed % actors.length], ROLES[k], 0);
        vm.prank(_caller(callerSeed));
        try factory.createGrant(address(org), TYPES[k], 0, 0, bytes32(0), "", a) returns (address g) {
            made.push(g);
        } catch {}
    }

    function attach(uint256 callerSeed, uint256 idx) external {
        if (made.length == 0) return;
        address g = made[idx % made.length];
        address caller = _caller(callerSeed);
        bool isOwnerGrant = MiniOrgGrant(g).grantType() == XaoRoles.OWNER_GRANT;
        bool allowed = _mayManage(caller, isOwnerGrant);
        vm.prank(caller);
        try org.addGrant(g) {
            if (!allowed) ownerRuleBroken = true;           // it went through for someone who may not
        } catch {}
    }

    function detach(uint256 callerSeed, uint256 idx) external {
        if (made.length == 0) return;
        address g = made[idx % made.length];
        address caller = _caller(callerSeed);
        bool isOwnerGrant = MiniOrgGrant(g).grantType() == XaoRoles.OWNER_GRANT;
        bool attached = org.isGrantEnabled(g);
        bool allowed = _mayManage(caller, isOwnerGrant);
        bool last = isOwnerGrant && org.ownerGrantCount() <= 1;
        vm.prank(caller);
        try org.disableGrant(g) {
            if (!attached || !allowed || last) ownerRuleBroken = true;
        } catch {}
    }

    // What the rules say, written out here and not taken from the org: owners (and the bootstrap
    // admin, until the first owner grant is attached) manage owner grants; admins and owners manage the rest.
    function _mayManage(address caller, bool ownerGrant) internal view returns (bool) {
        bool owner = org.hasRole(caller, XaoRoles.ROLE_OWNER);
        bool bootstrapAdmin = org.bootstrapMode() && caller == boot;
        if (ownerGrant) return owner || bootstrapAdmin;
        return owner || org.hasRole(caller, XaoRoles.ROLE_ADMIN) || bootstrapAdmin;
    }

    function pass(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 30 days));
    }
}

contract MiniOrgInvariants is Test {
    MiniOrgWallet org;
    MiniOrgFactory factory;
    OrgHandler handler;

    function setUp() public {
        vm.warp(1_000_000);
        factory = new MiniOrgFactory(address(new MiniOrgWallet()), address(new MiniOrgGrant()), address(0xBEEF));
        address boot = address(0xB007);
        address[] memory admins = new address[](1);
        admins[0] = boot;
        vm.prank(boot);
        org = MiniOrgWallet(factory.createMiniOrg(bytes32("org"), address(0), admins, bytes32(0), ""));
        handler = new OrgHandler(org, factory);
        targetContract(address(handler));
    }

    /// Once the first owner is in place, the org always has one: the last owner grant cannot be ended.
    function invariant_afterBootstrapThereIsAlwaysAnOwnerGrant() public view {
        if (!org.bootstrapMode()) assertGe(org.ownerGrantCount(), 1);
    }

    /// The bootstrap ends the moment the first owner grant is attached, and stays ended.
    function invariant_bootstrapEndsWithTheFirstOwner() public view {
        if (org.ownerGrantCount() >= 1) assertFalse(org.bootstrapMode());
    }

    /// The owner-grant counter is exactly the number of owner grants attached.
    function invariant_ownerGrantCountIsExact() public view {
        address[] memory grants = org.getGrants();
        uint256 n;
        for (uint256 i = 0; i < grants.length; i++) {
            if (MiniOrgGrant(grants[i]).grantType() == XaoRoles.OWNER_GRANT) n++;
        }
        assertEq(org.ownerGrantCount(), n);
    }

    /// Somebody actually holds the owner role once owners exist.
    function invariant_someoneHoldsTheOwnerRole() public view {
        if (org.bootstrapMode()) return;
        bool found;
        for (uint256 i = 0; i < handler.actorsLength(); i++) {
            if (org.isOwner(handler.actors(i))) { found = true; break; }
        }
        assertTrue(found);
    }

    /// The bootstrap admin has no power over grants after the first owner exists.
    function invariant_bootstrapAdminLosesPowerAfterTheFirstOwner() public view {
        if (!org.bootstrapMode()) {
            assertFalse(org.canManageOwnerGrants(handler.boot()));
            assertFalse(org.canManageNonOwnerGrants(handler.boot()));
        }
    }

    /// The grant list stays within its limit, and the list and the enabled flags agree.
    function invariant_grantListIsConsistent() public view {
        address[] memory grants = org.getGrants();
        assertLe(grants.length, org.MAX_GRANTS());
        for (uint256 i = 0; i < grants.length; i++) assertTrue(org.isGrantEnabled(grants[i]));
        uint256 enabled;
        for (uint256 i = 0; i < handler.madeLength(); i++) if (org.isGrantEnabled(handler.made(i))) enabled++;
        assertEq(enabled, grants.length);
    }

    /// Nobody added a grant, or ended one, that the rules do not allow, and no last owner grant was ended.
    function invariant_theGrantRulesHold() public view {
        assertFalse(handler.ownerRuleBroken());
    }
}
