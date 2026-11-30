// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {NodeArt} from "./libraries/NodeArt.sol";

/// @title LongyuNodeMirror
/// @notice The mirror of every LONGYU Node on the LONGYU chain (ERC-721), so a Node shows in LONGYU's own
///         explorer and wallets too: the same number, the same round, in the same wallet. The Node on
///         BNB Smart Chain is the real one; the mirror only follows it.
/// @dev Only the `minter` (the API's mirror key) creates a mirror or moves it, to match BNB Smart Chain.
///      Holders cannot transfer or approve one: every transfer and approval path reverts. The owner (the
///      LONGYU Safe, with two-step transfer) names the minter. The artwork and metadata are the BNB Smart
///      Chain Node's own, drawn here.
contract LongyuNodeMirror is ERC721, Ownable2Step {
    /// The only account that can create or move mirrors. The zero address stops all mirroring.
    address public minter;
    uint256 public totalSupply;
    mapping(uint256 tokenId => uint8 season) private _season;

    event Mirrored(uint256 indexed tokenId, address indexed to, uint8 season);
    event MinterSet(address indexed minter);

    error ZeroAddress();
    error BadTokenId();
    error NotMinter();
    error SeasonMismatch(uint8 season, uint8 mirrored);
    error MirrorOnly();

    constructor(address owner_, address minter_) ERC721("LONGYU Node", "NODE") Ownable(owner_) {
        if (minter_ != address(0)) {
            minter = minter_;
            emit MinterSet(minter_);
        }
    }

    // ------------------------------------------------------------------ mirroring

    /// @notice Creates the mirror of Node `tokenId` for `to`, or moves it to `to` when the Node changed
    ///         hands on BNB Smart Chain. A Node's season never changes. Minter only.
    function mirror(address to, uint256 tokenId, uint8 season) external {
        if (msg.sender != minter || msg.sender == address(0)) revert NotMinter();
        if (to == address(0)) revert ZeroAddress();
        if (tokenId == 0) revert BadTokenId();
        address holder = _ownerOf(tokenId);
        if (holder == address(0)) {
            totalSupply += 1;
            _season[tokenId] = season;
            _mint(to, tokenId);
        } else {
            if (_season[tokenId] != season) revert SeasonMismatch(season, _season[tokenId]);
            // Already where it belongs: nothing to do.
            if (holder == to) return;
            _update(to, tokenId, address(0));
        }
        emit Mirrored(tokenId, to, season);
    }

    function exists(uint256 tokenId) external view returns (bool) {
        return _ownerOf(tokenId) != address(0);
    }

    /// @notice The season of the Node: 0 for a free Node. Reverts for a Node not mirrored yet.
    function seasonOf(uint256 tokenId) external view returns (uint8) {
        _requireOwned(tokenId);
        return _season[tokenId];
    }

    // ------------------------------------------------------------------ holders cannot move it

    /// A mirror moves only with its Node on BNB Smart Chain. Every transfer a holder can start
    /// (`transferFrom` and both `safeTransferFrom`) names the caller as `auth`; `mirror` names nobody.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        if (auth != address(0)) revert MirrorOnly();
        return super._update(to, tokenId, auth);
    }

    function approve(address, uint256) public pure override {
        revert MirrorOnly();
    }

    function setApprovalForAll(address, bool) public pure override {
        revert MirrorOnly();
    }

    // ------------------------------------------------------------------ owner

    /// @notice Names the key that mirrors Nodes. The zero address stops all mirroring.
    function setMinter(address minter_) external onlyOwner {
        minter = minter_;
        emit MinterSet(minter_);
    }

    // ------------------------------------------------------------------ metadata

    /// @notice The artwork of a Node, as an SVG: the same as on BNB Smart Chain.
    function image(uint256 tokenId) external view returns (string memory) {
        _requireOwned(tokenId);
        return NodeArt.image(tokenId, _season[tokenId]);
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        uint8 season = _season[tokenId];
        string memory description = string.concat(
            "This mirrors LONGYU Node #",
            Strings.toString(tokenId),
            " on BNB Smart Chain. ",
            NodeArt.round(season),
            "."
        );
        return NodeArt.tokenURI(tokenId, season, description);
    }
}
