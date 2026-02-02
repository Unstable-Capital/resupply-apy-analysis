import { DatabaseClient } from '../db/client';
import { DefiLlamaPool, DefiLlamaPoolChart } from '../types';
import { PAIRS } from '../config/contracts';

const DEFILLAMA_POOLS_URL = 'https://yields.llama.fi/pools';
const DEFILLAMA_CHART_URL = 'https://yields.llama.fi/chart';

// Exact symbol mappings for Curve LlamaLend pools
// Format: collateralSymbol -> expected DefiLlama symbol suffix
const SYMBOL_MAPPINGS: Record<string, string> = {
  sfrxUSD: 'SFRXUSD',
  sDOLA: 'SDOLA',
  sUSDe: 'SUSDE',
  USDe: 'USDE',
  WBTC: 'WBTC',
  WETH: 'WETH',
  wstETH: 'WSTETH',
};

export class DefiLlamaFetcher {
  private db: DatabaseClient;
  private poolCache: DefiLlamaPool[] | null = null;

  constructor(db: DatabaseClient) {
    this.db = db;
  }

  /**
   * Fetch all pools from DefiLlama
   */
  async fetchAllPools(): Promise<DefiLlamaPool[]> {
    if (this.poolCache) {
      return this.poolCache;
    }

    console.log('Fetching pools from DefiLlama...');
    const response = await fetch(DEFILLAMA_POOLS_URL);
    if (!response.ok) {
      throw new Error(`DefiLlama API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as { data: DefiLlamaPool[] };
    this.poolCache = data.data;
    console.log(`Fetched ${this.poolCache.length} pools`);
    return this.poolCache;
  }

  /**
   * Find Curve Lend pools that match our pairs
   */
  async findMatchingPools(): Promise<Map<string, DefiLlamaPool>> {
    const pools = await this.fetchAllPools();

    // Filter for Curve LlamaLend pools on Ethereum
    const curveLendPools = pools.filter(
      p => p.project === 'curve-llamalend' && p.chain === 'Ethereum'
    );

    console.log(`Found ${curveLendPools.length} Curve Lend pools on Ethereum`);

    const matchedPools = new Map<string, DefiLlamaPool>();

    // Match each pair to a pool
    for (const [, pairConfig] of Object.entries(PAIRS)) {
      const expectedSuffix = SYMBOL_MAPPINGS[pairConfig.collateralSymbol];
      const expectedSymbol = expectedSuffix ? `CRVUSD-${expectedSuffix}` : null;

      // Look for pools with exact symbol match
      const matchingPool = curveLendPools.find(pool => {
        if (expectedSymbol) {
          return pool.symbol.toUpperCase() === expectedSymbol;
        }
        // Fallback to partial match
        const symbolUpper = pool.symbol.toUpperCase();
        return symbolUpper.includes('CRVUSD') &&
               symbolUpper.includes(pairConfig.collateralSymbol.toUpperCase());
      });

      if (matchingPool) {
        console.log(`Matched ${pairConfig.name} -> ${matchingPool.symbol} (${matchingPool.pool})`);
        matchedPools.set(pairConfig.address.toLowerCase(), matchingPool);
      } else {
        console.log(`No match found for ${pairConfig.name}`);
      }
    }

    return matchedPools;
  }

  /**
   * Fetch historical APY data for a pool
   */
  async fetchPoolChart(poolId: string): Promise<DefiLlamaPoolChart[]> {
    const url = `${DEFILLAMA_CHART_URL}/${poolId}`;
    const response = await fetch(url);

    if (!response.ok) {
      throw new Error(`DefiLlama chart API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as { data: DefiLlamaPoolChart[] };
    return data.data;
  }

  /**
   * Sync pool mappings and historical rates
   */
  async syncRates(): Promise<{
    poolsMapped: number;
    ratesInserted: number;
  }> {
    // Find matching pools
    const matchedPools = await this.findMatchingPools();

    let poolsMapped = 0;
    let ratesInserted = 0;

    for (const [pairAddress, pool] of matchedPools) {
      // Save pool mapping
      this.db.setPoolMapping(pairAddress, pool.pool, pool.symbol, pool.project);
      poolsMapped++;

      // Fetch historical data
      console.log(`Fetching historical data for ${pool.symbol}...`);
      try {
        const chartData = await this.fetchPoolChart(pool.pool);
        console.log(`  Got ${chartData.length} data points`);

        // Convert to database format
        const rates = chartData.map(point => ({
          poolId: pool.pool,
          timestamp: Math.floor(new Date(point.timestamp).getTime() / 1000),
          apyBase: point.apyBase ?? 0,
          apyReward: point.apyReward,
          tvlUsd: point.tvlUsd,
        }));

        if (rates.length > 0) {
          this.db.insertUnderlyingRates(rates);
          ratesInserted += rates.length;
        }
      } catch (error) {
        console.error(`  Failed to fetch chart data: ${error}`);
      }

      // Rate limit
      await new Promise(resolve => setTimeout(resolve, 200));
    }

    return { poolsMapped, ratesInserted };
  }

  /**
   * Get current APY for a pair from cached pool data
   */
  async getCurrentAPY(pairAddress: string): Promise<{
    apyBase: number;
    apyReward: number | null;
    tvlUsd: number;
  } | null> {
    const mapping = this.db.getPoolMapping(pairAddress);
    if (!mapping) {
      // Try to find and create mapping
      const matchedPools = await this.findMatchingPools();
      const pool = matchedPools.get(pairAddress.toLowerCase());
      if (!pool) return null;

      return {
        apyBase: pool.apyBase,
        apyReward: pool.apyReward,
        tvlUsd: pool.tvlUsd,
      };
    }

    // Get from database
    const latestRate = this.db.getLatestUnderlyingRate(mapping.defillama_pool_id);
    if (!latestRate) return null;

    return {
      apyBase: latestRate.apy_base,
      apyReward: latestRate.apy_reward,
      tvlUsd: latestRate.tvl_usd ?? 0,
    };
  }

  /**
   * Get average APY for a pair over a time period
   */
  getAverageAPY(
    pairAddress: string,
    startTime: number,
    endTime: number
  ): { avgAPY: number; count: number } | null {
    const mapping = this.db.getPoolMapping(pairAddress);
    if (!mapping) return null;

    const rates = this.db.getUnderlyingRates(
      mapping.defillama_pool_id,
      startTime,
      endTime
    );

    if (rates.length === 0) return null;

    const totalAPY = rates.reduce((sum, r) => sum + r.apy_base + (r.apy_reward ?? 0), 0);
    return {
      avgAPY: totalAPY / rates.length,
      count: rates.length,
    };
  }

  /**
   * Get pool mapping info for a pair
   */
  getPoolInfo(pairAddress: string): {
    poolId: string;
    symbol: string | null;
    project: string | null;
  } | null {
    const mapping = this.db.getPoolMapping(pairAddress);
    if (!mapping) return null;

    return {
      poolId: mapping.defillama_pool_id,
      symbol: mapping.pool_symbol,
      project: mapping.pool_project,
    };
  }
}
