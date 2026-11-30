// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {LiquidityVault} from "../src/LiquidityVault.sol";
import {MockStablecoin} from "./mocks/MockStablecoin.sol";

contract RefusesBnb {}

contract LiquidityVaultTest is Test {
    LiquidityVault vault;
    MockStablecoin usdt;
    address safe = makeAddr("safe");
    address pool = makeAddr("pool");
    address alice = makeAddr("alice");

    function setUp() public {
        vm.warp(1_800_000_000);
        vault = new LiquidityVault(safe, 7 days);
        usdt = new MockStablecoin();
        usdt.mint(address(vault), 1_000e18);
        vm.deal(alice, 100 ether);
        vm.prank(alice);
        (bool ok,) = address(vault).call{value: 10 ether}("");
        assertTrue(ok);
    }

    function announce(address token, address to, uint256 amount) internal returns (uint256 id) {
        vm.prank(safe);
        id = vault.announce(token, to, amount);
    }

    function test_constructor_fixesTheNotice() public {
        assertEq(vault.notice(), 7 days);
        assertEq(vault.owner(), safe);
        assertEq(vault.releaseCount(), 0);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NoticeOutOfRange.selector, 1 days - 1));
        new LiquidityVault(safe, 1 days - 1);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NoticeOutOfRange.selector, 30 days + 1));
        new LiquidityVault(safe, 30 days + 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new LiquidityVault(address(0), 7 days);
        assertEq(new LiquidityVault(safe, 1 days).notice(), 1 days);
        assertEq(new LiquidityVault(safe, 30 days).notice(), 30 days);
    }

    function test_receive_takesBnbFromAnyoneWithAnEvent() public {
        vm.expectEmit(true, true, true, true);
        emit LiquidityVault.Received(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(vault).call{value: 1 ether}("");
        assertTrue(ok);
        assertEq(address(vault).balance, 11 ether);
    }

    function test_announce_ownerOnlyAndPublic() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.announce(address(0), alice, 1 ether);
        vm.startPrank(safe);
        vm.expectRevert(LiquidityVault.ZeroAddress.selector);
        vault.announce(address(0), address(0), 1 ether);
        vm.expectRevert(LiquidityVault.ZeroAmount.selector);
        vault.announce(address(0), pool, 0);

        uint64 readyAt = uint64(block.timestamp + 7 days);
        vm.expectEmit(true, true, true, true);
        emit LiquidityVault.ReleaseAnnounced(1, address(0), pool, 4 ether, readyAt);
        assertEq(vault.announce(address(0), pool, 4 ether), 1);
        vm.expectEmit(true, true, true, true);
        emit LiquidityVault.ReleaseAnnounced(2, address(usdt), pool, 500e18, readyAt);
        assertEq(vault.announce(address(usdt), pool, 500e18), 2);
        vm.stopPrank();

        (address token, address to, uint256 amount, uint64 at, uint8 state) = vault.releases(2);
        assertEq(
            abi.encode(token, to, amount, at, state), abi.encode(address(usdt), pool, 500e18, readyAt, 1)
        );
        assertEq(vault.releaseCount(), 2);
        // Announcing moves nothing.
        assertEq(address(vault).balance, 10 ether);
        assertEq(usdt.balanceOf(address(vault)), 1_000e18);
    }

    function test_execute_onlyAfterTheNotice() public {
        uint256 bnb = announce(address(0), pool, 4 ether);
        uint256 tok = announce(address(usdt), pool, 500e18);
        uint64 readyAt = uint64(block.timestamp + 7 days);

        vm.warp(readyAt - 1);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotReady.selector, readyAt));
        vault.execute(bnb);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotReady.selector, readyAt));
        vault.execute(tok);

        vm.warp(readyAt);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.execute(bnb);
        vm.expectEmit(true, true, true, true);
        emit LiquidityVault.ReleaseExecuted(bnb);
        vm.prank(safe);
        vault.execute(bnb);
        vm.prank(safe);
        vault.execute(tok);
        assertEq(pool.balance, 4 ether);
        assertEq(usdt.balanceOf(pool), 500e18);
        assertEq(address(vault).balance, 6 ether);
        assertEq(usdt.balanceOf(address(vault)), 500e18);
        (,,,, uint8 state) = vault.releases(bnb);
        assertEq(state, 2);

        // A release runs once.
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotAnnounced.selector, bnb));
        vault.execute(bnb);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotAnnounced.selector, 3));
        vault.execute(3);
    }

    function test_execute_neverMoreThanTheVaultHolds() public {
        uint256 bnb = announce(address(0), pool, 11 ether);
        uint256 tok = announce(address(usdt), pool, 1_001e18);
        vm.warp(block.timestamp + 7 days);
        vm.startPrank(safe);
        vm.expectRevert(
            abi.encodeWithSelector(LiquidityVault.InsufficientBalance.selector, 11 ether, 10 ether)
        );
        vault.execute(bnb);
        vm.expectRevert(
            abi.encodeWithSelector(LiquidityVault.InsufficientBalance.selector, 1_001e18, 1_000e18)
        );
        vault.execute(tok);
        vm.stopPrank();

        // It stays announced and can run once the vault holds enough.
        vm.prank(alice);
        (bool ok,) = address(vault).call{value: 1 ether}("");
        assertTrue(ok);
        usdt.mint(address(vault), 1e18);
        vm.startPrank(safe);
        vault.execute(bnb);
        vault.execute(tok);
        vm.stopPrank();
        assertEq(address(vault).balance, 0);
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    function test_execute_revertsWhenTheReceiverRefusesBnb() public {
        address refuser = address(new RefusesBnb());
        uint256 id = announce(address(0), refuser, 1 ether);
        vm.warp(block.timestamp + 7 days);
        vm.prank(safe);
        vm.expectRevert(LiquidityVault.ReleaseFailed.selector);
        vault.execute(id);
        (,,,, uint8 state) = vault.releases(id);
        assertEq(state, 1);
        assertEq(address(vault).balance, 10 ether);
    }

    function test_cancel_dropsAnAnnouncedRelease() public {
        uint256 id = announce(address(0), pool, 1 ether);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.cancel(id);
        vm.expectEmit(true, true, true, true);
        emit LiquidityVault.ReleaseCancelled(id);
        vm.prank(safe);
        vault.cancel(id);
        (,,,, uint8 state) = vault.releases(id);
        assertEq(state, 3);

        vm.warp(block.timestamp + 7 days);
        vm.startPrank(safe);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotAnnounced.selector, id));
        vault.execute(id);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotAnnounced.selector, id));
        vault.cancel(id);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotAnnounced.selector, 9));
        vault.cancel(9);
        // An executed release cannot be cancelled either.
        uint256 next = vault.announce(address(0), pool, 1 ether);
        vm.warp(block.timestamp + 7 days);
        vault.execute(next);
        vm.expectRevert(abi.encodeWithSelector(LiquidityVault.NotAnnounced.selector, next));
        vault.cancel(next);
        vm.stopPrank();
        assertEq(pool.balance, 1 ether);
    }

    function test_ownership_movesInTwoStepsAndCannotBeRenounced() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.renounceOwnership();
        vm.prank(safe);
        vm.expectRevert(LiquidityVault.CannotRenounce.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), safe);

        address next = makeAddr("next safe");
        vm.prank(safe);
        vault.transferOwnership(next);
        assertEq(vault.pendingOwner(), next);
        vm.prank(next);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, next));
        vault.announce(address(0), next, 1 ether);
        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        vault.announce(address(0), safe, 1 ether);
    }

    function testFuzz_release_paysExactlyItsAmountAfterTheNotice(uint256 amount, uint256 wait) public {
        amount = bound(amount, 1, 10 ether);
        wait = bound(wait, 0, 60 days);
        uint256 id = announce(address(0), pool, amount);
        vm.warp(block.timestamp + wait);
        vm.prank(safe);
        if (wait < 7 days) {
            vm.expectRevert(
                abi.encodeWithSelector(LiquidityVault.NotReady.selector, block.timestamp - wait + 7 days)
            );
            vault.execute(id);
            return;
        }
        vault.execute(id);
        assertEq(pool.balance, amount);
        assertEq(address(vault).balance, 10 ether - amount);
    }
}
