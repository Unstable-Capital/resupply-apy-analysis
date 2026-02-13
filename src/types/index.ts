// Contract and pair types
export interface PairConfig {
  address: string;
  name: string;
  underlyingPoolId?: string; // DefiLlama pool UUID
  collateralSymbol: string;
}

// Event types from Resupply pairs
export interface AddInterestEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  pairAddress: string;
  interestEarned: bigint;
  rate: bigint;
}

export interface UpdateRateEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  pairAddress: string;
  oldRatePerSec: bigint;
  oldShares: bigint;
  newRatePerSec: bigint;
  newShares: bigint;
}

export interface RedeemedEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  pairAddress: string;
  caller: string;
  amount: bigint;
  collateralFreed: bigint;
  protocolFee: bigint;
  debtReduction: bigint;
}

// Database row types
export interface InterestRateRow {
  id: number;
  pair_address: string;
  block_number: number;
  timestamp: number;
  rate_per_sec: string;
  interest_earned: string;
}

export interface RedemptionRow {
  id: number;
  pair_address: string;
  block_number: number;
  timestamp: number;
  tx_hash: string;
  caller: string;
  amount: string;
  collateral_freed: string;
  protocol_fee: string;
  debt_reduction: string;
  total_borrow_at_event: string | null;  // Archive RPC-fetched totalBorrow.amount
}

export interface UnderlyingRateRow {
  id: number;
  pool_id: string;
  timestamp: number;
  apy_base: number;
  apy_reward: number | null;
  tvl_usd: number | null;
}

export interface SyncStateRow {
  pair_address: string;
  last_block: number;
}

// DefiLlama API response types
export interface DefiLlamaPool {
  pool: string;
  chain: string;
  project: string;
  symbol: string;
  tvlUsd: number;
  apyBase: number;
  apyReward: number | null;
  apy: number;
  rewardTokens: string[] | null;
  underlyingTokens: string[] | null;
}

export interface DefiLlamaPoolChart {
  timestamp: string;
  tvlUsd: number;
  apy: number;
  apyBase: number;
  apyReward: number | null;
}

// Analysis result types
export interface RealReturnResult {
  pair: string;
  pairName: string;
  period: {
    start: Date;
    end: Date;
  };
  // Supply side (earned on collateral, scales with leverage)
  supplyAPY: number;          // Base lending APY from underlying pool
  crvRewardAPY: number;       // CRV gauge rewards from Curve Lend pool
  // Borrow side (paid on debt, scales with leverage)
  borrowAPY: number;          // Borrow rate from Resupply pair
  // Spread = supplyAPY + crvRewardAPY - borrowAPY
  spreadAPY: number;          // Net rate before leverage (includes CRV rewards)

  // Additional rewards (not leveraged)
  rsupEmissionsAPY: number;   // RSUP emissions from Resupply

  // Losses
  redemptionLossRate: number; // Annualized loss from redemptions

  // Leverage calculations
  maxLeverage: number;        // From pair config
  leveragedSpreadAPY: number; // spreadAPY * leverage

  // Totals
  totalRewardsAPY: number;    // rsupEmissionsAPY (non-leveraged rewards)
  realAPY: number;            // leveragedSpreadAPY + totalRewardsAPY - redemptionLossRate

  dataPoints: {
    interestRateSnapshots: number;
    redemptionEvents: number;
    underlyingRateSnapshots: number;
  };
}

export interface PairSummary {
  address: string;
  name: string;
  // Supply side (scales with leverage)
  latestSupplyAPY: number;
  crvRewardAPY: number;
  // Borrow side (scales with leverage)
  latestBorrowAPY: number;
  // Spread = supply + CRV - borrow (before leverage)
  spreadAPY: number;
  // Additional rewards (not leveraged)
  rsupEmissionsAPY: number;
  totalRewardsAPY: number;    // rsupEmissionsAPY
  // Losses
  redemptionLossRate: number;
  // Totals (at max leverage)
  leveragedSpreadAPY: number;
  realAPY: number;            // leveragedSpreadAPY + totalRewardsAPY - redemptionLossRate
  // Metadata
  tvlUsd: number;
  totalRedemptions: number;
  lastSyncBlock: number | null;
}

// Snowflake query result types
export interface SnowflakeEventRow {
  block_number: number;
  block_timestamp: string;
  tx_hash: string;
  contract_address: string;
  topics: string[];
  data: string;
}

// Alias for backwards compatibility
export type FlipsideEventRow = SnowflakeEventRow;

// =============================================================================
// EMISSIONS EVENT TYPES
// =============================================================================

export interface EmissionsRateUpdatedEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  oldRate: bigint;
  newRate: bigint;
}

export interface ReceiverWeightsSetEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  receivers: string[];
  weights: bigint[];
}

export interface ReceiverAddedEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  receiver: string;
  weight: bigint;
}

export interface ReceiverWeightsSetEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  receivers: string[];
  weights: bigint[];
}

export interface EmissionsAllocatedEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  receiver: string;
  amount: bigint;
}

// RSUP Transfer event (for tracking mints)
export interface RSUPTransferEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  from: string;
  to: string;
  value: bigint;
}

// Borrow event
export interface BorrowEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  pairAddress: string;
  borrower: string;
  receiver: string;
  borrowAmount: bigint;
  sharesAdded: bigint;
}

// Repay event
export interface RepayEvent {
  blockNumber: number;
  timestamp: number;
  txHash: string;
  pairAddress: string;
  payer: string;
  borrower: string;
  amountToRepay: bigint;
  shares: bigint;
}

// =============================================================================
// EMISSIONS DATABASE ROW TYPES
// =============================================================================

export interface EmissionRateRow {
  id: number;
  block_number: number;
  timestamp: number;
  tx_hash: string;
  old_rate: string;
  new_rate: string;
}

export interface ReceiverWeightRow {
  id: number;
  block_number: number;
  timestamp: number;
  tx_hash: string;
  receiver_address: string;
  weight: number;
}

export interface EmissionsAllocatedRow {
  id: number;
  block_number: number;
  timestamp: number;
  tx_hash: string;
  receiver_address: string;
  amount: string;
}

export interface RSUPSupplyRow {
  id: number;
  block_number: number;
  timestamp: number;
  mint_amount: string;
  cumulative_supply: string;
}

export interface RSUPPriceRow {
  id: number;
  timestamp: number;
  price_usd: number;
  source: string;
}

export interface PairTVLRow {
  id: number;
  pair_address: string;
  timestamp: number;
  tvl_usd: number;
  source: string;
}

export interface BorrowEventRow {
  id: number;
  pair_address: string;
  block_number: number;
  timestamp: number;
  tx_hash: string;
  event_type: 'borrow' | 'repay';
  amount: string;
}

// =============================================================================
// ENHANCED ANALYSIS TYPES
// =============================================================================

export interface RealReturnResultWithRewards extends RealReturnResult {
  rewardsAPY: number;         // RSUP rewards APY
  totalAPY: number;           // realAPY + rewardsAPY
}

export interface PairSummaryWithRewards extends PairSummary {
  rewardsAPY: number;
  totalAPY: number;
}
