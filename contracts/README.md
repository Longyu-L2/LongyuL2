# Contracts

Solidity 0.8.28, Foundry, OpenZeppelin 5.6.1. The DEX is a separate project in [dex/](dex/).

| Contract | What it does |
|---|---|
| `EmissionSchedule` | The mining budget per day and in total. Immutable parameters, integer maths the reward engine reproduces exactly. |
| `MiningVault` | Holds the mining pool. Releases to the distributor only what is entitled and unclaimed, never more than the schedule's cumulative budget. No withdraw function. |
| `MiningDistributor` | One Merkle root per UTC day of every account's cumulative reward. A root waits out a challenge delay before it pays, and the guardian can veto it. |
| `Faucet` | Testnet gas against a signed voucher, with a daily cap enforced on chain. |
| `MigrationDistributor` | Pays the mainnet token to testnet miners from one fixed root, with vesting. |
| `PaymentRouter` | Takes BNB or approved tokens on BSC for an order, forwards them to the treasury and emits one event per order. Holds no funds. |
| `LongToken` | Fixed-supply BEP-20 with permit. Minted once in the constructor. |
| `LongyuNode` | LONGYU Nodes on BSC (ERC-721, "NODE"). At most `maxSupply`, minted only by the sale, and locked (no transfer or approval) until the owner unlocks them or `unlockDeadline` passes. The artwork is drawn on chain. |
| `NodeSale` | Sells Nodes season by season for USDT or BNB (priced from Chainlink BNB/USD) against a signed pass, up to `maxPerWallet` per wallet, and gives out the free Nodes (season 0). Every payment is split between the Liquidity Vault and ops in the same transaction; it holds no funds. |
| `LiquidityVault` | Holds the liquidity share of the Node sale in BNB and USDT. Nothing leaves without a release announced on chain a fixed notice (7 days) ahead. |
| `LongyuNodeMirror` | Every Node mirrored on LONGYU, with the same number in the same wallet. Only the mirror key moves it, to follow BSC; holders cannot transfer or approve it. |

The reward rules these implement are in [docs/MINING_SPEC.md](../docs/MINING_SPEC.md).

## Build and test

```sh
cd contracts
forge install --no-git foundry-rs/forge-std@v1.17.0
forge install --no-git OpenZeppelin/openzeppelin-contracts@v5.6.1
forge build
forge test
```

`lib/` is git-ignored; the two commands above fetch the pinned libraries.

The suite has unit, fuzz and invariant tests. `EngineParity.t.sol` claims every leaf of roots built by the TypeScript reward engine (`packages/reward-engine`), so the engine and the contract cannot drift apart. `MiningInvariant.t.sol` checks under random action sequences that payouts never pass the budget and nothing is paid twice. `NodeSale.t.sol` checks the same way that the sale never holds funds, supply and the free Nodes stay within their caps, no wallet passes its limit, no pass works twice, seasons never overlap and every payment splits exactly.

## Roles

| Role | Holder | Can |
|---|---|---|
| Admin | Multisig or timelock | Grant roles, change limits, unpause, point the vault at a new distributor |
| Guardian | Multisig | Pause, veto a waiting root |
| Publisher | Backend key | Post the daily root, inside the budget and growth caps |
| Faucet signer | Backend key | Sign faucet vouchers, inside the on-chain daily cap |
| Node pass signer | Backend key | Sign Node passes, inside the on-chain free cap, discount limit and per-wallet limit |
| Node mirror key | Backend key | Create and move Node mirrors on LONGYU to match BSC |

Claims need no role: anyone may submit one, and it pays only the account named in the leaf.

`DeployMining` gives the deployer admin rights only long enough to wire the contracts, then renounces them. The handover scripts move the remaining admin powers (rollup contracts on BSC, the DEX fee setter, the predeploy proxy admin) from the testnet admin key to multisigs; `test/Handover.t.sol` covers both.

## Scripts

| Script | Purpose |
|---|---|
| `DeployMining.s.sol` | Schedule, vault, distributor and faucet on the L2 |
| `DeployTestToken.s.sol`, `CreateL2Token.s.sol`, `BridgeToL2.s.sol` | The testnet token on BSC and its bridged form on the L2 |
| `AllocateLong.s.sol` | Mint the fixed $LONG supply on BSC and split it across the allocation and vesting wallets |
| `DeployMigration.s.sol` | The migration distributor |
| `DeployPaymentRouter.s.sol` | The payment router on BSC |
| `CreateSafe.s.sol`, `Safes.sol` | Multisig setup |
| `HandoverLongyu.s.sol`, `HandoverBsc.s.sol` | Move ownership from the deployer to the multisigs |
| `ReplaceDistributor.s.sol` | Replace the mining distributor on the testnet, carrying over every account's claimed amount, the vault and the pool |
| `SetWithdrawalWait.s.sol` | Change how long a withdrawal waits on BSC, in one Safe transaction that leaves the output oracle on its own implementation |
| `DeployNodes.s.sol` | The LONGYU Node contract, sale and Liquidity Vault on BSC, owned by the Safe from their first block; the Node mirror on LONGYU; or all of it against a mock USDT and price feed on anvil |
