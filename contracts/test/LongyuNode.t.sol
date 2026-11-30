// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {LongyuNode} from "../src/LongyuNode.sol";

contract LongyuNodeTest is Test {
    LongyuNode node;
    address safe = makeAddr("safe");
    address sale = makeAddr("sale");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    uint64 deadline;

    function setUp() public {
        vm.warp(1_800_000_000);
        deadline = uint64(block.timestamp + 365 days);
        node = new LongyuNode(safe, sale, 6_200, deadline);
    }

    function mintTo(address to, uint8 season) internal returns (uint256) {
        vm.prank(sale);
        return node.mint(to, season);
    }

    // ------------------------------------------------------------------ minting

    function test_mint_onlyTheMinter_idsRunFromOne() public {
        vm.expectEmit(true, true, true, true);
        emit IERC721.Transfer(address(0), alice, 1);
        assertEq(mintTo(alice, 1), 1);
        assertEq(mintTo(bob, 0), 2);
        assertEq(node.ownerOf(1), alice);
        assertEq(node.ownerOf(2), bob);
        assertEq(node.seasonOf(1), 1);
        assertEq(node.seasonOf(2), 0);
        assertEq(node.totalSupply(), 2);
        assertEq(node.balanceOf(alice), 1);

        vm.prank(alice);
        vm.expectRevert(LongyuNode.NotMinter.selector);
        node.mint(alice, 1);
        vm.prank(safe);
        vm.expectRevert(LongyuNode.NotMinter.selector);
        node.mint(safe, 1);
    }

    function test_mint_stopsAtTheMaximum() public {
        LongyuNode small = new LongyuNode(safe, sale, 2, deadline);
        vm.startPrank(sale);
        small.mint(alice, 1);
        small.mint(bob, 1);
        vm.expectRevert(LongyuNode.SoldOut.selector);
        small.mint(alice, 1);
        vm.stopPrank();
        assertEq(small.totalSupply(), 2);
    }

    function test_mint_toNobodyIsRefused() public {
        vm.prank(sale);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InvalidReceiver.selector, address(0)));
        node.mint(address(0), 1);
    }

    function test_seasonOf_refusesANodeThatDoesNotExist() public {
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, 1));
        node.seasonOf(1);
        mintTo(alice, 3);
        assertEq(node.seasonOf(1), 3);
    }

    function testFuzz_mint_keepsItsSeason(uint8 season) public {
        uint256 id = mintTo(alice, season);
        assertEq(node.seasonOf(id), season);
        string memory svg = node.image(id);
        assertTrue(vm.contains(svg, string.concat(">Season ", vm.toString(season), "<")));
    }

    // ------------------------------------------------------------------ the lock

    function test_lock_noTransferOrApprovalUntilTheOwnerUnlocks() public {
        mintTo(alice, 1);
        assertFalse(node.isUnlocked());
        vm.startPrank(alice);
        vm.expectRevert(LongyuNode.Locked.selector);
        node.transferFrom(alice, bob, 1);
        vm.expectRevert(LongyuNode.Locked.selector);
        node.safeTransferFrom(alice, bob, 1);
        vm.expectRevert(LongyuNode.Locked.selector);
        node.safeTransferFrom(alice, bob, 1, "");
        vm.expectRevert(LongyuNode.Locked.selector);
        node.approve(bob, 1);
        vm.expectRevert(LongyuNode.Locked.selector);
        node.setApprovalForAll(bob, true);
        vm.stopPrank();
        // Minting still works while locked.
        assertEq(mintTo(bob, 1), 2);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        node.unlock();
        vm.expectEmit(true, true, true, true);
        emit LongyuNode.Unlocked(block.timestamp);
        vm.prank(safe);
        node.unlock();
        assertTrue(node.isUnlocked());
        assertTrue(node.unlockedEarly());

        vm.startPrank(alice);
        node.approve(bob, 1);
        node.setApprovalForAll(bob, true);
        vm.stopPrank();
        vm.prank(bob);
        node.transferFrom(alice, bob, 1);
        assertEq(node.ownerOf(1), bob);

        vm.prank(safe);
        vm.expectRevert(LongyuNode.AlreadyUnlocked.selector);
        node.unlock();
    }

    function test_lock_endsByItselfAtTheDeadline() public {
        mintTo(alice, 1);
        vm.warp(deadline - 1);
        vm.prank(alice);
        vm.expectRevert(LongyuNode.Locked.selector);
        node.transferFrom(alice, bob, 1);
        vm.warp(deadline);
        assertTrue(node.isUnlocked());
        assertFalse(node.unlockedEarly());
        vm.prank(alice);
        node.transferFrom(alice, bob, 1);
        assertEq(node.ownerOf(1), bob);
        vm.prank(safe);
        vm.expectRevert(LongyuNode.AlreadyUnlocked.selector);
        node.unlock();
    }

    function test_thereIsNoBurn() public {
        mintTo(alice, 1);
        vm.prank(alice);
        (bool ok,) = address(node).call(abi.encodeWithSignature("burn(uint256)", 1));
        assertFalse(ok);
        vm.prank(safe);
        node.unlock();
        // Nor can a Node be sent to the zero address.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721InvalidReceiver.selector, address(0)));
        node.transferFrom(alice, address(0), 1);
        assertEq(node.totalSupply(), 1);
    }

    // ------------------------------------------------------------------ owner

    function test_setMinter_ownerOnly_andTheOldMinterStops() public {
        address next = makeAddr("next sale");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        node.setMinter(next);

        vm.expectEmit(true, true, true, true);
        emit LongyuNode.MinterSet(next);
        vm.prank(safe);
        node.setMinter(next);
        assertEq(node.minter(), next);
        vm.prank(sale);
        vm.expectRevert(LongyuNode.NotMinter.selector);
        node.mint(alice, 1);
        vm.prank(next);
        assertEq(node.mint(alice, 2), 1);

        // The zero address stops all minting.
        vm.prank(safe);
        node.setMinter(address(0));
        vm.prank(next);
        vm.expectRevert(LongyuNode.NotMinter.selector);
        node.mint(bob, 2);
        vm.prank(address(0));
        vm.expectRevert(LongyuNode.NotMinter.selector);
        node.mint(bob, 2);
    }

    function test_ownership_movesInTwoSteps() public {
        address next = makeAddr("next safe");
        vm.prank(safe);
        node.transferOwnership(next);
        assertEq(node.owner(), safe);
        assertEq(node.pendingOwner(), next);
        // Until it accepts, the next owner has no powers and the current one keeps them.
        vm.prank(next);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, next));
        node.setMinter(next);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        node.acceptOwnership();
        vm.prank(next);
        node.acceptOwnership();
        assertEq(node.owner(), next);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        node.setMinter(safe);
    }

    function test_constructor_refusesBadSettings() public {
        vm.expectRevert(LongyuNode.BadSettings.selector);
        new LongyuNode(safe, sale, 0, deadline);
        vm.expectRevert(abi.encodeWithSelector(LongyuNode.DeadlineOutOfRange.selector, block.timestamp));
        new LongyuNode(safe, sale, 6_200, uint64(block.timestamp));
        uint64 tooLate = uint64(block.timestamp + 3 * 365 days + 1);
        vm.expectRevert(abi.encodeWithSelector(LongyuNode.DeadlineOutOfRange.selector, tooLate));
        new LongyuNode(safe, sale, 6_200, tooLate);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new LongyuNode(address(0), sale, 6_200, deadline);

        LongyuNode noMinter = new LongyuNode(safe, address(0), 6_200, uint64(block.timestamp + 3 * 365 days));
        assertEq(noMinter.minter(), address(0));
        assertEq(noMinter.maxSupply(), 6_200);
        assertEq(noMinter.unlockDeadline(), block.timestamp + 3 * 365 days);
        assertEq(noMinter.owner(), safe);
        assertEq(noMinter.totalSupply(), 0);
    }

    function test_constructor_namesTheMinterWithAnEvent() public {
        vm.expectEmit(true, true, true, true);
        emit LongyuNode.MinterSet(sale);
        LongyuNode n = new LongyuNode(safe, sale, 6_200, deadline);
        assertEq(n.minter(), sale);
    }

    // ------------------------------------------------------------------ metadata

    function test_metadata_isDrawnOnChain() public {
        mintTo(alice, 0);
        mintTo(alice, 2);
        assertEq(node.name(), "LONGYU Node");
        assertEq(node.symbol(), "NODE");

        string memory svg = node.image(2);
        assertTrue(vm.contains(svg, "<svg"));
        assertTrue(vm.contains(svg, ">Node #2<"));
        assertTrue(vm.contains(svg, ">Season 2<"));
        assertTrue(vm.contains(node.image(1), ">Season 0<"));

        string memory json = string.concat(
            '{"name":"LONGYU Node #2","description":"A LONGYU Node. Season 2.","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(svg)),
            '","attributes":[{"trait_type":"Round","value":"Season 2"}]}'
        );
        assertEq(node.tokenURI(2), string.concat("data:application/json;base64,", Base64.encode(bytes(json))));
        assertEq(vm.parseJsonString(json, ".name"), "LONGYU Node #2");
        assertEq(vm.parseJsonString(json, ".attributes[0].value"), "Season 2");

        string memory free = string.concat(
            '{"name":"LONGYU Node #1","description":"A LONGYU Node. Season 0.","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(node.image(1))),
            '","attributes":[{"trait_type":"Round","value":"Season 0"}]}'
        );
        assertEq(node.tokenURI(1), string.concat("data:application/json;base64,", Base64.encode(bytes(free))));
        assertEq(vm.parseJsonString(free, ".description"), "A LONGYU Node. Season 0.");
        // Nothing a person sees calls it anything but a Node, or says how free Nodes were given.
        string[5] memory banned = ["NFT", "icence", "icense", "LICENCE", "oyal"];
        for (uint256 i = 0; i < banned.length; ++i) {
            assertFalse(vm.contains(json, banned[i]));
            assertFalse(vm.contains(svg, banned[i]));
            assertFalse(vm.contains(free, banned[i]));
            assertFalse(vm.contains(node.image(1), banned[i]));
        }

        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, 3));
        node.tokenURI(3);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, 3));
        node.image(3);
        console2.log(node.tokenURI(2));
    }

    function test_metadata_staysCheapToRead() public {
        vm.prank(sale);
        node.mint(alice, 255);
        for (uint256 i = 0; i < 4; ++i) {
            mintTo(bob, 4);
        }
        uint256 before = gasleft();
        node.tokenURI(5);
        uint256 used = before - gasleft();
        console2.log("tokenURI gas", used);
        assertLt(used, 1_000_000);
        assertLt(bytes(node.image(1)).length, 2_000);
    }
}
