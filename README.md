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
Real APY = Supply APY × Leverage + (CRV + RSUP - Borrow APY - Redemption Loss) × (Leverage - 1)
```

The intuition: you deposit 1 unit, then loop to reach `Leverage` units of collateral and `Leverage - 1` units of debt.

- **Supply APY × Leverage** — earned on all deposited collateral (scales with full leverage)
- **(CRV + RSUP - Borrow - Redemption) × (Leverage - 1)** — net gain/loss on the borrowed portion only

At 1x (no looping), Real APY = Supply APY. Each additional loop adds the net of rewards minus costs on the borrowed unit.

### Component Breakdown

#### 1. Supply APY (Base Rate)

The base lending rate earned from the underlying Curve Lend pool. Scales with leverage.

| Property | Description |
|----------|-------------|
| Source | DefiLlama `/yields/chart/{pool}` API |
| Variable | `apyBase` |
| Frequency | Daily snapshots |
| Aggregation | Simple arithmetic mean over the period |
| Unit | Percentage (%) |

#### 2. Borrow APY

The interest rate paid to borrow reUSD from Resupply pairs. Applies to `Leverage - 1` units of debt.

| Property | Description |
|----------|-------------|
| Source | On-chain `AddInterest` events |
| Variable | `rate` (rate per second, 1e18 precision) |
| Frequency | Per-block (when interest accrues) |
| Conversion | `APY = (ratePerSec / 1e18) × SECONDS_PER_YEAR × 100` |
| Aggregation | Time-weighted average (each snapshot weighted by its duration in seconds) |

#### 3. CRV Rewards APY

CRV token rewards distributed by Curve to liquidity providers. Applies to `Leverage - 1` units (rewards on the additional collateral from looping).

| Property | Description |
|----------|-------------|
| Source | DefiLlama `/yields/chart/{pool}` API |
| Variable | `apyReward` |
| Frequency | Daily snapshots |
| Aggregation | Simple arithmetic mean over the period |
| Unit | Percentage (%) |

> **Note:** DefiLlama reports the minimum unboosted CRV gauge APY. Actual APY may be higher for depositors with veCRV boost.

#### 4. RSUP Emissions APY

RSUP token emissions distributed to Resupply borrowers. Applies to `Leverage - 1` units of debt.

| Property | Description |
|----------|-------------|
| Source | EmissionsController contract (RPC) for current state; Snowflake events for historical |
| Variables | `emissionsRate`, `globalSupply`, receiver weights, pair fee shares |
| Rate changes | `emissionsRate` changes every 52 epochs (~1 year) per the emissions schedule |
| RSUP price | Daily history fetched from DefiLlama coins API; always uses historical DB data (period average for `analyze-historical`, latest for `analyze-current`); falls back to $0.10 default |
| Denominator | `totalBorrow` from daily archive RPC snapshots (see `sync-borrows`); falls back to DefiLlama TVL if unavailable |
| Calculation | See [RSUP Emissions Calculation](#rsup-emissions-calculation) |

##### RSUP Emissions Calculation

1. **Per-epoch RSUP minted** (on-chain formula from `EmissionsController._calcEmissionsForEpoch`):
   ```
   mintedPerEpoch = globalSupply × emissionsRate × epochLength / 365 days / 1e18
   ```
   - `globalSupply` = total RSUP ever minted (from `GovToken.globalSupply()`), increases each epoch
   - `emissionsRate` = annual inflation rate with 1e18 precision (1e18 = 100%)
   - `epochLength` = 604,800 seconds (1 week)
   - Annualized: `globalSupply × emissionsRate / 1e18`
   - Schedule (changes every 52 epochs): Year 1: 18.31%, Year 2: 13.06%, Year 3: 9.34%, Year 4: 6.48%, Year 5: 4.10%, Tail: 1.99%
2. **Receiver distribution**: Emissions split among receivers by BPS weight (total = 10,000)
   - Debt (25%), Insurance (25%), LP Incentives (50%), Retention (6.25%) — weights are governance-controlled
3. **Debt receiver share**: Percentage of total emissions going to borrowers (varies with governance votes)
4. **Fee-based distribution**: Each pair's share = `pairInterest / totalInterest`
   - `analyze-historical` uses the analysis period; `analyze-current` and `emissions` use trailing 30-day window
   - Uses `AddInterest` event `interestEarned` values as proxy for protocol fees generated
5. **APY conversion**: `(pairAnnualRSUP × rsupPrice) / pairTotalBorrow × 100`
   - Uses daily `totalBorrow()` snapshots from archive RPC (run `sync-borrows`)
   - Falls back to DefiLlama `tvlUsd` if totalBorrow data is unavailable

##### On-Chain RSUP Weight Mechanics vs Our Approximation

On-chain, RSUP emissions to pairs are **not** distributed by fee share directly. Instead, a two-step process occurs weekly:

1. A **Keeper bot** calls `work()` each epoch (weekly), which calls `pair.withdrawFees()` on every registered pair
2. `withdrawFees()` triggers `RewardHandler.setPairWeight(pair, feeAmount)`, which computes:
   ```
   rate = feeAmount / timeSinceLastCollection
   ```
   This rate becomes the pair's weight in the `SimpleRewardStreamer`, clamped to a minimum floor (`baseMinimumWeight`).

The on-chain pair share is therefore `weight_i / sum(all weights)`. Our tool approximates this as `pairInterest / totalInterest` over the analysis period.

**Why this is a good approximation:** The Keeper calls `withdrawFees()` on all pairs in the same transaction, so `timeSinceLastCollection` is identical for every pair. The rate formula simplifies to `feeAmount / T`, and the share becomes `feeAmount_i / sum(feeAmount_i)` — which is exactly what our fee-share calculation computes.

**Known edge cases where they diverge:**

| Case | Impact |
|------|--------|
| **Minimum weight floor** | On-chain clamps each pair's rate to `baseMinimumWeight` (~400 reUSD/week). Low-fee pairs get boosted above pure fee-share. Our tool does not model this. |
| **Paused pairs** | If `borrowLimit == 0`, on-chain weight is forced to 0 regardless of fees. Our tool uses DB interest data which may still include pre-pause interest. |
| **Missed Keeper calls** | If the Keeper skips a pair or a pair was recently unpaused, time intervals differ across pairs, breaking the equivalence. |

**Checking on-chain status:** Use `check-pause` and `check-rewards` CLI commands (see below) to verify current pair status against the SimpleRewardStreamer contract. As of Feb 2026, sfrxUSD/crvUSD and USDe/crvUSD show zero weight on-chain despite sfrxUSD being active (borrowLimit > 0) — likely due to a pause/unpause cycle that reset its weight before the next Keeper call.

#### 5. Redemption Loss Rate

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

`totalBorrow.amount` is fetched via archive RPC (`eth_call` at the redemption's block number). Run `sync-borrows` after syncing events to populate this data. Falls back to nearest daily totalBorrow snapshot (up to 24h stale) if archive data is unavailable.

> **Note:** The `analyze-current` command **omits redemption losses** (hardcoded to 0). Only `analyze-historical` includes them in the real APY calculation.

## Data Sources

### 1. On-chain Events (RPC or Snowflake)

Primary source for historical on-chain events. **RPC mode** (`sync --rpc`) is recommended — uses `eth_getLogs` in 10k-block chunks. **Snowflake mode** (legacy) uses Flipside's data share, deprecated since Feb 2026. See `docs/data-providers.md` for provider comparison.

| Event | Description | Key Fields |
|-------|-------------|------------|
| `AddInterest` | Interest accrual | `interestEarned`, `rate` |
| `Redeemed` | Redemption events | `amount`, `collateralFreed`, `protocolFee`, `debtReduction` |
| `Borrow` | New borrows | `borrowAmount`, `sharesAdded` |
| `Repay` | Loan repayments | `amountToRepay`, `shares` |
| `EmissionsRateUpdated` | Emission rate changes | `epoch`, `rate` |
| `EmissionsAllocated` | RSUP distributions | `receiver`, `epoch`, `unallocated`, `amount` |
| `ReceiverWeightsSet` | Weight changes | `receiverIds[]`, `weights[]` |
| `ReceiverAdded` | New receiver registered | `id`, `receiver` |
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
| RSUP Token (GovToken) | `totalSupply()`, `globalSupply()` | No |
| Receivers | `name()` | No |
| Resupply Pairs | `totalBorrow()` | Yes (historical blocks) |

### 4. Archived Fetchers

RPC and Etherscan-based emissions fetchers are available in `src/fetchers/archive/` as fallbacks if Snowflake is unavailable. They are significantly slower (per-block scanning vs single SQL query).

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

### Quick Update (bring all data up to date)

```bash
# 1. Sync on-chain events via RPC
npx ts-node src/index.ts sync --rpc

