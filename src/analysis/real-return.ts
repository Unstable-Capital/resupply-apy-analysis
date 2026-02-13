import { DatabaseClient } from '../db/client';
import { DefiLlamaFetcher } from '../fetchers/defillama';
import { EmissionsCalculator, createEmissionsCalculatorFromEnv, PairEmissionsAPY } from './emissions-calculator';
import { PAIRS, getPairByAddress, RATE_PRECISION, SECONDS_PER_YEAR, DEFAULT_MAX_LEVERAGE } from '../config/contracts';
import { RealReturnResult, PairSummary } from '../types';

// Default RSUP price if we can't fetch it (in USD)
const DEFAULT_RSUP_PRICE = 0.10;

// Protocol fee change date: July 15, 2025
// Before: 0.5% protocol fee (50% of 1% total fee)
// After: 0.2% protocol fee (20% of 1% total fee)
const PROTOCOL_FEE_CHANGE_TIMESTAMP = Math.floor(new Date('2025-07-15T00:00:00Z').getTime() / 1000);
const OLD_PROTOCOL_FEE_SHARE = 0.5; // 50% of total fee
const NEW_PROTOCOL_FEE_SHARE = 0.2; // 20% of total fee
const TOTAL_REDEMPTION_FEE = 0.01; // 1%

export class RealReturnAnalyzer {
  private db: DatabaseClient;
  private defiLlama: DefiLlamaFetcher;
  private emissionsCalculator: EmissionsCalculator | null;
  private rsupPrice: number = DEFAULT_RSUP_PRICE;
  private rsupPriceManuallySet: boolean = false;

  constructor(db: DatabaseClient) {
    this.db = db;
    this.defiLlama = new DefiLlamaFetcher(db);
    this.emissionsCalculator = createEmissionsCalculatorFromEnv(db);

    // Auto-load latest RSUP price from database
    const latestPrice = this.db.getLatestRSUPPrice();
    if (latestPrice) {
      this.rsupPrice = latestPrice.price_usd;
    }
  }

  /**
   * Manually set RSUP price for emissions APY calculation.
   * When set, overrides both the DB price and the default.
   */
  setRSUPPrice(price: number): void {
    this.rsupPrice = price;
    this.rsupPriceManuallySet = true;
  }

  /**
   * Get the RSUP price to use for a given timestamp.
   * If manually set via setRSUPPrice(), always returns that.
   * Otherwise queries the DB for the closest price, falling back to the default.
   */
  private getRSUPPriceForTimestamp(timestamp: number): number {
    if (this.rsupPriceManuallySet) {
      return this.rsupPrice;
    }
    const dbPrice = this.db.getRSUPPriceAt(timestamp);
    if (dbPrice) {
      return dbPrice.price_usd;
    }
    return DEFAULT_RSUP_PRICE;
  }

  /**
   * Get the current RSUP price (latest from DB, manual override, or default).
   */
  getRSUPPrice(): number {
    return this.rsupPrice;
  }

  /**
   * Convert rate per second (1e18 precision) to APY percentage
   */
  private ratePerSecToAPY(ratePerSec: bigint): number {
    const rateFloat = Number(ratePerSec) / Number(RATE_PRECISION);
    const apy = rateFloat * SECONDS_PER_YEAR * 100;
    return apy;
  }

  /**
   * Calculate average borrow APY from interest rate snapshots
   */
  private calculateAverageBorrowAPY(
    pairAddress: string,
    startTime: number,
    endTime: number
  ): { avgAPY: number; count: number } {
    const rates = this.db.getInterestRates(pairAddress, startTime, endTime);

    if (rates.length === 0) {
      return { avgAPY: 0, count: 0 };
    }

    let totalWeight = 0;
    let weightedSum = 0;

    for (let i = 0; i < rates.length; i++) {
      const rate = rates[i];
      const nextTimestamp = i < rates.length - 1 ? rates[i + 1].timestamp : endTime;
      const duration = nextTimestamp - rate.timestamp;

      if (duration > 0) {
        const apy = this.ratePerSecToAPY(BigInt(rate.rate_per_sec));
        weightedSum += apy * duration;
        totalWeight += duration;
      }
    }

    const avgAPY = totalWeight > 0 ? weightedSum / totalWeight : 0;
    return { avgAPY, count: rates.length };
  }

