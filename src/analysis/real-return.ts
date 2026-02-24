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

  constructor(db: DatabaseClient) {
    this.db = db;
    this.defiLlama = new DefiLlamaFetcher(db);
    this.emissionsCalculator = createEmissionsCalculatorFromEnv(db);
    // For historical analysis, EmissionsCalculator is needed even without RPC
    // since calculateAverageEmissionsAPY uses only DB data.
    if (!this.emissionsCalculator) {
      this.emissionsCalculator = new EmissionsCalculator('http://unused-for-historical', db);
    }
  }

  /**
   * Get the RSUP price for a given timestamp from DB, falling back to default.
   */
  private getRSUPPriceForTimestamp(timestamp: number): number {
    const dbPrice = this.db.getRSUPPriceAt(timestamp);
    if (dbPrice) {
      return dbPrice.price_usd;
    }
    return DEFAULT_RSUP_PRICE;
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
        // Fall back to nearest daily totalBorrow snapshot
        const snapshot = this.db.getTotalBorrowSnapshotAt(pairAddress, redemption.timestamp);
        totalBorrow = snapshot ?? 0n;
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
   * Calculate historical real return for a specific pair over a time period.
   * Uses only time-series DB data (no live RPC calls).
   */
  async calculateHistoricalReturn(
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

    // Get RSUP emissions APY from historical DB data (no RPC needed)
    // Use average RSUP price over the analysis period
    const avgPrice = this.db.getAverageRSUPPrice(startTime, endTime);
    const rsupPriceForPeriod = avgPrice ?? DEFAULT_RSUP_PRICE;

    // Compute context: totalBorrow, Curve pool TVL, fee share
    const addr = pairAddress.toLowerCase();
    let totalBorrowUSD = 0;
    const avgTotalBorrow = this.db.getAverageTotalBorrow(addr, startTime, endTime);
    if (avgTotalBorrow !== undefined && avgTotalBorrow > 0n) {
      totalBorrowUSD = Number(avgTotalBorrow) / 1e18;
    }

    let avgCrvPoolTVL = 0;
    if (mapping) {
      const tvlRates = this.db.getUnderlyingRates(mapping.defillama_pool_id, startTime, endTime);
      const validRates = tvlRates.filter(r => r.tvl_usd !== null && r.tvl_usd! > 0);
      if (validRates.length > 0) {
        avgCrvPoolTVL = validRates.reduce((sum, r) => sum + r.tvl_usd!, 0) / validRates.length;
      }
    }

    // Fee share: pair's proportion of total protocol interest
    const interestByPair = this.db.getTotalInterestByPair(startTime, endTime);
    let totalInterest = BigInt(0);
    for (const interest of interestByPair.values()) {
      totalInterest += interest;
    }
    const pairInterest = interestByPair.get(addr) || BigInt(0);
    const feeShare = totalInterest > 0
      ? (Number(pairInterest) / Number(totalInterest)) * 100
      : 0;

    // RSUP emissions denominator: prefer totalBorrow, fall back to Curve pool TVL
    let emissionsDenominator = totalBorrowUSD > 0 ? totalBorrowUSD : avgCrvPoolTVL;

    let rsupEmissionsAPY = 0;
    if (this.emissionsCalculator) {
      if (emissionsDenominator === 0) {
        console.warn(`  Warning: No totalBorrow or Curve pool TVL data for ${pairAddress}. RSUP emissions APY will be 0.`);
      }

      if (emissionsDenominator > 0) {
        rsupEmissionsAPY = this.emissionsCalculator.calculateAverageEmissionsAPY(
          addr,
          startTime,
          endTime,
          rsupPriceForPeriod,
          emissionsDenominator
        );
      }
    }

    const borrowAPY = borrowResult.avgAPY;
    const maxLeverage = DEFAULT_MAX_LEVERAGE;
    // Net gain on the leveraged (borrowed) portion
    const leveragedPortionAPY = crvRewardAPY + rsupEmissionsAPY - borrowAPY - redemptionLoss.lossRate;
    // Real APY = supplyAPY * leverage + leveragedPortionAPY * (leverage - 1)
    const realAPY = supplyAPY * maxLeverage + leveragedPortionAPY * (maxLeverage - 1);

    return {
      pair: pairAddress,
      pairName: pairConfig.name,
      period: {
        start: startDate,
        end: endDate,
      },
      supplyAPY,
      borrowAPY,
      crvRewardAPY,
      rsupEmissionsAPY,
      redemptionLossRate: redemptionLoss.lossRate,
      maxLeverage,
      leveragedPortionAPY,
      realAPY,
      context: {
        totalBorrowUSD: totalBorrowUSD,
        rsupPrice: rsupPriceForPeriod,
        feeShare,
        crvPoolTVL: avgCrvPoolTVL,
      },
      dataPoints: {
        interestRateSnapshots: borrowResult.count,
        redemptionEvents: redemptionLoss.eventCount,
        underlyingRateSnapshots: underlyingCount,
      },
    };
  }

  /**
   * Get current snapshot summary for all pairs.
   * Intentionally uses latest/current data sources.
   */
  async getCurrentSummary(): Promise<PairSummary[]> {
    const summaries: PairSummary[] = [];

    // Resolve denominator for each pair: prefer latest totalBorrow snapshot over TVL
    const pairDenominators = new Map<string, number>();
    for (const [, pairConfig] of Object.entries(PAIRS)) {
      const pairAddress = pairConfig.address.toLowerCase();

      // Try latest totalBorrow snapshot
      const latestBorrow = this.db.getLatestTotalBorrowSnapshot(pairAddress);
      if (latestBorrow && BigInt(latestBorrow.total_borrow) > 0n) {
        pairDenominators.set(pairAddress, Number(BigInt(latestBorrow.total_borrow)) / 1e18);
        continue;
      }

      // Fall back to DefiLlama TVL
      const currentAPY = await this.defiLlama.getCurrentAPY(pairAddress);
      if (currentAPY?.tvlUsd) {
        pairDenominators.set(pairAddress, currentAPY.tvlUsd);
      }
    }

    // Calculate RSUP emissions APY for all pairs (use latest price from DB)
    const latestPrice = this.db.getLatestRSUPPrice();
    const rsupPriceForSummary = latestPrice?.price_usd ?? DEFAULT_RSUP_PRICE;
    let emissionsAPYMap = new Map<string, PairEmissionsAPY>();
    if (this.emissionsCalculator) {
      try {
        const emissionsData = await this.emissionsCalculator.calculatePairEmissionsAPY(
          rsupPriceForSummary,
          pairDenominators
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

      // Get current APY from DefiLlama (includes base + reward + Curve pool TVL)
      const currentAPY = await this.defiLlama.getCurrentAPY(pairAddress);

      // Get latest borrow rate snapshot
      const latestRate = this.db.getLatestInterestRate(pairAddress);
      const latestBorrowAPY = latestRate
        ? this.ratePerSecToAPY(BigInt(latestRate.rate_per_sec))
        : 0;

      const latestSupplyAPY = currentAPY?.apyBase ?? 0;
      const crvRewardAPY = currentAPY?.apyReward ?? 0;
      const crvPoolTVL = currentAPY?.tvlUsd ?? 0;

      // Get RSUP emissions APY from pre-calculated map
      const pairEmissions = emissionsAPYMap.get(pairAddress);
      const rsupEmissionsAPY = pairEmissions?.emissionsAPY ?? 0;

      // Net gain on the leveraged (borrowed) portion
      const leveragedPortionAPY = crvRewardAPY + rsupEmissionsAPY - latestBorrowAPY;
      // Real APY = supplyAPY * leverage + leveragedPortionAPY * (leverage - 1)
      const realAPY = latestSupplyAPY * DEFAULT_MAX_LEVERAGE + leveragedPortionAPY * (DEFAULT_MAX_LEVERAGE - 1);

      // Context: totalBorrow and fee share from emissions calculation
      const denominator = pairDenominators.get(pairAddress) ?? 0;
      const feeShare = pairEmissions?.feeShare ?? 0;

      summaries.push({
        address: pairConfig.address,
        name: pairConfig.name,
        latestSupplyAPY,
        latestBorrowAPY,
        crvRewardAPY,
        rsupEmissionsAPY,
        redemptionLossRate: 0,
        leveragedPortionAPY,
        realAPY,
        context: {
          totalBorrowUSD: denominator,
          rsupPrice: rsupPriceForSummary,
          feeShare,
          crvPoolTVL,
        },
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
    const lev = result.maxLeverage;
    const lines = [
      `\n=== ${result.pairName} (${result.pair}) ===`,
      `Period: ${result.period.start.toISOString().split('T')[0]} to ${result.period.end.toISOString().split('T')[0]}`,
      `Leverage: ${lev}x`,
      '',
      'Component APYs (per unit, unlevered):',
      `  Supply APY:                 ${result.supplyAPY.toFixed(2)}%`,
      `  CRV Reward APY:             ${result.crvRewardAPY.toFixed(2)}%`,
      `  RSUP Emissions APY:         ${result.rsupEmissionsAPY.toFixed(2)}%`,
      `  Borrow APY:                -${result.borrowAPY.toFixed(2)}%`,
      `  Redemption Loss Rate:      -${result.redemptionLossRate.toFixed(4)}%`,
      '',
      `Formula: supply * ${lev} + (CRV + RSUP - borrow - redemption) * ${lev - 1}`,
      '',
      `  Supply * ${lev}:              ${(result.supplyAPY * lev).toFixed(2)}%`,
      `  Leveraged portion * ${lev - 1}:    ${(result.leveragedPortionAPY * (lev - 1)).toFixed(2)}%`,
      `    (CRV + RSUP - borrow - redemption = ${result.leveragedPortionAPY.toFixed(2)}%)`,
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
   * Format time series results as a compact table.
   */
  static formatTimeSeries(results: RealReturnResult[]): string {
    if (results.length === 0) return 'No results.';

    const lev = results[0].maxLeverage;

    // Helper to format USD amounts compactly
    const fmtUSD = (v: number): string => {
      if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
      if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
      return `$${v.toFixed(0)}`;
    };

    const header = [
      'Period'.padEnd(23),
      'Supply'.padStart(7),
      'CRV'.padStart(6),
      'RSUP'.padStart(6),
      'Borrow'.padStart(7),
      'Redmpn'.padStart(7),
      'LevPrt'.padStart(7),
      'Real'.padStart(8),
      'TotBorw'.padStart(8),
      'CrvTVL'.padStart(8),
      'RSUP$'.padStart(7),
      'FeeShr'.padStart(7),
      'IntPts'.padStart(6),
      'RedPts'.padStart(6),
    ].join(' | ');

    const separator = '-'.repeat(header.length);

    const rows = results.map(r => {
      const from = r.period.start.toISOString().split('T')[0];
      const to = r.period.end.toISOString().split('T')[0];
      return [
        `${from}→${to}`.padEnd(23),
        `${r.supplyAPY.toFixed(2)}%`.padStart(7),
        `${r.crvRewardAPY.toFixed(1)}%`.padStart(6),
        `${r.rsupEmissionsAPY.toFixed(1)}%`.padStart(6),
        `${r.borrowAPY.toFixed(2)}%`.padStart(7),
        `${r.redemptionLossRate.toFixed(2)}%`.padStart(7),
        `${r.leveragedPortionAPY.toFixed(1)}%`.padStart(7),
        `${r.realAPY.toFixed(1)}%`.padStart(8),
        fmtUSD(r.context.totalBorrowUSD).padStart(8),
        fmtUSD(r.context.crvPoolTVL).padStart(8),
        `$${r.context.rsupPrice.toFixed(3)}`.padStart(7),
        `${r.context.feeShare.toFixed(1)}%`.padStart(7),
        `${r.dataPoints.interestRateSnapshots}`.padStart(6),
        `${r.dataPoints.redemptionEvents}`.padStart(6),
      ].join(' | ');
    });

    return [
      '',
      `=== ${results[0].pairName} Time Series (${lev}x Leverage) ===`,
      `${results.length} windows, ${results[0].period.start.toISOString().split('T')[0]} to ${results[results.length - 1].period.end.toISOString().split('T')[0]}`,
      '',
      separator,
      header,
      separator,
      ...rows,
      separator,
      '',
      `Formula: Real = Supply * ${lev} + LevPrt * ${lev - 1}`,
      `LevPrt = CRV + RSUP - Borrow - Redemption`,
      `Context: TotBorw = avg totalBorrow, CrvTVL = avg Curve Lend pool TVL (all depositors), RSUP$ = avg price, FeeShr = pair fee share, IntPts = AddInterest events, RedPts = Redeemed events`,
      '',
    ].join('\n');
  }

  /**
   * Format summary table
   */
  static formatSummaryTable(summaries: PairSummary[]): string {
    // Helper to format USD amounts compactly
    const fmtUSD = (v: number): string => {
      if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
      if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
      return `$${v.toFixed(0)}`;
    };

    const rsupPrice = summaries.length > 0 ? summaries[0].context.rsupPrice : DEFAULT_RSUP_PRICE;

    const header = [
      'Pair'.padEnd(18),
      'Supply'.padStart(7),
      'Borrow'.padStart(7),
      'CRV'.padStart(6),
      'RSUP'.padStart(6),
      'LevPrt'.padStart(8),
      'Real'.padStart(8),
      'TotBorw'.padStart(8),
      'CrvTVL'.padStart(8),
      'FeeShr'.padStart(7),
    ].join(' | ');

    const separator = '-'.repeat(header.length);

    const rows = summaries.map(s => [
      s.name.padEnd(18),
      `${s.latestSupplyAPY.toFixed(2)}%`.padStart(7),
      `${s.latestBorrowAPY.toFixed(2)}%`.padStart(7),
      `${s.crvRewardAPY.toFixed(1)}%`.padStart(6),
      `${s.rsupEmissionsAPY.toFixed(1)}%`.padStart(6),
      `${s.leveragedPortionAPY.toFixed(1)}%`.padStart(8),
      `${s.realAPY.toFixed(1)}%`.padStart(8),
      fmtUSD(s.context.totalBorrowUSD).padStart(8),
      fmtUSD(s.context.crvPoolTVL).padStart(8),
      `${s.context.feeShare.toFixed(1)}%`.padStart(7),
    ].join(' | '));

    return [
      '',
      `Resupply Pairs Summary (Current Rates, ${DEFAULT_MAX_LEVERAGE}x Leverage)`,
      `RSUP Price: $${rsupPrice.toFixed(4)}`,
      separator,
      header,
      separator,
      ...rows,
      separator,
      '',
      `Formula: Real = Supply * ${DEFAULT_MAX_LEVERAGE} + LevPrt * ${DEFAULT_MAX_LEVERAGE - 1}`,
      'LevPrt = CRV + RSUP - Borrow - Redemption (net gain on borrowed portion)',
      'Context: TotBorw = latest totalBorrow, CrvTVL = latest Curve Lend pool TVL (all depositors), FeeShr = 30d trailing fee share',
      '',
    ].join('\n');
  }
}