# 2. Sync DefiLlama pool rates + RSUP prices
npx ts-node src/index.ts sync-rates

# 3. Backfill totalBorrow for new redemptions
npx ts-node src/index.ts sync-borrows --redemptions-only

# 4. Update emissions metadata from contract
npx ts-node src/index.ts emissions
```

Or as a single command:

```bash
npx ts-node src/index.ts sync --rpc && npx ts-node src/index.ts sync-rates && npx ts-node src/index.ts sync-borrows --redemptions-only && npx ts-node src/index.ts emissions
```

For a more thorough update (includes daily totalBorrow snapshots for all pairs):

```bash
npx ts-node src/index.ts sync --rpc && npx ts-node src/index.ts sync-rates && npx ts-node src/index.ts sync-borrows && npx ts-node src/index.ts emissions
```

### Sync Commands

#### Sync on-chain events

Fetches pair events (AddInterest, Redeemed, Borrow, Repay), emissions events (EmissionsRateUpdated, EmissionsAllocated, ReceiverWeightsSet, ReceiverAdded), and RSUP mint events.

Two backends available: **RPC** (recommended) uses `eth_getLogs` in 10k-block chunks; **Snowflake** (legacy) uses Flipside's data share (deprecated Feb 2026).

```bash
# Incremental sync via RPC (recommended)
npx ts-node src/index.ts sync --rpc

