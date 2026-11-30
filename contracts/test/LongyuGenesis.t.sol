// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {LongyuGenesis} from "../src/LongyuGenesis.sol";

contract LongyuGenesisTest is Test {
    LongyuGenesis genesis;
    address safe = makeAddr("safe");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address signer;
    uint256 signerKey;
    uint256 start;
    uint256 end;

    function setUp() public {
        vm.warp(1_800_000_000);
        (signer, signerKey) = makeAddrAndKey("pass signer");
        start = block.timestamp + 1 hours;
        end = start + 14 days;
        genesis = new LongyuGenesis(safe, signer, 100_000, 10_000, start, end);
    }

    function pass(LongyuGenesis g, uint256 key, address wallet, uint256 deadline) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("LONGYU Genesis"),
                keccak256("1"),
                block.chainid,
                address(g)
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(g.PASS_TYPEHASH(), wallet, deadline)))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function mintAs(LongyuGenesis g, address wallet) internal returns (uint256) {
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory p = pass(g, signerKey, wallet, deadline);
        vm.prank(wallet);
        return g.mint(deadline, p);
    }

    function test_mint_withAPass_givesTheWalletTheNextToken() public {
        vm.warp(start);
        vm.roll(1_986_555);
        assertEq(mintAs(genesis, alice), 1);
        assertEq(genesis.ownerOf(1), alice);
        assertEq(genesis.mintedBy(alice), 1);
        assertEq(genesis.totalSupply(), 1);
        assertEq(genesis.mintedAtBlock(1), 1_986_555);
        assertEq(mintAs(genesis, bob), 2);
        (uint256 minted, uint256 max, uint256 s, uint256 e, uint256 cap, uint256 today) = genesis.status();
        assertEq(abi.encode(minted, max, s, e, cap, today), abi.encode(2, 100_000, start, end, 10_000, 2));
    }

    function test_mint_onlyInsideTheWindow() public {
        uint256 deadline = end + 1 days;
        bytes memory p = pass(genesis, signerKey, alice, deadline);
        vm.warp(start - 1);
        assertFalse(genesis.mintOpen());
        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.MintNotOpen.selector);
        genesis.mint(deadline, p);

        vm.warp(end);
        assertFalse(genesis.mintOpen());
        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.MintNotOpen.selector);
        genesis.mint(deadline, p);

        vm.warp(end - 1);
        assertTrue(genesis.mintOpen());
        vm.prank(alice);
        genesis.mint(deadline, p);
    }

    function test_mint_refusesAPassForAnotherWallet() public {
        vm.warp(start);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory p = pass(genesis, signerKey, alice, deadline);
        vm.prank(bob);
        vm.expectRevert(LongyuGenesis.BadPass.selector);
        genesis.mint(deadline, p);
    }

    function test_mint_refusesAPassFromAnotherKeyOrContract() public {
        vm.warp(start);
        uint256 deadline = block.timestamp + 10 minutes;
        (, uint256 otherKey) = makeAddrAndKey("someone else");
        bytes memory p = pass(genesis, otherKey, alice, deadline);
        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.BadPass.selector);
        genesis.mint(deadline, p);

        // A pass for another deployment does not carry over.
        LongyuGenesis other = new LongyuGenesis(safe, signer, 100_000, 10_000, start, end);
        p = pass(other, signerKey, alice, deadline);
        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.BadPass.selector);
        genesis.mint(deadline, p);

        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.BadPass.selector);
        genesis.mint(deadline, hex"1234");
    }

    function test_mint_refusesAnExpiredPass() public {
        vm.warp(start);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory p = pass(genesis, signerKey, alice, deadline);
        vm.warp(deadline + 1);
        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.PassExpired.selector);
        genesis.mint(deadline, p);
    }

    function test_mint_onePerWalletEvenAfterGivingItAway() public {
        vm.warp(start);
        mintAs(genesis, alice);
        vm.prank(alice);
        genesis.transferFrom(alice, bob, 1);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory p = pass(genesis, signerKey, alice, deadline);
        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.AlreadyMinted.selector);
        genesis.mint(deadline, p);
        // Receiving one does not use up a wallet's own mint.
        assertEq(mintAs(genesis, bob), 2);
        assertEq(genesis.balanceOf(bob), 2);
    }

    function test_mint_stopsAtTheDailyCapAndOpensAgainTheNextDay() public {
        LongyuGenesis g = new LongyuGenesis(safe, signer, 100_000, 2, start, end);
        vm.warp(start);
        mintAs(g, alice);
        mintAs(g, bob);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory p = pass(g, signerKey, carol, deadline);
        vm.prank(carol);
        vm.expectRevert(LongyuGenesis.DailyCapReached.selector);
        g.mint(deadline, p);

        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        assertEq(mintAs(g, carol), 3);
    }

    function test_mint_stopsAtTheMaximum() public {
        LongyuGenesis g = new LongyuGenesis(safe, signer, 2, 10_000, start, end);
        vm.warp(start);
        mintAs(g, alice);
        mintAs(g, bob);
        assertFalse(g.mintOpen());
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory p = pass(g, signerKey, carol, deadline);
        vm.prank(carol);
        vm.expectRevert(LongyuGenesis.SoldOut.selector);
        g.mint(deadline, p);
    }

    function test_owner_canReplaceTheKeyOrStopIt() public {
        vm.warp(start);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        genesis.setPassSigner(alice);

        (address next, uint256 nextKey) = makeAddrAndKey("next signer");
        vm.prank(safe);
        genesis.setPassSigner(next);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory old = pass(genesis, signerKey, alice, deadline);
        vm.prank(alice);
        vm.expectRevert(LongyuGenesis.BadPass.selector);
        genesis.mint(deadline, old);
        bytes memory fresh = pass(genesis, nextKey, alice, deadline);
        vm.prank(alice);
        genesis.mint(deadline, fresh);

        // The zero address stops every mint.
        vm.prank(safe);
        genesis.setPassSigner(address(0));
        bytes memory p = pass(genesis, nextKey, bob, deadline);
        vm.prank(bob);
        vm.expectRevert(LongyuGenesis.BadPass.selector);
        genesis.mint(deadline, p);
    }

    function test_owner_canChangeTheDailyCap() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        genesis.setDailyCap(5);
        vm.prank(safe);
        vm.expectRevert(LongyuGenesis.BadSettings.selector);
        genesis.setDailyCap(0);
        vm.prank(safe);
        genesis.setDailyCap(5);
        assertEq(genesis.dailyCap(), 5);
    }

    function test_owner_canEndTheMintEarlyButNeverReopenIt() public {
        vm.warp(start + 1 days);
        mintAs(genesis, alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        genesis.endMint();

        vm.prank(safe);
        genesis.endMint();
        assertEq(genesis.mintEnd(), block.timestamp);
        assertFalse(genesis.mintOpen());
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory p = pass(genesis, signerKey, bob, deadline);
        vm.prank(bob);
        vm.expectRevert(LongyuGenesis.MintNotOpen.selector);
        genesis.mint(deadline, p);
        vm.prank(safe);
        vm.expectRevert(LongyuGenesis.MintNotOpen.selector);
        genesis.endMint();
    }

    function test_constructor_refusesBadSettings() public {
        vm.expectRevert(LongyuGenesis.ZeroAddress.selector);
        new LongyuGenesis(safe, address(0), 100_000, 10_000, start, end);
        vm.expectRevert(LongyuGenesis.BadSettings.selector);
        new LongyuGenesis(safe, signer, 0, 10_000, start, end);
        vm.expectRevert(LongyuGenesis.BadSettings.selector);
        new LongyuGenesis(safe, signer, 100_000, 0, start, end);
        vm.expectRevert(LongyuGenesis.BadSettings.selector);
        new LongyuGenesis(safe, signer, 100_000, 10_000, end, start);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new LongyuGenesis(address(0), signer, 100_000, 10_000, start, end);
    }

    function test_metadata_isDrawnOnChain() public {
        vm.warp(start);
        vm.roll(1_986_555);
        mintAs(genesis, alice);
        // One animated artwork for every token, with no text on it.
        string memory svg = genesis.image();
        assertTrue(vm.contains(svg, "<animate"));
        assertFalse(vm.contains(svg, "<text"));
        assertFalse(vm.contains(svg, ">#"));
        assertFalse(vm.contains(svg, "BLOCK"));
        assertTrue(vm.contains(genesis.tokenURI(1), "data:application/json;base64,"));
        assertTrue(vm.contains(genesis.contractURI(), "data:application/json;base64,"));
        assertEq(genesis.name(), "LONGYU Genesis");
        assertEq(genesis.symbol(), "GENESIS");
        vm.expectRevert();
        genesis.tokenURI(2);
        console2.log(genesis.tokenURI(1));
    }
}
