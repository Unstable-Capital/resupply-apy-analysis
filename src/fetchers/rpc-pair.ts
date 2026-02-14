import { ethers } from 'ethers';
import { DatabaseClient } from '../db/client';
import { PAIRS, getPairByAddress } from '../config/contracts';

// Resupply Pair ABI - totalBorrow returns VaultAccount (uint128 amount, uint128 shares)
const PAIR_ABI = [
  'function totalBorrow() view returns (uint128 amount, uint128 shares)',
  'function borrowLimit() view returns (uint256)',
];

// SimpleRewardStreamer ABI (Pair Emissions Stream)
const STREAMER_ABI = [
  'function earned(address account) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function rewardRate() view returns (uint256)',
  'function periodFinish() view returns (uint256)',
];

const PAIR_EMISSIONS_STREAMER = '0x11D5Bc6175E416ECCe06d7c94F232E6c7330fDd3';

// Seconds per day
const DAY_SECONDS = 86400;

// Average Ethereum block time (~12 seconds)
const AVG_BLOCK_TIME = 12;

/**
 * Run async tasks with a concurrency limit.
 */
async function asyncPool<T, R>(
  concurrency: number,
  items: T[],
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  const executing = new Set<Promise<void>>();

  for (const item of items) {
    const p = fn(item).then(r => {
      results.push(r);
      executing.delete(p);
    });
    executing.add(p);
    if (executing.size >= concurrency) {
      await Promise.race(executing);
    }
  }

  await Promise.all(executing);
  return results;
}

export class RPCPairFetcher {
  private provider: ethers.JsonRpcProvider;
  private db: DatabaseClient;

