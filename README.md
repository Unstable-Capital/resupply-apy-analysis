# Resupply Looping Real Return Analysis

A TypeScript framework for calculating the real return from looping strategies in the Resupply protocol. This tool accounts for supply rates, borrow rates, reward emissions, and redemption losses to provide accurate APY estimates.

## Table of Contents

- [Overview](#overview)
- [Methodology](#methodology)
  - [Real APY Formula](#real-apy-formula)
  - [Component Breakdown](#component-breakdown)
- [Data Sources](#data-sources)
- [Installation](#installation)
- [CLI Usage](#cli-usage)
- [Environment Variables](#environment-variables)

## Overview

Resupply is a lending protocol built on top of Curve Lend. The "looping" strategy involves:

1. Supply crvUSD to a Curve Lend pool
2. Use the supplied asset as collateral in Resupply
3. Borrow reUSD against the collateral
4. Swap reUSD back to crvUSD
5. Repeat (loop) to amplify exposure

This tool calculates the **real APY** of this strategy by analyzing on-chain data and accounting for all sources of yield and loss.

## Methodology

### Real APY Formula

```
Real APY = Leveraged Spread APY + RSUP Emissions APY - Redemption Loss Rate
```

Where:
- **Leveraged Spread APY** = (Supply APY + CRV Rewards APY - Borrow APY) × Leverage
- **RSUP Emissions APY** = RSUP token rewards (not leveraged)
- **Redemption Loss Rate** = Annualized loss from protocol redemptions

CRV rewards are included in the spread because they are earned on the supplied collateral position, which scales with leverage. RSUP emissions are distributed per unit of debt and are not leveraged.

### Component Breakdown

#### 1. Supply APY (Base Rate)

The base lending rate earned from the underlying Curve Lend pool.

| Property | Description |
|----------|-------------|
| Source | DefiLlama `/yields/chart/{pool}` API |
| Variable | `apyBase` |
| Frequency | Daily snapshots |
| Aggregation | Simple arithmetic mean over the period |
| Unit | Percentage (%) |

#### 2. Borrow APY

The interest rate paid to borrow reUSD from Resupply pairs.

| Property | Description |
|----------|-------------|
| Source | On-chain `AddInterest` events |
| Variable | `rate` (rate per second, 1e18 precision) |
| Frequency | Per-block (when interest accrues) |
| Conversion | `APY = (ratePerSec / 1e18) × SECONDS_PER_YEAR × 100` |
| Aggregation | Time-weighted average (each snapshot weighted by its duration in seconds) |

#### 3. CRV Rewards APY

CRV token rewards distributed by Curve to liquidity providers. These are earned on the supplied collateral position and therefore scale with leverage.

| Property | Description |
|----------|-------------|
| Source | DefiLlama `/yields/chart/{pool}` API |
| Variable | `apyReward` |
| Frequency | Daily snapshots |
| Aggregation | Simple arithmetic mean over the period |
| Unit | Percentage (%) |

> **Note:** DefiLlama reports the minimum unboosted CRV gauge APY. Actual APY may be higher for depositors with veCRV boost.

#### 4. Spread APY

The net rate difference including CRV rewards, before leverage.

```
Spread APY = Supply APY + CRV Rewards APY - Borrow APY
```

A positive spread means the total earned from lending (base + CRV) exceeds the borrow cost.

#### 5. Leveraged Spread APY

The spread amplified by leverage. Default max leverage is 10x.

```
Leveraged Spread APY = Spread APY × 10
```

#### 6. RSUP Emissions APY

RSUP token emissions distributed to Resupply borrowers.

| Property | Description |
|----------|-------------|
| Source | EmissionsController contract (RPC) for current state; Snowflake events for historical |
| Variables | `emissionsRate`, `globalSupply`, receiver weights, pair fee shares |
| Rate changes | `emissionsRate` changes every 52 epochs (~1 year) per the emissions schedule |
| RSUP price | Daily history fetched from DefiLlama coins API; falls back to $0.10 default or `--rsup-price` flag |
| Denominator | `totalBorrow` from daily archive RPC snapshots (see `sync-borrows`); falls back to DefiLlama TVL if unavailable |
| Calculation | See [RSUP Emissions Calculation](#rsup-emissions-calculation) |

##### RSUP Emissions Calculation

1. **Annual RSUP minted**: `globalSupply × (emissionsRate / 1e16) / 100`
   - `globalSupply` increases over time as new RSUP is minted each epoch
   - `emissionsRate` follows a declining schedule (Year 1: ~18.3%, Year 2: ~13.1%, ... Tail: ~2.0%)
2. **Receiver distribution**: Emissions split among receivers by BPS weight (total = 10,000)
   - Debt, Insurance, LP Incentives, Retention (weights are governance-controlled)
3. **Debt receiver share**: Percentage of total emissions going to borrowers (varies with governance votes)
4. **Fee-based distribution**: Each pair's share = `pairInterest / totalInterest` over trailing 30-day window
   - Uses `AddInterest` event `interestEarned` values as proxy for protocol fees generated
5. **APY conversion**: `(pairAnnualRSUP × rsupPrice) / pairTotalBorrow × 100`
   - Uses daily `totalBorrow()` snapshots from archive RPC (run `sync-borrows`)
   - Falls back to DefiLlama `tvlUsd` if totalBorrow data is unavailable

#### 7. Redemption Loss Rate

Loss incurred when positions are redeemed by the protocol.

| Property | Description |
|----------|-------------|
| Source | On-chain `Redeemed` events + archive RPC `totalBorrow()` |
| Variables | `protocol_fee`, `totalBorrow.amount` at redemption block |
| Frequency | Per redemption event |
| Calculation | Multiplicative compounding, compound annualized |

When a redemption occurs, all borrowers lose pro-rata via the WriteOffToken mechanism. Because reUSD trades below peg, the debt reduction at face value roughly equals collateral reduction at market value, making the protocol fee the net loss to borrowers.

##### Multiplicative Compounding

For each redemption event *i*:
```
loss_i = protocolFee_i / totalBorrow_i
remaining = ∏(1 - loss_i)
periodLoss = 1 - remaining
annualizedLoss = 1 - (1 - periodLoss)^(365.25 / periodDays)
```

##### totalBorrow Data Source

`totalBorrow.amount` is fetched via archive RPC (`eth_call` at the redemption's block number). Run `sync-borrows` after syncing events to populate this data. Falls back to event-reconstructed estimate if archive data is unavailable.

> **Note:** The `summary` command currently **omits redemption losses** (hardcoded to 0). Only the `analyze` command includes them in the real APY calculation.

## Data Sources

### 1. Snowflake (Flipside)

Primary source for historical on-chain events.

| Event | Description | Key Fields |
|-------|-------------|------------|
| `AddInterest` | Interest accrual | `interestEarned`, `rate` |
| `Redeemed` | Redemption events | `amount`, `collateralFreed`, `protocolFee`, `debtReduction` |
| `Borrow` | New borrows | `borrowAmount`, `sharesAdded` |
| `Repay` | Loan repayments | `amountToRepay`, `shares` |
| `EmissionsRateUpdated` | Emission rate changes | `oldRate`, `newRate` |
| `EmissionsAllocated` | RSUP distributions | `receiver`, `amount` |
| `ReceiverWeightsSet` | Weight changes | `receivers[]`, `weights[]` |
| `Transfer` (RSUP) | Token mints | `from`, `to`, `value` |

### 2. DefiLlama API

Source for underlying pool rates, TVL, and RSUP token price.

| Endpoint | Data | Frequency |
|----------|------|-----------|
| `/pools` | Pool discovery and current rates | Real-time |
| `/yields/chart/{pool}` | Historical APY and TVL | Daily |
| `coins.llama.fi/chart/ethereum:{token}` | RSUP token price history | Daily |

Yields response fields:
- `apyBase`: Base lending APY (%)
- `apyReward`: CRV reward APY (%)
- `tvlUsd`: Total value locked (USD)
- `apy`: Combined APY (%)

Coins response fields:
- `prices[].timestamp`: Unix timestamp
- `prices[].price`: USD price

### 3. Ethereum RPC (Archive)

Direct contract calls for current and historical state. Requires an archive node for historical `totalBorrow()` queries.

| Contract | Methods | Archive Required |
|----------|---------|-----------------|
| EmissionsController | `emissionsRate()`, `idToReceiver()`, `getEpoch()` | No |
| RSUP Token | `totalSupply()` | No |
| Receivers | `name()` | No |
| Resupply Pairs | `totalBorrow()` | Yes (historical blocks) |

### 4. Etherscan API (Alternative)

Backup source for event logs when Snowflake is unavailable.

## Installation

```bash
# Clone the repository
git clone <repo-url>
cd resupply-analysis

# Install dependencies
npm install

# Copy environment template
cp .env.example .env

# Edit .env with your credentials
```

## CLI Usage

### Sync Commands

#### Sync pair events from Snowflake

```bash
# Incremental sync (from last synced block)
npx ts-node src/index.ts sync

# Full sync (from beginning)
npx ts-node src/index.ts sync --full
```

#### Sync underlying pool rates and RSUP prices from DefiLlama

```bash
npx ts-node src/index.ts sync-rates
```

This also syncs RSUP token price history. To sync prices separately:

```bash
npx ts-node src/index.ts sync-prices
```

#### Sync emissions data via RPC

```bash
# Using direct RPC (recommended)
npx ts-node src/index.ts sync-emissions --source rpc

# Using Etherscan API
npx ts-node src/index.ts sync-emissions --source etherscan
```

#### Sync totalBorrow snapshots via archive RPC

```bash
# Full sync: redemption backfill + daily snapshots for all pairs
npx ts-node src/index.ts sync-borrows

# Daily snapshots only (skip redemption backfill)
npx ts-node src/index.ts sync-borrows --daily-only

# Redemption backfill only (skip daily snapshots)
npx ts-node src/index.ts sync-borrows --redemptions-only

# Lower concurrency for rate-limited RPCs
npx ts-node src/index.ts sync-borrows --concurrency 5
```

Fetches `totalBorrow()` from pair contracts via archive RPC. Does two things:
1. **Redemption backfill**: Fetches `totalBorrow.amount` at each redemption event's block number for accurate redemption loss calculations
2. **Daily snapshots**: Fetches `totalBorrow.amount` once per day for each pair, used as the denominator in emissions APY calculations

Incremental — re-running only fetches missing days. Concurrent — all pairs are processed in parallel (default 20 concurrent RPC calls). Logs progress monthly per pair.

Requires `ETH_RPC_URL` pointing to an archive node (Alchemy, Ankr, dRPC all offer free archive access).

### Analysis Commands

#### View all pairs summary

```bash
# Uses latest RSUP price from DB (falls back to $0.10 if no prices synced)
npx ts-node src/index.ts summary

# Override RSUP price
npx ts-node src/index.ts summary --rsup-price 0.15
```

Output:
```
Pair               | Supply | Borrow | Spread |   CRV |  RSUP |  Lev10x |   Total |      TVL
------------------------------------------------------------------------------------------
sDOLA/crvUSD       |  8.50% |  6.20% |  4.40% |  2.1% |  1.0% |   44.0% |   45.0% |   $1.8M
sfrxUSD/crvUSD     |  5.20% |  4.10% |  2.60% |  1.5% |  1.1% |   26.0% |   27.1% |   $0.4M
...
```

#### Analyze specific pair

```bash
npx ts-node src/index.ts analyze \
  --pair 0x27AB448a75d548ECfF73f8b4F36fCc9496768797 \
  --from 2025-01-01 \
  --to 2025-01-31
```

#### View current emissions state

```bash
# Uses latest RSUP price from DB (falls back to $0.10 if no prices synced)
npx ts-node src/index.ts emissions

# Override RSUP price
npx ts-node src/index.ts emissions --rsup-price 0.10
```

Output:
```
=== RSUP Emissions Summary ===
Current Rate: 18.31% annual
Epoch: 42 (7 days each)
RSUP Supply: 13,500,000 RSUP
Annual Emissions: 2,472,000 RSUP
Weekly Emissions: 47,538 RSUP

=== Receivers ===
  Debt Receiver              18.75% ~    8,913 RSUP/week
  Insurance Receiver         25.00% ~   11,885 RSUP/week
  reUSD Incentives Receiver  50.00% ~   23,769 RSUP/week
  RetentionReceiver           6.25% ~    2,971 RSUP/week
```

### Utility Commands

#### List tracked pairs

```bash
npx ts-node src/index.ts pairs
```

#### View sync status

```bash
npx ts-node src/index.ts status
```

## Environment Variables

Create a `.env` file with the following:

```bash
# Required for Snowflake sync
SNOWFLAKE_ACCOUNT=your_account
SNOWFLAKE_USERNAME=your_username
SNOWFLAKE_PASSWORD=your_password
SNOWFLAKE_DATABASE=flipside_database

# Required for RPC-based emissions
ETH_RPC_URL=https://eth-mainnet.g.alchemy.com/v2/your-api-key

# Optional: Etherscan API (alternative to Snowflake)
ETHERSCAN_API_KEY=your_api_key

# Optional: Database path (default: ./data/resupply.db)
DATABASE_PATH=./data/resupply.db

# Optional: Proxy settings (if behind firewall)
http_proxy=http://proxy:port
https_proxy=http://proxy:port
```

## Tracked Pairs

| Name | Address | Collateral |
|------|---------|------------|
| sfrxUSD/crvUSD | 0xC5184cccf85b81EDdc661330acb3E41bd89F34A1 | sfrxUSD |
| sDOLA/crvUSD | 0x27AB448a75d548ECfF73f8b4F36fCc9496768797 | sDOLA |
| sUSDe/crvUSD | 0x39Ea8e7f44E9303A7441b1E1a4F5731F1028505C | sUSDe |
| USDe/crvUSD | 0x3b037329Ff77B5863e6a3c844AD2a7506ABe5706 | USDe |
| WBTC/crvUSD | 0x2d8ecd48b58e53972dBC54d8d0414002B41Abc9D | WBTC |
| WETH/crvUSD | 0xCF1deb0570c2f7dEe8C07A7e5FA2bd4b2B96520D | WETH |
| wstETH/crvUSD | 0x4A7c64932d1ef0b4a2d430ea10184e3B87095E33 | wstETH |

## Database Schema

The tool uses SQLite to store synced data. Key tables:

| Table | Description |
|-------|-------------|
| `interest_rates` | Per-block interest rate snapshots |
| `redemptions` | Redemption events with fees |
| `underlying_rates` | DefiLlama pool rates (daily) |
| `borrow_events` | Borrow and repay events |
| `emission_rates` | RSUP emission rate history |
| `receiver_weights` | Historical receiver weight changes |
| `rsup_supply` | RSUP mint events and cumulative supply |
| `pair_total_borrow` | Daily totalBorrow snapshots per pair (archive RPC) |
| `sync_state` | Last synced block per contract |

## Known Limitations

| Area | Limitation |
|------|-----------|
| **Averaging inconsistency** | Borrow APY uses time-weighted average; Supply APY and CRV Rewards use simple arithmetic mean |
| **Leverage** | Fixed at 10x for all pairs, not configurable per-pair |
| **RSUP not leveraged** | RSUP emissions APY is added directly, not multiplied by leverage (distributed per unit of debt) |
| **RSUP price** | Fetched daily from DefiLlama; `analyze` uses price at period midpoint, `summary` uses latest; `--rsup-price` overrides |
| **Emissions denominator** | Uses DefiLlama TVL (supply-side) as fallback; `totalBorrow` (debt-side) is more accurate since RSUP is distributed per unit of debt. Run `sync-borrows` to populate daily totalBorrow snapshots |
| **Fee share window** | Always uses trailing 30-day window regardless of the `--from`/`--to` analysis period |
| **Summary vs Analyze** | `summary` omits redemption loss rate (hardcoded to 0); only `analyze` includes it |
| **Redemption totalBorrow fallback** | If `sync-borrows` hasn't been run, falls back to event-reconstructed totalBorrow estimate (less accurate) |
| **RSUP supply in historical calc** | Uses supply at period end, not time-weighted average across the period |
| **Receiver weights in historical calc** | Sampled at period midpoint, not time-weighted |

## License

MIT