  /**
   * Calculate redemption loss rate using multiplicative compounding.
   *
   * For each redemption event:
   *   loss_i = protocolFee_i / totalBorrow_i  (from archive RPC)
   *   remaining *= (1 - loss_i)
   *
   * Period loss = 1 - remaining
   * Annualized loss = 1 - (1 - periodLoss)^(365.25/periodDays)
   *
   * Uses archive-fetched totalBorrow when available, falls back to
   * event-reconstructed estimate with a warning.
   */
  private calculateRedemptionLossRate(
    pairAddress: string,
    startTime: number,
    endTime: number
  ): {
    lossRate: number;  // Annualized loss rate as percentage
    totalProtocolFees: bigint;
    eventCount: number;
    archiveDataComplete: boolean;
  } {
    const redemptions = this.db.getRedemptions(pairAddress, startTime, endTime);

    if (redemptions.length === 0) {
      return {
        lossRate: 0,
        totalProtocolFees: BigInt(0),
        eventCount: 0,
        archiveDataComplete: true,
      };
    }

    let remaining = 1.0;  // Multiplicative compounding: start at 1
    let totalProtocolFees = BigInt(0);
    let archiveMissing = 0;

    for (const redemption of redemptions) {
      const protocolFee = BigInt(redemption.protocol_fee);
      totalProtocolFees += protocolFee;

      // Prefer archive-fetched totalBorrow, fall back to event-reconstructed
      let totalBorrow: bigint;
      const archiveTotalBorrow = redemption.total_borrow_at_event
        ? BigInt(redemption.total_borrow_at_event)
        : null;

      if (archiveTotalBorrow !== null && archiveTotalBorrow > 0n) {
        totalBorrow = archiveTotalBorrow;
      } else {
        archiveMissing++;
        // Fall back to event-reconstructed estimate
        totalBorrow = this.db.getTotalBorrowAt(pairAddress, redemption.timestamp);
      }

      if (totalBorrow > 0n) {
        // loss_i as a fraction (not percentage)
        const lossFraction = Number(protocolFee) / Number(totalBorrow);
        remaining *= (1 - lossFraction);
      }
    }

    if (archiveMissing > 0) {
      console.warn(
        `  Warning: ${archiveMissing}/${redemptions.length} redemptions missing archive totalBorrow data. ` +
        `Run 'sync-borrows' to fetch from archive RPC.`
      );
    }

    // Period loss = 1 - remaining
    const periodLoss = 1 - remaining;

    // Compound annualization: annualizedLoss = 1 - (1 - periodLoss)^(365.25/periodDays)
    const periodDays = (endTime - startTime) / (24 * 60 * 60);
    let annualizedLossRate: number;
    if (periodDays > 0 && periodLoss > 0) {
      annualizedLossRate = (1 - Math.pow(1 - periodLoss, 365.25 / periodDays)) * 100;
    } else {
      annualizedLossRate = 0;
    }

    return {
      lossRate: annualizedLossRate,
      totalProtocolFees,
      eventCount: redemptions.length,
      archiveDataComplete: archiveMissing === 0,
    };
  }

  /**
   * Calculate redemption statistics (legacy method for compatibility)
   */
  private calculateRedemptionStats(
    pairAddress: string,
    startTime: number,
    endTime: number
  ): {
    totalCollateralFreed: bigint;
    totalDebtReduction: bigint;
    eventCount: number;
  } {
    const redemptions = this.db.getRedemptions(pairAddress, startTime, endTime);

    if (redemptions.length === 0) {
      return {
        totalCollateralFreed: BigInt(0),
        totalDebtReduction: BigInt(0),
        eventCount: 0
      };
    }

    const totalCollateralFreed = redemptions.reduce(
      (sum, r) => sum + BigInt(r.collateral_freed),
      BigInt(0)
    );

    const totalDebtReduction = redemptions.reduce(
      (sum, r) => sum + BigInt(r.debt_reduction),
      BigInt(0)
    );

    return {
      totalCollateralFreed,
      totalDebtReduction,
      eventCount: redemptions.length,
    };
  }

