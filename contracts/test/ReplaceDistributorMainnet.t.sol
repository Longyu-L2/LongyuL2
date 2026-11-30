// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MiningDistributor} from "../src/MiningDistributor.sol";
import {ReplaceDistributorMainnet} from "../script/ReplaceDistributorMainnet.s.sol";

/// The whole replacement on a fork of LONGYU mainnet, with the real claimers: deploy, the Safe's
/// schedule, the timelock's wait, the Safe's switch, the carry-over, and a Node-sized claim the old
/// bound refused. Runs only with LONGYU_FORK=1 (and script/data/claimers-mainnet.json from
/// script/collect-claimers.mjs); skipped otherwise.
contract ReplaceDistributorMainnetTest is Test {
    ReplaceDistributorMainnet internal s;

    function setUp() public {
        if (!vm.envOr("LONGYU_FORK", false)) return;
        vm.createSelectFork(vm.envOr("LONGYU_RPC", string("https://rpc.longyu.network")));
        s = new ReplaceDistributorMainnet();
    }

    function test_replacement_on_a_fork_of_mainnet() public {
        if (address(s) == address(0)) return;
        // 1. Deploy, as the mining key.
        MiningDistributor next = s.deploy(s.MINING_KEY());
        // 2 and 3. The Safe's two transactions, the timelock's delay between them.
        safeSwitch(next);
        // 4. Carry-over, the old one's LONG back to the vault, the key's roles given up.
        uint256 realTotal = s.OLD().totalClaimed();
        address[] memory accounts = carryOver(next);
        // 5. A Node-sized claim on the new one.
        nodeSizedClaim(next, accounts[0], realTotal);
    }

    /// A public RPC keeps only the last minutes of state, too little to read all claimers through a
    /// fork: the rehearsal carries over the first FORK_ACCOUNTS of them (default 300) and sets the old
    /// distributor's total to theirs, so completeCarryOver's check still holds. script/check-carryover
    /// covers the full list (its gas and batches) without a fork.
    function claimersForFork() internal returns (address[] memory some) {
        address[] memory all = s.accountsFrom("script/data/claimers-mainnet.json");
        assertGt(all.length, 0, "no claimers file");
        uint256 n = vm.envOr("FORK_ACCOUNTS", uint256(300));
        if (n > all.length) n = all.length;
        some = new address[](n);
        uint256 sum;
        MiningDistributor old = s.OLD();
        for (uint256 i; i < n; ++i) {
            some[i] = all[i];
            sum += old.claimed(all[i]);
        }
        // totalClaimed is the old distributor's slot 4 (forge inspect MiningDistributor storageLayout).
        vm.store(address(old), bytes32(uint256(4)), bytes32(sum));
    }

    function safeSwitch(MiningDistributor next) internal {
        // Calldata first: a prank is spent on the next call, and reading the script is one.
        address timelock = address(s.TIMELOCK());
        address safe = s.SAFE();
        address old = address(s.OLD());
        bytes memory schedule = s.scheduleCalldata(next);
        (bytes memory pause, bytes memory execute) = s.switchCalldata(next);
        uint256 delay = s.TIMELOCK().getMinDelay();
        vm.prank(safe);
        (bool ok,) = timelock.call(schedule);
        assertTrue(ok, "schedule");
        vm.prank(safe);
        (ok,) = timelock.call(execute);
        assertFalse(ok, "executed before the delay");
        vm.warp(block.timestamp + delay);
        vm.startPrank(safe);
        (ok,) = old.call(pause);
        assertTrue(ok, "pause");
        (ok,) = timelock.call(execute);
        assertTrue(ok, "execute");
        vm.stopPrank();
        assertEq(s.VAULT().distributor(), address(next));
    }

    function carryOver(MiningDistributor next) internal returns (address[] memory accounts) {
        MiningDistributor old = s.OLD();
        accounts = claimersForFork();
        uint256 claimedBefore = old.totalClaimed();
        s.finish(next, accounts, s.MINING_KEY());
        assertEq(next.totalClaimed(), claimedBefore);
        assertEq(IERC20(old.asset()).balanceOf(address(old)), 0);
        // The old distributor pays nothing more.
        // It stays paused for good, so a claim stops there.
        vm.expectRevert(Pausable.EnforcedPause.selector);
        old.claim(accounts[0], 1, new bytes32[](0));
    }

    /// A claimer is owed 5,000 LONG more (ten Nodes' day), above the old bound of 90 a day, and claims
    /// it once the challenge delay has passed.
    function nodeSizedClaim(MiningDistributor next, address who, uint256 realTotal) internal {
        IERC20 long = IERC20(next.asset());
        uint256 cumulative = next.claimed(who) + 5_000e18;
        uint64 day = uint64(next.schedule().currentDay() - 1);
        assertGt(cumulative, s.OLD().maxRewardPerDay() * (uint256(day) + 1), "the old bound would have allowed it");
        // The vault releases against what was really paid: the root's total is that and the new 5,000.
        uint256 total = realTotal + 5_000e18;
        bytes32 root = next.leaf(who, cumulative);
        vm.prank(s.PUBLISHER());
        next.proposeRoot(day, root, total, bytes32(0), "");
        vm.warp(block.timestamp + next.challengeDelay());
        uint256 before = long.balanceOf(who);
        next.claim(who, cumulative, new bytes32[](0));
        assertEq(long.balanceOf(who) - before, 5_000e18);
        assertEq(next.claimed(who), cumulative);
    }
}
