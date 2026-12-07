// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {LongMiningToken} from "../src/LongMiningToken.sol";
import {MiningDistributor} from "../src/MiningDistributor.sol";
import {DeployMainnetMining} from "../script/DeployMainnetMining.s.sol";
import {ReplaceLongMainnet} from "../script/ReplaceLongMainnet.s.sol";
import {Merkle} from "./utils/Merkle.sol";

/// LONG replaced by the 750,000,000 token, end to end on a mainnet-shaped stack built here: real claims
/// on the stack in use, the new stack deployed, the old distributor paused by a guardian, every balance
/// and claimed amount copied in batches, and mining going on from the new distributor with the totals
/// where they were.
contract ReplaceLongMainnetLocalTest is Test {
    ReplaceLongMainnet internal s;
    DeployMainnetMining.Deployment internal old;
    address internal safe = makeAddr("safe");
    address internal publisher = makeAddr("publisher");
    address internal watch = makeAddr("watch");
    address internal key = makeAddr("mining key");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    TimelockController internal timelock;

    uint256 internal constant OTHERS = 400;

    function setUp() public {
        vm.warp(20_000 days + 3 hours);
        vm.chainId(668800);
        vm.etch(safe, hex"00");
        address[] memory founders = new address[](1);
        founders[0] = safe;
        timelock = new TimelockController(2 days, founders, founders, address(0));
        DeployMainnetMining deployer = new DeployMainnetMining();
        old = deployOld(deployer);
        s = new ReplaceLongMainnet();
        s.use(
            ReplaceLongMainnet.Setup({
                old: old.distributor,
                timelock: timelock,
                safe: safe,
                publisher: publisher,
                watch: watch,
                watchtower: makeAddr("watchtower"),
                miningKey: key
            })
        );
    }

    /// The stack in use. Its token is this repository's LONG, whose pool here is as large as the new
    /// maximum allows; what matters to the replacement is its balances, claims and roles.
    function deployOld(DeployMainnetMining deployer) internal returns (DeployMainnetMining.Deployment memory) {
        return deployer.deploy(
            address(deployer),
            DeployMainnetMining.Params({
                timelock: address(timelock),
                safe: safe,
                watch: watch,
                watchtower: makeAddr("watchtower"),
                publisher: publisher,
                start: 20_000 days,
                pool: 750_000_000e18,
                daily: 8_219_179e18,
                periodDays: 365,
                decayBps: 0,
                unlockDeadline: uint64(block.timestamp + 365 days),
                maxPerDay: 10_100e18,
                maxIncrease: 16_438_358e18
            })
        );
    }

    function test_replacement_end_to_end() public {
        address[] memory holders = claimOnTheOld();
        uint256 paid = old.distributor.totalClaimed();
        assertEq(old.long.totalSupply() - old.long.balanceOf(address(old.distributor)), paid, "wallets hold what was claimed");

        ReplaceLongMainnet.Deployment memory d = s.deploy(key);
        assertEq(d.long.totalSupply(), 0);

        // Nothing can be copied while the old distributor still pays.
        vm.startPrank(key);
        vm.expectRevert(LongMiningToken.ReplacedDistributorNotPaused.selector);
        d.long.migrate(holders);
        vm.expectRevert(MiningDistributor.PredecessorNotPaused.selector);
        d.distributor.carryOver(holders);
        vm.stopPrank();

        vm.prank(watch);
        old.distributor.pause();

        uint256 gasBefore = gasleft();
        s.finish(d, holders, key);
        emit log_named_uint("finish gas, per holder", (gasBefore - gasleft()) / holders.length);

        // Every wallet holds in the new LONG what it held in the old one, and nothing else exists.
        assertEq(d.long.totalSupply(), paid);
        assertEq(d.long.balanceOf(alice), old.long.balanceOf(alice));
        assertEq(d.long.balanceOf(bob), old.long.balanceOf(bob));
        assertEq(d.long.balanceOf(holders[OTHERS + 1]), 1e18 + OTHERS);
        assertEq(d.long.balanceOf(address(old.distributor)), 0);
        assertEq(d.long.balanceOf(address(timelock)), 0);
        assertEq(d.long.allocated(), 0);
        assertEq(d.vault.released(), 0);
        assertEq(d.vault.releasable(), 0);

        // Closed for good, for the mining key and for the timelock alike.
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, key, bytes32(0)));
        vm.prank(key);
        d.long.migrate(holders);
        vm.expectRevert(LongMiningToken.MigrationClosed.selector);
        vm.prank(address(timelock));
        d.long.migrate(holders);

        // The old distributor stays paused, so nobody claims twice.
        vm.expectRevert(Pausable.EnforcedPause.selector);
        old.distributor.claim(alice, 1, new bytes32[](0));

        miningGoesOn(d, paid);
    }

    function test_a_batch_is_never_counted_twice_and_mining_contracts_are_skipped() public {
        address[] memory holders = claimOnTheOld();
        ReplaceLongMainnet.Deployment memory d = s.deploy(key);
        vm.prank(watch);
        old.distributor.pause();

        address[] memory batch = new address[](5);
        batch[0] = alice;
        batch[1] = alice;
        batch[2] = address(old.distributor);
        batch[3] = address(old.vault);
        batch[4] = makeAddr("nobody");
        assertGt(old.long.balanceOf(address(old.distributor)), 0);
        vm.startPrank(key);
        d.long.migrate(batch);
        d.long.migrate(batch);
        assertEq(d.long.totalSupply(), old.long.balanceOf(alice));
        assertEq(d.long.balanceOf(address(old.distributor)), 0);

        // It cannot be closed, nor the claims, before everything is here.
        vm.expectRevert(
            abi.encodeWithSelector(
                LongMiningToken.MigrationIncomplete.selector, old.long.balanceOf(alice), old.distributor.totalClaimed()
            )
        );
        d.long.completeMigration();
        d.long.migrate(holders);
        d.long.completeMigration();
        assertEq(d.long.migrated(), old.distributor.totalClaimed());
        vm.stopPrank();
    }

    function test_only_the_admin_migrates() public {
        ReplaceLongMainnet.Deployment memory d = s.deploy(key);
        vm.prank(watch);
        old.distributor.pause();
        address[] memory batch = new address[](1);
        batch[0] = alice;
        vm.expectRevert();
        vm.prank(alice);
        d.long.migrate(batch);
        vm.expectRevert();
        vm.prank(alice);
        d.long.completeMigration();
    }

    /// Two real claims through a root (the old vault creates the LONG), then claimed amounts and the
    /// matching balances for OTHERS more accounts written into the old contracts' storage (distributor:
    /// claimed slot 5, totalClaimed slot 4; token: balances slot 0, total supply slot 2).
    function claimOnTheOld() internal returns (address[] memory holders) {
        holders = new address[](OTHERS + 2);
        holders[0] = alice;
        holders[1] = bob;
        vm.warp(block.timestamp + 1 days);
        bytes32[] memory leaves = new bytes32[](2);
        leaves[0] = old.distributor.leaf(alice, 50e18);
        leaves[1] = old.distributor.leaf(bob, 7_000e18);
        vm.prank(publisher);
        old.distributor.proposeRoot(0, Merkle.root(leaves), 9_000e18, bytes32(0), "");
        vm.warp(block.timestamp + old.distributor.challengeDelay());
        old.distributor.claim(alice, 50e18, Merkle.proof(leaves, 0));
        old.distributor.claim(bob, 7_000e18, Merkle.proof(leaves, 1));
        uint256 total = old.distributor.totalClaimed();
        uint256 supply = old.long.totalSupply();
        for (uint256 i = 1; i <= OTHERS; ++i) {
            address a = address(uint160(0x1000 + i));
            holders[i + 1] = a;
            vm.store(address(old.distributor), keccak256(abi.encode(a, uint256(5))), bytes32(uint256(1e18 + i)));
            vm.store(address(old.long), keccak256(abi.encode(a, uint256(0))), bytes32(uint256(1e18 + i)));
            total += 1e18 + i;
            supply += 1e18 + i;
        }
        vm.store(address(old.distributor), bytes32(uint256(4)), bytes32(total));
        vm.store(address(old.long), bytes32(uint256(2)), bytes32(supply));
        assertEq(old.distributor.claimed(holders[OTHERS + 1]), 1e18 + OTHERS);
        assertEq(old.long.balanceOf(holders[OTHERS + 1]), 1e18 + OTHERS);
        assertEq(old.long.totalSupply(), supply);
    }

    /// The next root on the new distributor: alice and bob claim only what they had not claimed, a
    /// newcomer claims everything, and the vault creates exactly what those claims need.
    function miningGoesOn(ReplaceLongMainnet.Deployment memory d, uint256 paid) internal {
        uint64 day = uint64(d.schedule.currentDay() - 1);
        bytes32[] memory leaves = new bytes32[](3);
        leaves[0] = d.distributor.leaf(alice, 80e18);
        leaves[1] = d.distributor.leaf(bob, 7_500e18);
        leaves[2] = d.distributor.leaf(carol, 20e18);
        uint256 total = paid + 30e18 + 500e18 + 20e18;
        vm.prank(publisher);
        d.distributor.proposeRoot(day, Merkle.root(leaves), total, bytes32(0), "");
        vm.warp(block.timestamp + d.distributor.challengeDelay());
        assertEq(d.vault.releasable(), 550e18);
        assertEq(d.distributor.claim(alice, 80e18, Merkle.proof(leaves, 0)), 30e18);
        assertEq(d.distributor.claim(bob, 7_500e18, Merkle.proof(leaves, 1)), 500e18);
        assertEq(d.distributor.claim(carol, 20e18, Merkle.proof(leaves, 2)), 20e18);
        assertEq(d.long.balanceOf(alice), 80e18);
        assertEq(d.long.balanceOf(bob), 7_500e18);
        assertEq(d.long.balanceOf(carol), 20e18);
        assertEq(d.long.totalSupply(), total);
        assertEq(d.long.mined(), total);
        assertEq(d.vault.released(), 550e18);
        assertEq(d.vault.releasable(), 0);
        assertEq(d.distributor.totalClaimed(), total);

        // Still locked until the TGE, and the rest of the supply still cannot be created.
        vm.expectRevert(LongMiningToken.Locked.selector);
        vm.prank(alice);
        d.long.transfer(bob, 1);
        vm.expectRevert(LongMiningToken.Locked.selector);
        vm.prank(address(timelock));
        d.long.mintAllocation(address(timelock), 1);
        // After the TGE: at most what the pool leaves of the 750,000,000.
        vm.startPrank(address(timelock));
        d.long.unlock();
        vm.expectRevert(abi.encodeWithSelector(LongMiningToken.AboveAllocationCap.selector, 300_000_000e18 + 1, 300_000_000e18));
        d.long.mintAllocation(address(timelock), 300_000_000e18 + 1);
        vm.stopPrank();
    }
}
