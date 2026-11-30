// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice A Chainlink-style price feed for tests and local chains. Anyone can set its answer.
contract MockPriceFeed {
    uint8 public immutable decimals;
    string public description;

    uint80 public roundId;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public answeredInRound;
    bool public broken;

    error FeedDown();

    constructor(uint8 decimals_, int256 answer_, string memory description_) {
        decimals = decimals_;
        description = description_;
        setAnswer(answer_);
    }

    /// @notice A new round with `answer_`, updated now.
    function setAnswer(int256 answer_) public {
        roundId += 1;
        answer = answer_;
        updatedAt = block.timestamp;
        answeredInRound = roundId;
    }

    /// @notice Sets every field of the latest round, for the cases a live feed rarely shows.
    function setRound(uint80 roundId_, int256 answer_, uint256 updatedAt_, uint80 answeredInRound_) external {
        roundId = roundId_;
        answer = answer_;
        updatedAt = updatedAt_;
        answeredInRound = answeredInRound_;
    }

    /// @notice Makes the feed stop answering, as a decommissioned aggregator does.
    function setBroken(bool broken_) external {
        broken = broken_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        if (broken) revert FeedDown();
        return (roundId, answer, updatedAt, updatedAt, answeredInRound);
    }
}