# Full sync via RPC (from deployment block)
npx ts-node src/index.ts sync --rpc --full

# Legacy: Snowflake sync (requires SNOWFLAKE_* env vars)
npx ts-node src/index.ts sync
```

Requires `ETH_RPC_URL` for `--rpc` mode. See `docs/data-providers.md` for provider options.

#### Sync underlying pool rates and RSUP prices from DefiLlama

```bash
npx ts-node src/index.ts sync-rates
```

This also syncs RSUP token price history. To sync prices separately:

```bash
npx ts-node src/index.ts sync-prices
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

#### Sync resumption and concurrency

All sync commands are safe to interrupt and re-run:

| Command | Resume strategy | Concurrency | Notes |
|---------|----------------|-------------|-------|
| `sync --rpc` | Block-based (`lastBlock` from sync_state) | 10k-block chunks, 10 concurrent getBlock | Auto-rebuilds interest daily totals cache |
| `sync` (Snowflake) | Block-based (`BLOCK_NUMBER > lastBlock`) | N/A (single Snowflake query) | Legacy; paginated at 100k events per run |
| `sync-rates` | Full re-fetch (idempotent) | Sequential (200ms rate limit) | DefiLlama chart API returns full history |
| `sync-prices` | From latest stored timestamp | N/A (single API call) | |
| `sync-borrows` | Gap-aware (scans all missing dates) | Configurable (`--concurrency`, default 20) | Safe to interrupt mid-run; re-run fills gaps |

`sync-borrows` is the only command that uses concurrent RPC calls. The others are constrained by external API rate limits or use single batch queries where concurrency doesn't apply.

### Analysis Commands

#### Current snapshot (`analyze-current`)

Shows all pairs using latest point-in-time snapshots. All components use the most recent available data point: Supply APY and CRV rewards from the latest DefiLlama snapshot; borrow APY from the latest on-chain `rate_per_sec`; RSUP emissions from live RPC contract state with latest totalBorrow as denominator; RSUP price from the latest DB entry (or $0.10 default). Fee share uses a trailing 30-day window (inherently a ratio of accumulated interest). Redemption losses are omitted.

```bash
npx ts-node src/index.ts analyze-current
```

Output:
```
Resupply Pairs Summary (Current Rates, 10x Leverage)
RSUP Price: $0.1957 (from DB)
Pair               | Supply | Borrow |   CRV |  RSUP |  LevPrt |    Real |      TVL
------------------------------------------------------------------------------------
sDOLA/crvUSD       |  8.50% |  6.20% |  2.1% |  1.0% |   -3.1% |   57.1% |   $1.8M
...

Formula: Real = Supply * 10 + LevPrt * 9
LevPrt = CRV + RSUP - Borrow - Redemption (net gain on borrowed portion)
```

