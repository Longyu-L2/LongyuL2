// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {LongyuNode} from "../src/LongyuNode.sol";
import {NodeSale} from "../src/NodeSale.sol";
import {LiquidityVault} from "../src/LiquidityVault.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {MockStablecoin} from "./mocks/MockStablecoin.sol";
import {MockPriceFeed} from "./mocks/MockPriceFeed.sol";

/// Refuses BNB: stands in for a vault, ops address or buyer that cannot take a payment.
contract NoReceive {}

/// A buyer that is a contract: it can take its refund, refuse it, or try to buy again while being paid.
contract ContractBuyer {
    NodeSale internal sale;
    uint8 public mode;
    NodeSale.Pass internal again;
    bytes internal againSig;

    constructor(NodeSale sale_) {
        sale = sale_;
    }

    function setMode(uint8 mode_, NodeSale.Pass calldata pass, bytes calldata sig) external {
        mode = mode_;
        again = pass;
        againSig = sig;
    }

    function buy(uint256 seasonId, NodeSale.Pass calldata pass, bytes calldata sig, uint256 maxWei)
        external
        payable
        returns (uint256)
    {
        return sale.buyWithBnb{value: msg.value}(seasonId, pass, sig, maxWei);
    }

    receive() external payable {
        if (mode == 1) revert("no thanks");
        if (mode == 2) sale.claimFree(again, againSig);
    }
}

abstract contract NodeSaleBase is Test {
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint128 internal constant PRICE = 15e18;
    int256 internal constant BNB_USD = 600e8;

    LongyuNode node;
    NodeSale sale;
    LiquidityVault vault;
    MockStablecoin usdt;
    MockPriceFeed feed;
    address safe = makeAddr("safe");
    address ops = makeAddr("ops");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address signer;
    uint256 signerKey;
    uint256 start;
    uint256 nonces;

    function _deployAll() internal {
        vm.warp(1_800_000_000);
        (signer, signerKey) = makeAddrAndKey("pass signer");
        usdt = new MockStablecoin();
        feed = new MockPriceFeed(8, BNB_USD, "BNB / USD");
        vault = new LiquidityVault(safe, 7 days);
        (sale, node) = _fresh(address(vault), ops, 6_200, 200);
        start = block.timestamp;
    }

    /// A Node contract and its sale, with season 1 open now for 30 days: 1,000 Nodes at 15 USDT.
    function _fresh(address vault_, address ops_, uint256 maxSupply, uint256 freeCap)
        internal
        returns (NodeSale s, LongyuNode n)
    {
        n = new LongyuNode(safe, address(0), maxSupply, uint64(block.timestamp + 365 days));
        s = new NodeSale(
            safe,
            n,
            usdt,
            IAggregatorV3(address(feed)),
            vault_,
            ops_,
            signer,
            7_000,
            3_000,
            freeCap,
            3_600,
            10
        );
        vm.startPrank(safe);
        n.setMinter(address(s));
        uint256 cap = maxSupply - freeCap < 1_000 ? maxSupply - freeCap : 1_000;
        s.addSeason(uint64(block.timestamp), uint64(block.timestamp + 30 days), uint32(cap), PRICE);
        vm.stopPrank();
    }

    function _digest(NodeSale s, NodeSale.Pass memory p) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256("LONGYU Node Sale"), keccak256("1"), block.chainid, address(s)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Pass(address wallet,uint8 kind,uint16 discountBps,uint16 quantity,uint256 nonce,uint256 deadline)"
                ),
                p.wallet,
                p.kind,
                p.discountBps,
                p.quantity,
                p.nonce,
                p.deadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _sign(NodeSale s, uint256 key, NodeSale.Pass memory p) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 sg) = vm.sign(key, _digest(s, p));
        return abi.encodePacked(r, sg, v);
    }

    /// A pass for one Node, with a nonce never used before.
    function _pass(address wallet, uint8 kind, uint16 discountBps) internal returns (NodeSale.Pass memory) {
        return _passFor(wallet, kind, discountBps, 1);
    }

    function _passFor(address wallet, uint8 kind, uint16 discountBps, uint16 quantity)
        internal
        returns (NodeSale.Pass memory)
    {
        nonces += 1;
        return NodeSale.Pass({
            wallet: wallet,
            kind: kind,
            discountBps: discountBps,
            quantity: quantity,
            nonce: nonces,
            deadline: block.timestamp + 10 minutes
        });
    }

    /// Ends the season that is selling, if any, and opens a new one now, for a day.
    function _seasonNow(uint32 cap, uint128 priceUsd) internal returns (uint256 id) {
        vm.startPrank(safe);
        uint256 last = sale.seasonCount();
        (, uint64 end,,,) = sale.seasons(last);
        if (block.timestamp < end) sale.endSeason(last);
        id = sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 1 days), cap, priceUsd);
        vm.stopPrank();
    }

    function _bnbPrice(uint256 usd, int256 answer) internal pure returns (uint256) {
        return usd * 1e8 / uint256(answer);
    }

    function _fund(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.prank(who);
        usdt.approve(address(sale), amount);
    }

    function _buyUsdt(address who, uint16 discountBps) internal returns (uint256) {
        NodeSale.Pass memory p = _pass(who, 0, discountBps);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(who, PRICE);
        vm.prank(who);
        return sale.buyWithUsdt(1, p, sig);
    }

    /// Buys `quantity` Nodes in the open season with USDT, at full price.
    function _buyMany(address who, uint16 quantity) internal returns (uint256) {
        uint256 id = sale.seasonCount();
        NodeSale.Pass memory p = _passFor(who, 0, 0, quantity);
        bytes memory sig = _sign(sale, signerKey, p);
        (uint256 total,) = sale.quote(id, 0, quantity);
        _fund(who, total);
        vm.prank(who);
        return sale.buyWithUsdt(id, p, sig);
    }

    function _claimFree(address who) internal returns (uint256) {
        NodeSale.Pass memory p = _pass(who, 1, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.prank(who);
        return sale.claimFree(p, sig);
    }
}

