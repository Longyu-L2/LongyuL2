// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {NodeArt} from "./libraries/NodeArt.sol";

/// @title LongyuNode
/// @notice LONGYU Nodes on BNB Smart Chain (ERC-721). Each LONGYU Node lets one community node earn the
///         node boost. At most `maxSupply` can ever exist, numbered from 1. Season 0 holds the free
///         Nodes; seasons 1 and up were sold.
///         Like LONG, Nodes cannot be moved or approved until the owner unlocks them, or until
///         `unlockDeadline` at the latest, by itself. There is no burn.
/// @dev Only the `minter` (the node sale) creates Nodes, and minting works while they are locked. The
///      owner (the founders' Safe, with two-step transfer) can name a later sale as the minter and can
///      end the lock early, once. The artwork and metadata are drawn here, so nothing depends on
///      outside hosting.
contract LongyuNode is ERC721, Ownable2Step {
    /// The lock may last at most this long from deployment.
    uint256 public constant MAX_LOCK = 3 * 365 days;

    uint256 public immutable maxSupply;
    /// The latest moment Nodes unlock, set at deployment.
    uint64 public immutable unlockDeadline;

    /// The only account that can create Nodes: the node sale. The zero address stops all minting.
    address public minter;
    uint256 public totalSupply;
    bool public unlockedEarly;
    mapping(uint256 tokenId => uint8 season) private _season;

    event MinterSet(address indexed minter);
    event Unlocked(uint256 at);

    error BadSettings();
    error DeadlineOutOfRange(uint256 deadline);
    error NotMinter();
    error SoldOut();
    error Locked();
    error AlreadyUnlocked();

    /// @param minter_ the sale, when its address is known in advance (the deploy script works it out);
    ///        the zero address leaves minting off until the owner names one.
    constructor(address owner_, address minter_, uint256 maxSupply_, uint64 unlockDeadline_)
        ERC721("LONGYU Node", "NODE")
        Ownable(owner_)
    {
        if (maxSupply_ == 0) revert BadSettings();
        if (unlockDeadline_ <= block.timestamp || unlockDeadline_ > block.timestamp + MAX_LOCK) {
            revert DeadlineOutOfRange(unlockDeadline_);
        }
        maxSupply = maxSupply_;
        unlockDeadline = unlockDeadline_;
        if (minter_ != address(0)) {
            minter = minter_;
            emit MinterSet(minter_);
        }
    }

    // ------------------------------------------------------------------ minting

    /// @notice Creates the next Node for `to`, in `season` (0 for a free Node). Minter only.
    function mint(address to, uint8 season) external returns (uint256 tokenId) {
        if (msg.sender != minter || msg.sender == address(0)) revert NotMinter();
        tokenId = totalSupply + 1;
        if (tokenId > maxSupply) revert SoldOut();
        totalSupply = tokenId;
        _season[tokenId] = season;
        _mint(to, tokenId);
    }

    /// @notice The season a Node was minted in: 0 for a free Node. Reverts for a Node that does
    ///         not exist.
    function seasonOf(uint256 tokenId) external view returns (uint8) {
        _requireOwned(tokenId);
        return _season[tokenId];
    }

    // ------------------------------------------------------------------ the lock

    function isUnlocked() public view returns (bool) {
        return unlockedEarly || block.timestamp >= unlockDeadline;
    }

    /// @notice Ends the lock now. It cannot be locked again.
    function unlock() external onlyOwner {
        if (isUnlocked()) revert AlreadyUnlocked();
        unlockedEarly = true;
        emit Unlocked(block.timestamp);
    }

    /// Creating a Node works at any time; moving one waits for the unlock.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        if (_ownerOf(tokenId) != address(0) && !isUnlocked()) revert Locked();
        return super._update(to, tokenId, auth);
    }

    /// Approvals wait for the unlock too, so no claim on a locked Node can be sold in advance.
    function approve(address to, uint256 tokenId) public override {
        if (!isUnlocked()) revert Locked();
        super.approve(to, tokenId);
    }

    function setApprovalForAll(address operator, bool approved) public override {
        if (!isUnlocked()) revert Locked();
        super.setApprovalForAll(operator, approved);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Names the contract that mints Nodes, e.g. a later sale. The zero address stops all minting.
    function setMinter(address minter_) external onlyOwner {
        minter = minter_;
        emit MinterSet(minter_);
    }

    // ------------------------------------------------------------------ metadata

    /// @notice The artwork of a Node, as an SVG: the pearl in its ring, its number and its season.
    function image(uint256 tokenId) external view returns (string memory) {
        _requireOwned(tokenId);
        return NodeArt.image(tokenId, _season[tokenId]);
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        uint8 season = _season[tokenId];
        return NodeArt.tokenURI(tokenId, season, string.concat("A LONGYU Node. ", NodeArt.round(season), "."));
    }
}