  constructor(rpcUrl: string, db: DatabaseClient) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
    this.db = db;
  }

  /**
   * Fetch totalBorrow.amount for a pair at a specific block number.
   * Requires an archive node.
   */
  async getTotalBorrowAtBlock(pairAddress: string, blockNumber: number): Promise<bigint | null> {
    const pair = new ethers.Contract(pairAddress, PAIR_ABI, this.provider);
    try {
      const [amount] = await pair.totalBorrow({ blockTag: blockNumber });
      return BigInt(amount);
    } catch (error: any) {
      if (error.code === 'BAD_DATA' && error.value === '0x') {
        // Contract not deployed at this block
        return null;
      }
      throw error;
    }
  }

  /**
   * Check borrowLimit for a pair. Returns 0 if paused, >0 if active.
   */
  async getBorrowLimit(pairAddress: string): Promise<bigint> {
    const pair = new ethers.Contract(ethers.getAddress(pairAddress.toLowerCase()), PAIR_ABI, this.provider);
    return BigInt(await pair.borrowLimit());
  }

  /**
   * Check pause status for all configured pairs.
   */
  async checkAllPairsPauseStatus(): Promise<Array<{
    address: string;
    name: string;
    borrowLimit: bigint | null;
    paused: boolean | null;
  }>> {
    const timeout = (ms: number) => new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), ms)
    );

    const promises = Object.entries(PAIRS).map(async ([, config]) => {
      try {
        const borrowLimit = await Promise.race([
          this.getBorrowLimit(config.address),
          timeout(10000),
        ]);
        return {
          address: config.address,
          name: config.name,
          borrowLimit,
          paused: borrowLimit === 0n,
        };
      } catch {
        return {
          address: config.address,
          name: config.name,
          borrowLimit: null as bigint | null,
          paused: null as boolean | null,
        };
      }
    });

    return Promise.all(promises);
  }

  /**
   * Check RSUP reward status for all pairs via the SimpleRewardStreamer.
   */
  async checkAllPairsRewardStatus(): Promise<{
    rewardRate: bigint;
    periodFinish: number;
    totalWeight: bigint;
    pairs: Array<{
      address: string;
      name: string;
      weight: bigint;
      weightPct: number;
      earnedRSUP: bigint;
    }>;
  }> {
    const streamer = new ethers.Contract(
      ethers.getAddress(PAIR_EMISSIONS_STREAMER.toLowerCase()),
      STREAMER_ABI,
      this.provider
    );

    const [rewardRate, periodFinish, totalWeight] = await Promise.all([
      streamer.rewardRate().then((v: any) => BigInt(v)),
      streamer.periodFinish().then((v: any) => Number(v)),
      streamer.totalSupply().then((v: any) => BigInt(v)),
    ]);

    const pairs = [];
    for (const [, config] of Object.entries(PAIRS)) {
      const addr = ethers.getAddress(config.address.toLowerCase());
      const [weight, earned] = await Promise.all([
        streamer.balanceOf(addr).then((v: any) => BigInt(v)),
        streamer.earned(addr).then((v: any) => BigInt(v)),
      ]);
      const weightPct = totalWeight > 0n
        ? Number(weight * 10000n / totalWeight) / 100
        : 0;
      pairs.push({
        address: config.address,
        name: config.name,
        weight,
        weightPct,
        earnedRSUP: earned,
      });
    }

    return { rewardRate, periodFinish, totalWeight, pairs };
  }

  /**
   * Estimate the block number for a given timestamp using a reference block.
   */
  private estimateBlockForTimestamp(
    targetTimestamp: number,
    refBlock: number,
    refTimestamp: number
  ): number {
    const diff = targetTimestamp - refTimestamp;
    const blockDiff = Math.floor(diff / AVG_BLOCK_TIME);
    return Math.max(0, refBlock + blockDiff);
  }

  /**
   * Backfill totalBorrow for all redemption events that don't have it yet.
   */
  async backfillRedemptionTotalBorrows(concurrency: number = 10): Promise<{
    updated: number;
    skipped: number;
    failed: number;
  }> {
    const redemptions = this.db.getRedemptionsMissingTotalBorrow();

    if (redemptions.length === 0) {
      console.log('All redemptions already have totalBorrow data.');
      return { updated: 0, skipped: 0, failed: 0 };
    }

    console.log(`Found ${redemptions.length} redemptions needing totalBorrow backfill...`);

    let updated = 0;
    let skipped = 0;
    let failed = 0;
    let archiveFailures = 0;

    await asyncPool(concurrency, redemptions, async (redemption) => {
      try {
        const totalBorrow = await this.getTotalBorrowAtBlock(
          redemption.pair_address,
          redemption.block_number
        );

        if (totalBorrow === null) {
          skipped++;
        } else if (totalBorrow > 0n) {
          this.db.updateRedemptionTotalBorrow(redemption.id, totalBorrow.toString());
          updated++;
        } else {
          this.db.updateRedemptionTotalBorrow(redemption.id, '0');
          skipped++;
        }

        const done = updated + skipped + failed;
        if (done % 10 === 0 || done === redemptions.length) {
          process.stdout.write(
            `\r  Redemptions: ${done}/${redemptions.length}` +
            ` (${updated} updated, ${skipped} zero, ${failed} failed)`
          );
        }
      } catch (error: any) {
        failed++;
        const msg = error.message || String(error);
        if (msg.includes('missing trie node') || msg.includes('archive')) {
          archiveFailures++;
          if (archiveFailures <= 1) {
            console.error(
              `\n  Block ${redemption.block_number}: Archive data not available.`
            );
          }
        } else {
          console.error(`\n  Failed at block ${redemption.block_number}: ${msg}`);
        }
      }
    });

    if (archiveFailures > 1) {
      console.error(`\n  ${archiveFailures} archive failures. Ensure ETH_RPC_URL is an archive node.`);
    }

    console.log(''); // newline after progress
    return { updated, skipped, failed };
  }

  /**
   * Sync daily totalBorrow snapshots for all pairs.
   * Fetches totalBorrow() at approximately one block per day.
   * Incremental: skips dates already in DB.
   * Concurrent: processes all pairs in parallel with shared RPC concurrency.
   */
  async syncDailyTotalBorrows(concurrency: number = 20): Promise<{
    pairs: number;
    snapshots: number;
    failed: number;
  }> {
    // Get reference point for block estimation
    const currentBlock = await this.provider.getBlockNumber();
    const currentBlockData = await this.provider.getBlock(currentBlock);
    if (!currentBlockData) {
      throw new Error('Failed to fetch current block');
    }
    const currentTimestamp = currentBlockData.timestamp;

    console.log(`Current block: ${currentBlock} (${new Date(currentTimestamp * 1000).toISOString().split('T')[0]})`);

    // Build work items for all pairs
    const allWork: Array<{
      pairAddress: string;
      pairName: string;
      targetTimestamp: number;
      estimatedBlock: number;
    }> = [];

    for (const [, pairConfig] of Object.entries(PAIRS)) {
      const pairAddress = pairConfig.address.toLowerCase();

      // Find earliest event for this pair to determine start date
      const rates = this.db.getInterestRates(pairAddress);
      if (rates.length === 0) {
        console.log(`  ${pairConfig.name}: No events found, skipping`);
        continue;
      }
      const firstEventTs = rates[0].timestamp;
      const startTimestamp = firstEventTs - (firstEventTs % DAY_SECONDS); // Floor to day

      // Generate daily targets up to yesterday (today is incomplete)
      const yesterdayTimestamp = currentTimestamp - (currentTimestamp % DAY_SECONDS) - DAY_SECONDS;

      // Get all existing snapshot timestamps for gap-aware sync
      const existingTimestamps = this.db.getExistingTotalBorrowTimestamps(pairAddress);

      let count = 0;
      for (let ts = startTimestamp; ts <= yesterdayTimestamp; ts += DAY_SECONDS) {
        if (existingTimestamps.has(ts)) continue; // Skip dates already in DB
        const estimatedBlock = this.estimateBlockForTimestamp(ts, currentBlock, currentTimestamp);
        allWork.push({
          pairAddress,
          pairName: pairConfig.name,
          targetTimestamp: ts,
          estimatedBlock,
        });
        count++;
      }

      if (count === 0) {
        console.log(`  ${pairConfig.name}: Up to date (${existingTimestamps.size} snapshots)`);
      } else {
        console.log(`  ${pairConfig.name}: ${count} days to fetch (${existingTimestamps.size} existing)`);
      }
    }

    if (allWork.length === 0) {
      console.log('\nAll pairs up to date.');
      return { pairs: Object.keys(PAIRS).length, snapshots: 0, failed: 0 };
    }

    console.log(`\nFetching ${allWork.length} daily snapshots across ${Object.keys(PAIRS).length} pairs (concurrency: ${concurrency})...\n`);

    // Track progress per pair per month
    const progress = new Map<string, { done: number; total: number; lastLoggedMonth: string }>();
    for (const w of allWork) {
      const existing = progress.get(w.pairAddress);
      if (!existing) {
        progress.set(w.pairAddress, { done: 0, total: 0, lastLoggedMonth: '' });
      }
      progress.get(w.pairAddress)!.total++;
    }

    let totalDone = 0;
    let totalFailed = 0;
    const batch: Array<{
      pairAddress: string;
      blockNumber: number;
      timestamp: number;
      totalBorrow: string;
    }> = [];

    await asyncPool(concurrency, allWork, async (work) => {
      try {
        const totalBorrow = await this.getTotalBorrowAtBlock(
          work.pairAddress,
          work.estimatedBlock
        );

        totalDone++;
        const pairProgress = progress.get(work.pairAddress)!;
        pairProgress.done++;

        if (totalBorrow === null) {
          // Contract not deployed at this block, skip silently
          return;
        }

        batch.push({
          pairAddress: work.pairAddress,
          blockNumber: work.estimatedBlock,
          timestamp: work.targetTimestamp,
          totalBorrow: totalBorrow.toString(),
        });

        // Log monthly progress
        const date = new Date(work.targetTimestamp * 1000);
        const monthKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;

        if (monthKey !== pairProgress.lastLoggedMonth) {
          pairProgress.lastLoggedMonth = monthKey;
          const borrowFormatted = (Number(totalBorrow) / 1e18).toLocaleString(undefined, {
            maximumFractionDigits: 0,
          });
          console.log(
            `  ${work.pairName.padEnd(18)} ${monthKey}  ` +
            `totalBorrow: ${borrowFormatted.padStart(15)} reUSD  ` +
            `(${pairProgress.done}/${pairProgress.total})`
          );
        }

        // Flush batch to DB periodically
        if (batch.length >= 50) {
          this.db.insertTotalBorrowSnapshots(batch.splice(0));
        }
      } catch (error: any) {
        totalFailed++;
        totalDone++;
        const pairProgress = progress.get(work.pairAddress)!;
        pairProgress.done++;
        const msg = error.message || String(error);
        if (msg.includes('missing trie node') || msg.includes('archive')) {
          if (pairProgress.done === 1) {
            console.error(`  ${work.pairName}: Archive data not available at block ${work.estimatedBlock}`);
          }
        } else {
          const date = new Date(work.targetTimestamp * 1000).toISOString().split('T')[0];
          console.error(`  ${work.pairName} ${date} block ${work.estimatedBlock}: ${msg}`);
        }
      }
    });

    // Flush remaining batch
    if (batch.length > 0) {
      this.db.insertTotalBorrowSnapshots(batch.splice(0));
    }

    return {
      pairs: progress.size,
      snapshots: totalDone - totalFailed,
      failed: totalFailed,
    };
  }
}

/**
 * Create RPC pair fetcher from environment
 */
export function createRPCPairFetcherFromEnv(db: DatabaseClient): RPCPairFetcher {
  const rpcUrl = process.env.ETH_RPC_URL;
  if (!rpcUrl) {
    throw new Error('ETH_RPC_URL not set in environment');
  }
  return new RPCPairFetcher(rpcUrl, db);
}