contract NodeSaleTest is NodeSaleBase {
    function setUp() public {
        _deployAll();
    }

    // ------------------------------------------------------------------ settings

    function test_constructor_keepsItsSettings() public view {
        assertEq(address(sale.node()), address(node));
        assertEq(address(sale.usdt()), address(usdt));
        assertEq(address(sale.bnbUsdFeed()), address(feed));
        assertEq(sale.vault(), address(vault));
        assertEq(sale.ops(), ops);
        assertEq(sale.passSigner(), signer);
        assertEq(sale.liquidityBps(), 7_000);
        assertEq(sale.maxDiscountBps(), 3_000);
        assertEq(sale.freeCap(), 200);
        assertEq(sale.maxFeedAge(), 3_600);
        assertEq(sale.maxPerWallet(), 10);
        assertEq(sale.owner(), safe);
        assertEq(sale.freeClaimed(), 0);
        assertEq(sale.seasonCount(), 1);
        assertFalse(sale.paused());
    }

    function test_constructor_refusesBadSettings() public {
        IERC20 u = usdt;
        IAggregatorV3 f = IAggregatorV3(address(feed));
        address v = address(vault);
        vm.expectRevert(NodeSale.ZeroAddress.selector);
        new NodeSale(safe, LongyuNode(address(0)), u, f, v, ops, signer, 7_000, 3_000, 200, 3_600, 10);
        vm.expectRevert(NodeSale.ZeroAddress.selector);
        new NodeSale(safe, node, IERC20(address(0)), f, v, ops, signer, 7_000, 3_000, 200, 3_600, 10);
        vm.expectRevert(NodeSale.ZeroAddress.selector);
        new NodeSale(safe, node, u, IAggregatorV3(address(0)), v, ops, signer, 7_000, 3_000, 200, 3_600, 10);
        vm.expectRevert(NodeSale.ZeroAddress.selector);
        new NodeSale(safe, node, u, f, address(0), ops, signer, 7_000, 3_000, 200, 3_600, 10);
        vm.expectRevert(NodeSale.ZeroAddress.selector);
        new NodeSale(safe, node, u, f, v, address(0), signer, 7_000, 3_000, 200, 3_600, 10);
        vm.expectRevert(NodeSale.ZeroAddress.selector);
        new NodeSale(safe, node, u, f, v, ops, address(0), 7_000, 3_000, 200, 3_600, 10);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new NodeSale(address(0), node, u, f, v, ops, signer, 7_000, 3_000, 200, 3_600, 10);

        vm.expectRevert(NodeSale.BadSettings.selector);
        new NodeSale(safe, node, u, f, v, ops, signer, 10_001, 3_000, 200, 3_600, 10);
        vm.expectRevert(NodeSale.BadSettings.selector);
        new NodeSale(safe, node, u, f, v, ops, signer, 7_000, 10_000, 200, 3_600, 10);
        vm.expectRevert(NodeSale.BadSettings.selector);
        new NodeSale(safe, node, u, f, v, ops, signer, 7_000, 3_000, 6_201, 3_600, 10);
        vm.expectRevert(NodeSale.BadSettings.selector);
        new NodeSale(safe, node, u, f, v, ops, signer, 7_000, 3_000, 200, 0, 10);

        MockPriceFeed wrongDecimals = new MockPriceFeed(18, 600e18, "BNB / USD");
        vm.expectRevert(NodeSale.BadFeed.selector);
        new NodeSale(
            safe, node, u, IAggregatorV3(address(wrongDecimals)), v, ops, signer, 7_000, 3_000, 200, 3_600, 10
        );
        vm.expectRevert(NodeSale.BadSettings.selector);
        new NodeSale(safe, node, u, f, v, ops, signer, 7_000, 3_000, 200, 3_600, 0);

        // The edges are allowed: everything to the vault, no discounts, every Node free, one per wallet.
        new NodeSale(safe, node, u, f, v, ops, signer, 10_000, 0, 6_200, 1, 1);
    }

    function test_pass_usesTheSaleDomainAndType() public {
        assertEq(
            sale.PASS_TYPEHASH(),
            keccak256(
                "Pass(address wallet,uint8 kind,uint16 discountBps,uint16 quantity,uint256 nonce,uint256 deadline)"
            )
        );
        (, string memory name, string memory version, uint256 chainId, address verifying,,) =
            sale.eip712Domain();
        assertEq(name, "LONGYU Node Sale");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifying, address(sale));
        NodeSale.Pass memory p = _pass(alice, 0, 1_500);
        assertEq(sale.passDigest(p), _digest(sale, p));
    }

    // ------------------------------------------------------------------ free Nodes

    function test_claimFree_givesAFreeNodeInSeasonZero() public {
        NodeSale.Pass memory p = _pass(alice, 1, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.FreeNodeClaimed(alice, 1);
        vm.prank(alice);
        assertEq(sale.claimFree(p, sig), 1);
        assertEq(node.ownerOf(1), alice);
        assertEq(node.seasonOf(1), 0);
        assertEq(sale.boughtBy(alice), 1);
        assertTrue(sale.freeClaimedBy(alice));
        assertTrue(sale.passUsed(alice, p.nonce));
        assertEq(sale.freeClaimed(), 1);
        assertEq(address(sale).balance, 0);
        assertEq(usdt.balanceOf(address(vault)) + usdt.balanceOf(ops), 0);
    }

    function test_claimFree_stopsAtTheFreeCap() public {
        (sale, node) = _fresh(address(vault), ops, 6_200, 2);
        _claimFree(alice);
        _claimFree(bob);
        NodeSale.Pass memory p = _pass(makeAddr("carol"), 1, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.prank(p.wallet);
        vm.expectRevert(NodeSale.FreeClaimsDone.selector);
        sale.claimFree(p, sig);
        assertEq(sale.freeClaimed(), 2);
        // The cap holds back only free Nodes: buying still works.
        _buyUsdt(p.wallet, 0);
    }

    function test_claimFree_refusesAFreePassWithADiscount() public {
        NodeSale.Pass memory p = _pass(alice, 1, 1);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.DiscountTooHigh.selector, 1));
        sale.claimFree(p, sig);
    }

    function test_claimFree_oneFreeNodePerWallet() public {
        NodeSale.Pass memory two = _passFor(alice, 1, 0, 2);
        bytes memory twoSig = _sign(sale, signerKey, two);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.BadQuantity.selector, 2));
        sale.claimFree(two, twoSig);
        NodeSale.Pass memory none = _passFor(alice, 1, 0, 0);
        bytes memory noneSig = _sign(sale, signerKey, none);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.BadQuantity.selector, 0));
        sale.claimFree(none, noneSig);

        _claimFree(alice);
        // A second free pass, with a fresh nonce, still gets nothing.
        NodeSale.Pass memory again = _pass(alice, 1, 0);
        bytes memory againSig = _sign(sale, signerKey, again);
        vm.prank(alice);
        vm.expectRevert(NodeSale.FreeAlreadyClaimed.selector);
        sale.claimFree(again, againSig);
        assertEq(sale.freeClaimed(), 1);
        assertEq(node.balanceOf(alice), 1);
    }

    function test_claimFree_countsTowardTheWalletLimit() public {
        _buyMany(alice, 10);
        NodeSale.Pass memory p = _pass(alice, 1, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.WalletLimit.selector, 10, 10));
        sale.claimFree(p, sig);
        // A wallet that claimed its free Node can buy nine more.
        _claimFree(bob);
        _buyMany(bob, 9);
        assertEq(sale.boughtBy(bob), 10);
        assertEq(node.balanceOf(bob), 10);
    }

    // ------------------------------------------------------------------ passes

    function test_pass_mustMatchTheFunctionsKind() public {
        NodeSale.Pass memory buy = _pass(alice, 0, 0);
        bytes memory buySig = _sign(sale, signerKey, buy);
        vm.prank(alice);
        vm.expectRevert(NodeSale.WrongPassKind.selector);
        sale.claimFree(buy, buySig);

        NodeSale.Pass memory free = _pass(alice, 1, 0);
        bytes memory freeSig = _sign(sale, signerKey, free);
        _fund(alice, PRICE);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(NodeSale.WrongPassKind.selector);
        sale.buyWithUsdt(1, free, freeSig);
        vm.expectRevert(NodeSale.WrongPassKind.selector);
        sale.buyWithBnb{value: 1 ether}(1, free, freeSig, 1 ether);
        // Any other kind is no pass at all.
        NodeSale.Pass memory other = _pass(alice, 2, 0);
        bytes memory otherSig = _sign(sale, signerKey, other);
        vm.expectRevert(NodeSale.WrongPassKind.selector);
        sale.claimFree(other, otherSig);
        vm.expectRevert(NodeSale.WrongPassKind.selector);
        sale.buyWithUsdt(1, other, otherSig);
        vm.stopPrank();
    }

    function test_pass_isOnlyGoodForItsOwnWallet() public {
        NodeSale.Pass memory p = _pass(alice, 0, 3_000);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(bob, PRICE);
        vm.prank(bob);
        vm.expectRevert(NodeSale.NotYourPass.selector);
        sale.buyWithUsdt(1, p, sig);
        NodeSale.Pass memory f = _pass(alice, 1, 0);
        bytes memory fSig = _sign(sale, signerKey, f);
        vm.prank(bob);
        vm.expectRevert(NodeSale.NotYourPass.selector);
        sale.claimFree(f, fSig);
    }

    function test_pass_expiresAfterItsDeadline() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.warp(p.deadline + 1);
        vm.prank(alice);
        vm.expectRevert(NodeSale.PassExpired.selector);
        sale.buyWithUsdt(1, p, sig);
        // The deadline itself is still good.
        vm.warp(p.deadline);
        vm.prank(alice);
        sale.buyWithUsdt(1, p, sig);
    }

    function test_pass_discountIsCappedByTheContract() public {
        NodeSale.Pass memory p = _pass(alice, 0, 3_001);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.DiscountTooHigh.selector, 3_001));
        sale.buyWithUsdt(1, p, sig);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.DiscountTooHigh.selector, 3_001));
        sale.buyWithBnb{value: 1 ether}(1, p, sig, 1 ether);
        vm.stopPrank();

        p = _pass(alice, 0, 3_000);
        sig = _sign(sale, signerKey, p);
        vm.prank(alice);
        sale.buyWithUsdt(1, p, sig);
        assertEq(usdt.balanceOf(address(vault)) + usdt.balanceOf(ops), 10.5e18);
    }

    function test_pass_mustBeSignedByThePassKeyForThisSale() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        _fund(alice, PRICE);
        (, uint256 otherKey) = makeAddrAndKey("someone else");
        bytes memory wrongKey = _sign(sale, otherKey, p);
        vm.prank(alice);
        vm.expectRevert(NodeSale.BadPass.selector);
        sale.buyWithUsdt(1, p, wrongKey);

        vm.prank(alice);
        vm.expectRevert(NodeSale.BadPass.selector);
        sale.buyWithUsdt(1, p, hex"1234");

        // A pass for another sale, or another chain, does not carry over.
        (NodeSale other,) = _fresh(address(vault), ops, 6_200, 200);
        bytes memory otherSale = _sign(other, signerKey, p);
        vm.prank(alice);
        vm.expectRevert(NodeSale.BadPass.selector);
        sale.buyWithUsdt(1, p, otherSale);
        bytes memory good = _sign(sale, signerKey, p);
        uint256 chain = block.chainid;
        vm.chainId(chain + 1);
        vm.prank(alice);
        vm.expectRevert(NodeSale.BadPass.selector);
        sale.buyWithUsdt(1, p, good);
        vm.chainId(chain);

        // Changing any field breaks the signature.
        _fund(alice, 10 * PRICE);
        for (uint256 field = 0; field < 4; ++field) {
            NodeSale.Pass memory changed = NodeSale.Pass({
                wallet: p.wallet,
                kind: p.kind,
                discountBps: field == 0 ? 3_000 : p.discountBps,
                quantity: field == 1 ? 2 : p.quantity,
                nonce: field == 2 ? p.nonce + 1 : p.nonce,
                deadline: field == 3 ? p.deadline + 1 days : p.deadline
            });
            vm.prank(alice);
            vm.expectRevert(NodeSale.BadPass.selector);
            sale.buyWithUsdt(1, changed, good);
        }

        vm.prank(alice);
        sale.buyWithUsdt(1, p, good);
    }

    function test_pass_worksOnce() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, 3 * PRICE);
        vm.deal(alice, 1 ether);
        assertFalse(sale.passUsed(alice, p.nonce));
        vm.prank(alice);
        sale.buyWithUsdt(1, p, sig);
        assertTrue(sale.passUsed(alice, p.nonce));
        vm.startPrank(alice);
        vm.expectRevert(NodeSale.PassUsed.selector);
        sale.buyWithUsdt(1, p, sig);
        vm.expectRevert(NodeSale.PassUsed.selector);
        sale.buyWithBnb{value: 1 ether}(1, p, sig, 1 ether);
        vm.stopPrank();

        // A free pass with a nonce already used for a purchase does not work either.
        NodeSale.Pass memory f = NodeSale.Pass({
            wallet: alice, kind: 1, discountBps: 0, quantity: 1, nonce: p.nonce, deadline: p.deadline
        });
        bytes memory fSig = _sign(sale, signerKey, f);
        vm.prank(alice);
        vm.expectRevert(NodeSale.PassUsed.selector);
        sale.claimFree(f, fSig);

        // Another wallet's nonces are its own.
        NodeSale.Pass memory q = NodeSale.Pass({
            wallet: bob, kind: 0, discountBps: 0, quantity: 1, nonce: p.nonce, deadline: p.deadline
        });
        bytes memory qSig = _sign(sale, signerKey, q);
        _fund(bob, PRICE);
        vm.prank(bob);
        sale.buyWithUsdt(1, q, qSig);

        // A new pass buys again.
        assertEq(_buyUsdt(alice, 0), 3);
        assertEq(sale.boughtBy(alice), 2);
        assertEq(node.balanceOf(alice), 2);
    }

    function test_wallet_canBuyUpToTheLimitAndNoMore() public {
        NodeSale.Pass memory tooMany = _passFor(alice, 0, 0, 11);
        bytes memory tooManySig = _sign(sale, signerKey, tooMany);
        _fund(alice, 11 * PRICE);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.WalletLimit.selector, 0, 10));
        sale.buyWithUsdt(1, tooMany, tooManySig);

        _buyMany(alice, 4);
        _claimFree(alice);
        _buyMany(alice, 5);
        assertEq(sale.boughtBy(alice), 10);
        NodeSale.Pass memory one = _pass(alice, 0, 0);
        bytes memory oneSig = _sign(sale, signerKey, one);
        _fund(alice, PRICE);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.WalletLimit.selector, 10, 10));
        sale.buyWithUsdt(1, one, oneSig);

        // The limit counts what the sale minted to the wallet, not what it holds now.
        vm.prank(safe);
        node.unlock();
        vm.prank(alice);
        node.transferFrom(alice, bob, 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.WalletLimit.selector, 10, 10));
        sale.buyWithUsdt(1, one, oneSig);
        // Receiving a Node does not use up a wallet's own limit.
        _buyMany(bob, 10);
        assertEq(node.balanceOf(bob), 11);
        assertEq(sale.boughtBy(bob), 10);
    }

    function test_setMaxPerWallet_raisesOrLowersTheLimit() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sale.setMaxPerWallet(20);
        vm.prank(safe);
        vm.expectRevert(NodeSale.BadSettings.selector);
        sale.setMaxPerWallet(0);

        _buyMany(alice, 6);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.MaxPerWalletSet(5);
        vm.prank(safe);
        sale.setMaxPerWallet(5);
        assertEq(sale.maxPerWallet(), 5);
        // Lowering it takes nothing away; it stops further purchases above it.
        assertEq(node.balanceOf(alice), 6);
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.WalletLimit.selector, 6, 5));
        sale.buyWithUsdt(1, p, sig);

        vm.prank(safe);
        sale.setMaxPerWallet(20);
        vm.prank(alice);
        sale.buyWithUsdt(1, p, sig);
        _buyMany(alice, 13);
        assertEq(sale.boughtBy(alice), 20);
    }

    function test_quantity_mustBeAtLeastOne_andADiscountIsForOneNodeOnly() public {
        NodeSale.Pass memory none = _passFor(alice, 0, 0, 0);
        bytes memory noneSig = _sign(sale, signerKey, none);
        NodeSale.Pass memory discounted = _passFor(alice, 0, 3_000, 2);
        bytes memory discountedSig = _sign(sale, signerKey, discounted);
        _fund(alice, 2 * PRICE);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.BadQuantity.selector, 0));
        sale.buyWithUsdt(1, none, noneSig);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.BadQuantity.selector, 0));
        sale.buyWithBnb{value: 1 ether}(1, none, noneSig, 1 ether);
        vm.expectRevert(NodeSale.DiscountForOneOnly.selector);
        sale.buyWithUsdt(1, discounted, discountedSig);
        vm.expectRevert(NodeSale.DiscountForOneOnly.selector);
        sale.buyWithBnb{value: 1 ether}(1, discounted, discountedSig, 1 ether);
        vm.stopPrank();

        vm.expectRevert(abi.encodeWithSelector(NodeSale.BadQuantity.selector, 0));
        sale.quote(1, 0, 0);
        vm.expectRevert(NodeSale.DiscountForOneOnly.selector);
        sale.quote(1, 3_000, 2);
        (uint256 total,) = sale.quote(1, 0, 7);
        assertEq(total, 7 * PRICE);
    }

    // ------------------------------------------------------------------ USDT

    function test_buyWithUsdt_splitsThePaymentInTheSameTransaction() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.NodeBought(alice, 1, 1, address(usdt), PRICE, 0);
        vm.prank(alice);
        assertEq(sale.buyWithUsdt(1, p, sig), 1);
        assertEq(usdt.balanceOf(address(vault)), 10.5e18);
        assertEq(usdt.balanceOf(ops), 4.5e18);
        assertEq(usdt.balanceOf(alice), 0);
        assertEq(usdt.balanceOf(address(sale)), 0);
        assertEq(node.ownerOf(1), alice);
        assertEq(node.seasonOf(1), 1);
        (,,, uint32 sold,) = sale.seasons(1);
        assertEq(sold, 1);
    }

    function test_buyWithUsdt_withADiscount() public {
        NodeSale.Pass memory p = _pass(alice, 0, 3_000);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.NodeBought(alice, 1, 1, address(usdt), 10.5e18, 3_000);
        vm.prank(alice);
        sale.buyWithUsdt(1, p, sig);
        assertEq(usdt.balanceOf(address(vault)), 7.35e18);
        assertEq(usdt.balanceOf(ops), 3.15e18);
        // It pulled only the discounted price.
        assertEq(usdt.balanceOf(alice), 4.5e18);
    }

    function test_buyWithUsdt_theRoundingRemainderGoesToOps() public {
        uint256 id = _seasonNow(10, 10_001);
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, 10_001);
        vm.prank(alice);
        sale.buyWithUsdt(id, p, sig);
        assertEq(usdt.balanceOf(address(vault)), 7_000);
        assertEq(usdt.balanceOf(ops), 3_001);
    }

    function test_buy_neverGivesAPaidNodeAwayForNothing() public {
        // A dust price rounds to 0 after the discount in USDT, and in BNB at any price.
        uint256 id = _seasonNow(10, 1);
        NodeSale.Pass memory p = _pass(alice, 0, 3_000);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.prank(alice);
        vm.expectRevert(NodeSale.ZeroPrice.selector);
        sale.buyWithUsdt(id, p, sig);
        NodeSale.Pass memory q = _pass(bob, 0, 0);
        bytes memory qSig = _sign(sale, signerKey, q);
        vm.prank(bob);
        vm.expectRevert(NodeSale.ZeroPrice.selector);
        sale.buyWithBnb(id, q, qSig, 0);
        assertEq(node.totalSupply(), 0);
    }

    function test_buyWithUsdt_needsTheAllowanceAndTheBalance() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        usdt.mint(alice, PRICE);
        vm.prank(alice);
        usdt.approve(address(sale), PRICE - 1);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                IERC20Errors.ERC20InsufficientAllowance.selector, address(sale), PRICE - 1 - 10.5e18, 4.5e18
            )
        );
        sale.buyWithUsdt(1, p, sig);

        address poor = makeAddr("poor");
        NodeSale.Pass memory q = _pass(poor, 0, 0);
        bytes memory qSig = _sign(sale, signerKey, q);
        vm.prank(poor);
        usdt.approve(address(sale), PRICE);
        vm.prank(poor);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, poor, 0, 10.5e18)
        );
        sale.buyWithUsdt(1, q, qSig);
        assertEq(node.totalSupply(), 0);
    }

    function test_buyWithUsdt_severalNodesInOneGo() public {
        NodeSale.Pass memory p = _passFor(alice, 0, 0, 3);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, 3 * PRICE);
        for (uint256 id = 1; id <= 3; ++id) {
            vm.expectEmit(true, true, true, true);
            emit NodeSale.NodeBought(alice, id, 1, address(usdt), PRICE, 0);
        }
        vm.prank(alice);
        assertEq(sale.buyWithUsdt(1, p, sig), 1);
        for (uint256 id = 1; id <= 3; ++id) {
            assertEq(node.ownerOf(id), alice);
            assertEq(node.seasonOf(id), 1);
        }
        assertEq(usdt.balanceOf(address(vault)), 31.5e18);
        assertEq(usdt.balanceOf(ops), 13.5e18);
        assertEq(usdt.balanceOf(alice), 0);
        assertEq(usdt.balanceOf(address(sale)), 0);
        assertEq(sale.boughtBy(alice), 3);
        (,,, uint32 sold,) = sale.seasons(1);
        assertEq(sold, 3);
        // The next buyer's Nodes follow on.
        assertEq(_buyMany(bob, 2), 4);
    }

    function test_buyWithUsdt_neverMoreThanTheSeasonHasLeft() public {
        uint256 id = _seasonNow(5, PRICE);
        _buyMany(alice, 3);
        NodeSale.Pass memory p = _passFor(bob, 0, 0, 3);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(bob, 3 * PRICE);
        vm.deal(bob, 1 ether);
        vm.startPrank(bob);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.NotEnoughLeft.selector, id, 2));
        sale.buyWithUsdt(id, p, sig);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.NotEnoughLeft.selector, id, 2));
        sale.buyWithBnb{value: 1 ether}(id, p, sig, 1 ether);
        vm.stopPrank();
        _buyMany(bob, 2);
        (,, uint32 cap, uint32 sold,) = sale.seasons(id);
        assertEq(cap, 5);
        assertEq(sold, 5);
    }

    function test_buyWithUsdt_isNotPayable() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(sale).call{value: 1}(abi.encodeCall(sale.buyWithUsdt, (1, p, sig)));
        assertFalse(ok);
        vm.prank(alice);
        (ok,) = address(sale).call{value: 1}("");
        assertFalse(ok);
        assertEq(address(sale).balance, 0);
    }

    function testFuzz_buyWithUsdt_splitAddsUpToThePrice(uint128 priceUsd, uint16 discountBps) public {
        priceUsd = uint128(bound(priceUsd, 2, 1e30));
        discountBps = uint16(bound(discountBps, 0, 3_000));
        uint256 id = _seasonNow(10, priceUsd);
        uint256 price = uint256(priceUsd) * (10_000 - discountBps) / 10_000;
        (uint256 quoted,) = sale.quote(id, discountBps, 1);
        assertEq(quoted, price);
        NodeSale.Pass memory p = _pass(alice, 0, discountBps);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, priceUsd);
        vm.prank(alice);
        sale.buyWithUsdt(id, p, sig);
        assertEq(usdt.balanceOf(address(vault)), price * 7_000 / 10_000);
        assertEq(usdt.balanceOf(address(vault)) + usdt.balanceOf(ops), price);
        assertEq(usdt.balanceOf(alice), priceUsd - price);
        assertEq(usdt.balanceOf(address(sale)), 0);
    }

    // ------------------------------------------------------------------ BNB

    function test_buyWithBnb_passesTheSplitOnAndReturnsTheRest() public {
        uint256 price = _bnbPrice(PRICE, BNB_USD);
        assertEq(price, 25_000_000_000_000_000);
        (uint256 u, uint256 w) = sale.quote(1, 0, 1);
        assertEq(u, PRICE);
        assertEq(w, price);

        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(alice, 2 ether);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.NodeBought(alice, 1, 1, address(0), price, 0);
        vm.expectEmit(true, true, true, true);
        emit LiquidityVault.Received(address(sale), price * 7_000 / 10_000);
        vm.prank(alice);
        assertEq(sale.buyWithBnb{value: 1 ether}(1, p, sig, price), 1);
        assertEq(address(vault).balance, price * 7_000 / 10_000);
        assertEq(ops.balance, price - price * 7_000 / 10_000);
        assertEq(alice.balance, 2 ether - price);
        assertEq(address(sale).balance, 0);
        assertEq(node.ownerOf(1), alice);
    }

    function test_buyWithBnb_severalNodesAndTheirSharesAddUp() public {
        // At 700 USD a BNB, 45 USDT does not divide into three equal wei amounts.
        feed.setAnswer(700e8);
        uint256 total = _bnbPrice(3 * PRICE, 700e8);
        assertEq(total, 64_285_714_285_714_285);
        (uint256 usdtTotal, uint256 quoted) = sale.quote(1, 0, 3);
        assertEq(usdtTotal, 45e18);
        assertEq(quoted, total);
        uint256 share = total / 3;
        NodeSale.Pass memory p = _passFor(alice, 0, 0, 3);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(alice, 1 ether);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.NodeBought(alice, 1, 1, address(0), share, 0);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.NodeBought(alice, 2, 1, address(0), share, 0);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.NodeBought(alice, 3, 1, address(0), total - 2 * share, 0);
        vm.prank(alice);
        assertEq(sale.buyWithBnb{value: 1 ether}(1, p, sig, total), 1);
        assertEq(total - 2 * share, share + 1);
        assertEq(alice.balance, 1 ether - total);
        assertEq(address(vault).balance, total * 7_000 / 10_000);
        assertEq(address(vault).balance + ops.balance, total);
        assertEq(address(sale).balance, 0);
        assertEq(node.balanceOf(alice), 3);

        // The buyer's cap is on the total.
        NodeSale.Pass memory q = _passFor(bob, 0, 0, 2);
        bytes memory qSig = _sign(sale, signerKey, q);
        uint256 two = _bnbPrice(2 * PRICE, 700e8);
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.PriceAboveMax.selector, two, two - 1));
        sale.buyWithBnb{value: 1 ether}(1, q, qSig, two - 1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.NotEnoughBnb.selector, two, two - 1));
        sale.buyWithBnb{value: two - 1}(1, q, qSig, two);
    }

    function test_buyWithBnb_withTheDiscountAndTheExactAmount() public {
        uint256 price = _bnbPrice(10.5e18, BNB_USD);
        (, uint256 quoted) = sale.quote(1, 3_000, 1);
        assertEq(quoted, price);
        NodeSale.Pass memory p = _pass(alice, 0, 3_000);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(alice, price);
        vm.prank(alice);
        sale.buyWithBnb{value: price}(1, p, sig, price);
        assertEq(alice.balance, 0);
        assertEq(address(vault).balance + ops.balance, price);
    }

    function test_buyWithBnb_respectsTheBuyersCapAndNeedsEnoughValue() public {
        uint256 price = _bnbPrice(PRICE, BNB_USD);
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.PriceAboveMax.selector, price, price - 1));
        sale.buyWithBnb{value: 1 ether}(1, p, sig, price - 1);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.NotEnoughBnb.selector, price, price - 1));
        sale.buyWithBnb{value: price - 1}(1, p, sig, 1 ether);
        vm.stopPrank();

        // The price moved against the buyer between the quote and the transaction: their cap holds.
        feed.setAnswer(BNB_USD / 2);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(NodeSale.PriceAboveMax.selector, _bnbPrice(PRICE, BNB_USD / 2), price)
        );
        sale.buyWithBnb{value: 1 ether}(1, p, sig, price);
        assertEq(alice.balance, 1 ether);
    }

    function test_buyWithBnb_refusesABadFeed() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        p.deadline = block.timestamp + 1 days;
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(alice, 1 ether);

        feed.setAnswer(0);
        _expectBnbRevert(p, sig, abi.encodeWithSelector(NodeSale.BadPrice.selector, int256(0)));
        feed.setAnswer(-1);
        _expectBnbRevert(p, sig, abi.encodeWithSelector(NodeSale.BadPrice.selector, int256(-1)));

        // Stale: older than maxFeedAge. Exactly maxFeedAge is still fresh.
        feed.setAnswer(BNB_USD);
        uint256 at = block.timestamp;
        vm.warp(at + 3_601);
        _expectBnbRevert(p, sig, abi.encodeWithSelector(NodeSale.StalePrice.selector, at));
        // A round answered in an earlier round, a round never updated, or one from the future.
        vm.warp(at);
        feed.setRound(10, BNB_USD, block.timestamp, 9);
        _expectBnbRevert(p, sig, abi.encodeWithSelector(NodeSale.StalePrice.selector, block.timestamp));
        feed.setRound(10, BNB_USD, 0, 10);
        _expectBnbRevert(p, sig, abi.encodeWithSelector(NodeSale.StalePrice.selector, 0));
        feed.setRound(10, BNB_USD, block.timestamp + 1, 10);
        _expectBnbRevert(p, sig, abi.encodeWithSelector(NodeSale.StalePrice.selector, block.timestamp + 1));

        feed.setRound(10, BNB_USD, block.timestamp - 3_600, 11);
        vm.prank(alice);
        sale.buyWithBnb{value: 1 ether}(1, p, sig, 1 ether);
    }

    /// A BNB purchase is refused; the quote still gives the USDT price, with no BNB price.
    function _expectBnbRevert(NodeSale.Pass memory p, bytes memory sig, bytes memory err) internal {
        vm.prank(alice);
        vm.expectRevert(err);
        sale.buyWithBnb{value: 1 ether}(1, p, sig, 1 ether);
        (uint256 usdtAmount, uint256 bnbWei) = sale.quote(1, 0, 1);
        assertEq(usdtAmount, PRICE);
        assertEq(bnbWei, 0);
    }

    function test_usdtStillSellsWhenTheFeedIsStale() public {
        vm.warp(block.timestamp + 2 hours);
        (uint256 usdtAmount, uint256 bnbWei) = sale.quote(1, 3_000, 1);
        assertEq(usdtAmount, 10.5e18);
        assertEq(bnbWei, 0);
        assertEq(_buyUsdt(alice, 0), 1);
    }

    function test_aFeedThatStopsAnsweringStopsOnlyBnb() public {
        feed.setBroken(true);
        (uint256 usdtAmount, uint256 bnbWei) = sale.quote(1, 0, 1);
        assertEq(usdtAmount, PRICE);
        assertEq(bnbWei, 0);
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(MockPriceFeed.FeedDown.selector);
        sale.buyWithBnb{value: 1 ether}(1, p, sig, 1 ether);
        assertEq(_buyUsdt(alice, 0), 1);

        feed.setBroken(false);
        (, bnbWei) = sale.quote(1, 0, 1);
        assertEq(bnbWei, _bnbPrice(PRICE, BNB_USD));
    }

    function test_buyWithBnb_revertsWhenTheVaultOrOpsRefuse() public {
        address noReceive = address(new NoReceive());
        (NodeSale badVault,) = _fresh(noReceive, ops, 6_200, 200);
        _expectForwardFailure(badVault, noReceive);
        (NodeSale badOps,) = _fresh(address(vault), noReceive, 6_200, 200);
        _expectForwardFailure(badOps, noReceive);
    }

    function _expectForwardFailure(NodeSale s, address refuser) internal {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(s, signerKey, p);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.ForwardFailed.selector, refuser));
        s.buyWithBnb{value: 1 ether}(1, p, sig, 1 ether);
        assertEq(alice.balance, 1 ether);
        assertEq(s.boughtBy(alice), 0);
    }

    function test_buyWithBnb_aContractBuyerGetsItsRefundOrNothingHappens() public {
        ContractBuyer buyer = new ContractBuyer(sale);
        uint256 price = _bnbPrice(PRICE, BNB_USD);
        NodeSale.Pass memory p = _pass(address(buyer), 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(address(this), 3 ether);

        // A buyer that refuses its refund: the whole purchase reverts, so the sale keeps nothing.
        buyer.setMode(1, p, sig);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.ForwardFailed.selector, address(buyer)));
        buyer.buy{value: 1 ether}(1, p, sig, price);

        // A buyer that tries to claim a free Node while being refunded is stopped by the guard.
        NodeSale.Pass memory f = _pass(address(buyer), 1, 0);
        buyer.setMode(2, f, _sign(sale, signerKey, f));
        vm.expectRevert(abi.encodeWithSelector(NodeSale.ForwardFailed.selector, address(buyer)));
        buyer.buy{value: 1 ether}(1, p, sig, price);
        assertEq(node.totalSupply(), 0);

        buyer.setMode(0, p, sig);
        buyer.buy{value: 1 ether}(1, p, sig, price);
        assertEq(node.ownerOf(1), address(buyer));
        assertEq(address(buyer).balance, 1 ether - price);
        assertEq(address(sale).balance, 0);
    }

    function testFuzz_buyWithBnb_paysThePriceAndGetsTheRestBack(
        int256 answer,
        uint16 discountBps,
        uint16 quantity,
        uint256 extra
    ) public {
        answer = bound(answer, 1, 1e14);
        quantity = uint16(bound(quantity, 1, 10));
        discountBps = quantity == 1 ? uint16(bound(discountBps, 0, 3_000)) : 0;
        extra = bound(extra, 0, 100 ether);
        feed.setAnswer(answer);
        uint256 price = _bnbPrice(uint256(PRICE) * (10_000 - discountBps) / 10_000 * quantity, answer);
        (, uint256 quoted) = sale.quote(1, discountBps, quantity);
        assertEq(quoted, price);
        NodeSale.Pass memory p = _passFor(alice, 0, discountBps, quantity);
        bytes memory sig = _sign(sale, signerKey, p);
        vm.deal(alice, price + extra);
        vm.recordLogs();
        vm.prank(alice);
        sale.buyWithBnb{value: price + extra}(1, p, sig, price);
        assertEq(alice.balance, extra);
        assertEq(address(vault).balance, price * 7_000 / 10_000);
        assertEq(address(vault).balance + ops.balance, price);
        assertEq(address(sale).balance, 0);
        assertEq(node.balanceOf(alice), quantity);
        // One NodeBought per Node, and their amounts add up to the price.
        assertEq(_sumBought(vm.getRecordedLogs()), price);
    }

    function testFuzz_buyWithUsdt_severalNodesPayExactlyTheirTotal(uint128 priceUsd, uint16 quantity) public {
        priceUsd = uint128(bound(priceUsd, 1, 1e30));
        quantity = uint16(bound(quantity, 1, 10));
        uint256 id = _seasonNow(10, priceUsd);
        uint256 total = uint256(priceUsd) * quantity;
        (uint256 quoted,) = sale.quote(id, 0, quantity);
        assertEq(quoted, total);
        NodeSale.Pass memory p = _passFor(alice, 0, 0, quantity);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, total);
        vm.recordLogs();
        vm.prank(alice);
        sale.buyWithUsdt(id, p, sig);
        assertEq(usdt.balanceOf(address(vault)), total * 7_000 / 10_000);
        assertEq(usdt.balanceOf(address(vault)) + usdt.balanceOf(ops), total);
        assertEq(usdt.balanceOf(alice), 0);
        assertEq(_sumBought(vm.getRecordedLogs()), total);
    }

    /// Adds up the `paid` of every NodeBought in `logs`.
    function _sumBought(Vm.Log[] memory logs) internal view returns (uint256 sum) {
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == address(sale) && logs[i].topics[0] == NodeSale.NodeBought.selector) {
                (, uint256 paid,) = abi.decode(logs[i].data, (address, uint256, uint16));
                sum += paid;
            }
        }
    }

    // ------------------------------------------------------------------ seasons

    function test_season_sellsOnlyInsideItsWindow() public {
        vm.prank(safe);
        uint256 id = sale.addSeason(uint64(start + 40 days), uint64(start + 50 days), 1_500, 19e18);
        assertEq(id, 2);
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        p.deadline = start + 60 days;
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, 19e18);

        assertFalse(sale.isOpen(2));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonNotOpen.selector, 2));
        sale.buyWithUsdt(2, p, sig);
        vm.warp(start + 50 days);
        assertFalse(sale.isOpen(2));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonNotOpen.selector, 2));
        sale.buyWithUsdt(2, p, sig);
        vm.warp(start + 40 days);
        assertTrue(sale.isOpen(2));
        assertFalse(sale.isOpen(1));
        vm.prank(alice);
        uint256 tokenId = sale.buyWithUsdt(2, p, sig);
        assertEq(node.seasonOf(tokenId), 2);
        assertEq(usdt.balanceOf(address(vault)), 13.3e18);
    }

    function test_season_unknownIdsAreRefused() public {
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.UnknownSeason.selector, 0));
        sale.buyWithUsdt(0, p, sig);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.UnknownSeason.selector, 2));
        sale.buyWithUsdt(2, p, sig);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.UnknownSeason.selector, 2));
        sale.buyWithBnb{value: 1 ether}(2, p, sig, 1 ether);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(NodeSale.UnknownSeason.selector, 0));
        sale.quote(0, 0, 1);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.DiscountTooHigh.selector, 3_001));
        sale.quote(1, 3_001, 1);
        assertFalse(sale.isOpen(0));
        assertFalse(sale.isOpen(2));
    }

    function test_season_stopsWhenSoldOut() public {
        uint256 id = _seasonNow(2, PRICE);
        address[3] memory buyers = [alice, bob, makeAddr("carol")];
        for (uint256 i = 0; i < 2; ++i) {
            NodeSale.Pass memory p = _pass(buyers[i], 0, 0);
            bytes memory sig = _sign(sale, signerKey, p);
            _fund(buyers[i], PRICE);
            vm.prank(buyers[i]);
            sale.buyWithUsdt(id, p, sig);
        }
        assertFalse(sale.isOpen(id));
        NodeSale.Pass memory last = _pass(buyers[2], 0, 0);
        bytes memory lastSig = _sign(sale, signerKey, last);
        _fund(buyers[2], PRICE);
        vm.deal(buyers[2], 1 ether);
        vm.startPrank(buyers[2]);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonSoldOut.selector, id));
        sale.buyWithUsdt(id, last, lastSig);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonSoldOut.selector, id));
        sale.buyWithBnb{value: 1 ether}(id, last, lastSig, 1 ether);
        vm.stopPrank();
        (,, uint32 cap, uint32 sold,) = sale.seasons(id);
        assertEq(cap, 2);
        assertEq(sold, 2);
        // The next season can follow at once.
        uint256 next = _seasonNow(5, PRICE);
        vm.prank(buyers[2]);
        sale.buyWithUsdt(next, last, lastSig);
        assertEq(node.seasonOf(3), next);
    }

    function test_addSeason_ownerOnlyWithSaneTerms() public {
        // Season 1 runs for 30 days; the next one can start when it ends.
        uint64 s = uint64(start + 30 days);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sale.addSeason(s, s + 1 days, 1_500, 19e18);

        vm.startPrank(safe);
        vm.expectRevert(NodeSale.BadSeason.selector);
        sale.addSeason(s, s, 1_500, 19e18);
        vm.expectRevert(NodeSale.BadSeason.selector);
        sale.addSeason(s + 1, s, 1_500, 19e18);
        vm.expectRevert(NodeSale.BadSeason.selector);
        sale.addSeason(s, s + 1 days, 0, 19e18);
        vm.expectRevert(NodeSale.BadSeason.selector);
        sale.addSeason(s, s + 1 days, 1_500, 0);
        // A season that is already over could only use up Nodes.
        vm.expectRevert(NodeSale.BadSeason.selector);
        sale.addSeason(uint64(block.timestamp - 2 days), uint64(block.timestamp), 1_500, 19e18);
        // Seasons never overlap: one second into season 1 is too early.
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonsOverlap.selector, s));
        sale.addSeason(s - 1, s + 1 days, 1_500, 19e18);

        vm.expectEmit(true, true, true, true);
        emit NodeSale.SeasonAdded(2, s, s + 1 days, 1_500, 19e18);
        assertEq(sale.addSeason(s, s + 1 days, 1_500, 19e18), 2);
        vm.stopPrank();
        (uint64 st, uint64 en, uint32 cap, uint32 sold, uint128 priceUsd) = sale.seasons(2);
        assertEq(abi.encode(st, en, cap, sold, priceUsd), abi.encode(s, s + 1 days, 1_500, 0, 19e18));
        assertEq(sale.seasonCount(), 2);
        assertEq(sale.totalSeasonCaps(), 2_500);
    }

    function test_addSeason_capsPlusFreeNeverPassTheMaximum() public {
        uint64 s = uint64(start + 30 days);
        vm.startPrank(safe);
        // Season 1 (1,000) is in; the planned seasons fill the 6,200 exactly with the 200 free.
        sale.addSeason(s, s + 30 days, 1_500, 19e18);
        sale.addSeason(s + 30 days, s + 60 days, 1_500, 25e18);
        sale.addSeason(s + 60 days, s + 90 days, 2_000, 35e18);
        assertEq(sale.totalSeasonCaps() + sale.freeCap(), node.maxSupply());
        vm.expectRevert(abi.encodeWithSelector(NodeSale.AboveMaxSupply.selector, 6_201, 6_200));
        sale.addSeason(s + 90 days, s + 120 days, 1, 45e18);
        vm.stopPrank();
    }

    function test_addSeason_stopsAtTheLastSeasonANodeCanRecord() public {
        (NodeSale s,) = _fresh(address(vault), ops, 2_000, 0);
        uint64 t = uint64(block.timestamp + 30 days);
        vm.startPrank(safe);
        for (uint256 i = 2; i <= 255; ++i) {
            s.addSeason(t, t + 1 hours, 1, 1e18);
            t += 1 hours;
        }
        assertEq(s.seasonCount(), 255);
        vm.expectRevert(NodeSale.TooManySeasons.selector);
        s.addSeason(t, t + 1 hours, 1, 1e18);
        vm.stopPrank();

        // A Node bought in season 255 records 255.
        vm.warp(t - 1 hours);
        assertTrue(s.isOpen(255));
        sale = s;
        node = LongyuNode(address(s.node()));
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(s, signerKey, p);
        _fund(alice, 1e18);
        vm.prank(alice);
        uint256 id = s.buyWithUsdt(255, p, sig);
        assertEq(node.seasonOf(id), 255);
    }

    function test_endSeason_endsARunningSeasonAndFreesItsUnsoldNodes() public {
        vm.warp(start + 10 days);
        _buyUsdt(alice, 0);
        _buyUsdt(bob, 0);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sale.endSeason(1);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.UnknownSeason.selector, 2));
        sale.endSeason(2);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.UnknownSeason.selector, 0));
        sale.endSeason(0);

        vm.expectEmit(true, true, true, true);
        emit NodeSale.SeasonEnded(1, uint64(block.timestamp));
        vm.prank(safe);
        sale.endSeason(1);
        (uint64 st, uint64 en, uint32 cap, uint32 sold, uint128 priceUsd) = sale.seasons(1);
        assertEq(abi.encode(st, en, cap, sold, priceUsd), abi.encode(start, block.timestamp, 2, 2, PRICE));
        assertEq(sale.totalSeasonCaps(), 2);
        assertFalse(sale.isOpen(1));

        NodeSale.Pass memory p = _pass(makeAddr("carol"), 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(p.wallet, PRICE);
        vm.prank(p.wallet);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonNotOpen.selector, 1));
        sale.buyWithUsdt(1, p, sig);

        // Nothing is left to end, so it cannot move again, now or later.
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonOver.selector, 1));
        sale.endSeason(1);
        vm.warp(start + 40 days);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonOver.selector, 1));
        sale.endSeason(1);

        // The 998 unsold Nodes are free for a later season, and no more than that.
        uint64 next = uint64(block.timestamp);
        vm.startPrank(safe);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.AboveMaxSupply.selector, 6_201, 6_200));
        sale.addSeason(next, next + 1 days, 5_999, 19e18);
        sale.addSeason(next, next + 1 days, 5_998, 19e18);
        vm.stopPrank();
        assertEq(sale.totalSeasonCaps() + sale.freeCap(), node.maxSupply());
    }

    function test_endSeason_freesTheUnsoldNodesOfASeasonOverByTime() public {
        _buyUsdt(alice, 0);
        vm.warp(start + 31 days);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.SeasonEnded(1, uint64(start + 30 days));
        vm.prank(safe);
        sale.endSeason(1);
        (uint64 st, uint64 en, uint32 cap, uint32 sold,) = sale.seasons(1);
        assertEq(abi.encode(st, en, cap, sold), abi.encode(start, start + 30 days, 1, 1));
        assertEq(sale.totalSeasonCaps(), 1);
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonOver.selector, 1));
        sale.endSeason(1);
    }

    function test_endSeason_beforeItStartsMeansItNeverOpens() public {
        // Season 2 waits for season 1 to end in 30 days; ending it now leaves the calendar free from there.
        uint64 s = uint64(start + 30 days);
        vm.startPrank(safe);
        uint256 id = sale.addSeason(s, s + 1 days, 10, 19e18);
        vm.expectEmit(true, true, true, true);
        emit NodeSale.SeasonEnded(id, s);
        sale.endSeason(id);
        (uint64 st, uint64 en, uint32 cap,,) = sale.seasons(id);
        assertEq(abi.encode(st, en, cap), abi.encode(s, s, 0));
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonsOverlap.selector, s));
        sale.addSeason(s - 1, s + 1 days, 10, 19e18);
        uint256 third = sale.addSeason(s, s + 1 days, 10, 25e18);
        vm.stopPrank();

        vm.warp(s);
        assertFalse(sale.isOpen(id));
        assertTrue(sale.isOpen(third));
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, 25e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonNotOpen.selector, id));
        sale.buyWithUsdt(id, p, sig);
        vm.prank(alice);
        sale.buyWithUsdt(third, p, sig);
    }

    function test_endSeason_aFutureSeasonAfterAnEarlyEndFreesTheCalendarFromNow() public {
        uint64 s = uint64(start + 30 days);
        vm.startPrank(safe);
        sale.addSeason(s, s + 1 days, 10, 19e18);
        vm.warp(start + 10 days);
        sale.endSeason(1);
        vm.warp(start + 12 days);
        sale.endSeason(2);
        (uint64 st, uint64 en,,,) = sale.seasons(2);
        assertEq(abi.encode(st, en), abi.encode(start + 12 days, start + 12 days));
        // A new season can open today instead of waiting for the old dates.
        uint256 id = sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 1 days), 10, 19e18);
        vm.stopPrank();
        assertTrue(sale.isOpen(id));
    }

    function test_seasons_atMostOneSellsAtATime() public {
        vm.startPrank(safe);
        vm.expectRevert(abi.encodeWithSelector(NodeSale.SeasonsOverlap.selector, start + 30 days));
        sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 1 days), 10, 19e18);
        // Ending season 1 early frees the calendar from now.
        vm.warp(start + 10 days);
        sale.endSeason(1);
        uint256 id = sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 1 days), 10, 19e18);
        vm.stopPrank();
        assertFalse(sale.isOpen(1));
        assertTrue(sale.isOpen(id));
    }

    // ------------------------------------------------------------------ owner

    function test_setPassSigner_replacesOrStopsThePassKey() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sale.setPassSigner(alice);

        (address next, uint256 nextKey) = makeAddrAndKey("next pass signer");
        vm.expectEmit(true, true, true, true);
        emit NodeSale.PassSignerSet(next);
        vm.prank(safe);
        sale.setPassSigner(next);
        assertEq(sale.passSigner(), next);

        NodeSale.Pass memory p = _pass(alice, 1, 0);
        bytes memory old = _sign(sale, signerKey, p);
        vm.prank(alice);
        vm.expectRevert(NodeSale.BadPass.selector);
        sale.claimFree(p, old);
        bytes memory fresh = _sign(sale, nextKey, p);
        vm.prank(alice);
        sale.claimFree(p, fresh);

        // The zero address stops every mint.
        vm.prank(safe);
        sale.setPassSigner(address(0));
        NodeSale.Pass memory q = _pass(bob, 1, 0);
        bytes memory qSig = _sign(sale, nextKey, q);
        vm.prank(bob);
        vm.expectRevert(NodeSale.BadPass.selector);
        sale.claimFree(q, qSig);
    }

    function test_pause_stopsEveryMint() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sale.pause();
        vm.expectEmit(true, true, true, true);
        emit Pausable.Paused(safe);
        vm.prank(safe);
        sale.pause();
        assertTrue(sale.paused());

        NodeSale.Pass memory f = _pass(alice, 1, 0);
        bytes memory fSig = _sign(sale, signerKey, f);
        NodeSale.Pass memory b = _pass(bob, 0, 0);
        bytes memory bSig = _sign(sale, signerKey, b);
        _fund(bob, PRICE);
        vm.deal(bob, 1 ether);
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        sale.claimFree(f, fSig);
        vm.startPrank(bob);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        sale.buyWithUsdt(1, b, bSig);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        sale.buyWithBnb{value: 1 ether}(1, b, bSig, 1 ether);
        vm.stopPrank();

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sale.unpause();
        vm.expectEmit(true, true, true, true);
        emit Pausable.Unpaused(safe);
        vm.prank(safe);
        sale.unpause();
        vm.prank(alice);
        sale.claimFree(f, fSig);
        vm.prank(bob);
        sale.buyWithUsdt(1, b, bSig);
    }

    function test_ownership_movesInTwoSteps() public {
        address next = makeAddr("next safe");
        vm.prank(safe);
        sale.transferOwnership(next);
        assertEq(sale.owner(), safe);
        assertEq(sale.pendingOwner(), next);
        vm.prank(next);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, next));
        sale.pause();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sale.acceptOwnership();
        vm.prank(next);
        sale.acceptOwnership();
        assertEq(sale.owner(), next);
        vm.prank(next);
        sale.pause();
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        sale.unpause();
    }

    function test_aSaleThatIsNoLongerTheMinterSellsNothing() public {
        vm.prank(safe);
        node.setMinter(address(0));
        NodeSale.Pass memory p = _pass(alice, 0, 0);
        bytes memory sig = _sign(sale, signerKey, p);
        _fund(alice, PRICE);
        vm.prank(alice);
        vm.expectRevert(LongyuNode.NotMinter.selector);
        sale.buyWithUsdt(1, p, sig);
        assertEq(usdt.balanceOf(alice), PRICE);
    }
}