#### Historical analysis (`analyze-historical`)

Calculates real return for a specific pair over an arbitrary historical period. Uses **only time-series DB data** (no live RPC calls). All components are period averages: supply APY, CRV rewards, borrow APY, RSUP emissions (time-weighted emission rate, period fee shares, average RSUP price), and redemption losses (multiplicative compounding).

```bash
npx ts-node src/index.ts analyze-historical \
  --pair 0x27AB448a75d548ECfF73f8b4F36fCc9496768797 \
  --from 2025-01-01 \
  --to 2025-01-31
```

#### Time series analysis (`analyze-timeseries`)

Calculates historical returns over fixed-width windows in a single process. Much faster than running multiple `analyze-historical` invocations because it amortizes ts-node startup and database initialization across all windows.

```bash
# Weekly windows over 1 year
npx ts-node src/index.ts analyze-timeseries \
  --pair 0x27AB448a75d548ECfF73f8b4F36fCc9496768797 \
  --from 2025-02-13 \
  --to 2026-02-13 \
  --window 7

# Monthly windows (default)
npx ts-node src/index.ts analyze-timeseries \
  --pair 0xC5184cccf85b81EDdc661330acb3E41bd89F34A1 \
  --from 2025-06-01 \
  --to 2025-12-01 \
  --window 30
```

| Option | Required | Default | Description |
|--------|----------|---------|-------------|
| `--pair <address>` | Yes | — | Pair contract address |
| `--from <date>` | Yes | — | Start date (YYYY-MM-DD) |
| `--to <date>` | Yes | — | End date (YYYY-MM-DD) |
| `--window <days>` | No | 30 | Window size in days (minimum 7) |
| `--output <path>` | No | Auto | CSV output path (default: `results/timeseries-{pair}-{window}d-{from}-to-{to}.csv`) |
| `--no-csv` | No | — | Skip CSV file output, print table only |

Output: compact table printed to stdout, plus a CSV file written to `results/` by default. The CSV contains full-precision values for all APY components, context columns (totalBorrow, TVL, RSUP price, fee share), and data quality metrics.

Performance: ~1-3ms per window (after initial startup), so 52 weekly windows complete in well under a second of compute time.

#### Visualize time series (`visualize`)

Generates an interactive HTML report from CSV time series data. Each pair gets a Chart.js line chart with all APY components and a data table underneath with two-decimal precision.

```bash
# Single pair
npx ts-node src/index.ts visualize \
  --csv results/timeseries-sfrxusd-crvusd-7d-2025-02-13-to-2026-02-13.csv \
  --open

# Multiple pairs
npx ts-node src/index.ts visualize \
  --csv results/timeseries-*.csv \
  --output results/report.html \
  --open
```

| Option | Required | Default | Description |
|--------|----------|---------|-------------|
| `--csv <paths...>` | Yes | — | One or more CSV file paths |
| `--output <path>` | No | Auto | Output HTML path (default: `results/visualization-{date}.html`) |
| `--leverage <number>` | No | — | Override leverage (recomputes Real APY from components) |
| `--open` | No | — | Open the HTML file in the default browser |

Output: self-contained HTML file with Chart.js loaded from CDN. Charts show Supply (blue), CRV (green), RSUP (purple), Borrow (red), Redemption (orange), LevPrt (gray dashed), and Real APY (blue bold) over time.

#### View current emissions state

**Important:** Run this command at least once before using `analyze-historical` or `analyze-timeseries`. It seeds the emission rate and receiver metadata (debt, insurance, etc.) into the database, which the historical analysis commands depend on. Without this, RSUP emissions APY will be 0% in historical analysis.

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

#### Rebuild analysis cache

Rebuilds the pre-aggregated daily interest totals table used by `analyze-historical`. This is done automatically after `sync`, but can be run manually for existing databases or after a schema upgrade.

```bash
npx ts-node src/index.ts rebuild-cache
```

#### List tracked pairs

```bash
npx ts-node src/index.ts pairs
```

#### Check pair pause status (`check-pause`)

Queries `borrowLimit()` on each pair contract. A pair with `borrowLimit == 0` is paused (no new borrows, no RSUP weight).

```bash
npx ts-node src/index.ts check-pause
```

#### Check RSUP reward accrual (`check-rewards`)

Queries the `SimpleRewardStreamer` contract to show each pair's current weight, share of emissions, and unclaimed RSUP.

