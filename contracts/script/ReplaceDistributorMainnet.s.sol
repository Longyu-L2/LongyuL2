// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MiningDistributor} from "../src/MiningDistributor.sol";
import {MintingVault} from "../src/MintingVault.sol";
import {IMiningVault} from "../src/interfaces/IMiningVault.sol";

/// @notice LONGYU mainnet: replaces the mining distributor with one whose per-user bound also covers
///         LONGYU Node rewards, so they are claimed with mining every day: 10,100 LONG a day (90 for
///         mining, up to 500 for each of 10 Nodes, and an operator's 10% of 100 hosted Nodes). Every
///         other setting, role and the vault stay as they are; every claimed amount is carried over.
///
///         1. deploy   (mining key)  The new distributor: the old one's settings with the new bound, the
///                     old one as predecessor, its publisher and guardians, the timelock as admin. The
///                     mining key keeps admin only until the carry-over is complete.
///         2. schedule (Safe)        timelock.schedule: the vault's distributor becomes the new one.
///         3. switch   (Safe)        One transaction after the timelock's delay: pause the old
///                     distributor, then timelock.execute.
///         4. finish   (mining key)  Copy every claimed amount, complete the carry-over, give up the
///                     mining key's roles; the old distributor returns what it holds to the vault.
///
/// @dev  MODE=deploy | calls | finish. finish takes ACCOUNTS_FILE: every address that has claimed from
///       the old distributor, as JSON, written by script/collect-claimers.mjs once the old one is
///       paused. The Safe's calldata is printed by MODE=calls with NEW set.
contract ReplaceDistributorMainnet is Script {
    /// The contracts and keys involved: LONGYU mainnet's, unless a test sets others with use().
    struct Setup {
        MiningDistributor old;
        MintingVault vault;
        TimelockController timelock;
        address safe;
        address publisher;
        address watch;
        address watchtower;
        address miningKey;
    }

    MiningDistributor public OLD = MiningDistributor(payable(0x39F71d572a8aeE7D2DDF6F94c01f47908304f8d2));
    MintingVault public VAULT = MintingVault(0x185eEc50d8D22090575D48bcF416237339c9eD06);
    TimelockController public TIMELOCK = TimelockController(payable(0x5767D430cbBc422c2B9E6a81390cF56C737B87Ab));
    address public SAFE = 0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463;
    address public PUBLISHER = 0xBE12a966CCDA84798ed16bb1831FD650f68a27cc;
    address public WATCH = 0xC577C96e0C01a0252cB23cB01a6524b82583F6d1;
    address public WATCHTOWER = 0xA9f8e1fe7BD32aD9C91e745bF3bb7010Dfb9D12B;
    address public MINING_KEY = 0xC436309c1bff4ED19bdC0b83bec399c06B45e990;

    /// For tests: the same steps against a stack deployed elsewhere.
    function use(Setup memory x) external {
        OLD = x.old;
        VAULT = x.vault;
        TIMELOCK = x.timelock;
        SAFE = x.safe;
        PUBLISHER = x.publisher;
        WATCH = x.watch;
        WATCHTOWER = x.watchtower;
        MINING_KEY = x.miningKey;
    }

    uint256 public constant MAX_REWARD_PER_DAY = 10_100e18;
    bytes32 public constant SALT = keccak256("LONGYU mining distributor 2: Node rewards");
    uint256 public constant CARRY_BATCH = 200;

    error NotLongyuMainnet();
    error Unexpected(string what);

    function run() external {
        if (block.chainid != 668800) revert NotLongyuMainnet();
        string memory mode = vm.envString("MODE");
        if (eq(mode, "deploy")) {
            MiningDistributor next = deploy(MINING_KEY);
            console2.log("New distributor", address(next));
        } else if (eq(mode, "calls")) {
            printCalls(MiningDistributor(payable(vm.envAddress("NEW"))));
        } else if (eq(mode, "finish")) {
            finish(MiningDistributor(payable(vm.envAddress("NEW"))), accountsFrom(vm.envString("ACCOUNTS_FILE")), MINING_KEY);
        } else {
            revert Unexpected("MODE");
        }
    }

    // ------------------------------------------------------------------ 1. deploy

    function deploy(address key) public returns (MiningDistributor next) {
        if (VAULT.distributor() != address(OLD)) revert Unexpected("the vault no longer funds the old distributor");
        vm.startBroadcast(key);
        next = new MiningDistributor(
            OLD.asset(), OLD.schedule(), MAX_REWARD_PER_DAY, OLD.challengeDelay(), OLD.maxDailyIncrease(), key, PUBLISHER, SAFE, address(OLD)
        );
        next.grantRole(next.GUARDIAN_ROLE(), WATCH);
        next.grantRole(next.GUARDIAN_ROLE(), WATCHTOWER);
        next.grantRole(next.DEFAULT_ADMIN_ROLE(), address(TIMELOCK));
        next.setVault(IMiningVault(address(VAULT)));
        vm.stopBroadcast();
        checkDeployed(next, key);
    }

    function checkDeployed(MiningDistributor next, address key) public view {
        if (next.maxRewardPerDay() != MAX_REWARD_PER_DAY) revert Unexpected("bound");
        if (
            next.asset() != OLD.asset() || next.schedule() != OLD.schedule() || next.challengeDelay() != OLD.challengeDelay()
                || next.maxDailyIncrease() != OLD.maxDailyIncrease() || address(next.predecessor()) != address(OLD)
        ) revert Unexpected("settings");
        if (address(next.vault()) != address(VAULT)) revert Unexpected("vault");
        if (!next.hasRole(next.PUBLISHER_ROLE(), PUBLISHER)) revert Unexpected("publisher");
        if (!next.hasRole(next.GUARDIAN_ROLE(), SAFE) || !next.hasRole(next.GUARDIAN_ROLE(), WATCH) || !next.hasRole(next.GUARDIAN_ROLE(), WATCHTOWER)) {
            revert Unexpected("guardians");
        }
        if (!next.hasRole(next.DEFAULT_ADMIN_ROLE(), address(TIMELOCK)) || !next.hasRole(next.DEFAULT_ADMIN_ROLE(), key)) revert Unexpected("admins");
        if (next.carryOverComplete()) revert Unexpected("carry-over");
    }

    // ------------------------------------------------------- 2 and 3. the Safe's calls

    function setDistributorCall(MiningDistributor next) public pure returns (bytes memory) {
        return abi.encodeCall(MintingVault.setDistributor, (address(next)));
    }

    /// The Safe's transaction 2: to the timelock, value 0.
    function scheduleCalldata(MiningDistributor next) public view returns (bytes memory) {
        return abi.encodeCall(TimelockController.schedule, (address(VAULT), 0, setDistributorCall(next), bytes32(0), SALT, TIMELOCK.getMinDelay()));
    }

    /// The Safe's transaction 3, as two calls in one batch: OLD.pause(), then the timelock's execute.
    function switchCalldata(MiningDistributor next) public view returns (bytes memory pause, bytes memory execute) {
        pause = abi.encodeCall(MiningDistributor.pause, ());
        execute = abi.encodeCall(TimelockController.execute, (address(VAULT), 0, setDistributorCall(next), bytes32(0), SALT));
    }

    function printCalls(MiningDistributor next) public view {
        checkDeployed(next, MINING_KEY);
        console2.log("Safe transaction 2 (schedule), to the timelock", address(TIMELOCK));
        console2.logBytes(scheduleCalldata(next));
        (bytes memory pause, bytes memory execute) = switchCalldata(next);
        console2.log("Safe transaction 3 (switch), a batch of two calls. First, to the old distributor", address(OLD));
        console2.logBytes(pause);
        console2.log("then to the timelock", address(TIMELOCK));
        console2.logBytes(execute);
        console2.log("Ready from (unix time)", TIMELOCK.getTimestamp(TIMELOCK.hashOperation(address(VAULT), 0, setDistributorCall(next), bytes32(0), SALT)));
    }

    // ------------------------------------------------------------------ 4. finish

    function finish(MiningDistributor next, address[] memory accounts, address key) public {
        if (!OLD.paused()) revert Unexpected("the old distributor is not paused");
        if (VAULT.distributor() != address(next)) revert Unexpected("the vault does not fund the new distributor yet");
        vm.startBroadcast(key);
        for (uint256 i; i < accounts.length; i += CARRY_BATCH) {
            uint256 end = i + CARRY_BATCH < accounts.length ? i + CARRY_BATCH : accounts.length;
            address[] memory batch = new address[](end - i);
            for (uint256 j = i; j < end; ++j) batch[j - i] = accounts[j];
            next.carryOver(batch);
        }
        next.completeCarryOver();
        OLD.returnToVault();
        next.renounceRole(next.DEFAULT_ADMIN_ROLE(), key);
        vm.stopBroadcast();
        checkFinished(next, accounts, key);
    }

    function checkFinished(MiningDistributor next, address[] memory accounts, address key) public view {
        if (!next.carryOverComplete() || next.totalClaimed() != OLD.totalClaimed()) revert Unexpected("claims");
        for (uint256 i; i < accounts.length; ++i) {
            if (next.claimed(accounts[i]) != OLD.claimed(accounts[i])) revert Unexpected("claimed amount");
        }
        if (IERC20(OLD.asset()).balanceOf(address(OLD)) != 0) revert Unexpected("the old distributor still holds LONG");
        if (next.hasRole(next.DEFAULT_ADMIN_ROLE(), key)) revert Unexpected("the mining key is still admin");
        if (!next.hasRole(next.DEFAULT_ADMIN_ROLE(), address(TIMELOCK))) revert Unexpected("timelock admin");
        if (next.paused()) revert Unexpected("paused");
    }

    /// The claimers as script/collect-claimers.mjs writes them: { "accounts": [...] }.
    function accountsFrom(string memory path) public view returns (address[] memory) {
        return vm.parseJsonAddressArray(vm.readFile(path), ".accounts");
    }

    function eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
