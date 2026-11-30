// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice A plain 18-decimal stablecoin for tests and local chains, standing in for BSC-USD. Anyone can
///         mint it.
contract MockStablecoin is ERC20 {
    constructor() ERC20("Test USD", "USDT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
