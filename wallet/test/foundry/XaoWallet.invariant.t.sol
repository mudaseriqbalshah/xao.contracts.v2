// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Test.sol";
import "../../contracts/XaoWallet.sol";
import "../../contracts/XaoWalletFactory.sol";
import "../../contracts/XaoPasskeyVerifier.sol";

/// Anyone tries the owner-only functions: the owner, the EntryPoint, the wallet itself, and strangers.
contract WalletHandler is Test {
    XaoWallet public wallet;
    XaoWallet public otherImplementation;
    address public verifier;

    address constant ENTRY_POINT = 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108;
    bytes32 constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    address[] public actors;
    bool public unauthorizedChange;         // something changed for a caller that is not allowed

    constructor(XaoWallet wallet_, XaoWallet other_, address verifier_, address owner_) {
        wallet = wallet_; otherImplementation = other_; verifier = verifier_;
        actors.push(owner_);                                      // the first owner
        actors.push(address(0xE002));
        actors.push(address(0xE003));
        actors.push(address(0xBAD1));                             // strangers
        actors.push(address(0xBAD2));
        actors.push(ENTRY_POINT);
        actors.push(address(wallet_));                            // the wallet calling itself (what a passkey could try through `execute`)
    }

    function actorsLength() external view returns (uint256) { return actors.length; }

    /// Who may use the owner-only functions right now, worked out here from the stored owner.
    function _mayManage(address caller) internal view returns (bool) {
        bytes memory o = wallet.owner();
        return caller == ENTRY_POINT || (o.length == 20 && address(bytes20(o)) == caller);
    }

    function _signer(uint256 seed) internal view returns (bytes memory) {
        if (seed % 7 == 0) return abi.encodePacked(address(0));                                      // never a valid signer
        if (seed % 11 == 0) return abi.encodePacked(address(wallet));                               // nor the wallet itself
        if (seed % 3 == 0) return abi.encodePacked(verifier, bytes32(seed), bytes32(seed >> 1));   // passkey-shaped
        if (seed % 3 == 1) return abi.encodePacked(actors[seed % actors.length]);                   // an address
        return abi.encodePacked(address(uint160(seed)));                                            // any address, maybe zero
    }

    function setOwner(uint256 callerSeed, uint256 newSeed) external {
        address caller = actors[callerSeed % actors.length];
        bool allowed = _mayManage(caller);
        bytes memory before = wallet.owner();
        vm.prank(caller);
        try wallet.setOwner(_signer(newSeed)) {
            if (!allowed) unauthorizedChange = true;
        } catch {
            if (keccak256(wallet.owner()) != keccak256(before)) unauthorizedChange = true;
        }
    }

    function addPasskey(uint256 callerSeed, uint256 keySeed) external {
        address caller = actors[callerSeed % actors.length];
        bool allowed = _mayManage(caller);
        vm.prank(caller);
        try wallet.addPasskey(_signer(keySeed)) {
            if (!allowed) unauthorizedChange = true;
        } catch {}
    }

    /// The owner (or the EntryPoint) adds many different passkeys in a row, to push against the limit of ten.
    function addManyPasskeys(uint256 seed) external {
        address caller = seed % 2 == 0 ? actors[0] : ENTRY_POINT;
        bool allowed = _mayManage(caller);
        for (uint256 i = 0; i < 12; i++) {
            vm.prank(caller);
            try wallet.addPasskey(abi.encodePacked(verifier, keccak256(abi.encode(seed, i)), keccak256(abi.encode(i, seed)))) {
                if (!allowed) unauthorizedChange = true;
            } catch {}
        }
    }

    function removePasskey(uint256 callerSeed, uint256 idx) external {
        bytes[] memory list = wallet.passkeys();
        if (list.length == 0) return;
        address caller = actors[callerSeed % actors.length];
        bool allowed = _mayManage(caller);
        vm.prank(caller);
        try wallet.removePasskey(list[idx % list.length]) {
            if (!allowed) unauthorizedChange = true;
        } catch {}
    }

    function upgrade(uint256 callerSeed) external {
        address caller = actors[callerSeed % actors.length];
        bool allowed = _mayManage(caller);
        bytes32 before = vm.load(address(wallet), IMPLEMENTATION_SLOT);
        vm.prank(caller);
        try wallet.upgradeToAndCall(address(otherImplementation), "") {
            if (!allowed) unauthorizedChange = true;
        } catch {
            if (vm.load(address(wallet), IMPLEMENTATION_SLOT) != before) unauthorizedChange = true;
        }
    }
}

contract XaoWalletInvariants is Test {
    XaoWalletFactory factory;
    XaoWallet wallet;
    WalletHandler handler;
    address constant FIRST_OWNER = address(0xE001);

    function setUp() public {
        factory = new XaoWalletFactory();
        address payable w = factory.createWallet(abi.encodePacked(FIRST_OWNER), 0, new bytes[](0), "");
        wallet = XaoWallet(w);
        XaoWallet other = new XaoWallet();
        address verifier = address(new XaoPasskeyVerifier());
        handler = new WalletHandler(wallet, other, verifier, FIRST_OWNER);
        targetContract(address(handler));
    }

    /// Only the owner (or the EntryPoint acting on the owner's signature) changed anything; the wallet
    /// calling itself, a stranger or an old owner changed nothing.
    function invariant_onlyTheOwnerChangesTheOwnerPasskeysOrCode() public view {
        assertFalse(handler.unauthorizedChange());
    }

    function invariant_atMostTenPasskeys() public view {
        assertLe(wallet.passkeys().length, wallet.MAX_PASSKEYS());
    }

    function invariant_theOwnerIsNeverAlsoAPasskey() public view {
        assertFalse(wallet.isPasskey(wallet.owner()));
    }

    function invariant_noPasskeyIsListedTwice() public view {
        bytes[] memory list = wallet.passkeys();
        for (uint256 i = 0; i < list.length; i++) {
            for (uint256 j = i + 1; j < list.length; j++) assertTrue(keccak256(list[i]) != keccak256(list[j]));
        }
    }

    /// The owner is always a usable signer: long enough and not the zero address or the wallet.
    function invariant_theOwnerIsAlwaysAValidSigner() public view {
        bytes memory o = wallet.owner();
        assertGe(o.length, 20);
        address head = address(bytes20(o));
        assertTrue(head != address(0) && head != address(wallet));
    }
}
