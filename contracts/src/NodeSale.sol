// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {LongyuNode} from "./LongyuNode.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";

/// @title NodeSale
/// @notice Sells LONGYU Nodes on BNB Smart Chain, season by season, for USDT or BNB, and hands out the
///         free Nodes (season 0). Every payment is split in the same transaction:
///         `liquidityBps` of it to the Liquidity Vault, the rest to ops. A wallet can get up to
///         `maxPerWallet` Nodes from the sale, at most one of them free.
/// @dev Holds no funds: USDT goes from the buyer straight to the vault and to ops, and BNB is passed on,
///      with anything sent above the price returned, before the call ends. Every mint needs a pass the
///      API's pass key signed for the caller's own wallet, and every pass works once. The contract enforces
///      its own limits, so a leaked pass key can at most hand out the `freeCap` free Nodes, discounts of up
///      to `maxDiscountBps` on single Nodes, and `maxPerWallet` Nodes per wallet, until the owner replaces
///      it. Seasons follow one another without overlapping, so at most one sells at a time. A season's
///      price never changes; the owner can only end it early, which also frees its unsold Nodes for a
///      later season.
contract NodeSale is Ownable2Step, Pausable, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    /// A pass: kind 0 buys `quantity` Nodes (a discount of up to `maxDiscountBps` only on a single Node),
    /// kind 1 claims one free Node. Each works once, by its `nonce`, for its own wallet.
    struct Pass {
        address wallet;
        uint8 kind;
        uint16 discountBps;
        uint16 quantity;
        uint256 nonce;
        uint256 deadline;
    }

    struct Season {
        uint64 start;
        uint64 end;
        uint32 cap;
        uint32 sold;
        uint128 priceUsd;
    }

    bytes32 public constant PASS_TYPEHASH = keccak256(
        "Pass(address wallet,uint8 kind,uint16 discountBps,uint16 quantity,uint256 nonce,uint256 deadline)"
    );
    uint8 public constant KIND_BUY = 0;
    uint8 public constant KIND_FREE = 1;
    uint16 public constant BPS = 10_000;
    /// Nodes record their season in one byte.
    uint256 public constant MAX_SEASONS = type(uint8).max;

    LongyuNode public immutable node;
    /// BSC-USD, 18 decimals. Season prices are in its units.
    IERC20 public immutable usdt;
    /// Chainlink BNB/USD, 8 decimals.
    IAggregatorV3 public immutable bnbUsdFeed;
    address public immutable vault;
    address public immutable ops;
    uint16 public immutable liquidityBps;
    uint16 public immutable maxDiscountBps;
    uint256 public immutable freeCap;
    uint32 public immutable maxFeedAge;

    address public passSigner;
    /// The most Nodes one wallet can get from this sale, free one included.
    uint16 public maxPerWallet;
    uint256 public freeClaimed;
    /// Seasons run from 1 to `seasonCount`.
    uint256 public seasonCount;
    mapping(uint256 id => Season) public seasons;
    /// Every season's cap added up. With `freeCap`, never above the Node contract's `maxSupply`.
    uint256 public totalSeasonCaps;
    mapping(address wallet => bool) public freeClaimedBy;
    mapping(address wallet => mapping(uint256 nonce => bool)) public passUsed;
    mapping(address wallet => uint256) private _bought;

    event NodeBought(
        address indexed wallet,
        uint256 indexed tokenId,
        uint256 indexed season,
        address payToken,
        uint256 paid,
        uint16 discountBps
    );
    event FreeNodeClaimed(address indexed wallet, uint256 indexed tokenId);
    event SeasonAdded(uint256 indexed id, uint64 start, uint64 end, uint32 cap, uint128 priceUsd);
    event SeasonEnded(uint256 indexed id, uint64 at);
    event PassSignerSet(address indexed signer);
    event MaxPerWalletSet(uint16 max);

    error ZeroAddress();
    error BadSettings();
    error BadFeed();
    error NotYourPass();
    error WrongPassKind();
    error PassExpired();
    error BadQuantity(uint16 quantity);
    error DiscountTooHigh(uint16 discountBps);
    error DiscountForOneOnly();
    error BadPass();
    error PassUsed();
    error WalletLimit(uint256 holding, uint16 maxPerWallet);
    error FreeAlreadyClaimed();
    error FreeClaimsDone();
    error UnknownSeason(uint256 id);
    error SeasonNotOpen(uint256 id);
    error SeasonSoldOut(uint256 id);
    error NotEnoughLeft(uint256 id, uint256 left);
    error BadSeason();
    error TooManySeasons();
    error AboveMaxSupply(uint256 total, uint256 maxSupply);
    error SeasonOver(uint256 id);
    error SeasonsOverlap(uint64 previousEnd);
    error BadPrice(int256 answer);
    error ZeroPrice();
    error StalePrice(uint256 updatedAt);
    error PriceAboveMax(uint256 price, uint256 maxWei);
    error NotEnoughBnb(uint256 price, uint256 sent);
    error ForwardFailed(address to);

    constructor(
        address owner_,
        LongyuNode node_,
        IERC20 usdt_,
        IAggregatorV3 bnbUsdFeed_,
        address vault_,
        address ops_,
        address passSigner_,
        uint16 liquidityBps_,
        uint16 maxDiscountBps_,
        uint256 freeCap_,
        uint32 maxFeedAge_,
        uint16 maxPerWallet_
    ) Ownable(owner_) EIP712("LONGYU Node Sale", "1") {
        if (
            address(node_) == address(0) || address(usdt_) == address(0) || address(bnbUsdFeed_) == address(0)
                || vault_ == address(0) || ops_ == address(0) || passSigner_ == address(0)
        ) revert ZeroAddress();
        if (
            liquidityBps_ > BPS || maxDiscountBps_ >= BPS || maxFeedAge_ == 0 || maxPerWallet_ == 0
                || freeCap_ > node_.maxSupply()
        ) revert BadSettings();
        if (bnbUsdFeed_.decimals() != 8) revert BadFeed();
        node = node_;
        usdt = usdt_;
        bnbUsdFeed = bnbUsdFeed_;
        vault = vault_;
        ops = ops_;
        liquidityBps = liquidityBps_;
        maxDiscountBps = maxDiscountBps_;
        freeCap = freeCap_;
        maxFeedAge = maxFeedAge_;
        passSigner = passSigner_;
        maxPerWallet = maxPerWallet_;
        emit PassSignerSet(passSigner_);
        emit MaxPerWalletSet(maxPerWallet_);
    }

    // ------------------------------------------------------------------ minting

    /// @notice Claims the caller's free Node (season 0) against a free pass. Once per wallet.
    function claimFree(Pass calldata pass, bytes calldata sig)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 tokenId)
    {
        _usePass(pass, sig, KIND_FREE);
        if (freeClaimedBy[msg.sender]) revert FreeAlreadyClaimed();
        if (freeClaimed >= freeCap) revert FreeClaimsDone();
        freeClaimedBy[msg.sender] = true;
        freeClaimed += 1;
        tokenId = node.mint(msg.sender, 0);
        emit FreeNodeClaimed(msg.sender, tokenId);
    }

    /// @notice Buys `pass.quantity` Nodes in the open season with USDT and returns the first one's id (the
    ///         rest follow it). The caller approves this contract for the total first; it is pulled
    ///         straight to the vault and to ops.
    function buyWithUsdt(uint256 seasonId, Pass calldata pass, bytes calldata sig)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 firstTokenId)
    {
        _usePass(pass, sig, KIND_BUY);
        Season storage s = _openSeason(seasonId, pass.quantity);
        uint256 total = _discounted(s.priceUsd, pass.discountBps) * pass.quantity;
        if (total == 0) revert ZeroPrice();
        firstTokenId = _mintBought(s, seasonId, pass, address(usdt), total);

        uint256 toVault = total * liquidityBps / BPS;
        if (toVault != 0) usdt.safeTransferFrom(msg.sender, vault, toVault);
        if (total != toVault) usdt.safeTransferFrom(msg.sender, ops, total - toVault);
    }

    /// @notice Buys `pass.quantity` Nodes in the open season with BNB, priced from the Chainlink feed, and
    ///         returns the first one's id. The caller caps the total with `maxWei`; whatever is sent above
    ///         the total comes back.
    function buyWithBnb(uint256 seasonId, Pass calldata pass, bytes calldata sig, uint256 maxWei)
        external
        payable
        nonReentrant
        whenNotPaused
        returns (uint256 firstTokenId)
    {
        _usePass(pass, sig, KIND_BUY);
        Season storage s = _openSeason(seasonId, pass.quantity);
        uint256 total = _bnbFor(_discounted(s.priceUsd, pass.discountBps) * pass.quantity);
        // A paid Node is never given away for nothing, however small the price rounds.
        if (total == 0) revert ZeroPrice();
        if (total > maxWei) revert PriceAboveMax(total, maxWei);
        if (msg.value < total) revert NotEnoughBnb(total, msg.value);
        firstTokenId = _mintBought(s, seasonId, pass, address(0), total);

        uint256 toVault = total * liquidityBps / BPS;
        _send(vault, toVault);
        _send(ops, total - toVault);
        _send(msg.sender, msg.value - total);
    }

    // ------------------------------------------------------------------ views

    /// @notice What `quantity` Nodes of a season cost after `discountBps`, in total: in USDT units and in
    ///         BNB wei at the feed's latest price. `bnbWei` is 0 while the feed cannot be used (stale, not
    ///         positive or not answering): BNB purchases are refused then, and USDT purchases go on. Reverts
    ///         for an unknown season, a quantity of 0, a discount above `maxDiscountBps`, or a discount on
    ///         more than one Node.
    function quote(uint256 seasonId, uint16 discountBps, uint16 quantity)
        external
        view
        returns (uint256 usdtAmount, uint256 bnbWei)
    {
        if (seasonId == 0 || seasonId > seasonCount) revert UnknownSeason(seasonId);
        if (quantity == 0) revert BadQuantity(quantity);
        if (discountBps > maxDiscountBps) revert DiscountTooHigh(discountBps);
        if (discountBps != 0 && quantity != 1) revert DiscountForOneOnly();
        usdtAmount = _discounted(seasons[seasonId].priceUsd, discountBps) * quantity;
        try bnbUsdFeed.latestRoundData() returns (
            uint80 roundId, int256 answer, uint256, uint256 updatedAt, uint80 answeredInRound
        ) {
            if (answer > 0 && _fresh(roundId, updatedAt, answeredInRound)) {
                bnbWei = usdtAmount * 1e8 / uint256(answer);
            }
        } catch {}
    }

    /// @notice How many Nodes this sale has minted to `wallet`, the free one included.
    function boughtBy(address wallet) external view returns (uint256 count) {
        return _bought[wallet];
    }

    /// @notice Whether a season is selling now: inside its window and not sold out.
    function isOpen(uint256 seasonId) external view returns (bool) {
        if (seasonId == 0 || seasonId > seasonCount) return false;
        Season storage s = seasons[seasonId];
        return block.timestamp >= s.start && block.timestamp < s.end && s.sold < s.cap;
    }

    /// @notice The EIP-712 digest the pass key signs for `pass`.
    function passDigest(Pass calldata pass) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    PASS_TYPEHASH,
                    pass.wallet,
                    pass.kind,
                    pass.discountBps,
                    pass.quantity,
                    pass.nonce,
                    pass.deadline
                )
            )
        );
    }

    // ------------------------------------------------------------------ owner

    /// @notice Adds the next season. It starts no earlier than the season before it ends, so at most one
    ///         season sells at a time. Its price never changes, and its window and cap can only be cut
    ///         short by `endSeason`. All seasons' caps plus `freeCap` stay within the Node contract's
    ///         `maxSupply`.
    function addSeason(uint64 start, uint64 end, uint32 cap, uint128 priceUsd)
        external
        onlyOwner
        returns (uint256 id)
    {
        if (start >= end || end <= block.timestamp || cap == 0 || priceUsd == 0) revert BadSeason();
        id = seasonCount + 1;
        if (id > MAX_SEASONS) revert TooManySeasons();
        if (id > 1 && start < seasons[id - 1].end) revert SeasonsOverlap(seasons[id - 1].end);
        uint256 caps = totalSeasonCaps + cap;
        uint256 max = node.maxSupply();
        if (caps + freeCap > max) revert AboveMaxSupply(caps + freeCap, max);
        seasonCount = id;
        totalSeasonCaps = caps;
        seasons[id] = Season({start: start, end: end, cap: cap, sold: 0, priceUsd: priceUsd});
        emit SeasonAdded(id, start, end, cap, priceUsd);
    }

    /// @notice Ends a season and frees its unsold Nodes for a later season: its cap becomes what it sold.
    ///         A running season ends now; one that has not started closes where the season before it
    ///         ends (or now, if later), so it never opens and the calendar is free from there; one already
    ///         over by time keeps its end. It never extends, reopens or reprices a season.
    function endSeason(uint256 id) external onlyOwner {
        if (id == 0 || id > seasonCount) revert UnknownSeason(id);
        Season storage s = seasons[id];
        uint32 unsold = s.cap - s.sold;
        if (block.timestamp < s.end) {
            uint64 at = uint64(block.timestamp);
            if (at < s.start) {
                // Seasons follow one another, so the one before it ends no later than this one starts.
                uint64 previousEnd = id == 1 ? 0 : seasons[id - 1].end;
                if (at < previousEnd) at = previousEnd;
                s.start = at;
            }
            s.end = at;
        } else if (unsold == 0) {
            revert SeasonOver(id);
        }
        s.cap = s.sold;
        totalSeasonCaps -= unsold;
        emit SeasonEnded(id, s.end);
    }

    /// @notice Sets how many Nodes one wallet can get from the sale, at least 1. Lowering it never takes a
    ///         Node away; it only stops further purchases above the new limit.
    function setMaxPerWallet(uint16 max) external onlyOwner {
        if (max == 0) revert BadSettings();
        maxPerWallet = max;
        emit MaxPerWalletSet(max);
    }

    /// @notice Replaces the pass key, e.g. after a leak. The zero address stops every mint.
    function setPassSigner(address signer) external onlyOwner {
        passSigner = signer;
        emit PassSignerSet(signer);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ------------------------------------------------------------------ internals

    /// A pass is good once, only for its own wallet and kind, until its deadline, for a quantity of at
    /// least 1 (exactly 1 for a free Node or a discount), within the discount limit, signed by the pass
    /// key, and only while the wallet stays within `maxPerWallet`. Using it records the nonce and the
    /// wallet's new count.
    function _usePass(Pass calldata pass, bytes calldata sig, uint8 kind) internal {
        if (pass.wallet != msg.sender) revert NotYourPass();
        if (pass.kind != kind) revert WrongPassKind();
        if (block.timestamp > pass.deadline) revert PassExpired();
        if (pass.quantity == 0 || (kind == KIND_FREE && pass.quantity != 1)) {
            revert BadQuantity(pass.quantity);
        }
        if (pass.discountBps > (kind == KIND_FREE ? 0 : maxDiscountBps)) {
            revert DiscountTooHigh(pass.discountBps);
        }
        if (pass.discountBps != 0 && pass.quantity != 1) revert DiscountForOneOnly();
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(passDigest(pass), sig);
        if (err != ECDSA.RecoverError.NoError || signer != passSigner) revert BadPass();
        if (passUsed[msg.sender][pass.nonce]) revert PassUsed();
        uint256 holding = _bought[msg.sender];
        if (holding + pass.quantity > maxPerWallet) revert WalletLimit(holding, maxPerWallet);
        passUsed[msg.sender][pass.nonce] = true;
        _bought[msg.sender] = holding + pass.quantity;
    }

    function _openSeason(uint256 id, uint16 quantity) internal view returns (Season storage s) {
        if (id == 0 || id > seasonCount) revert UnknownSeason(id);
        s = seasons[id];
        if (block.timestamp < s.start || block.timestamp >= s.end) revert SeasonNotOpen(id);
        if (s.sold >= s.cap) revert SeasonSoldOut(id);
        if (s.cap - s.sold < quantity) revert NotEnoughLeft(id, s.cap - s.sold);
    }

    /// Mints the pass's Nodes in the season, one `NodeBought` each. Every Node's `paid` is an equal share
    /// of `total`, the last one taking the rounding remainder, so the shares add up to `total` exactly.
    function _mintBought(
        Season storage s,
        uint256 seasonId,
        Pass calldata pass,
        address payToken,
        uint256 total
    ) internal returns (uint256 firstTokenId) {
        uint16 quantity = pass.quantity;
        s.sold += quantity;
        uint256 share = total / quantity;
        for (uint256 i = 0; i < quantity; ++i) {
            // Season ids stop at MAX_SEASONS, so the id fits the byte a Node records.
            uint256 tokenId = node.mint(msg.sender, uint8(seasonId));
            if (i == 0) firstTokenId = tokenId;
            uint256 paid = i + 1 == quantity ? total - share * (quantity - 1) : share;
            emit NodeBought(msg.sender, tokenId, seasonId, payToken, paid, pass.discountBps);
        }
    }

    function _discounted(uint256 priceUsd, uint16 discountBps) internal pure returns (uint256) {
        return priceUsd * (BPS - discountBps) / BPS;
    }

    /// The BNB price of a USDT amount: `usd * 1e8 / answer`, from a positive answer updated within
    /// `maxFeedAge` in a round that is complete.
    function _bnbFor(uint256 usd) internal view returns (uint256) {
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) =
            bnbUsdFeed.latestRoundData();
        if (answer <= 0) revert BadPrice(answer);
        if (!_fresh(roundId, updatedAt, answeredInRound)) revert StalePrice(updatedAt);
        return usd * 1e8 / uint256(answer);
    }

    function _fresh(uint80 roundId, uint256 updatedAt, uint80 answeredInRound) internal view returns (bool) {
        return updatedAt != 0 && updatedAt <= block.timestamp && block.timestamp - updatedAt <= maxFeedAge
            && answeredInRound >= roundId;
    }

    function _send(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert ForwardFailed(to);
    }
}
