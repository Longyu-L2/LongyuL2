// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {LongyuNode} from "../src/LongyuNode.sol";
import {NodeSale} from "../src/NodeSale.sol";
import {LiquidityVault} from "../src/LiquidityVault.sol";
import {LongyuNodeMirror} from "../src/LongyuNodeMirror.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {MockStablecoin} from "../test/mocks/MockStablecoin.sol";
import {MockPriceFeed} from "../test/mocks/MockPriceFeed.sol";
import {Safes} from "./Safes.sol";

interface IDescribedFeed is IAggregatorV3 {
    function description() external view returns (string memory);
}

/// @notice LONGYU Nodes. On BNB Smart Chain: deploys the Node contract, the sale and the Liquidity Vault,
///         makes the sale the only minter from the start and gives all three straight to the founders'
///         Safe, so the deploying key never holds any power over them. On LONGYU: deploys the Nodes'
///         mirror. Locally: everything against a mock USDT and a mock BNB/USD feed.
/// @dev NODES_MODE picks the mode: "bsc" (the default on chain 56), "mirror" (the default on LONGYU
///      mainnet, 668800) or "local" (the default anywhere else, such as anvil).
///      bsc     SAFE                   the founders' Safe on BSC: owner of all three contracts
///              NODES_PASS_SIGNER      the address of the API's pass key
///              NODES_OPS              the Safe that receives the ops share of every payment
///              NODES_UNLOCK_DEADLINE  the latest moment Nodes unlock by themselves (unix seconds, at most
///                                     three years ahead)
///              NODES_USDT, NODES_BNB_USD_FEED  BSC-USD and Chainlink BNB/USD by default; both are checked
///              NODES_MAX_SUPPLY (6200), NODES_FREE_CAP (200), NODES_NOTICE (7 days in seconds),
///              NODES_LIQUIDITY_BPS (7000), NODES_MAX_DISCOUNT_BPS (3000), NODES_MAX_FEED_AGE (3600),
///              NODES_MAX_PER_WALLET (10, the most Nodes one wallet can get; the Safe can change it later)
///      mirror  SAFE                   the LONGYU Safe (on a test chain it defaults to the deploying key)
///              NODES_MIRROR_MINTER    the address of the API's mirror key
///      local   NODES_OWNER, NODES_PASS_SIGNER, NODES_OPS  each defaults to the deploying key
///              NODES_LOCAL_BNB_USD    the mock feed's price, 8 decimals (default 600e8)
///              The deploying key gets 1,000,000 test USDT and, when it is the owner, season 1 opens at
///              once: 1,000 Nodes at 15 USDT for 30 days. The mock feed goes stale after an hour; anyone
///              can refresh it with setAnswer.
///      Run: forge script script/DeployNodes.s.sol --rpc-url $RPC --broadcast [signer flags]
contract DeployNodes is Script {
    uint256 public constant BSC = 56;
    uint256 public constant LONGYU_MAINNET = 668800;
    /// Binance-Peg BSC-USD (USDT) on BSC, 18 decimals.
    address public constant BSC_USD = 0x55d398326f99059fF775485246999027B3197955;
    /// Chainlink BNB / USD on BSC, 8 decimals.
    address public constant BNB_USD_FEED = 0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE;

    struct Params {
        address owner;
        address passSigner;
        address ops;
        address usdt;
        address feed;
        uint256 maxSupply;
        uint256 freeCap;
        uint64 unlockDeadline;
        uint256 notice;
        uint16 liquidityBps;
        uint16 maxDiscountBps;
        uint32 maxFeedAge;
        uint16 maxPerWallet;
    }

    struct Deployment {
        LongyuNode node;
        NodeSale sale;
        LiquidityVault vault;
    }

    error SenderRequired();
    error UnknownMode(string mode);
    error WrongChain(uint256 chainId);
    error NotBscUsd(address usdt);
    error BadFeed(string what);
    error SameKey(string what);
    error MissingAddress(string what);
    error NotHandedOver(string what);

    function run() external {
        if (msg.sender == DEFAULT_SENDER) revert SenderRequired();
        string memory fallbackMode =
            block.chainid == BSC ? "bsc" : block.chainid == LONGYU_MAINNET ? "mirror" : "local";
        string memory mode = vm.envOr("NODES_MODE", fallbackMode);
        bytes32 m = keccak256(bytes(mode));
        if (m == keccak256("bsc")) _runBsc();
        else if (m == keccak256("mirror")) _runMirror();
        else if (m == keccak256("local")) _runLocal();
        else revert UnknownMode(mode);
    }

    // ------------------------------------------------------------------ BNB Smart Chain

    function _runBsc() internal {
        Params memory p = Params({
            owner: vm.envAddress("SAFE"),
            passSigner: vm.envAddress("NODES_PASS_SIGNER"),
            ops: vm.envAddress("NODES_OPS"),
            usdt: vm.envOr("NODES_USDT", BSC_USD),
            feed: vm.envOr("NODES_BNB_USD_FEED", BNB_USD_FEED),
            maxSupply: vm.envOr("NODES_MAX_SUPPLY", uint256(6_200)),
            freeCap: vm.envOr("NODES_FREE_CAP", uint256(200)),
            unlockDeadline: SafeCast.toUint64(vm.envUint("NODES_UNLOCK_DEADLINE")),
            notice: vm.envOr("NODES_NOTICE", uint256(7 days)),
            liquidityBps: SafeCast.toUint16(vm.envOr("NODES_LIQUIDITY_BPS", uint256(7_000))),
            maxDiscountBps: SafeCast.toUint16(vm.envOr("NODES_MAX_DISCOUNT_BPS", uint256(3_000))),
            maxFeedAge: SafeCast.toUint32(vm.envOr("NODES_MAX_FEED_AGE", uint256(3_600))),
            maxPerWallet: SafeCast.toUint16(vm.envOr("NODES_MAX_PER_WALLET", uint256(10)))
        });
        vm.startBroadcast();
        Deployment memory d = deployBsc(msg.sender, p);
        vm.stopBroadcast();
        _log(d, p);
        console2.log("deployment block", block.number);
    }

    /// @notice The BSC deployment, after checking the Safes, the tokens and the keys. Both the owner
    ///         and ops must be real multisig Safes the deploying key cannot sign for.
    function deployBsc(address deployer, Params memory p) public returns (Deployment memory d) {
        if (block.chainid != BSC) revert WrongChain(block.chainid);
        if (p.usdt != BSC_USD) revert NotBscUsd(p.usdt);
        // The pass key is a hot key on the API: it must never own anything or receive the ops share, and
        // the deploying key must keep nothing.
        if (p.passSigner == deployer || p.ops == deployer) revert SameKey("a role is the deploying key");
        if (p.passSigner == p.owner || p.passSigner == p.ops) {
            revert SameKey("the pass key has another role");
        }
        checkFeed(p.feed, p.maxFeedAge);
        Safes.requireMultisig(p.owner, deployer);
        Safes.requireMultisig(p.ops, deployer);
        d = deploy(deployer, p);
    }

    /// @notice Reverts unless `feed` is a live BNB / USD feed with 8 decimals and a fresh, positive answer.
    function checkFeed(address feed, uint32 maxAge) public view {
        if (feed.code.length == 0) revert BadFeed("no code");
        IDescribedFeed f = IDescribedFeed(feed);
        if (f.decimals() != 8) revert BadFeed("decimals");
        if (keccak256(bytes(f.description())) != keccak256("BNB / USD")) revert BadFeed("description");
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) = f.latestRoundData();
        if (answer <= 0) revert BadFeed("answer");
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge || answeredInRound < roundId)
        {
            revert BadFeed("stale");
        }
    }

    /// @notice Deploys the vault, the Node contract and the sale, in that order. The sale's address is worked
    ///         out first, so the Node contract names it as its minter in its constructor and every contract
    ///         belongs to `p.owner` from its first block.
    function deploy(address deployer, Params memory p) public returns (Deployment memory d) {
        address saleAt = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 2);
        d.vault = new LiquidityVault(p.owner, p.notice);
        d.node = new LongyuNode(p.owner, saleAt, p.maxSupply, p.unlockDeadline);
        d.sale = new NodeSale(
            p.owner,
            d.node,
            IERC20(p.usdt),
            IAggregatorV3(p.feed),
            address(d.vault),
            p.ops,
            p.passSigner,
            p.liquidityBps,
            p.maxDiscountBps,
            p.freeCap,
            p.maxFeedAge,
            p.maxPerWallet
        );
        check(d, p);
    }

    function check(Deployment memory d, Params memory p) public view {
        if (d.node.minter() != address(d.sale)) revert NotHandedOver("the sale is not the minter");
        if (d.node.owner() != p.owner || d.sale.owner() != p.owner || d.vault.owner() != p.owner) {
            revert NotHandedOver("owner");
        }
        if (
            d.node.pendingOwner() != address(0) || d.sale.pendingOwner() != address(0)
                || d.vault.pendingOwner() != address(0)
        ) {
            revert NotHandedOver("pending owner");
        }
        if (d.node.maxSupply() != p.maxSupply || d.node.unlockDeadline() != p.unlockDeadline) {
            revert NotHandedOver("node");
        }
        if (d.node.totalSupply() != 0 || d.node.isUnlocked()) revert NotHandedOver("node not fresh");
        if (address(d.sale.node()) != address(d.node) || d.sale.vault() != address(d.vault)) {
            revert NotHandedOver("wiring");
        }
        if (address(d.sale.usdt()) != p.usdt || address(d.sale.bnbUsdFeed()) != p.feed) {
            revert NotHandedOver("tokens");
        }
        if (d.sale.ops() != p.ops || d.sale.passSigner() != p.passSigner) revert NotHandedOver("keys");
        if (
            d.sale.liquidityBps() != p.liquidityBps || d.sale.maxDiscountBps() != p.maxDiscountBps
                || d.sale.freeCap() != p.freeCap || d.sale.maxFeedAge() != p.maxFeedAge
                || d.sale.maxPerWallet() != p.maxPerWallet
        ) revert NotHandedOver("sale limits");
        if (d.sale.seasonCount() != 0 || d.sale.freeClaimed() != 0 || d.sale.paused()) {
            revert NotHandedOver("sale not fresh");
        }
        if (d.vault.notice() != p.notice || d.vault.releaseCount() != 0) revert NotHandedOver("vault");
    }

    // ------------------------------------------------------------------ LONGYU

    function _runMirror() internal {
        address owner = block.chainid == LONGYU_MAINNET ? vm.envAddress("SAFE") : vm.envOr("SAFE", msg.sender);
        address minter = vm.envAddress("NODES_MIRROR_MINTER");
        vm.startBroadcast();
        LongyuNodeMirror mirror = deployMirror(msg.sender, owner, minter);
        vm.stopBroadcast();
        console2.log("chain id        ", block.chainid);
        console2.log("LongyuNodeMirror", address(mirror));
        console2.log("owner           ", owner);
        console2.log("mirror key      ", minter);
        console2.log("deployment block", block.number);
    }

    /// @notice Deploys the mirror. On LONGYU mainnet its owner must be the Safe and the mirror key a key of
    ///         its own.
    function deployMirror(address deployer, address owner, address minter)
        public
        returns (LongyuNodeMirror mirror)
    {
        if (block.chainid == BSC) revert WrongChain(block.chainid);
        if (minter == address(0)) revert MissingAddress("mirror key");
        if (block.chainid == LONGYU_MAINNET) {
            if (minter == deployer || minter == owner) revert SameKey("the mirror key has another role");
            Safes.requireMultisig(owner, deployer);
        }
        mirror = new LongyuNodeMirror(owner, minter);
        checkMirror(mirror, owner, minter);
    }

    function checkMirror(LongyuNodeMirror mirror, address owner, address minter) public view {
        if (mirror.owner() != owner || mirror.pendingOwner() != address(0)) {
            revert NotHandedOver("mirror owner");
        }
        if (mirror.minter() != minter) revert NotHandedOver("mirror key");
        if (mirror.totalSupply() != 0) revert NotHandedOver("mirror not fresh");
    }

    // ------------------------------------------------------------------ local

    function _runLocal() internal {
        address owner = vm.envOr("NODES_OWNER", msg.sender);
        address passSigner = vm.envOr("NODES_PASS_SIGNER", msg.sender);
        address ops = vm.envOr("NODES_OPS", msg.sender);
        int256 bnbUsd = vm.envOr("NODES_LOCAL_BNB_USD", int256(600e8));
        vm.startBroadcast();
        (Deployment memory d, MockStablecoin usdt, MockPriceFeed feed) =
            deployLocal(msg.sender, owner, passSigner, ops, bnbUsd);
        vm.stopBroadcast();
        Params memory p = localParams(owner, passSigner, ops, address(usdt), address(feed));
        _log(d, p);
        console2.log("seasons         ", d.sale.seasonCount());
    }

    function localParams(address owner, address passSigner, address ops, address usdt, address feed)
        public
        view
        returns (Params memory)
    {
        return Params({
            owner: owner,
            passSigner: passSigner,
            ops: ops,
            usdt: usdt,
            feed: feed,
            maxSupply: 6_200,
            freeCap: 200,
            unlockDeadline: uint64(block.timestamp + 365 days),
            notice: 7 days,
            liquidityBps: 7_000,
            maxDiscountBps: 3_000,
            maxFeedAge: 3_600,
            maxPerWallet: 10
        });
    }

    /// @notice The whole sale against a mock USDT and a mock price feed, for anvil and test chains.
    function deployLocal(address deployer, address owner, address passSigner, address ops, int256 bnbUsd)
        public
        returns (Deployment memory d, MockStablecoin usdt, MockPriceFeed feed)
    {
        if (block.chainid == BSC || block.chainid == LONGYU_MAINNET) revert WrongChain(block.chainid);
        usdt = new MockStablecoin();
        feed = new MockPriceFeed(8, bnbUsd, "BNB / USD");
        d = deploy(deployer, localParams(owner, passSigner, ops, address(usdt), address(feed)));
        usdt.mint(deployer, 1_000_000e18);
        if (owner == deployer) {
            d.sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 30 days), 1_000, 15e18);
        }
    }

    function _log(Deployment memory d, Params memory p) internal pure {
        console2.log("LongyuNode      ", address(d.node));
        console2.log("NodeSale        ", address(d.sale));
        console2.log("LiquidityVault  ", address(d.vault));
        console2.log("USDT            ", p.usdt);
        console2.log("BNB/USD feed    ", p.feed);
        console2.log("owner           ", p.owner);
        console2.log("pass signer     ", p.passSigner);
        console2.log("ops             ", p.ops);
    }
}