  /**
   * Get average CRV reward APY for a pair over a time period
   */
  private getAverageCRVRewardAPY(
    pairAddress: string,
    startTime: number,
    endTime: number
  ): number {
    const mapping = this.db.getPoolMapping(pairAddress);
    if (!mapping) return 0;

    const rates = this.db.getUnderlyingRates(
      mapping.defillama_pool_id,
      startTime,
      endTime
    );

    if (rates.length === 0) return 0;

    const totalRewardAPY = rates.reduce((sum, r) => sum + (r.apy_reward ?? 0), 0);
    return totalRewardAPY / rates.length;
  }

  /**
   * Calculate real return for a specific pair over a time period
   */
  async calculateRealReturn(
    pairAddress: string,
    startDate: Date,
    endDate: Date
  ): Promise<RealReturnResult | null> {
    const pairConfig = getPairByAddress(pairAddress);
    if (!pairConfig) {
      console.error(`Unknown pair address: ${pairAddress}`);
      return null;
    }

    const startTime = Math.floor(startDate.getTime() / 1000);
    const endTime = Math.floor(endDate.getTime() / 1000);

    // Get borrow APY from Resupply pair
    const borrowResult = this.calculateAverageBorrowAPY(pairAddress, startTime, endTime);

    // Get supply APY from underlying pool (base only)
    const mapping = this.db.getPoolMapping(pairAddress);
    let supplyAPY = 0;
    let underlyingCount = 0;
    if (mapping) {
      const rates = this.db.getUnderlyingRates(mapping.defillama_pool_id, startTime, endTime);
      if (rates.length > 0) {
        supplyAPY = rates.reduce((sum, r) => sum + r.apy_base, 0) / rates.length;
        underlyingCount = rates.length;
      }
    }

    // Get CRV reward APY
    const crvRewardAPY = this.getAverageCRVRewardAPY(pairAddress, startTime, endTime);

    // Calculate redemption loss rate
    const redemptionLoss = this.calculateRedemptionLossRate(pairAddress, startTime, endTime);

    // Get RSUP emissions APY (requires RPC)
    // Use time-aware RSUP price: midpoint of analysis period
    const midpointTimestamp = Math.floor((startTime + endTime) / 2);
    const rsupPriceForPeriod = this.getRSUPPriceForTimestamp(midpointTimestamp);
    let rsupEmissionsAPY = 0;
    if (this.emissionsCalculator) {
      try {
        const currentAPY = await this.defiLlama.getCurrentAPY(pairAddress);
        const tvl = currentAPY?.tvlUsd ?? 0;

        if (tvl > 0) {
          const pairTVLs = new Map<string, number>();
          pairTVLs.set(pairAddress.toLowerCase(), tvl);

          const emissionsAPYs = await this.emissionsCalculator.calculatePairEmissionsAPY(
            rsupPriceForPeriod,
            pairTVLs
          );

          const pairEmissions = emissionsAPYs.find(
            e => e.pairAddress === pairAddress.toLowerCase()
          );
          rsupEmissionsAPY = pairEmissions?.emissionsAPY ?? 0;
        }
      } catch (error) {
        // RPC not available, skip emissions calculation
      }
    }

    const borrowAPY = borrowResult.avgAPY;
    // Spread includes CRV rewards since they are earned on the supplied position
    const spreadAPY = supplyAPY + crvRewardAPY - borrowAPY;
    const maxLeverage = DEFAULT_MAX_LEVERAGE;
    const leveragedSpreadAPY = spreadAPY * maxLeverage;
    // RSUP emissions are not leveraged (distributed per unit of debt, not supply)
    const totalRewardsAPY = rsupEmissionsAPY;
    // Real APY = leveraged spread (incl. CRV) + RSUP emissions - redemption losses
    const realAPY = leveragedSpreadAPY + totalRewardsAPY - redemptionLoss.lossRate;

    return {
      pair: pairAddress,
      pairName: pairConfig.name,
      period: {
        start: startDate,
        end: endDate,
      },
      supplyAPY,
      borrowAPY,
      spreadAPY,
      crvRewardAPY,
      rsupEmissionsAPY,
      redemptionLossRate: redemptionLoss.lossRate,
      maxLeverage,
      leveragedSpreadAPY,
      totalRewardsAPY,
      realAPY,
      dataPoints: {
        interestRateSnapshots: borrowResult.count,
        redemptionEvents: redemptionLoss.eventCount,
        underlyingRateSnapshots: underlyingCount,
      },
    };
  }