```bash
npx ts-node src/index.ts check-rewards
```

#### View sync status

```bash
npx ts-node src/index.ts status
```

## Environment Variables

Create a `.env` file with the following:

```bash
# Required for RPC sync (sync --rpc), emissions, sync-borrows
ETH_RPC_URL=https://eth-mainnet.g.alchemy.com/v2/your-api-key

# Required for legacy Snowflake sync (sync without --rpc)
SNOWFLAKE_ACCOUNT=your_account
SNOWFLAKE_USERNAME=your_username
SNOWFLAKE_PASSWORD=your_password
SNOWFLAKE_DATABASE=flipside_database
SNOWFLAKE_WAREHOUSE=COMPUTE_WH
SNOWFLAKE_SCHEMA=CORE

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
| sreUSD/crvUSD | 0xC32B0Cf36e06c790A568667A17DE80cba95A5Aad | sreUSD |

## Database Schema

The tool uses SQLite to store synced data. Key tables:

| Table | Description |
|-------|-------------|
| `interest_rates` | Per-block interest rate snapshots |
| `redemptions` | Redemption events with fees and `total_borrow_at_event` (archive RPC backfill) |
| `underlying_rates` | DefiLlama pool rates (daily) |
| `borrow_events` | Borrow and repay events |
| `emission_rates` | RSUP emission rate history (from `EmissionsRateUpdated` events) |
| `receiver_weights` | Historical receiver weight changes |
| `receiver_metadata` | Receiver addresses mapped to types (debt, insurance, incentives, retention) |
| `emissions_allocated` | RSUP distribution events per receiver |
| `rsup_supply` | RSUP mint events and cumulative `globalSupply` |
| `rsup_prices` | RSUP token price history (DefiLlama) |
| `pair_total_borrow` | Daily totalBorrow snapshots per pair (archive RPC) |
| `pool_mapping` | DefiLlama pool IDs mapped to Resupply pair addresses |
| `interest_daily_totals` | Pre-aggregated daily interest totals per pair (materialized cache for fast fee-share queries) |
| `sync_state` | Last synced block per pair/contract |

## Known Limitations

| Area | Limitation |
|------|-----------|
| **Averaging inconsistency** | `analyze-historical`: Borrow APY uses time-weighted average; Supply APY and CRV Rewards use simple arithmetic mean. `analyze-current`: all components use latest snapshot (consistent) |
| **Leverage** | Fixed at 10x for all pairs, not configurable per-pair |
| **RSUP price** | Fetched daily from DefiLlama; `analyze-historical` uses average price over the period, `analyze-current` uses latest from DB; falls back to $0.10 default if no price data |
| **Emissions denominator fallback** | `analyze-historical`: period avg totalBorrow → period avg TVL from `underlying_rates` → 0 with warning. `analyze-current` and `emissions`: latest totalBorrow snapshot → current DefiLlama TVL |
| **Fee share window** | `analyze-historical` uses fee shares from the analysis period. `analyze-current` and `emissions` use trailing 30-day window from now |
| **analyze-current vs analyze-historical** | `analyze-current` uses latest snapshots for all components, omits redemption losses (hardcoded to 0), and requires RPC for emissions. `analyze-historical` uses period averages from DB only (no RPC) |
| **Redemption totalBorrow fallback** | If `sync-borrows --redemptions-only` hasn't been run, falls back to nearest daily totalBorrow snapshot (up to 24h stale) |
| **RSUP supply in historical calc** | Uses `globalSupply` at period end, not time-weighted average across the period |
| **RSUP supply dual entries** | The `rsup_supply` table has 2 entries per timestamp (actual mint + OFT cross-chain sync). Queries select the lower track which matches on-chain `globalSupply` |
| **Receiver weights in historical calc** | Sampled at period midpoint, not time-weighted |
| **Emissions rate query** | `getEmissionRates(start, end)` includes the most recent rate *before* the period start to capture rates set at deployment. If `emission_rates` is empty, falls back to live RPC call (returns 0 if RPC unavailable) |
| **Emissions seeding** | `emissions` command must be run once (requires `ETH_RPC_URL`) to seed the initial emission rate and receiver metadata into the DB. Without this, historical analysis reports 0% RSUP emissions APY. Re-run after governance changes to receiver weights/types |

## License

MIT
