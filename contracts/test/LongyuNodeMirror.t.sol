// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {LongyuNode} from "../src/LongyuNode.sol";
import {LongyuNodeMirror} from "../src/LongyuNodeMirror.sol";

/// A holder that is a contract with no ERC-721 receiver: a mirror reaches it all the same.
contract PlainContract {}

contract LongyuNodeMirrorTest is Test {
    LongyuNodeMirror mirror;
    address safe = makeAddr("longyu safe");
    address minter = makeAddr("mirror key");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_800_000_000);
        mirror = new LongyuNodeMirror(safe, minter);
    }

    function _mirror(address to, uint256 tokenId, uint8 season) internal {
        vm.prank(minter);
        mirror.mirror(to, tokenId, season);
    }

    function test_mirror_createsTheSameNumberInTheSameWallet() public {
        assertFalse(mirror.exists(42));
        vm.expectEmit(true, true, true, true);
        emit IERC721.Transfer(address(0), alice, 42);
        vm.expectEmit(true, true, true, true);
        emit LongyuNodeMirror.Mirrored(42, alice, 2);
        _mirror(alice, 42, 2);
        assertTrue(mirror.exists(42));
        assertEq(mirror.ownerOf(42), alice);
        assertEq(mirror.seasonOf(42), 2);
        assertEq(mirror.totalSupply(), 1);
        assertEq(mirror.balanceOf(alice), 1);
        // Out of order is fine: the API mirrors whatever it sees first.
        _mirror(bob, 7, 0);
        assertEq(mirror.seasonOf(7), 0);
        assertEq(mirror.totalSupply(), 2);
        assertEq(mirror.name(), "LONGYU Node");
        assertEq(mirror.symbol(), "NODE");
    }

    function test_mirror_movesItToTheNewOwner() public {
        _mirror(alice, 5, 1);
        vm.expectEmit(true, true, true, true);
        emit IERC721.Transfer(alice, bob, 5);
        vm.expectEmit(true, true, true, true);
        emit LongyuNodeMirror.Mirrored(5, bob, 1);
        _mirror(bob, 5, 1);
        assertEq(mirror.ownerOf(5), bob);
        assertEq(mirror.balanceOf(alice), 0);
        assertEq(mirror.balanceOf(bob), 1);
        assertEq(mirror.totalSupply(), 1);
        assertEq(mirror.seasonOf(5), 1);

        // To a contract holder too, with no receiver callback.
        address plain = address(new PlainContract());
        _mirror(plain, 5, 1);
        assertEq(mirror.ownerOf(5), plain);
    }

    function test_mirror_isQuietWhenNothingChanged() public {
        _mirror(alice, 5, 1);
        vm.recordLogs();
        _mirror(alice, 5, 1);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 0);
        assertEq(mirror.ownerOf(5), alice);
        assertEq(mirror.totalSupply(), 1);
    }

    function test_mirror_neverChangesASeason() public {
        _mirror(alice, 5, 1);
        vm.prank(minter);
        vm.expectRevert(abi.encodeWithSelector(LongyuNodeMirror.SeasonMismatch.selector, 2, 1));
        mirror.mirror(bob, 5, 2);
        vm.prank(minter);
        vm.expectRevert(abi.encodeWithSelector(LongyuNodeMirror.SeasonMismatch.selector, 0, 1));
        mirror.mirror(alice, 5, 0);
    }

    function test_mirror_onlyTheMinterAndOnlyToARealWallet() public {
        vm.prank(alice);
        vm.expectRevert(LongyuNodeMirror.NotMinter.selector);
        mirror.mirror(alice, 1, 1);
        vm.prank(safe);
        vm.expectRevert(LongyuNodeMirror.NotMinter.selector);
        mirror.mirror(safe, 1, 1);
        vm.startPrank(minter);
        vm.expectRevert(LongyuNodeMirror.ZeroAddress.selector);
        mirror.mirror(address(0), 1, 1);
        vm.expectRevert(LongyuNodeMirror.BadTokenId.selector);
        mirror.mirror(alice, 0, 1);
        vm.stopPrank();
        // Nor can the minter take a mirror away to nobody.
        _mirror(alice, 1, 1);
        vm.prank(minter);
        vm.expectRevert(LongyuNodeMirror.ZeroAddress.selector);
        mirror.mirror(address(0), 1, 1);
        assertEq(mirror.ownerOf(1), alice);
    }

    function test_holders_cannotTransferOrApprove() public {
        _mirror(alice, 3, 1);
        vm.startPrank(alice);
        vm.expectRevert(LongyuNodeMirror.MirrorOnly.selector);
        mirror.transferFrom(alice, bob, 3);
        vm.expectRevert(LongyuNodeMirror.MirrorOnly.selector);
        mirror.safeTransferFrom(alice, bob, 3);
        vm.expectRevert(LongyuNodeMirror.MirrorOnly.selector);
        mirror.safeTransferFrom(alice, bob, 3, "");
        vm.expectRevert(LongyuNodeMirror.MirrorOnly.selector);
        mirror.approve(bob, 3);
        vm.expectRevert(LongyuNodeMirror.MirrorOnly.selector);
        mirror.setApprovalForAll(bob, true);
        vm.stopPrank();
        // Neither the minter nor the owner can move one by a plain transfer.
        vm.prank(minter);
        vm.expectRevert(LongyuNodeMirror.MirrorOnly.selector);
        mirror.transferFrom(alice, minter, 3);
        vm.prank(safe);
        vm.expectRevert(LongyuNodeMirror.MirrorOnly.selector);
        mirror.transferFrom(alice, safe, 3);
        assertEq(mirror.ownerOf(3), alice);
        assertEq(mirror.getApproved(3), address(0));
        assertFalse(mirror.isApprovedForAll(alice, bob));
    }

    function test_setMinter_ownerOnly_andZeroStopsMirroring() public {
        address next = makeAddr("next mirror key");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        mirror.setMinter(next);
        vm.expectEmit(true, true, true, true);
        emit LongyuNodeMirror.MinterSet(next);
        vm.prank(safe);
        mirror.setMinter(next);
        assertEq(mirror.minter(), next);
        vm.prank(minter);
        vm.expectRevert(LongyuNodeMirror.NotMinter.selector);
        mirror.mirror(alice, 1, 1);
        vm.prank(next);
        mirror.mirror(alice, 1, 1);

        vm.prank(safe);
        mirror.setMinter(address(0));
        vm.prank(next);
        vm.expectRevert(LongyuNodeMirror.NotMinter.selector);
        mirror.mirror(alice, 2, 1);
        vm.prank(address(0));
        vm.expectRevert(LongyuNodeMirror.NotMinter.selector);
        mirror.mirror(alice, 2, 1);
    }

    function test_ownership_movesInTwoSteps() public {
        address next = makeAddr("next safe");
        vm.prank(safe);
        mirror.transferOwnership(next);
        assertEq(mirror.owner(), safe);
        assertEq(mirror.pendingOwner(), next);
        vm.prank(next);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, next));
        mirror.setMinter(next);
        vm.prank(next);
        mirror.acceptOwnership();
        assertEq(mirror.owner(), next);
    }

    function test_constructor_withOrWithoutAMinter() public {
        vm.expectEmit(true, true, true, true);
        emit LongyuNodeMirror.MinterSet(minter);
        LongyuNodeMirror m = new LongyuNodeMirror(safe, minter);
        assertEq(m.minter(), minter);
        assertEq(m.owner(), safe);
        assertEq(new LongyuNodeMirror(safe, address(0)).minter(), address(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new LongyuNodeMirror(address(0), minter);
    }

    function test_metadata_drawsTheSameNodeAndSaysItIsAMirror() public {
        LongyuNode bsc = new LongyuNode(safe, minter, 6_200, uint64(block.timestamp + 365 days));
        vm.startPrank(minter);
        for (uint256 i = 0; i < 11; ++i) {
            bsc.mint(alice, 3);
        }
        mirror.mirror(alice, 11, 3);
        bsc.mint(bob, 0);
        mirror.mirror(bob, 12, 0);
        vm.stopPrank();
        assertEq(mirror.image(11), bsc.image(11));
        assertEq(mirror.image(12), bsc.image(12));

        string memory json = string.concat(
            '{"name":"LONGYU Node #11","description":"This mirrors LONGYU Node #11 on BNB Smart Chain. Season 3.","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(bsc.image(11))),
            '","attributes":[{"trait_type":"Round","value":"Season 3"}]}'
        );
        assertEq(
            mirror.tokenURI(11), string.concat("data:application/json;base64,", Base64.encode(bytes(json)))
        );
        assertEq(vm.parseJsonString(json, ".name"), "LONGYU Node #11");

        string memory free = string.concat(
            '{"name":"LONGYU Node #12","description":"This mirrors LONGYU Node #12 on BNB Smart Chain. Season 0.","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(bsc.image(12))),
            '","attributes":[{"trait_type":"Round","value":"Season 0"}]}'
        );
        assertEq(
            mirror.tokenURI(12), string.concat("data:application/json;base64,", Base64.encode(bytes(free)))
        );
        assertEq(vm.parseJsonString(free, ".attributes[0].value"), "Season 0");
        assertTrue(vm.contains(mirror.image(12), ">Season 0<"));

        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, 1));
        mirror.tokenURI(1);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, 1));
        mirror.seasonOf(1);
    }

    function testFuzz_mirror_followsAnyOwnerHistory(uint256 tokenId, uint8 season, address[4] memory owners)
        public
    {
        tokenId = bound(tokenId, 1, type(uint256).max);
        for (uint256 i = 0; i < owners.length; ++i) {
            vm.assume(owners[i] != address(0));
            _mirror(owners[i], tokenId, season);
            assertEq(mirror.ownerOf(tokenId), owners[i]);
            assertEq(mirror.balanceOf(owners[i]), 1);
        }
        assertEq(mirror.totalSupply(), 1);
        assertEq(mirror.seasonOf(tokenId), season);
    }
}
