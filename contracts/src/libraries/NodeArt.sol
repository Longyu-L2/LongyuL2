// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title NodeArt
/// @notice Draws a LONGYU Node: the pearl in its ring on the pale LONGYU ground, with the Node's number
///         and its season, and the metadata around it. The Node on BNB Smart Chain and its mirror on LONGYU
///         both use it, so the two always look the same.
library NodeArt {
    /// @notice The season in words: "Season N" (season 0 holds the free Nodes).
    function round(uint8 season) internal pure returns (string memory) {
        return string.concat("Season ", Strings.toString(season));
    }

    /// @notice The artwork of Node `tokenId`, as an SVG.
    function image(uint256 tokenId, uint8 season) internal pure returns (string memory) {
        return string.concat(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600"><defs><radialGradient id="g" cy=".42" r=".75"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#E6F4FE"/></radialGradient><radialGradient id="p" fx=".36" fy=".3" r=".65"><stop offset="0" stop-color="#fff"/><stop offset=".35" stop-color="#E6F4FE"/><stop offset=".75" stop-color="#8CC6FA"/><stop offset="1" stop-color="#0B6FDB"/></radialGradient></defs><rect width="600" height="600" fill="url(#g)"/><g fill="none" stroke="#8CC6FA"><circle cx="300" cy="240" r="164" opacity=".45"/><circle cx="300" cy="240" r="130" stroke-width="1.5" opacity=".8"/><path d="M110 240a190 46 0 0 1 380 0" stroke-width="3" transform="rotate(-12 300 240)"/></g><circle cx="300" cy="240" r="84" fill="url(#p)"/><ellipse cx="272" cy="206" rx="24" ry="14" fill="#fff" opacity=".75" transform="rotate(-32 272 206)"/><path d="M110 240a190 46 0 0 0 380 0" fill="none" stroke="#0B6FDB" stroke-width="3" transform="rotate(-12 300 240)"/><g text-anchor="middle" font-family="Inter,Helvetica,Arial,sans-serif" font-weight="600"><text x="300" y="486" font-size="52" fill="#0A1F3D">Node #',
            Strings.toString(tokenId),
            '</text><text x="300" y="532" font-size="22" fill="#0B6FDB">',
            round(season),
            "</text></g></svg>"
        );
    }

    /// @notice The token URI: base64 JSON with the name "LONGYU Node #N", `description`, the artwork and
    ///         the season as an attribute.
    function tokenURI(uint256 tokenId, uint8 season, string memory description)
        internal
        pure
        returns (string memory)
    {
        string memory json = string.concat(
            '{"name":"LONGYU Node #',
            Strings.toString(tokenId),
            '","description":"',
            description,
            '","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(image(tokenId, season))),
            '","attributes":[{"trait_type":"Round","value":"',
            round(season),
            '"}]}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }
}
