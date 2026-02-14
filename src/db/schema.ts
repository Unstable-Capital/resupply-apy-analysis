export const SCHEMA_SQL = `
-- Interest rate snapshots per block
CREATE TABLE IF NOT EXISTS interest_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pair_address TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  rate_per_sec TEXT NOT NULL,
  interest_earned TEXT NOT NULL,
  UNIQUE(pair_address, block_number)
);

-- Index for efficient queries by pair and time
CREATE INDEX IF NOT EXISTS idx_interest_rates_pair_time
ON interest_rates(pair_address, timestamp);

-- Redemption events
CREATE TABLE IF NOT EXISTS redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pair_address TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  caller TEXT NOT NULL,
  amount TEXT NOT NULL,
  collateral_freed TEXT NOT NULL,
  protocol_fee TEXT NOT NULL,
  debt_reduction TEXT NOT NULL
);

-- Index for efficient queries by pair and time
CREATE INDEX IF NOT EXISTS idx_redemptions_pair_time
ON redemptions(pair_address, timestamp);

-- Underlying pool rates from DefiLlama
CREATE TABLE IF NOT EXISTS underlying_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  apy_base REAL NOT NULL,
  apy_reward REAL,
  tvl_usd REAL,
  UNIQUE(pool_id, timestamp)
);

-- Index for efficient queries by pool and time
CREATE INDEX IF NOT EXISTS idx_underlying_rates_pool_time
ON underlying_rates(pool_id, timestamp);

-- Sync state tracking
CREATE TABLE IF NOT EXISTS sync_state (
  pair_address TEXT PRIMARY KEY,
  last_block INTEGER NOT NULL,
  last_timestamp INTEGER
);

-- Pool mapping (DefiLlama pool ID to Resupply pair)
CREATE TABLE IF NOT EXISTS pool_mapping (
  pair_address TEXT PRIMARY KEY,
  defillama_pool_id TEXT NOT NULL,
  pool_symbol TEXT,
  pool_project TEXT
);

-- RSUP emission rate history (from EmissionsRateUpdated events)
CREATE TABLE IF NOT EXISTS emission_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  old_rate TEXT NOT NULL,
  new_rate TEXT NOT NULL,
  UNIQUE(block_number, tx_hash)
);

CREATE INDEX IF NOT EXISTS idx_emission_rates_time
ON emission_rates(timestamp);

-- Receiver weight history (from ReceiverWeightsSet events)
CREATE TABLE IF NOT EXISTS receiver_weights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  receiver_address TEXT NOT NULL,
  receiver_name TEXT,
  weight INTEGER NOT NULL,  -- in BPS (10000 = 100%)
  UNIQUE(block_number, receiver_address)
);

CREATE INDEX IF NOT EXISTS idx_receiver_weights_time
ON receiver_weights(receiver_address, timestamp);

-- Receiver metadata (maps receiver addresses to their purpose)
CREATE TABLE IF NOT EXISTS receiver_metadata (
  receiver_address TEXT PRIMARY KEY,
  receiver_name TEXT NOT NULL,
  receiver_type TEXT NOT NULL,  -- 'debt', 'insurance', 'incentives', 'retention', 'other'
  description TEXT
);

-- Emissions allocated to receivers (from EmissionsAllocated events)
CREATE TABLE IF NOT EXISTS emissions_allocated (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  receiver_address TEXT NOT NULL,
  amount TEXT NOT NULL,
  UNIQUE(block_number, tx_hash, receiver_address)
);

CREATE INDEX IF NOT EXISTS idx_emissions_allocated_time
ON emissions_allocated(receiver_address, timestamp);

-- RSUP token supply history (from Transfer events where from=0x0)
CREATE TABLE IF NOT EXISTS rsup_supply (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  mint_amount TEXT NOT NULL,
  cumulative_supply TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rsup_supply_time
ON rsup_supply(timestamp);

-- RSUP price history
CREATE TABLE IF NOT EXISTS rsup_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp INTEGER NOT NULL,
  price_usd REAL NOT NULL,
  source TEXT NOT NULL,  -- 'coingecko', 'defillama', 'dex'
  UNIQUE(timestamp, source)
);

CREATE INDEX IF NOT EXISTS idx_rsup_prices_time
ON rsup_prices(timestamp);

-- Borrow/Repay events for tracking total borrow per pair
CREATE TABLE IF NOT EXISTS borrow_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pair_address TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,  -- 'borrow' or 'repay'
  amount TEXT NOT NULL,      -- borrow amount or repay amount
  UNIQUE(pair_address, block_number, tx_hash, event_type)
);

CREATE INDEX IF NOT EXISTS idx_borrow_events_pair_time
ON borrow_events(pair_address, timestamp);

-- Daily totalBorrow snapshots fetched via archive RPC
CREATE TABLE IF NOT EXISTS pair_total_borrow (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pair_address TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  total_borrow TEXT NOT NULL,
  UNIQUE(pair_address, block_number)
);

CREATE INDEX IF NOT EXISTS idx_pair_total_borrow_pair_time
ON pair_total_borrow(pair_address, timestamp);

-- Pre-aggregated daily interest totals per pair (materialized for fast fee-share queries)
CREATE TABLE IF NOT EXISTS interest_daily_totals (
  pair_address TEXT NOT NULL,
  day_timestamp INTEGER NOT NULL,
  total_interest TEXT NOT NULL,
  event_count INTEGER NOT NULL,
  UNIQUE(pair_address, day_timestamp)
);

CREATE INDEX IF NOT EXISTS idx_interest_daily_totals_day
ON interest_daily_totals(day_timestamp);
`;

// Migration: add total_borrow_at_event column to redemptions table.
// This stores the on-chain totalBorrow.amount fetched via archive RPC at the redemption block.
export const MIGRATION_ADD_TOTAL_BORROW = `
ALTER TABLE redemptions ADD COLUMN total_borrow_at_event TEXT;
`;

// Migration: add receiver_name column to receiver_weights table.
export const MIGRATION_ADD_RECEIVER_NAME = `
ALTER TABLE receiver_weights ADD COLUMN receiver_name TEXT;
`;
