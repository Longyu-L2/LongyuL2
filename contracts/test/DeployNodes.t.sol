// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeployNodes} from "../script/DeployNodes.s.sol";
import {CreateSafe} from "../script/CreateSafe.s.sol";
import {Safes} from "../script/Safes.sol";
import {LongyuNode} from "../src/LongyuNode.sol";
import {NodeSale} from "../src/NodeSale.sol";
import {LongyuNodeMirror} from "../src/LongyuNodeMirror.sol";
import {MockStablecoin} from "./mocks/MockStablecoin.sol";
import {MockPriceFeed} from "./mocks/MockPriceFeed.sol";

contract DeployNodesTest is Test {
    DeployNodes script;
    address safe = makeAddr("safe");
    address ops = makeAddr("ops");
    address signer;
    uint256 signerKey;
    string bscRpc = vm.envOr("BSC_RPC", string(""));
    string longyuRpc = vm.envOr("LONGYU_RPC", string(""));

    function setUp() public {
        vm.warp(1_800_000_000);
        (signer, signerKey) = makeAddrAndKey("pass signer");
        script = new DeployNodes();
    }

    function _params(address usdt, address feed) internal view returns (DeployNodes.Params memory) {
        return DeployNodes.Params({
            owner: safe,
            passSigner: signer,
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

    function _pass(NodeSale sale, address wallet, uint8 kind, uint16 quantity)
        internal
        view
        returns (NodeSale.Pass memory p, bytes memory sig)
    {
        p = NodeSale.Pass({
            wallet: wallet,
            kind: kind,
            discountBps: 0,
            quantity: quantity,
            nonce: 1,
            deadline: block.timestamp + 10 minutes
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, sale.passDigest(p));
        sig = abi.encodePacked(r, s, v);
    }

    function _safe(uint256 salt) internal returns (address) {
        address[] memory owners = new address[](3);
        owners[0] = makeAddr("signer 1");
        owners[1] = makeAddr("signer 2");
        owners[2] = makeAddr("signer 3");
        return new CreateSafe().create(owners, 2, salt, makeAddr("sender"));
    }

    // ------------------------------------------------------------------ any chain

    function test_deploy_everythingBelongsToTheOwnerAndTheSaleMintsFromTheStart() public {
        MockStablecoin usdt = new MockStablecoin();
        MockPriceFeed feed = new MockPriceFeed(8, 600e8, "BNB / USD");
        DeployNodes.Params memory p = _params(address(usdt), address(feed));
        // In a test the script contract itself sends the calls, as the broadcasting key does in a run.
        DeployNodes.Deployment memory d = script.deploy(address(script), p);
        script.check(d, p);
        assertEq(d.node.minter(), address(d.sale));
        assertEq(d.node.owner(), safe);
        assertEq(d.sale.owner(), safe);
        assertEq(d.vault.owner(), safe);

        // The deploying key has nothing to do with any of it.
        vm.startPrank(address(script));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(script)));
        d.node.setMinter(address(script));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(script)));
        d.sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 1 days), 1, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(script)));
        d.vault.announce(address(0), address(script), 1);
        vm.stopPrank();
    }

    function test_check_catchesAMinterThatIsNotTheSale() public {
        MockStablecoin usdt = new MockStablecoin();
        MockPriceFeed feed = new MockPriceFeed(8, 600e8, "BNB / USD");
        DeployNodes.Params memory p = _params(address(usdt), address(feed));
        DeployNodes.Deployment memory d = script.deploy(address(script), p);
        vm.prank(safe);
        d.node.setMinter(makeAddr("someone"));
        vm.expectRevert(
            abi.encodeWithSelector(DeployNodes.NotHandedOver.selector, "the sale is not the minter")
        );
        script.check(d, p);
        // Another Safe pending as owner is caught too.
        vm.prank(safe);
        d.node.setMinter(address(d.sale));
        vm.prank(safe);
        d.vault.transferOwnership(makeAddr("other"));
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.NotHandedOver.selector, "pending owner"));
        script.check(d, p);
    }

    function test_local_aWorkingSaleOnAMockUsdtAndFeed() public {
        address deployer = address(script);
        (DeployNodes.Deployment memory d, MockStablecoin usdt, MockPriceFeed feed) =
            script.deployLocal(deployer, deployer, signer, ops, 600e8);
        assertEq(usdt.balanceOf(deployer), 1_000_000e18);
        assertEq(address(d.sale.usdt()), address(usdt));
        assertEq(address(d.sale.bnbUsdFeed()), address(feed));
        assertEq(d.sale.seasonCount(), 1);
        assertTrue(d.sale.isOpen(1));
        (,, uint32 cap,, uint128 priceUsd) = d.sale.seasons(1);
        assertEq(cap, 1_000);
        assertEq(priceUsd, 15e18);

        address alice = makeAddr("alice");
        (NodeSale.Pass memory p, bytes memory sig) = _pass(d.sale, alice, 0, 1);
        usdt.mint(alice, 15e18);
        vm.prank(alice);
        usdt.approve(address(d.sale), 15e18);
        vm.prank(alice);
        assertEq(d.sale.buyWithUsdt(1, p, sig), 1);
        assertEq(usdt.balanceOf(address(d.vault)), 10.5e18);
        assertEq(usdt.balanceOf(ops), 4.5e18);

        address bob = makeAddr("bob");
        (NodeSale.Pass memory q, bytes memory qSig) = _pass(d.sale, bob, 0, 2);
        (, uint256 wei_) = d.sale.quote(1, 0, 2);
        assertEq(wei_, 0.05 ether);
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        d.sale.buyWithBnb{value: 1 ether}(1, q, qSig, wei_);
        assertEq(bob.balance, 1 ether - wei_);
        assertEq(address(d.vault).balance, 0.035 ether);
        assertEq(d.node.balanceOf(bob), 2);
        assertEq(d.sale.maxPerWallet(), 10);

        // With another owner, no season is opened for it.
        (DeployNodes.Deployment memory e,,) = script.deployLocal(deployer, safe, signer, ops, 600e8);
        assertEq(e.sale.seasonCount(), 0);
        assertEq(e.sale.owner(), safe);
    }

    function test_local_refusesTheMainnets() public {
        vm.chainId(56);
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.WrongChain.selector, 56));
        script.deployLocal(address(script), address(script), signer, ops, 600e8);
        vm.chainId(668800);
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.WrongChain.selector, 668800));
        script.deployLocal(address(script), address(script), signer, ops, 600e8);
    }

    // ------------------------------------------------------------------ BSC

    function test_bsc_refusesAnotherChainAnotherUsdtAndSharedKeys() public {
        MockPriceFeed feed = new MockPriceFeed(8, 600e8, "BNB / USD");
        DeployNodes.Params memory p = _params(script.BSC_USD(), address(feed));
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.WrongChain.selector, block.chainid));
        script.deployBsc(address(script), p);

        vm.chainId(56);
        p.usdt = makeAddr("another token");
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.NotBscUsd.selector, p.usdt));
        script.deployBsc(address(script), p);

        p = _params(script.BSC_USD(), address(feed));
        p.passSigner = address(script);
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.SameKey.selector, "a role is the deploying key"));
        script.deployBsc(address(script), p);
        p = _params(script.BSC_USD(), address(feed));
        p.ops = address(script);
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.SameKey.selector, "a role is the deploying key"));
        script.deployBsc(address(script), p);
        p = _params(script.BSC_USD(), address(feed));
        p.passSigner = safe;
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.SameKey.selector, "the pass key has another role"));
        script.deployBsc(address(script), p);
        p = _params(script.BSC_USD(), address(feed));
        p.passSigner = ops;
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.SameKey.selector, "the pass key has another role"));
        script.deployBsc(address(script), p);
    }

    function test_bsc_refusesAFeedThatIsNotALiveBnbUsdFeed() public {
        vm.chainId(56);
        _expectBadFeed(makeAddr("no code"), "no code");
        _expectBadFeed(address(new MockPriceFeed(18, 600e18, "BNB / USD")), "decimals");
        _expectBadFeed(address(new MockPriceFeed(8, 600e8, "ETH / USD")), "description");
        _expectBadFeed(address(new MockPriceFeed(8, 0, "BNB / USD")), "answer");
        MockPriceFeed stale = new MockPriceFeed(8, 600e8, "BNB / USD");
        vm.warp(block.timestamp + 3_601);
        _expectBadFeed(address(stale), "stale");
        MockPriceFeed late = new MockPriceFeed(8, 600e8, "BNB / USD");
        late.setRound(5, 600e8, block.timestamp, 4);
        _expectBadFeed(address(late), "stale");
        script.checkFeed(address(new MockPriceFeed(8, 600e8, "BNB / USD")), 3_600);
    }

    function _expectBadFeed(address feed, string memory what) internal {
        DeployNodes.Params memory p = _params(script.BSC_USD(), feed);
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.BadFeed.selector, what));
        script.deployBsc(address(script), p);
    }

    /// On a fork of BSC: the real USDT and Chainlink feed, and a real Safe.
    function test_bsc_onAForkWithTheRealFeedAndASafe() public {
        if (bytes(bscRpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(bscRpc);
        assertEq(block.chainid, 56);
        script = new DeployNodes();
        address realSafe = _safe(uint256(keccak256("LONGYU nodes test")));
        DeployNodes.Params memory p = _params(script.BSC_USD(), script.BNB_USD_FEED());
        p.owner = realSafe;
        p.unlockDeadline = uint64(block.timestamp + 365 days);
        script.checkFeed(p.feed, 3_600);

        address key = makeAddr("plain key");
        p.owner = key;
        vm.expectRevert(abi.encodeWithSelector(Safes.NotASafe.selector, key));
        script.deployBsc(address(script), p);

        // Ops must be a Safe too.
        p.owner = realSafe;
        vm.expectRevert(abi.encodeWithSelector(Safes.NotASafe.selector, ops));
        script.deployBsc(address(script), p);

        address opsSafe = _safe(uint256(keccak256("LONGYU nodes ops test")));
        p.ops = opsSafe;
        DeployNodes.Deployment memory d = script.deployBsc(address(script), p);
        assertEq(d.sale.ops(), opsSafe);
        assertEq(d.node.owner(), realSafe);
        assertEq(d.node.minter(), address(d.sale));
        (uint256 usdtPrice, uint256 bnbWei) = (0, 0);
        vm.prank(realSafe);
        d.sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 30 days), 1_000, 15e18);
        (usdtPrice, bnbWei) = d.sale.quote(1, 0, 1);
        assertEq(usdtPrice, 15e18);
        // Fifteen dollars of BNB is a fraction of a BNB at any sane price.
        assertGt(bnbWei, 0.0001 ether);
        assertLt(bnbWei, 1 ether);
        assertEq(IERC20(script.BSC_USD()).balanceOf(address(d.sale)), 0);
    }

    // ------------------------------------------------------------------ the mirror on LONGYU

    function test_mirror_deploysWithItsKeyAndOwner() public {
        address minter = makeAddr("mirror key");
        LongyuNodeMirror m = script.deployMirror(address(script), safe, minter);
        script.checkMirror(m, safe, minter);
        assertEq(m.owner(), safe);
        assertEq(m.minter(), minter);
        assertEq(m.name(), "LONGYU Node");
        assertEq(m.symbol(), "NODE");
    }

    function test_mirror_refusesBscAMissingKeyAndASharedKey() public {
        vm.chainId(56);
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.WrongChain.selector, 56));
        script.deployMirror(address(script), safe, makeAddr("mirror key"));
        vm.chainId(668800);
        vm.expectRevert(abi.encodeWithSelector(DeployNodes.MissingAddress.selector, "mirror key"));
        script.deployMirror(address(script), safe, address(0));
        vm.expectRevert(
            abi.encodeWithSelector(DeployNodes.SameKey.selector, "the mirror key has another role")
        );
        script.deployMirror(address(script), safe, address(script));
        vm.expectRevert(
            abi.encodeWithSelector(DeployNodes.SameKey.selector, "the mirror key has another role")
        );
        script.deployMirror(address(script), safe, safe);
    }

    /// On a fork of LONGYU, presented as mainnet: the Safe contracts are at the same addresses on both.
    function test_mirror_onLongyuNeedsTheSafe() public {
        if (bytes(longyuRpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(longyuRpc);
        vm.chainId(668800);
        script = new DeployNodes();
        address minter = makeAddr("mirror key");
        address key = makeAddr("plain key");
        vm.expectRevert(abi.encodeWithSelector(Safes.NotASafe.selector, key));
        script.deployMirror(address(script), key, minter);
        address realSafe = _safe(uint256(keccak256("LONGYU node mirror test")));
        LongyuNodeMirror m = script.deployMirror(address(script), realSafe, minter);
        assertEq(m.owner(), realSafe);
    }
}
