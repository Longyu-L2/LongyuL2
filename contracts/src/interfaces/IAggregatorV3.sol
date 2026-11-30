// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The parts of a Chainlink price feed (AggregatorV3) the node sale reads.
interface IAggregatorV3 {
    function decimals() external view returns (uint8);

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}
