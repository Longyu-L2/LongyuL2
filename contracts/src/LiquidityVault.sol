// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title LiquidityVault
/// @notice Holds LONG's launch liquidity on BNB Smart Chain: the liquidity share of every LONGYU Node
///         sold, in BNB and USDT. Nothing leaves without a public notice: the owner (the founders' Safe)
///         announces a release on chain, and it can run only `notice` later. Every step is an event, so
///         anyone can watch the vault.
/// @dev `notice` is fixed at deployment, between `MIN_NOTICE` and `MAX_NOTICE`. A release pays at most what
///      the vault holds when it runs. Ownership moves in two steps and cannot be renounced, since that
///      would lock the funds for good. Token 0 means BNB.
contract LiquidityVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Release {
        address token;
        address to;
        uint256 amount;
        uint64 readyAt;
        uint8 state;
    }

    uint256 public constant MIN_NOTICE = 1 days;
    uint256 public constant MAX_NOTICE = 30 days;
    uint8 public constant ANNOUNCED = 1;
    uint8 public constant EXECUTED = 2;
    uint8 public constant CANCELLED = 3;

    /// How long an announced release waits before it can run.
    uint256 public immutable notice;

    /// Releases run from 1 to `releaseCount`.
    uint256 public releaseCount;
    mapping(uint256 id => Release) public releases;

    event ReleaseAnnounced(
        uint256 indexed id, address indexed token, address indexed to, uint256 amount, uint64 readyAt
    );
    event ReleaseExecuted(uint256 indexed id);
    event ReleaseCancelled(uint256 indexed id);
    event Received(address indexed from, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error NoticeOutOfRange(uint256 notice);
    error NotAnnounced(uint256 id);
    error NotReady(uint256 readyAt);
    error InsufficientBalance(uint256 amount, uint256 balance);
    error ReleaseFailed();
    error CannotRenounce();

    constructor(address owner_, uint256 notice_) Ownable(owner_) {
        if (notice_ < MIN_NOTICE || notice_ > MAX_NOTICE) revert NoticeOutOfRange(notice_);
        notice = notice_;
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    /// @notice Announces a release of `amount` of `token` (0 for BNB) to `to`. It can run `notice` from now.
    function announce(address token, address to, uint256 amount) external onlyOwner returns (uint256 id) {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        id = releaseCount + 1;
        releaseCount = id;
        uint64 readyAt = uint64(block.timestamp + notice);
        releases[id] = Release({token: token, to: to, amount: amount, readyAt: readyAt, state: ANNOUNCED});
        emit ReleaseAnnounced(id, token, to, amount, readyAt);
    }

    /// @notice Runs an announced release once its notice has passed, if the vault holds enough.
    function execute(uint256 id) external onlyOwner nonReentrant {
        Release storage r = releases[id];
        if (r.state != ANNOUNCED) revert NotAnnounced(id);
        if (block.timestamp < r.readyAt) revert NotReady(r.readyAt);
        uint256 balance =
            r.token == address(0) ? address(this).balance : IERC20(r.token).balanceOf(address(this));
        if (r.amount > balance) revert InsufficientBalance(r.amount, balance);
        r.state = EXECUTED;
        emit ReleaseExecuted(id);
        if (r.token == address(0)) {
            (bool ok,) = r.to.call{value: r.amount}("");
            if (!ok) revert ReleaseFailed();
        } else {
            IERC20(r.token).safeTransfer(r.to, r.amount);
        }
    }

    /// @notice Drops an announced release before it runs.
    function cancel(uint256 id) external onlyOwner {
        Release storage r = releases[id];
        if (r.state != ANNOUNCED) revert NotAnnounced(id);
        r.state = CANCELLED;
        emit ReleaseCancelled(id);
    }

    /// Without an owner nothing could ever leave the vault.
    function renounceOwnership() public view override onlyOwner {
        revert CannotRenounce();
    }
}
