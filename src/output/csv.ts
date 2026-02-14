import { RealReturnResult } from '../types';
import * as path from 'path';

const CSV_HEADER = [
  'period_start', 'period_end', 'pair', 'pair_name',
  'supply_apy', 'crv_reward_apy', 'rsup_emissions_apy', 'borrow_apy',
  'redemption_loss_rate', 'max_leverage', 'leveraged_portion_apy', 'real_apy',
  'total_borrow_usd', 'rsup_price', 'fee_share', 'crv_pool_tvl',
  'interest_rate_snapshots', 'redemption_events', 'underlying_rate_snapshots',
].join(',');

export function serializeResultsToCSV(results: RealReturnResult[]): string {
  const rows = results.map(r => [
    r.period.start.toISOString().split('T')[0],
    r.period.end.toISOString().split('T')[0],
    r.pair,
    r.pairName,
    r.supplyAPY,
    r.crvRewardAPY,
    r.rsupEmissionsAPY,
    r.borrowAPY,
    r.redemptionLossRate,
    r.maxLeverage,
    r.leveragedPortionAPY,
    r.realAPY,
    r.context.totalBorrowUSD,
    r.context.rsupPrice,
    r.context.feeShare,
    r.context.crvPoolTVL,
    r.dataPoints.interestRateSnapshots,
    r.dataPoints.redemptionEvents,
    r.dataPoints.underlyingRateSnapshots,
  ].join(','));

  return [CSV_HEADER, ...rows].join('\n') + '\n';
}

export function parseCSV(csvContent: string): RealReturnResult[] {
  const lines = csvContent.trim().split('\n');
  if (lines.length < 2) return [];

  // Skip header
  return lines.slice(1).map(line => {
    const cols = line.split(',');
    return {
      pair: cols[2],
      pairName: cols[3],
      period: {
        start: new Date(cols[0] + 'T00:00:00Z'),
        end: new Date(cols[1] + 'T00:00:00Z'),
      },
      supplyAPY: parseFloat(cols[4]),
      crvRewardAPY: parseFloat(cols[5]),
      rsupEmissionsAPY: parseFloat(cols[6]),
      borrowAPY: parseFloat(cols[7]),
      redemptionLossRate: parseFloat(cols[8]),
      maxLeverage: parseFloat(cols[9]),
      leveragedPortionAPY: parseFloat(cols[10]),
      realAPY: parseFloat(cols[11]),
      context: {
        totalBorrowUSD: parseFloat(cols[12]),
        rsupPrice: parseFloat(cols[13]),
        feeShare: parseFloat(cols[14]),
        crvPoolTVL: parseFloat(cols[15]),
      },
      dataPoints: {
        interestRateSnapshots: parseInt(cols[16]),
        redemptionEvents: parseInt(cols[17]),
        underlyingRateSnapshots: parseInt(cols[18]),
      },
    };
  });
}

export function getDefaultCSVPath(pairName: string, windowDays: number, from: string, to: string): string {
  const slug = pairName.toLowerCase().replace(/\//g, '-');
  return path.join('results', `timeseries-${slug}-${windowDays}d-${from}-to-${to}.csv`);
}