/// Drives the sale through random sequences of claims, purchases of one or several Nodes by a few wallets
/// that come back, replayed passes, limit changes, new and ended seasons, time and prices.
contract NodeSaleHandler is Test {
    uint256 internal constant ACTORS = 6;

    NodeSale internal sale;
    MockStablecoin internal usdt;
    MockPriceFeed internal feed;
    address internal owner;
    uint256 internal signerKey;
    uint256 internal nonce;

    uint256 public usdtPaid;
    uint256 public usdtToVault;
    uint256 public bnbPaid;
    uint256 public bnbToVault;
    bool public refundWrong;
    bool public replayWorked;
    /// The wallet limit in force when the sale last minted to each wallet.
    mapping(address wallet => uint256 limit) public limitAtLastMint;
    address[] public usedWallets;
    uint256[] public usedNonces;

    NodeSale.Pass internal lastPass;
    bytes internal lastSig;
    uint256 internal lastSeason;
    bool internal hasLast;

    constructor(
        NodeSale sale_,
        MockStablecoin usdt_,
        MockPriceFeed feed_,
        address owner_,
        uint256 signerKey_
    ) {
        sale = sale_;
        usdt = usdt_;
        feed = feed_;
        owner = owner_;
        signerKey = signerKey_;
    }

    function actor(uint256 i) public pure returns (address) {
        return vm.addr(1_000 + i);
    }

    function usedCount() external view returns (uint256) {
        return usedNonces.length;
    }

    function _actor(uint256 seed) internal pure returns (address) {
        return actor(seed % ACTORS);
    }

    function _pass(address wallet, uint8 kind, uint16 discountBps, uint16 quantity)
        internal
        returns (NodeSale.Pass memory p, bytes memory sig)
    {
        nonce += 1;
        p = NodeSale.Pass({
            wallet: wallet,
            kind: kind,
            discountBps: discountBps,
            quantity: quantity,
            nonce: nonce,
            deadline: block.timestamp + 1 hours
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, sale.passDigest(p));
        sig = abi.encodePacked(r, s, v);
    }

    function _used(NodeSale.Pass memory p, bytes memory sig, uint256 seasonId) internal {
        usedWallets.push(p.wallet);
        usedNonces.push(p.nonce);
        limitAtLastMint[p.wallet] = sale.maxPerWallet();
        lastPass = p;
        lastSig = sig;
        lastSeason = seasonId;
        hasLast = true;
    }

    function _openSeason(uint256 seed) internal view returns (uint256 id, bool open) {
        uint256 n = sale.seasonCount();
        if (n == 0) return (0, false);
        // Start at a random season and take the first one that is selling, if any.
        uint256 first = bound(seed, 1, n);
        for (uint256 i = 0; i < n; ++i) {
            id = (first + i - 1) % n + 1;
            if (sale.isOpen(id)) return (id, true);
        }
    }

    /// How many Nodes `a` can buy in season `id` now: what the season has left, within the wallet limit.
    function _room(address a, uint256 id) internal view returns (uint256) {
        (,, uint32 cap, uint32 sold,) = sale.seasons(id);
        uint256 holding = sale.boughtBy(a);
        uint256 max = sale.maxPerWallet();
        if (holding >= max) return 0;
        uint256 left = cap - sold;
        return left < max - holding ? left : max - holding;
    }

    function claimFree(uint256 actorSeed) external {
        address a = _actor(actorSeed);
        if (sale.freeClaimedBy(a) || sale.freeClaimed() >= sale.freeCap()) return;
        if (sale.boughtBy(a) >= sale.maxPerWallet()) return;
        (NodeSale.Pass memory p, bytes memory sig) = _pass(a, 1, 0, 1);
        vm.prank(a);
        sale.claimFree(p, sig);
        _used(p, sig, 0);
    }

    function buyWithUsdt(uint256 actorSeed, uint256 seasonSeed, uint16 discountBps, uint16 quantity)
        external
    {
        (uint256 id, bool open) = _openSeason(seasonSeed);
        if (!open) return;
        address a = _actor(actorSeed);
        uint256 room = _room(a, id);
        if (room == 0) return;
        quantity = uint16(bound(quantity, 1, room < 5 ? room : 5));
        discountBps = quantity == 1 ? uint16(bound(discountBps, 0, sale.maxDiscountBps())) : 0;
        (uint256 total,) = sale.quote(id, discountBps, quantity);
        usdt.mint(a, total);
        vm.prank(a);
        usdt.approve(address(sale), total);
        (NodeSale.Pass memory p, bytes memory sig) = _pass(a, 0, discountBps, quantity);
        vm.prank(a);
        sale.buyWithUsdt(id, p, sig);
        usdtPaid += total;
        usdtToVault += total * sale.liquidityBps() / 10_000;
        _used(p, sig, id);
    }

    function buyWithBnb(
        uint256 actorSeed,
        uint256 seasonSeed,
        uint16 discountBps,
        uint16 quantity,
        uint256 extra
    ) external {
        (uint256 id, bool open) = _openSeason(seasonSeed);
        if (!open) return;
        address a = _actor(actorSeed);
        uint256 room = _room(a, id);
        if (room == 0) return;
        quantity = uint16(bound(quantity, 1, room < 5 ? room : 5));
        discountBps = quantity == 1 ? uint16(bound(discountBps, 0, sale.maxDiscountBps())) : 0;
        extra = bound(extra, 0, 5 ether);
        (, uint256 total) = sale.quote(id, discountBps, quantity);
        vm.deal(a, total + extra);
        (NodeSale.Pass memory p, bytes memory sig) = _pass(a, 0, discountBps, quantity);
        vm.prank(a);
        sale.buyWithBnb{value: total + extra}(id, p, sig, total);
        bnbPaid += total;
        bnbToVault += total * sale.liquidityBps() / 10_000;
        if (a.balance != extra) refundWrong = true;
        _used(p, sig, id);
    }

    /// Sends the last used pass again, with everything else in place. It must never work.
    function replay() external {
        if (!hasLast) return;
        NodeSale.Pass memory p = lastPass;
        if (p.kind == 1) {
            vm.prank(p.wallet);
            try sale.claimFree(p, lastSig) {
                replayWorked = true;
            } catch {}
            return;
        }
        usdt.mint(p.wallet, 1_000_000e18);
        vm.prank(p.wallet);
        usdt.approve(address(sale), type(uint256).max);
        vm.prank(p.wallet);
        try sale.buyWithUsdt(lastSeason, p, lastSig) {
            replayWorked = true;
        } catch {}
    }

    function setMaxPerWallet(uint16 max) external {
        vm.prank(owner);
        sale.setMaxPerWallet(uint16(bound(max, 1, 6)));
    }

    function addSeason(uint32 cap, uint128 priceUsd, uint32 delay, uint32 duration) external {
        uint256 room = LongyuNode(address(sale.node())).maxSupply() - sale.freeCap() - sale.totalSeasonCaps();
        uint256 n = sale.seasonCount();
        if (room == 0 || n >= sale.MAX_SEASONS()) return;
        cap = uint32(bound(cap, 1, room < 15 ? room : 15));
        priceUsd = uint128(bound(priceUsd, 0.01e18, 1_000e18));
        // The next season starts once the last one has ended, or later.
        (, uint64 lastEnd,,,) = sale.seasons(n);
        uint256 from = lastEnd > block.timestamp ? lastEnd : block.timestamp;
        uint64 s = uint64(from + bound(delay, 0, 1 days));
        uint64 e = uint64(s + bound(duration, 1 hours, 5 days));
        vm.prank(owner);
        sale.addSeason(s, e, cap, priceUsd);
    }

    /// Ends any season that still has something to end: a running or future one, or unsold Nodes.
    function endSeason(uint256 seed) external {
        uint256 n = sale.seasonCount();
        if (n == 0) return;
        uint256 id = bound(seed, 1, n);
        (, uint64 end, uint32 cap, uint32 sold,) = sale.seasons(id);
        if (block.timestamp >= end && cap == sold) return;
        vm.prank(owner);
        sale.endSeason(id);
    }

    function passTime(uint32 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 12 hours));
        feed.setAnswer(feed.answer());
    }

    function movePrice(int256 answer) external {
        feed.setAnswer(bound(answer, 1e8, 5_000e8));
    }
}

