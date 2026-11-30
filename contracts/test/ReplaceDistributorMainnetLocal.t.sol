// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MiningDistributor} from "../src/MiningDistributor.sol";
import {DeployMainnetMining} from "../script/DeployMainnetMining.s.sol";
import {ReplaceDistributorMainnet} from "../script/ReplaceDistributorMainnet.s.sol";

/// The replacement end to end on a mainnet-shaped stack built here (DeployMainnetMining: the token, the
/// schedule, the minting vault, the distributor, all handed to a timelock the Safe runs): real claims on
/// the old distributor, the Safe's two transactions, the carry-over in batches, the old one's LONG back
/// to the vault, and a Node-sized claim on the new one that the old bound refused.
contract ReplaceDistributorMainnetLocalTest is Test {
    ReplaceDistributorMainnet internal s;
    DeployMainnetMining.Deployment internal d;
    address internal safe = makeAddr("safe");
    address internal publisher = makeAddr("publisher");
    address internal key = makeAddr("mining key");
    TimelockController internal timelock;

    uint256 internal constant OTHERS = 450;

    function setUp() public {
        vm.warp(20_000 days + 3 hours);
        vm.chainId(668800);
        vm.etch(safe, hex"00");
        address[] memory founders = new address[](1);
        founders[0] = safe;
        timelock = new TimelockController(2 days, founders, founders, address(0));
        DeployMainnetMining deployer = new DeployMainnetMining();
        d = deployer.deploy(
            address(deployer),
            DeployMainnetMining.Params({
                timelock: address(timelock),
                safe: safe,
                watch: makeAddr("watch"),
                watchtower: makeAddr("watchtower"),
                publisher: publisher,
                start: 20_000 days,
                pool: 3_000_000_000e18,
                daily: 8_219_179e18,
                periodDays: 365,
                decayBps: 0,
                unlockDeadline: uint64(block.timestamp + 365 days),
                maxPerDay: 90e18,
                maxIncrease: 16_438_358e18
            })
        );
        s = new ReplaceDistributorMainnet();
        s.use(
            ReplaceDistributorMainnet.Setup({
                old: d.distributor,
                vault: d.vault,
                timelock: timelock,
                safe: safe,
                publisher: publisher,
                watch: makeAddr("watch"),
                watchtower: makeAddr("watchtower"),
                miningKey: key
            })
        );
    }

    function test_replacement_end_to_end() public {
        address[] memory claimers = claimOnTheOld();
        uint256 paid = d.distributor.totalClaimed();
        uint256 float = d.long.balanceOf(address(d.distributor));
        assertGt(float, 0, "the old distributor should hold LONG released but not claimed");

        MiningDistributor next = s.deploy(key);
        safeTransactions(next);

        uint256 gasBefore = gasleft();
        s.finish(next, claimers, key);
        emit log_named_uint("finish gas, per claimer", (gasBefore - gasleft()) / claimers.length);
        assertEq(next.totalClaimed(), paid);
        assertEq(d.long.balanceOf(address(d.distributor)), 0);
        assertEq(d.long.balanceOf(address(d.vault)), float, "the float went back to the vault");
        // It stays paused for good, so a claim stops there.
        vm.expectRevert(Pausable.EnforcedPause.selector);
        d.distributor.claim(claimers[0], 1, new bytes32[](0));

        nodeSizedClaim(next, claimers[0], paid);
    }

    /// One real claim through a root (the vault creates the LONG), then claimed amounts for OTHERS more
    /// accounts written into the old distributor's storage (claimed: slot 5, totalClaimed: slot 4).
    function claimOnTheOld() internal returns (address[] memory claimers) {
        claimers = new address[](OTHERS + 1);
        claimers[0] = makeAddr("miner");
        vm.warp(block.timestamp + 1 days);
        bytes32 root = d.distributor.leaf(claimers[0], 50e18);
        vm.prank(publisher);
        d.distributor.proposeRoot(0, root, 1_050e18, bytes32(0), "");
        vm.warp(block.timestamp + d.distributor.challengeDelay());
        d.distributor.claim(claimers[0], 50e18, new bytes32[](0));
        uint256 total = d.distributor.totalClaimed();
        for (uint256 i = 1; i <= OTHERS; ++i) {
            claimers[i] = address(uint160(0x1000 + i));
            vm.store(address(d.distributor), keccak256(abi.encode(claimers[i], uint256(5))), bytes32(uint256(1e18 + i)));
            total += 1e18 + i;
        }
        vm.store(address(d.distributor), bytes32(uint256(4)), bytes32(total));
        assertEq(d.distributor.claimed(claimers[OTHERS]), 1e18 + OTHERS);
    }

    function safeTransactions(MiningDistributor next) internal {
        bytes memory schedule = s.scheduleCalldata(next);
        (bytes memory pause, bytes memory execute) = s.switchCalldata(next);
        vm.prank(safe);
        (bool ok,) = address(timelock).call(schedule);
        assertTrue(ok, "schedule");
        vm.prank(safe);
        (ok,) = address(timelock).call(execute);
        assertFalse(ok, "executed before the delay");
        // Nobody else can switch it.
        vm.prank(makeAddr("stranger"));
        (ok,) = address(timelock).call(execute);
        assertFalse(ok, "a stranger executed");
        vm.warp(block.timestamp + 2 days);
        vm.startPrank(safe);
        (ok,) = address(d.distributor).call(pause);
        assertTrue(ok, "pause");
        (ok,) = address(timelock).call(execute);
        assertTrue(ok, "execute");
        vm.stopPrank();
        assertEq(d.vault.distributor(), address(next));
    }

    function nodeSizedClaim(MiningDistributor next, address who, uint256 paid) internal {
        uint256 cumulative = next.claimed(who) + 5_000e18;
        uint64 day = uint64(d.schedule.currentDay() - 1);
        assertGt(cumulative, 90e18 * (uint256(day) + 1), "the old bound would have allowed it");
        bytes32 root = next.leaf(who, cumulative);
        vm.prank(publisher);
        next.proposeRoot(day, root, paid + 5_000e18, bytes32(0), "");
        vm.warp(block.timestamp + next.challengeDelay());
        uint256 before = d.long.balanceOf(who);
        next.claim(who, cumulative, new bytes32[](0));
        assertEq(d.long.balanceOf(who) - before, 5_000e18);
        // Above the new bound is still refused.
        assertLe(cumulative, next.maxRewardPerDay() * (uint256(day) + 1));
    }
}
