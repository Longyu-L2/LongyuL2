// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {EmissionSchedule} from "../src/EmissionSchedule.sol";
import {LongMiningToken} from "../src/LongMiningToken.sol";
import {MintingVault} from "../src/MintingVault.sol";
import {MiningDistributor} from "../src/MiningDistributor.sol";

/// @notice LONGYU mainnet: replaces LONG with the token whose maximum is 750,000,000, as published in
///         the tokenomics. Mining and LONGYU Node rewards share a pool of 450,000,000 (150,000,000 and
///         300,000,000); the other 300,000,000 can be created only after the TGE, by the timelock.
///         Every balance of the first LONG is created in the new one, one for one, and every claimed
///         amount is carried over, so each miner's wallet and each claim continue where they were.
///         Nothing else is created.
///
///         1. deploy  (mining key)  The schedule (same day 0), LONG, its minting vault and the
///                    distributor, with the roles of the stack they replace: the timelock as admin, the
///                    same publisher and guardians. The mining key keeps admin of LONG and of the
///                    distributor only until the copy is complete.
///         2. pause   (a guardian)  The distributor in use is paused. Only the timelock could reopen it.
///         3. finish  (mining key)  Every holder's balance created in the new LONG, every claimed amount
///                    copied to the new distributor, both closed once they add up to what the old
///                    distributor has paid, and the mining key's roles given up.
///
/// @dev  MODE=deploy. Step 3 reads tens of thousands of accounts, more than a script pinned to one
///       block can read through the public RPC: script/replace-long.mjs sends the same calls
///       (`finish` here is what the tests run).
contract ReplaceLongMainnet is Script {
    /// The contracts and keys involved: LONGYU mainnet's, unless a test sets others with use().
    struct Setup {
        MiningDistributor old;
        TimelockController timelock;
        address safe;
        address publisher;
        address watch;
        address watchtower;
        address miningKey;
    }

    struct Deployment {
        EmissionSchedule schedule;
        LongMiningToken long;
        MintingVault vault;
        MiningDistributor distributor;
    }

    MiningDistributor public OLD = MiningDistributor(payable(0x7BA5d08Bb31271AF4bDfB5F5073384cEB6d9d3e0));
    TimelockController public TIMELOCK = TimelockController(payable(0x5767D430cbBc422c2B9E6a81390cF56C737B87Ab));
    address public SAFE = 0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463;
    address public PUBLISHER = 0xBE12a966CCDA84798ed16bb1831FD650f68a27cc;
    address public WATCH = 0xC577C96e0C01a0252cB23cB01a6524b82583F6d1;
    address public WATCHTOWER = 0xA9f8e1fe7BD32aD9C91e745bF3bb7010Dfb9D12B;
    address public MINING_KEY = 0xC436309c1bff4ED19bdC0b83bec399c06B45e990;

    /// For tests: the same steps against a stack deployed elsewhere.
    function use(Setup memory x) external {
        OLD = x.old;
        TIMELOCK = x.timelock;
        SAFE = x.safe;
        PUBLISHER = x.publisher;
        WATCH = x.watch;
        WATCHTOWER = x.watchtower;
        MINING_KEY = x.miningKey;
    }

    /// Mining (150,000,000) and Node rewards (300,000,000).
    uint256 public constant POOL = 450_000_000e18;
    /// The pool is reachable from day 99; what each day really pays is set by the reward rules.
    uint256 public constant DAILY_BUDGET = 4_500_000e18;
    uint256 public constant MAX_DAILY_INCREASE = 9_000_000e18;
    uint256 public constant BATCH = 150;

    error NotLongyuMainnet();
    error Unexpected(string what);

    function run() external {
        if (block.chainid != 668800) revert NotLongyuMainnet();
        if (!eq(vm.envString("MODE"), "deploy")) revert Unexpected("MODE");
        // Local rehearsals only: a stack deployed on a local chain in place of mainnet's.
        OLD = MiningDistributor(payable(vm.envOr("REHEARSAL_OLD", address(OLD))));
        TIMELOCK = TimelockController(payable(vm.envOr("REHEARSAL_TIMELOCK", address(TIMELOCK))));
        Deployment memory d = deploy(MINING_KEY);
        console2.log("EmissionSchedule ", address(d.schedule));
        console2.log("LONG             ", address(d.long));
        console2.log("MintingVault     ", address(d.vault));
        console2.log("MiningDistributor", address(d.distributor));
    }

    // ------------------------------------------------------------------ 1. deploy

    function deploy(address key) public returns (Deployment memory d) {
        LongMiningToken oldLong = LongMiningToken(OLD.asset());
        EmissionSchedule oldSchedule = OLD.schedule();
        vm.startBroadcast(key);
        d.schedule =
            new EmissionSchedule(oldSchedule.startTime(), DAILY_BUDGET, oldSchedule.periodDays(), 0, POOL);
        d.long = new LongMiningToken(key, d.schedule, oldLong.unlockDeadline(), address(oldLong), address(OLD));
        d.vault = new MintingVault(address(d.long), d.schedule, key);
        d.distributor = new MiningDistributor(
            address(d.long),
            d.schedule,
            OLD.maxRewardPerDay(),
            OLD.challengeDelay(),
            MAX_DAILY_INCREASE,
            key,
            PUBLISHER,
            SAFE,
            address(OLD)
        );
        d.long.setMiningMinter(address(d.vault));
        d.vault.setDistributor(address(d.distributor));
        d.distributor.setVault(d.vault);
        bytes32 guardian = d.distributor.GUARDIAN_ROLE();
        d.distributor.grantRole(guardian, WATCH);
        d.distributor.grantRole(guardian, WATCHTOWER);
        d.long.grantRole(d.long.ALLOCATOR_ROLE(), address(TIMELOCK));
        bytes32 admin = d.long.DEFAULT_ADMIN_ROLE();
        d.long.grantRole(admin, address(TIMELOCK));
        d.vault.grantRole(admin, address(TIMELOCK));
        d.distributor.grantRole(admin, address(TIMELOCK));
        d.vault.renounceRole(admin, key);
        vm.stopBroadcast();
        checkDeployed(d, key);
    }

    function checkDeployed(Deployment memory d, address key) public view {
        LongMiningToken oldLong = LongMiningToken(OLD.asset());
        bytes32 admin = d.long.DEFAULT_ADMIN_ROLE();
        if (d.long.MAX_SUPPLY() != 750_000_000e18 || d.long.miningCap() != POOL || d.schedule.totalCap() != POOL) {
            revert Unexpected("supply");
        }
        if (d.long.totalSupply() != 0 || d.long.migrationComplete()) revert Unexpected("LONG is not new");
        if (d.long.replaces() != address(oldLong) || address(d.long.replacedDistributor()) != address(OLD)) {
            revert Unexpected("replaced LONG");
        }
        if (d.long.unlockDeadline() != oldLong.unlockDeadline() || d.long.isUnlocked()) revert Unexpected("unlock date");
        if (d.schedule.startTime() != OLD.schedule().startTime() || d.schedule.decayBps() != 0) revert Unexpected("schedule");
        if (
            address(d.long.schedule()) != address(d.schedule) || address(d.vault.schedule()) != address(d.schedule)
                || address(d.distributor.schedule()) != address(d.schedule)
        ) revert Unexpected("schedule wiring");
        if (
            d.long.miningMinter() != address(d.vault) || d.vault.asset() != address(d.long)
                || d.vault.distributor() != address(d.distributor) || address(d.distributor.vault()) != address(d.vault)
                || d.distributor.asset() != address(d.long)
        ) revert Unexpected("vault wiring");
        if (
            d.distributor.maxRewardPerDay() != OLD.maxRewardPerDay() || d.distributor.challengeDelay() != OLD.challengeDelay()
                || d.distributor.maxDailyIncrease() != MAX_DAILY_INCREASE || address(d.distributor.predecessor()) != address(OLD)
                || d.distributor.carryOverComplete()
        ) revert Unexpected("distributor settings");
        if (!d.distributor.hasRole(d.distributor.PUBLISHER_ROLE(), PUBLISHER)) revert Unexpected("publisher");
        bytes32 g = d.distributor.GUARDIAN_ROLE();
        if (!d.distributor.hasRole(g, SAFE) || !d.distributor.hasRole(g, WATCH) || !d.distributor.hasRole(g, WATCHTOWER)) {
            revert Unexpected("guardians");
        }
        if (d.distributor.hasRole(g, key) || d.distributor.hasRole(d.distributor.PUBLISHER_ROLE(), key)) {
            revert Unexpected("the mining key has a role it should not");
        }
        address t = address(TIMELOCK);
        if (!d.long.hasRole(admin, t) || !d.vault.hasRole(admin, t) || !d.distributor.hasRole(admin, t)) {
            revert Unexpected("timelock admin");
        }
        if (!d.long.hasRole(d.long.ALLOCATOR_ROLE(), t) || d.long.hasRole(d.long.ALLOCATOR_ROLE(), key)) {
            revert Unexpected("allocator");
        }
        if (d.vault.hasRole(admin, key)) revert Unexpected("the mining key is admin of the vault");
    }

    // ------------------------------------------------------------------ 3. finish

    function finish(Deployment memory d, address[] memory accounts, address key) public {
        if (!OLD.paused()) revert Unexpected("the old distributor is not paused");
        bytes32 admin = d.long.DEFAULT_ADMIN_ROLE();
        vm.startBroadcast(key);
        for (uint256 i; i < accounts.length; i += BATCH) {
            uint256 end = i + BATCH < accounts.length ? i + BATCH : accounts.length;
            address[] memory batch = new address[](end - i);
            for (uint256 j = i; j < end; ++j) batch[j - i] = accounts[j];
            d.long.migrate(batch);
            d.distributor.carryOver(batch);
        }
        d.long.completeMigration();
        d.distributor.completeCarryOver();
        d.long.renounceRole(admin, key);
        d.distributor.renounceRole(admin, key);
        vm.stopBroadcast();
        checkFinished(d, accounts, key);
    }

    function checkFinished(Deployment memory d, address[] memory accounts, address key) public view {
        LongMiningToken oldLong = LongMiningToken(OLD.asset());
        uint256 paid = OLD.totalClaimed();
        if (!d.long.migrationComplete() || d.long.migrated() != paid || d.long.totalSupply() != paid || d.long.mined() != paid) {
            revert Unexpected("balances");
        }
        if (!d.distributor.carryOverComplete() || d.distributor.totalClaimed() != paid) revert Unexpected("claims");
        for (uint256 i; i < accounts.length; ++i) {
            if (d.long.balanceOf(accounts[i]) != oldLong.balanceOf(accounts[i])) revert Unexpected("a balance");
            if (d.distributor.claimed(accounts[i]) != OLD.claimed(accounts[i])) revert Unexpected("a claimed amount");
        }
        if (d.long.allocated() != 0) revert Unexpected("an allocation was created");
        bytes32 admin = d.long.DEFAULT_ADMIN_ROLE();
        if (d.long.hasRole(admin, key) || d.vault.hasRole(admin, key) || d.distributor.hasRole(admin, key)) {
            revert Unexpected("the mining key is still admin");
        }
        address t = address(TIMELOCK);
        if (!d.long.hasRole(admin, t) || !d.vault.hasRole(admin, t) || !d.distributor.hasRole(admin, t)) {
            revert Unexpected("timelock admin");
        }
        if (d.distributor.paused()) revert Unexpected("paused");
    }

    function eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