  /**
   * Get summary for all pairs
   */
  async getSummary(): Promise<PairSummary[]> {
    const summaries: PairSummary[] = [];

    // Use last 30 days as default period
    const endDate = new Date();
    const startDate = new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000);
    const startTime = Math.floor(startDate.getTime() / 1000);
    const endTime = Math.floor(endDate.getTime() / 1000);

    // Get pair TVLs from DefiLlama
    const pairTVLs = new Map<string, number>();
    for (const [, pairConfig] of Object.entries(PAIRS)) {
      const pairAddress = pairConfig.address.toLowerCase();
      const currentAPY = await this.defiLlama.getCurrentAPY(pairAddress);
      if (currentAPY?.tvlUsd) {
        pairTVLs.set(pairAddress, currentAPY.tvlUsd);
      }
    }

    // Calculate RSUP emissions APY for all pairs (use latest price from DB or override)
    const rsupPriceForSummary = this.rsupPrice;
    let emissionsAPYMap = new Map<string, PairEmissionsAPY>();
    if (this.emissionsCalculator) {
      try {
        const emissionsData = await this.emissionsCalculator.calculatePairEmissionsAPY(
          rsupPriceForSummary,
          pairTVLs
        );
        for (const e of emissionsData) {
          emissionsAPYMap.set(e.pairAddress, e);
        }
      } catch (error) {
        // RPC not available
        console.log('Note: RPC not available, RSUP emissions will be 0');
      }
    }

    for (const [, pairConfig] of Object.entries(PAIRS)) {
      const pairAddress = pairConfig.address.toLowerCase();

      // Get sync state
      const syncState = this.db.getSyncState(pairAddress);

      // Get current APY from DefiLlama (includes base + reward + TVL)
      const currentAPY = await this.defiLlama.getCurrentAPY(pairAddress);

      // Calculate average borrow APY from last 30 days
      const borrowResult = this.calculateAverageBorrowAPY(pairAddress, startTime, endTime);

      const latestSupplyAPY = currentAPY?.apyBase ?? 0;
      const latestBorrowAPY = borrowResult.avgAPY;
      const crvRewardAPY = currentAPY?.apyReward ?? 0;
      // Spread includes CRV rewards since they are earned on the supplied position
      const spreadAPY = latestSupplyAPY + crvRewardAPY - latestBorrowAPY;
      const tvlUsd = currentAPY?.tvlUsd ?? 0;

      // Get RSUP emissions APY from pre-calculated map
      const pairEmissions = emissionsAPYMap.get(pairAddress);
      const rsupEmissionsAPY = pairEmissions?.emissionsAPY ?? 0;

      const leveragedSpreadAPY = spreadAPY * DEFAULT_MAX_LEVERAGE;
      const totalRewardsAPY = rsupEmissionsAPY;
      const realAPY = leveragedSpreadAPY + totalRewardsAPY;

      summaries.push({
        address: pairConfig.address,
        name: pairConfig.name,
        latestSupplyAPY,
        latestBorrowAPY,
        spreadAPY,
        crvRewardAPY,
        rsupEmissionsAPY,
        totalRewardsAPY,
        redemptionLossRate: 0,
        leveragedSpreadAPY,
        realAPY,
        tvlUsd,
        totalRedemptions: this.db.getTotalRedemptions(pairAddress),
        lastSyncBlock: syncState?.last_block ?? null,
      });
    }

