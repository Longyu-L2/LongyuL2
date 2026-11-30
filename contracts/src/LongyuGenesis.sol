// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title LongyuGenesis
/// @notice A free collection on LONGYU: one per wallet, at most `maxSupply`, minted between `mintStart`
///         and `mintEnd`. It carries no utility. Whatever has been minted when the window closes is the supply.
/// @dev Every mint needs a pass: the backend signs one for a wallet after a human check. The contract
///      enforces its own limits, so a leaked pass key can mint at most `dailyCap` a day, one per wallet,
///      until the owner replaces the key. It holds no funds and has no payable function. The artwork and
///      metadata are drawn here, so nothing depends on outside hosting.
contract LongyuGenesis is ERC721, Ownable, EIP712 {
    bytes32 public constant PASS_TYPEHASH = keccak256("Pass(address wallet,uint256 deadline)");

    uint256 public immutable maxSupply;
    uint256 public immutable mintStart;
    uint256 public mintEnd;
    uint256 public dailyCap;
    address public passSigner;

    uint256 public totalSupply;
    mapping(address wallet => uint256 tokenId) public mintedBy;
    mapping(uint256 tokenId => uint256 blockNumber) public mintedAtBlock;
    mapping(uint256 day => uint256 count) public mintedOnDay;

    event PassSignerSet(address indexed signer);
    event DailyCapSet(uint256 cap);
    event MintEnded(uint256 at, uint256 supply);

    error ZeroAddress();
    error BadSettings();
    error MintNotOpen();
    error PassExpired();
    error BadPass();
    error AlreadyMinted();
    error SoldOut();
    error DailyCapReached();

    constructor(
        address owner_,
        address passSigner_,
        uint256 maxSupply_,
        uint256 dailyCap_,
        uint256 mintStart_,
        uint256 mintEnd_
    ) ERC721("LONGYU Genesis", "GENESIS") Ownable(owner_) EIP712("LONGYU Genesis", "1") {
        if (passSigner_ == address(0)) revert ZeroAddress();
        if (maxSupply_ == 0 || dailyCap_ == 0 || mintEnd_ <= mintStart_) revert BadSettings();
        maxSupply = maxSupply_;
        mintStart = mintStart_;
        mintEnd = mintEnd_;
        passSigner = passSigner_;
        dailyCap = dailyCap_;
        emit PassSignerSet(passSigner_);
        emit DailyCapSet(dailyCap_);
    }

    // ------------------------------------------------------------------ minting

    /// @notice Mints the caller's one token against a pass signed for the caller's address.
    function mint(uint256 deadline, bytes calldata pass) external returns (uint256 id) {
        if (block.timestamp < mintStart || block.timestamp >= mintEnd) revert MintNotOpen();
        if (block.timestamp > deadline) revert PassExpired();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(PASS_TYPEHASH, msg.sender, deadline)));
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, pass);
        if (err != ECDSA.RecoverError.NoError || signer != passSigner) revert BadPass();
        if (mintedBy[msg.sender] != 0) revert AlreadyMinted();
        id = totalSupply + 1;
        if (id > maxSupply) revert SoldOut();
        uint256 day = block.timestamp / 1 days;
        if (mintedOnDay[day] >= dailyCap) revert DailyCapReached();
        mintedOnDay[day] += 1;
        totalSupply = id;
        mintedBy[msg.sender] = id;
        mintedAtBlock[id] = block.number;
        _mint(msg.sender, id);
    }

    function mintOpen() public view returns (bool) {
        return block.timestamp >= mintStart && block.timestamp < mintEnd && totalSupply < maxSupply;
    }

    /// @notice Everything the mint page shows, in one call.
    function status()
        external
        view
        returns (uint256 minted, uint256 max, uint256 start, uint256 end, uint256 cap, uint256 mintedToday)
    {
        return (totalSupply, maxSupply, mintStart, mintEnd, dailyCap, mintedOnDay[block.timestamp / 1 days]);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Replaces the pass key, e.g. after a leak. The zero address stops all minting.
    function setPassSigner(address signer) external onlyOwner {
        passSigner = signer;
        emit PassSignerSet(signer);
    }

    function setDailyCap(uint256 cap) external onlyOwner {
        if (cap == 0) revert BadSettings();
        dailyCap = cap;
        emit DailyCapSet(cap);
    }

    /// @notice Closes the mint now. The window can only be shortened, never reopened or extended.
    function endMint() external onlyOwner {
        if (block.timestamp >= mintEnd) revert MintNotOpen();
        mintEnd = block.timestamp;
        emit MintEnded(block.timestamp, totalSupply);
    }

    // ------------------------------------------------------------------ metadata

    string private constant DESCRIPTION =
        "The first collection on LONGYU. Free to mint, one per wallet, for a short window. It comes with no utility and no promises: just a record that you were here early.";
    /// @notice The artwork, the same for every token: the dragon pearl turning in its rings of light, as an
    ///         animated SVG that plays in browsers, wallets and marketplaces.
    function image() public pure returns (string memory) {
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><defs><radialGradient id="bg" cx=".5" cy=".49" r=".75"><stop offset="0" stop-color="#1F7FE0"/><stop offset=".45" stop-color="#0A3F86"/><stop offset="1" stop-color="#061A38"/></radialGradient><radialGradient id="halo"><stop offset="0" stop-color="#8CC6FA" stop-opacity=".6"/><stop offset="1" stop-color="#8CC6FA" stop-opacity="0"/></radialGradient><radialGradient id="pearl" fx=".36" fy=".3" r=".62"><stop offset="0" stop-color="#fff"/><stop offset=".3" stop-color="#E6F4FE"/><stop offset=".7" stop-color="#8CC6FA"/><stop offset="1" stop-color="#0B6FDB"/></radialGradient><linearGradient id="sheen" x1="0" y1="0" x2="1" y2="1"><stop offset=".2" stop-color="#F1DCFF" stop-opacity="0"/><stop offset=".42" stop-color="#F1DCFF" stop-opacity=".8"/><stop offset=".58" stop-color="#C9FFF1" stop-opacity=".65"/><stop offset=".8" stop-color="#C9FFF1" stop-opacity="0"/></linearGradient><radialGradient id="shade" fx=".32" fy=".26" r=".6"><stop offset=".62" stop-color="#062A5C" stop-opacity="0"/><stop offset="1" stop-color="#062A5C" stop-opacity=".55"/></radialGradient><linearGradient id="rg" gradientUnits="userSpaceOnUse" x1="0" y1="420" x2="0" y2="-120"><stop offset="0" stop-color="#fff" stop-opacity=".11"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient><path id="ray" d="M500 420L470 -120H530Z" fill="url(#rg)"/><clipPath id="pc"><circle cx="500" cy="420" r="150"/></clipPath><clipPath id="fr"><rect y="420" width="1000" height="600" transform="rotate(-10 500 420)"/></clipPath><filter id="b1"><feGaussianBlur stdDeviation="16"/></filter><filter id="b3" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="2"/><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter><filter id="b2"><feGaussianBlur stdDeviation="4"/></filter><g id="ring"><ellipse cx="500" cy="420" rx="270" ry="62" fill="none" stroke="#8CC6FA" stroke-width="2"/><ellipse cx="500" cy="420" rx="270" ry="62" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" pathLength="1000" stroke-dasharray="70 930"><animate attributeName="stroke-dashoffset" values="0;-1000" dur="6s" repeatCount="indefinite"/></ellipse></g><g id="ring2"><ellipse cx="500" cy="420" rx="235" ry="48" fill="none" stroke="#8CC6FA" stroke-width="1.5"/><ellipse cx="500" cy="420" rx="235" ry="48" fill="none" stroke="#E6F4FE" stroke-width="4" stroke-linecap="round" pathLength="1000" stroke-dasharray="50 450"><animate attributeName="stroke-dashoffset" values="0;1000" dur="12s" repeatCount="indefinite"/></ellipse></g><clipPath id="fr2"><rect y="420" width="1000" height="600" transform="rotate(16 500 420)"/></clipPath></defs><rect width="1000" height="1000" fill="url(#bg)"/><g transform="translate(0 70)"><g><animateTransform attributeName="transform" type="rotate" values="0 500 420;30 500 420" dur="12s" repeatCount="indefinite"/><use href="#ray" transform="rotate(0 500 420)"/><use href="#ray" transform="rotate(30 500 420)"/><use href="#ray" transform="rotate(60 500 420)"/><use href="#ray" transform="rotate(90 500 420)"/><use href="#ray" transform="rotate(120 500 420)"/><use href="#ray" transform="rotate(150 500 420)"/><use href="#ray" transform="rotate(180 500 420)"/><use href="#ray" transform="rotate(210 500 420)"/><use href="#ray" transform="rotate(240 500 420)"/><use href="#ray" transform="rotate(270 500 420)"/><use href="#ray" transform="rotate(300 500 420)"/><use href="#ray" transform="rotate(330 500 420)"/></g><g fill="#fff"><circle cx="140" cy="150" r="2.5"><animate attributeName="opacity" values=".15;1;.15" dur="3s" repeatCount="indefinite"/></circle><circle cx="860" cy="120" r="2"><animate attributeName="opacity" values="1;.15;1" dur="4s" repeatCount="indefinite"/></circle><circle cx="780" cy="300" r="1.8"><animate attributeName="opacity" values=".2;.9;.2" dur="6s" repeatCount="indefinite"/></circle><circle cx="210" cy="340" r="1.6"><animate attributeName="opacity" values=".9;.2;.9" dur="3s" repeatCount="indefinite"/></circle><circle cx="620" cy="90" r="1.5"><animate attributeName="opacity" values=".2;.8;.2" dur="4s" repeatCount="indefinite"/></circle><circle cx="330" cy="110" r="2"><animate attributeName="opacity" values=".8;.2;.8" dur="6s" repeatCount="indefinite"/></circle></g><g fill="#BFE0FD" filter="url(#b3)"><rect x="120" y="1000" width="16" height="16" rx="4"><animateTransform attributeName="transform" type="translate" values="0 0;0 -900" dur="12s" begin="-1s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;.8;0" dur="12s" begin="-1s" repeatCount="indefinite"/></rect><rect x="250" y="1000" width="10" height="10" rx="3"><animateTransform attributeName="transform" type="translate" values="0 0;0 -900" dur="6s" begin="-4s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;.7;0" dur="6s" begin="-4s" repeatCount="indefinite"/></rect><rect x="380" y="1000" width="13" height="13" rx="3"><animateTransform attributeName="transform" type="translate" values="0 0;0 -900" dur="12s" begin="-7s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;.6;0" dur="12s" begin="-7s" repeatCount="indefinite"/></rect><rect x="600" y="1000" width="11" height="11" rx="3"><animateTransform attributeName="transform" type="translate" values="0 0;0 -900" dur="6s" begin="-1.5s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;.7;0" dur="6s" begin="-1.5s" repeatCount="indefinite"/></rect><rect x="730" y="1000" width="18" height="18" rx="4"><animateTransform attributeName="transform" type="translate" values="0 0;0 -900" dur="12s" begin="-9s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;.8;0" dur="12s" begin="-9s" repeatCount="indefinite"/></rect><rect x="860" y="1000" width="12" height="12" rx="3"><animateTransform attributeName="transform" type="translate" values="0 0;0 -900" dur="6s" begin="-2.5s" repeatCount="indefinite"/><animate attributeName="opacity" values="0;.6;0" dur="6s" begin="-2.5s" repeatCount="indefinite"/></rect></g><circle cx="500" cy="420" r="340" fill="url(#halo)"><animate attributeName="opacity" values=".55;1;.55" dur="6s" repeatCount="indefinite"/></circle><g fill="none" stroke="#8CC6FA" stroke-width="2"><circle cx="500" cy="420" r="150"><animate attributeName="r" values="150;470" dur="4s" repeatCount="indefinite"/><animate attributeName="opacity" values=".7;0" dur="4s" repeatCount="indefinite"/></circle><circle cx="500" cy="420" r="150"><animate attributeName="r" values="150;470" dur="4s" begin="-1.333s" repeatCount="indefinite"/><animate attributeName="opacity" values=".7;0" dur="4s" begin="-1.333s" repeatCount="indefinite"/></circle><circle cx="500" cy="420" r="150"><animate attributeName="r" values="150;470" dur="4s" begin="-2.667s" repeatCount="indefinite"/><animate attributeName="opacity" values=".7;0" dur="4s" begin="-2.667s" repeatCount="indefinite"/></circle></g><ellipse cx="500" cy="650" rx="150" ry="26" fill="#8CC6FA" opacity=".3" filter="url(#b1)"><animate attributeName="rx" values="150;118;150" dur="6s" calcMode="spline" keySplines=".45 0 .55 1;.45 0 .55 1" repeatCount="indefinite"/></ellipse><g transform="rotate(-10 500 420)" opacity=".4"><use href="#ring"/></g><g transform="rotate(16 500 420)" opacity=".35"><use href="#ring2"/></g><g><animateTransform attributeName="transform" type="translate" values="0 0;0 -18;0 0" dur="6s" calcMode="spline" keySplines=".45 0 .55 1;.45 0 .55 1" repeatCount="indefinite"/><circle cx="500" cy="420" r="150" fill="url(#pearl)"/><g clip-path="url(#pc)"><rect x="200" y="120" width="600" height="600" fill="url(#sheen)"><animateTransform attributeName="transform" type="rotate" values="0 500 420;360 500 420" dur="12s" repeatCount="indefinite"/></rect></g><circle cx="500" cy="420" r="150" fill="url(#shade)"/><ellipse cx="450" cy="358" rx="46" ry="28" fill="#fff" opacity=".85" filter="url(#b2)" transform="rotate(-32 450 358)"/></g><g clip-path="url(#fr2)"><g transform="rotate(16 500 420)" opacity=".85"><use href="#ring2"/></g></g><g clip-path="url(#fr)"><g transform="rotate(-10 500 420)" opacity=".9"><use href="#ring"/></g></g></g></svg>';
    }

    function tokenURI(uint256 id) public view override returns (string memory) {
        _requireOwned(id);
        string memory json = string.concat(
            '{"name":"LONGYU Genesis #',
            Strings.toString(id),
            '","description":"',
            DESCRIPTION,
            '","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(image())),
            '","attributes":[{"trait_type":"Minted at block","display_type":"number","value":',
            Strings.toString(mintedAtBlock[id]),
            "}]}"
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }

    /// @notice Collection-level metadata, for wallets and marketplaces that read it.
    function contractURI() external pure returns (string memory) {
        string memory json = string.concat(
            '{"name":"LONGYU Genesis","description":"',
            DESCRIPTION,
            '","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(image())),
            '"}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }
}