contract NodeSaleInvariantTest is StdInvariant, NodeSaleBase {
    NodeSaleHandler handler;

    function setUp() public {
        _deployAll();
        // A small sale, so the caps and the free limit are reached within a run.
        node = new LongyuNode(safe, address(0), 60, uint64(block.timestamp + 365 days));
        sale = new NodeSale(
            safe,
            node,
            usdt,
            IAggregatorV3(address(feed)),
            address(vault),
            ops,
            signer,
            7_000,
            3_000,
            4,
            3_600,
            4
        );
        vm.startPrank(safe);
        node.setMinter(address(sale));
        sale.addSeason(uint64(block.timestamp), uint64(block.timestamp + 5 days), 10, PRICE);
        vm.stopPrank();
        handler = new NodeSaleHandler(sale, usdt, feed, safe, signerKey);
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_supplyNeverAboveTheMaximum() public view {
        assertLe(node.totalSupply(), node.maxSupply());
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_theSaleNeverHoldsFunds() public view {
        assertEq(address(sale).balance, 0);
        assertEq(usdt.balanceOf(address(sale)), 0);
        assertFalse(handler.refundWrong());
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_freeNodesStayWithinTheFreeCap() public view {
        assertLe(sale.freeClaimed(), sale.freeCap());
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_seasonCapsPlusFreeStayWithinTheMaximum() public view {
        uint256 caps;
        uint256 sold;
        for (uint256 id = 1; id <= sale.seasonCount(); ++id) {
            (,, uint32 cap, uint32 s,) = sale.seasons(id);
            assertLe(s, cap);
            caps += cap;
            sold += s;
        }
        assertEq(caps, sale.totalSeasonCaps());
        assertLe(caps + sale.freeCap(), node.maxSupply());
        // Every Node minted is a free claim or a sale in some season.
        assertEq(node.totalSupply(), sold + sale.freeClaimed());
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_seasonsNeverOverlap() public view {
        uint256 open;
        uint64 previousEnd;
        for (uint256 id = 1; id <= sale.seasonCount(); ++id) {
            (uint64 s, uint64 e,,,) = sale.seasons(id);
            assertGe(s, previousEnd);
            assertLe(s, e);
            previousEnd = e;
            if (sale.isOpen(id)) open += 1;
        }
        assertLe(open, 1);
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_everyPaymentIsSplitExactly() public view {
        assertEq(usdt.balanceOf(address(vault)), handler.usdtToVault());
        assertEq(usdt.balanceOf(ops), handler.usdtPaid() - handler.usdtToVault());
        assertEq(address(vault).balance, handler.bnbToVault());
        assertEq(ops.balance, handler.bnbPaid() - handler.bnbToVault());
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_noWalletPassesItsLimit() public view {
        uint256 total;
        for (uint256 i = 0; i < 6; ++i) {
            address a = handler.actor(i);
            uint256 bought = sale.boughtBy(a);
            // Within the limit in force when the sale last minted to it; lowering it later takes nothing away.
            assertLe(bought, handler.limitAtLastMint(a));
            // Everything minted to the wallet is counted, the free Node at most once.
            assertEq(node.balanceOf(a), bought);
            total += bought;
        }
        assertEq(total, node.totalSupply());
    }

    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_aPassNeverWorksTwice() public view {
        assertFalse(handler.replayWorked());
        uint256 n = handler.usedCount();
        for (uint256 i = 0; i < n; ++i) {
            assertTrue(sale.passUsed(handler.usedWallets(i), handler.usedNonces(i)));
        }
    }
}
