// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LongyuGenesis} from "../src/LongyuGenesis.sol";

/// @notice Deploys the LONGYU Genesis collection on LONGYU.
///         GENESIS_OWNER        the treasury Safe; it can replace the pass key, change the daily cap or end the mint early
///         GENESIS_PASS_SIGNER  the address of the signer service's pass key
///         GENESIS_START        mint opens (unix seconds)
///         GENESIS_END          mint closes (unix seconds)
///         GENESIS_MAX          most that can ever be minted (default 100000)
///         GENESIS_DAILY_CAP    most that can be minted in one UTC day (default 10000)
///         Run: forge script script/DeployGenesis.s.sol --rpc-url $LONGYU_RPC --broadcast [signer flags]
contract DeployGenesis is Script {
    function run() external returns (LongyuGenesis genesis) {
        address owner = vm.envAddress("GENESIS_OWNER");
        address passSigner = vm.envAddress("GENESIS_PASS_SIGNER");
        uint256 start = vm.envUint("GENESIS_START");
        uint256 end = vm.envUint("GENESIS_END");
        uint256 max = vm.envOr("GENESIS_MAX", uint256(100_000));
        uint256 cap = vm.envOr("GENESIS_DAILY_CAP", uint256(10_000));
        // On mainnet the owner is the founders' Safe; the testnet has no Safe on LONGYU, so its admin key owns it there.
        require(owner.code.length > 0 || block.chainid != 668800, "GENESIS_OWNER must be the Safe on mainnet");
        require(end > block.timestamp, "GENESIS_END is in the past");

        vm.startBroadcast();
        genesis = new LongyuGenesis(owner, passSigner, max, cap, start, end);
        vm.stopBroadcast();

        verify(genesis, owner, passSigner, max, cap, start, end);
        console2.log("chain id      ", block.chainid);
        console2.log("LongyuGenesis ", address(genesis));
    }

    function verify(
        LongyuGenesis genesis,
        address owner,
        address passSigner,
        uint256 max,
        uint256 cap,
        uint256 start,
        uint256 end
    ) public view {
        require(genesis.owner() == owner, "owner");
        require(genesis.passSigner() == passSigner, "pass signer");
        require(genesis.maxSupply() == max && genesis.dailyCap() == cap, "limits");
        require(genesis.mintStart() == start && genesis.mintEnd() == end, "window");
        require(genesis.totalSupply() == 0, "not empty");
    }
}