    return summaries;
  }

  /**
   * Format result as a human-readable string
   */
  static formatResult(result: RealReturnResult): string {
    const lines = [
      `\n=== ${result.pairName} (${result.pair}) ===`,
      `Period: ${result.period.start.toISOString().split('T')[0]} to ${result.period.end.toISOString().split('T')[0]}`,
      '',
      'Supply Side (earned on collateral):',
      `  Base Supply APY:            ${result.supplyAPY.toFixed(2)}%`,
      `  CRV Reward APY:             ${result.crvRewardAPY.toFixed(2)}%`,
      `  Total Supply APY:           ${(result.supplyAPY + result.crvRewardAPY).toFixed(2)}%`,
      '',
      'Borrow Side (paid on debt):',
      `  Borrow APY (Resupply):      ${result.borrowAPY.toFixed(2)}%`,
      '',
      `Spread APY (supply + CRV - borrow): ${result.spreadAPY.toFixed(2)}%`,
      '',
      `Leverage: ${result.maxLeverage}x`,
      `  Leveraged Spread APY:       ${result.leveragedSpreadAPY.toFixed(2)}%`,
      '',
      'Additional Rewards:',
      `  RSUP Emissions APY:         ${result.rsupEmissionsAPY.toFixed(2)}%`,
      '',
      `  Redemption Loss Rate:       -${result.redemptionLossRate.toFixed(4)}%`,
      '',
      `  === TOTAL REAL APY:         ${result.realAPY.toFixed(2)}% ===`,
      '',
      'Data Points:',
      `  Interest rate snapshots:    ${result.dataPoints.interestRateSnapshots}`,
      `  Redemption events:          ${result.dataPoints.redemptionEvents}`,
      `  Underlying rate snapshots:  ${result.dataPoints.underlyingRateSnapshots}`,
    ];

    return lines.join('\n');
  }

  /**
   * Format summary table
   */
  static formatSummaryTable(summaries: PairSummary[], rsupPrice?: number): string {
    const header = [
      'Pair'.padEnd(18),
      'Supply'.padStart(7),
      'Borrow'.padStart(7),
      'Spread'.padStart(7),
      'CRV'.padStart(6),
      'RSUP'.padStart(6),
      'Lev10x'.padStart(8),
      'Total'.padStart(8),
      'TVL'.padStart(8),
    ].join(' | ');

    const separator = '-'.repeat(header.length);

    const rows = summaries.map(s => [
      s.name.padEnd(18),
      `${s.latestSupplyAPY.toFixed(2)}%`.padStart(7),
      `${s.latestBorrowAPY.toFixed(2)}%`.padStart(7),
      `${s.spreadAPY.toFixed(2)}%`.padStart(7),
      `${s.crvRewardAPY.toFixed(1)}%`.padStart(6),
      `${s.rsupEmissionsAPY.toFixed(1)}%`.padStart(6),
      `${s.leveragedSpreadAPY.toFixed(1)}%`.padStart(8),
      `${s.realAPY.toFixed(1)}%`.padStart(8),
      `$${(s.tvlUsd / 1e6).toFixed(1)}M`.padStart(8),
    ].join(' | '));

    return [
      '',
      'Resupply Pairs Summary (Current Rates)',
      `RSUP Price: $${(rsupPrice ?? DEFAULT_RSUP_PRICE).toFixed(4)} ${rsupPrice ? '(from DB or --rsup-price)' : '(default)'}`,
      separator,
      header,
      separator,
      ...rows,
      separator,
      '',
      'Legend: Supply = base lending rate, CRV = Curve gauge rewards, Spread = Supply + CRV - Borrow',
      'Lev10x = Spread × 10, Total = Lev10x + RSUP',
      '',
    ].join('\n');
  }
}
