#!/usr/bin/env node

// Enable proxy support from environment variables (http_proxy, https_proxy)
// Skip when using --rpc flag since global-agent interferes with ethers.js getBlock calls
if (!process.argv.includes('--rpc')) {
  require('global-agent').bootstrap();
}

import { Command } from 'commander';
import * as dotenv from 'dotenv';
import { DatabaseClient } from './db/client';
import { createSnowflakeFetcherFromEnv } from './fetchers/snowflake';
import { DefiLlamaFetcher } from './fetchers/defillama';
// Archived: etherscan.ts, rpc-emissions.ts → src/fetchers/archive/
import { RSUPPriceFetcher } from './fetchers/rsup-price';
import { RealReturnAnalyzer } from './analysis/real-return';
import { PAIRS, PROTOCOL_CONTRACTS } from './config/contracts';
import { serializeResultsToCSV, getDefaultCSVPath, parseCSV } from './output/csv';
import { generateHTMLReport } from './output/html-report';
import * as fs from 'fs';

// Load environment variables
dotenv.config();

const program = new Command();

program
  .name('resupply-analysis')
  .description('Calculate real returns from looping in Resupply protocol')
  .version('1.0.0');

// Sync all events from Snowflake or RPC (pair events + emissions + RSUP mints)
program
  .command('sync')
  .description('Sync all events (incremental by default)')
  .option('--full', 'Full sync from beginning (ignore last synced block)')
  .option('--rpc', 'Use RPC (eth_getLogs) instead of Snowflake')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();

      if (options.rpc) {
        // RPC-based sync using eth_getLogs
        const rpcUrl = process.env.ETH_RPC_URL;
        if (!rpcUrl) {
          console.error('Error: ETH_RPC_URL not set in environment');
          console.error('Set it in .env or export ETH_RPC_URL=<your-rpc-url>');
          process.exit(1);
        }

        const { createRPCEventFetcherFromEnv } = await import('./fetchers/rpc-events');
        const fetcher = createRPCEventFetcherFromEnv(db);

        // Show current sync status
        const status = fetcher.getSyncStatus();
        console.log('\nCurrent sync status:');
        console.log(`  Pairs: ${status.pairs.lastBlock ? `block ${status.pairs.lastBlock}` : 'never synced'}`);
        console.log(`  Emissions: ${status.emissionsController.lastBlock ? `block ${status.emissionsController.lastBlock}` : 'never synced'}`);
        console.log(`  RSUP Token: ${status.rsupToken.lastBlock ? `block ${status.rsupToken.lastBlock}` : 'never synced'}`);

        if (options.full) {
          console.log('\nRunning FULL sync via RPC (this may take a while)...');
        } else {
          console.log('\nRunning incremental sync via RPC...');
        }

        const result = await fetcher.syncEvents({ fullSync: options.full });

        console.log('\n=== Sync Complete ===');
        console.log(`Pair Events:`);
        console.log(`  - AddInterest: ${result.pairEvents.interest}`);
        console.log(`  - Redeemed: ${result.pairEvents.redemptions}`);
        console.log(`  - Borrow: ${result.pairEvents.borrows}`);
        console.log(`  - Repay: ${result.pairEvents.repays}`);
        console.log(`Emissions Events:`);
        console.log(`  - Rate Updates: ${result.emissionsEvents.rateUpdates}`);
        console.log(`  - Allocations: ${result.emissionsEvents.allocations}`);
        console.log(`  - Weight Updates: ${result.emissionsEvents.weightUpdates}`);
        console.log(`RSUP Mints: ${result.rsupMints}`);
        console.log(`Last Block: ${result.lastBlock}`);

        // Rebuild pre-aggregated daily interest totals for fast analysis queries
        if (result.pairEvents.interest > 0) {
          console.log('\nRebuilding interest daily totals cache...');
          db.rebuildInterestDailyTotals();
          console.log('Done.');
        }
      } else {
        // Snowflake-based sync (original path)
        const fetcher = createSnowflakeFetcherFromEnv(db);

        // Show current sync status
        const status = fetcher.getSyncStatus();
        console.log('\nCurrent sync status:');
        console.log(`  Pairs: ${status.pairs.lastBlock ? `block ${status.pairs.lastBlock}` : 'never synced'}`);
        console.log(`  Emissions: ${status.emissionsController.lastBlock ? `block ${status.emissionsController.lastBlock}` : 'never synced'}`);
        console.log(`  RSUP Token: ${status.rsupToken.lastBlock ? `block ${status.rsupToken.lastBlock}` : 'never synced'}`);

        if (options.full) {
          console.log('\nRunning FULL sync (this may take a while)...');
        } else {
          console.log('\nRunning incremental sync...');
        }

        const result = await fetcher.syncEvents({ fullSync: options.full });

        console.log('\n=== Sync Complete ===');
        console.log(`Pair Events:`);
        console.log(`  - AddInterest: ${result.pairEvents.interest}`);
        console.log(`  - Redeemed: ${result.pairEvents.redemptions}`);
        console.log(`  - Borrow: ${result.pairEvents.borrows}`);
        console.log(`  - Repay: ${result.pairEvents.repays}`);
        console.log(`Emissions Events:`);
        console.log(`  - Rate Updates: ${result.emissionsEvents.rateUpdates}`);
        console.log(`  - Allocations: ${result.emissionsEvents.allocations}`);
        console.log(`  - Weight Updates: ${result.emissionsEvents.weightUpdates}`);
        console.log(`RSUP Mints: ${result.rsupMints}`);
        console.log(`Last Block: ${result.lastBlock}`);

        // Rebuild pre-aggregated daily interest totals for fast analysis queries
        if (result.pairEvents.interest > 0) {
          console.log('\nRebuilding interest daily totals cache...');
          db.rebuildInterestDailyTotals();
          console.log('Done.');
        }

        await fetcher.close();
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('SNOWFLAKE_')) {
        console.error(`Error: ${error.message}`);
        console.error('\nPlease set the following environment variables in .env:');
        console.error('  SNOWFLAKE_ACCOUNT - Your Snowflake account identifier');
        console.error('  SNOWFLAKE_USERNAME - Your Snowflake username');
        console.error('  SNOWFLAKE_PASSWORD - Your Snowflake password');
        console.error('  SNOWFLAKE_DATABASE - The Flipside database name');
        console.error('\nOr use --rpc flag with ETH_RPC_URL to sync via RPC instead.');
      } else {
        console.error('Sync failed:', error);
      }
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Sync rates from DefiLlama
program
  .command('sync-rates')
  .description('Sync underlying pool rates from DefiLlama')
  .action(async () => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const fetcher = new DefiLlamaFetcher(db);
      const result = await fetcher.syncRates();

      console.log('\nRate sync complete:');
      console.log(`  Pools mapped: ${result.poolsMapped}`);
      console.log(`  Rate snapshots: ${result.ratesInserted}`);

      // Also sync RSUP price history
      const priceFetcher = new RSUPPriceFetcher(db);
      const priceResult = await priceFetcher.syncPrices();
      console.log(`  RSUP prices: ${priceResult.pricesInserted}`);
    } catch (error) {
      console.error('Rate sync failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Sync RSUP price history from DefiLlama
program
  .command('sync-prices')
  .description('Sync RSUP token price history from DefiLlama')
  .action(async () => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const fetcher = new RSUPPriceFetcher(db);
      const result = await fetcher.syncPrices();

      console.log(`\nPrice sync complete: ${result.pricesInserted} prices stored`);

      const latest = db.getLatestRSUPPrice();
      if (latest) {
        console.log(`  Latest: $${latest.price_usd.toFixed(4)} (${new Date(latest.timestamp * 1000).toISOString().split('T')[0]})`);
      }
    } catch (error) {
      console.error('Price sync failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Sync totalBorrow snapshots via archive RPC
program
  .command('sync-borrows')
  .description('Fetch daily totalBorrow snapshots + redemption totalBorrow via archive RPC')
  .option('--concurrency <n>', 'Max concurrent RPC calls', '20')
  .option('--redemptions-only', 'Only backfill redemption events (skip daily snapshots)')
  .option('--daily-only', 'Only fetch daily snapshots (skip redemption backfill)')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();

      if (!process.env.ETH_RPC_URL) {
        console.error('Error: ETH_RPC_URL not set in environment');
        console.error('An archive node is required (Alchemy, Ankr, dRPC, etc.)');
        process.exit(1);
      }

      const { createRPCPairFetcherFromEnv } = await import('./fetchers/rpc-pair');
      const fetcher = createRPCPairFetcherFromEnv(db);
      const concurrency = parseInt(options.concurrency) || 20;

      // Step 1: Backfill redemption totalBorrows
      if (!options.dailyOnly) {
        console.log('=== Backfilling Redemption totalBorrow ===\n');
        const redemptionResult = await fetcher.backfillRedemptionTotalBorrows(concurrency);
        console.log(`  Updated: ${redemptionResult.updated}, Skipped: ${redemptionResult.skipped}, Failed: ${redemptionResult.failed}`);
      }

      // Step 2: Sync daily totalBorrow snapshots
      if (!options.redemptionsOnly) {
        console.log('\n=== Syncing Daily totalBorrow Snapshots ===\n');
        const dailyResult = await fetcher.syncDailyTotalBorrows(concurrency);
        console.log(`\nDaily sync complete:`);
        console.log(`  Pairs: ${dailyResult.pairs}`);
        console.log(`  Snapshots: ${dailyResult.snapshots}`);
        console.log(`  Failed: ${dailyResult.failed}`);
      }
    } catch (error) {
      console.error('Sync failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Show current emissions state (RPC only)
program
  .command('emissions')
  .description('Show current emissions state from contract')
  .option('--rsup-price <price>', 'RSUP price in USD (overrides DB price)')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();

      if (!process.env.ETH_RPC_URL) {
        console.error('Error: ETH_RPC_URL not set in environment');
        console.error('Set it in .env or export ETH_RPC_URL=<your-rpc-url>');
        process.exit(1);
      }

      const { EmissionsCalculator, createEmissionsCalculatorFromEnv } = await import('./analysis/emissions-calculator');
      const calculator = createEmissionsCalculatorFromEnv(db);

      if (!calculator) {
        console.error('Failed to create emissions calculator');
        process.exit(1);
      }

      console.log('Fetching emissions state from contract...\n');
      const emissionsData = await calculator.fetchEmissionsData();
      console.log(EmissionsCalculator.formatEmissionsData(emissionsData));

      // Resolve RSUP price: CLI flag > DB latest > default ($0.10)
      let rsupPrice = 0.10;
      const latestDbPrice = db.getLatestRSUPPrice();
      if (latestDbPrice) {
        rsupPrice = latestDbPrice.price_usd;
      }
      if (options.rsupPrice) {
        const parsed = parseFloat(options.rsupPrice);
        if (!isNaN(parsed) && parsed > 0) {
          rsupPrice = parsed;
        }
      }
      console.log(`\nUsing RSUP price: $${rsupPrice.toFixed(4)}`);

      // Resolve denominator for each pair: prefer totalBorrow (debt-side) over TVL (supply-side)
      const defiLlama = new DefiLlamaFetcher(db);
      const pairDenominators = new Map<string, number>();
      const now = Math.floor(Date.now() / 1000);
      const thirtyDaysAgo = now - 30 * 86400;
      for (const [, pairConfig] of Object.entries(PAIRS)) {
        const pairAddress = pairConfig.address.toLowerCase();

        // Try average totalBorrow from daily snapshots (last 30 days)
        const avgTotalBorrow = db.getAverageTotalBorrow(pairAddress, thirtyDaysAgo, now);
        if (avgTotalBorrow !== undefined && avgTotalBorrow > 0n) {
          pairDenominators.set(pairAddress, Number(avgTotalBorrow) / 1e18);
          continue;
        }

        // Fall back to DefiLlama TVL
        const currentAPY = await defiLlama.getCurrentAPY(pairAddress);
        if (currentAPY?.tvlUsd) {
          pairDenominators.set(pairAddress, currentAPY.tvlUsd);
        }
      }

      const pairEmissions = await calculator.calculatePairEmissionsAPY(rsupPrice, pairDenominators);
      console.log(EmissionsCalculator.formatPairEmissions(pairEmissions, rsupPrice));
    } catch (error) {
      console.error('Failed to fetch emissions state:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Historical analysis for a specific pair (uses only time-series DB data)
program
  .command('analyze-historical')
  .description('Calculate historical real returns for a specific pair (DB only, no RPC)')
  .requiredOption('--pair <address>', 'Pair address')
  .requiredOption('--from <date>', 'Start date (YYYY-MM-DD)')
  .requiredOption('--to <date>', 'End date (YYYY-MM-DD)')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const analyzer = new RealReturnAnalyzer(db);

      const startDate = new Date(options.from);
      const endDate = new Date(options.to);

      if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
        console.error('Invalid date format. Use YYYY-MM-DD');
        process.exit(1);
      }

      const result = await analyzer.calculateHistoricalReturn(
        options.pair,
        startDate,
        endDate
      );

      if (result) {
        console.log(RealReturnAnalyzer.formatResult(result));
      } else {
        console.log('No data available for the specified pair and period');
      }
    } catch (error) {
      console.error('Analysis failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Time series analysis: loop over fixed windows in a single process
program
  .command('analyze-timeseries')
  .description('Calculate historical returns over fixed-width windows (single process, fast)')
  .requiredOption('--pair <address>', 'Pair address')
  .requiredOption('--from <date>', 'Start date (YYYY-MM-DD)')
  .requiredOption('--to <date>', 'End date (YYYY-MM-DD)')
  .option('--window <days>', 'Window size in days (minimum 7)', '30')
  .option('--output <path>', 'Output CSV file path (default: auto-generated in results/)')
  .option('--no-csv', 'Skip CSV output, print table only')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const analyzer = new RealReturnAnalyzer(db);

      const totalStart = new Date(options.from);
      const totalEnd = new Date(options.to);
      const windowDays = Math.max(7, parseInt(options.window) || 30);

      if (isNaN(totalStart.getTime()) || isNaN(totalEnd.getTime())) {
        console.error('Invalid date format. Use YYYY-MM-DD');
        process.exit(1);
      }

      if (totalEnd <= totalStart) {
        console.error('End date must be after start date');
        process.exit(1);
      }

      // Slice period into non-overlapping windows, anchored from the end date
      // so the most recent window is always a full window
      const windowMs = windowDays * 24 * 60 * 60 * 1000;
      const results: import('./types').RealReturnResult[] = [];

      const t0 = Date.now();

      // Work backwards from totalEnd
      let windowEnd = totalEnd;
      while (windowEnd > totalStart) {
        let windowStart = new Date(windowEnd.getTime() - windowMs);
        if (windowStart < totalStart) windowStart = totalStart;

        // Skip windows smaller than 7 days (except if it's the only window)
        const daySpan = (windowEnd.getTime() - windowStart.getTime()) / (24 * 60 * 60 * 1000);
        if (daySpan < 7 && results.length > 0) break;

        const result = await analyzer.calculateHistoricalReturn(
          options.pair,
          windowStart,
          windowEnd
        );

        if (result) {
          results.push(result);
        }

        windowEnd = windowStart;
      }

      // Reverse so results are chronological (oldest first)
      results.reverse();

      const elapsed = Date.now() - t0;

      if (results.length > 0) {
        console.log(RealReturnAnalyzer.formatTimeSeries(results));
        console.log(`Completed ${results.length} windows in ${elapsed}ms (${(elapsed / results.length).toFixed(0)}ms/window)`);

        // Write CSV unless --no-csv
        if (options.csv !== false) {
          const csvPath = options.output
            || getDefaultCSVPath(results[0].pairName, windowDays, options.from, options.to);
          fs.mkdirSync('results', { recursive: true });
          fs.writeFileSync(csvPath, serializeResultsToCSV(results));
          console.error(`CSV written to: ${csvPath}`);
        }
      } else {
        console.log('No data available for the specified pair and period');
      }
    } catch (error) {
      console.error('Analysis failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Current snapshot summary of all pairs (uses latest/current data)
program
  .command('analyze-current')
  .description('Show current snapshot summary of all pairs with rewards APY')
  .action(async () => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const analyzer = new RealReturnAnalyzer(db);

      const summaries = await analyzer.getCurrentSummary();
      console.log(RealReturnAnalyzer.formatSummaryTable(summaries));
    } catch (error) {
      console.error('Summary failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Rebuild pre-aggregated caches
program
  .command('rebuild-cache')
  .description('Rebuild pre-aggregated interest daily totals cache for fast analysis queries')
  .action(async () => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      console.log('Rebuilding interest daily totals cache...');
      db.rebuildInterestDailyTotals();
      console.log('Done.');
    } catch (error) {
      console.error('Rebuild failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// List tracked pairs and contracts
program
  .command('pairs')
  .description('List tracked pairs and protocol contracts')
  .action(() => {
    console.log('\n=== Resupply crvUSD Pairs ===');
    console.log('='.repeat(80));

    for (const [key, config] of Object.entries(PAIRS)) {
      console.log(`\n${config.name}`);
      console.log(`  Address: ${config.address}`);
      console.log(`  Collateral: ${config.collateralSymbol}`);
    }

    console.log('\n=== Protocol Contracts ===');
    console.log('='.repeat(80));
    for (const [name, address] of Object.entries(PROTOCOL_CONTRACTS)) {
      console.log(`${name}: ${address}`);
    }

    console.log('\n');
  });

// Show sync status
program
  .command('status')
  .description('Show sync status and database stats')
  .action(async () => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const states = db.getAllSyncStates();
      const mappings = db.getAllPoolMappings();

      console.log('\n=== Sync Status ===');
      console.log('='.repeat(80));

      for (const state of states) {
        console.log(`${state.pair_address}: block ${state.last_block}`);
      }

      console.log('\n=== Pair Mappings ===');
      console.log('='.repeat(80));

      for (const [key, config] of Object.entries(PAIRS)) {
        const addr = config.address.toLowerCase();
        const mapping = mappings.find(m => m.pair_address === addr);
        console.log(`${config.name}: ${mapping?.pool_symbol ?? 'Not mapped'}`);
      }

      // Show emission rate info
      const latestRate = db.getLatestEmissionRate();
      console.log('\n=== Emissions ===');
      console.log('='.repeat(80));
      if (latestRate) {
        const ratePercent = (Number(latestRate.new_rate) / 1e18 * 100).toFixed(2);
        console.log(`Latest emission rate: ${ratePercent}% annual`);
        console.log(`Updated at block: ${latestRate.block_number}`);
      } else {
        console.log('No emission rate data synced yet');
      }

      // Show RSUP supply info
      const latestSupply = db.getLatestRSUPSupply();
      if (latestSupply) {
        const supplyFormatted = (Number(latestSupply.cumulative_supply) / 1e18).toLocaleString();
        console.log(`\nRSUP Total Supply: ${supplyFormatted} RSUP`);
      }

      // Show receiver weights history
      const latestWeights = db.getLatestReceiverWeights();
      if (latestWeights.size > 0) {
        console.log('\n=== Receiver Weights ===');
        console.log('='.repeat(80));
        const totalWeight = Array.from(latestWeights.values()).reduce((sum, r) => sum + r.weight, 0);
        for (const [address, data] of latestWeights) {
          const pct = totalWeight > 0 ? ((data.weight / totalWeight) * 100).toFixed(2) : '0';
          const name = data.name || address.slice(0, 10) + '...';
          console.log(`  ${name.padEnd(30)} ${data.weight.toString().padStart(6)} BPS (${pct}%)`);
        }
      }

      console.log('\n');
    } finally {
      db.close();
    }
  });

// Generate interactive HTML visualization from CSV time series data
program
  .command('visualize')
  .description('Generate interactive HTML visualization from CSV time series data')
  .requiredOption('--csv <paths...>', 'One or more CSV file paths')
  .option('--output <path>', 'Output HTML file path (default: results/visualization-{date}.html)')
  .option('--open', 'Open the HTML file in the default browser')
  .option('--leverage <number>', 'Override leverage (recomputes Real APY from components)')
  .action(async (options) => {
    const leverageOverride = options.leverage ? parseFloat(options.leverage) : undefined;

    const datasets = (options.csv as string[]).map((csvPath: string) => {
      const content = fs.readFileSync(csvPath, 'utf-8');
      const results = parseCSV(content);
      if (results.length === 0) {
        console.error(`Warning: No data in ${csvPath}`);
        return null;
      }
      // Recompute realAPY if leverage is overridden
      if (leverageOverride !== undefined) {
        for (const r of results) {
          r.maxLeverage = leverageOverride;
          r.realAPY = r.supplyAPY * leverageOverride + r.leveragedPortionAPY * (leverageOverride - 1);
        }
      }
      return { pairName: results[0].pairName, results };
    }).filter((d): d is { pairName: string; results: import('./types').RealReturnResult[] } => d !== null);

    if (datasets.length === 0) {
      console.error('No valid data found in provided CSV files');
      process.exit(1);
    }

    const html = generateHTMLReport(datasets);
    const outputPath = options.output
      || `results/visualization-${new Date().toISOString().split('T')[0]}.html`;
    fs.mkdirSync('results', { recursive: true });
    fs.writeFileSync(outputPath, html);
    console.log(`Visualization written to: ${outputPath}`);

    if (options.open) {
      const { exec } = require('child_process');
      exec(`open "${outputPath}"`);
    }
  });

// Analyze protocol fee percentage from redemption events
program
  .command('redemption-fees')
  .description('Analyze protocol fee % across all redemption events to detect fee rate changes')
  .action(async () => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const sqlDb = (db as any).db;

      // Query all redemption events with amount > 0, ordered by timestamp
      const stmt = sqlDb.prepare(`
        SELECT timestamp, pair_address, amount, protocol_fee, tx_hash, block_number
        FROM redemptions
        WHERE CAST(amount AS REAL) > 0
        ORDER BY timestamp ASC
      `);

      interface FeeEvent {
        timestamp: number;
        pair: string;
        amount: bigint;
        protocolFee: bigint;
        feePct: number;
        txHash: string;
        block: number;
      }

      const events: FeeEvent[] = [];
      while (stmt.step()) {
        const row = stmt.getAsObject() as any;
        const amount = BigInt(row.amount);
        const fee = BigInt(row.protocol_fee);
        // Use higher precision: fee * 1e18 / amount to avoid integer truncation
        const feePct = Number(fee * 1000000n / amount) / 10000; // percentage
        events.push({
          timestamp: row.timestamp,
          pair: row.pair_address,
          amount,
          protocolFee: fee,
          feePct,
          txHash: row.tx_hash,
          block: row.block_number,
        });
      }
      stmt.free();

      if (events.length === 0) {
        console.log('No redemption events found.');
        return;
      }

      console.log(`\n=== Protocol Fee Analysis (${events.length} redemption events) ===\n`);

      // Bucket into protocol-level regimes: 0.5%, 0.2%, 0.05% (with tolerance for rounding)
      function bucketRate(pct: number): string {
        if (pct >= 0.35) return '0.50%';
        if (pct >= 0.10) return '0.20%';
        return '0.05%';
      }

      // Detect regime changes
      interface Regime {
        rate: string;
        firstSeen: number;
        lastSeen: number;
        count: number;
        firstBlock: number;
        firstTx: string;
        medianPct: number[];
      }

      const regimes: Regime[] = [];
      let currentBucket = '';

      for (const e of events) {
        const bucket = bucketRate(e.feePct);
        if (bucket !== currentBucket) {
          regimes.push({
            rate: bucket,
            firstSeen: e.timestamp,
            lastSeen: e.timestamp,
            count: 1,
            firstBlock: e.block,
            firstTx: e.txHash,
            medianPct: [e.feePct],
          });
          currentBucket = bucket;
        } else {
          const last = regimes[regimes.length - 1];
          last.lastSeen = e.timestamp;
          last.count++;
          last.medianPct.push(e.feePct);
        }
      }

      // Merge consecutive same-bucket regimes (handle brief outlier flips)
      const merged: Regime[] = [];
      for (const r of regimes) {
        const prev = merged[merged.length - 1];
        if (prev && prev.rate === r.rate) {
          prev.lastSeen = r.lastSeen;
          prev.count += r.count;
          prev.medianPct.push(...r.medianPct);
        } else {
          merged.push({ ...r, medianPct: [...r.medianPct] });
        }
      }

      console.log('Protocol Fee Rate Regimes:');
      console.log('-'.repeat(95));
      console.log(
        'Rate'.padStart(7),
        '| Median'.padEnd(10),
        '| From'.padEnd(15),
        '| To'.padEnd(15),
        '| Events'.padEnd(10),
        '| First Block'.padEnd(14),
        '| First Tx'
      );
      console.log('-'.repeat(95));

      for (const r of merged) {
        const sorted = r.medianPct.sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        const firstDate = new Date(r.firstSeen * 1000).toISOString().split('T')[0];
        const lastDate = new Date(r.lastSeen * 1000).toISOString().split('T')[0];
        console.log(
          r.rate.padStart(7),
          `| ${median.toFixed(3)}%`.padEnd(10),
          `| ${firstDate}`.padEnd(15),
          `| ${lastDate}`.padEnd(15),
          `| ${r.count}`.padEnd(10),
          `| ${r.firstBlock}`.padEnd(14),
          `| ${r.firstTx.slice(0, 18)}...`
        );
      }

      // Per-pair breakdown
      const pairNames: Record<string, string> = {};
      for (const p of Object.values(PAIRS)) {
        pairNames[p.address.toLowerCase()] = p.name;
      }

      console.log('\nPer-Pair Event Counts by Regime:');
      console.log('-'.repeat(80));

      // Collect per-pair per-regime counts
      const pairRegime = new Map<string, Map<string, number>>();
      for (const e of events) {
        const bucket = bucketRate(e.feePct);
        const pair = e.pair.toLowerCase();
        if (!pairRegime.has(pair)) pairRegime.set(pair, new Map());
        const m = pairRegime.get(pair)!;
        m.set(bucket, (m.get(bucket) || 0) + 1);
      }

      const rateLabels = ['0.50%', '0.20%', '0.05%'];
      console.log('  ' + 'Pair'.padEnd(20) + rateLabels.map(r => r.padStart(10)).join(''));
      console.log('-'.repeat(80));
      for (const [pair, counts] of pairRegime) {
        const name = pairNames[pair] || pair.slice(0, 12) + '...';
        const cols = rateLabels.map(r => String(counts.get(r) || 0).padStart(10));
        console.log('  ' + name.padEnd(20) + cols.join(''));
      }

      console.log('');

    } catch (error) {
      console.error('Analysis failed:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Check which pairs are paused (borrowLimit == 0) via on-chain call
program
  .command('check-pause')
  .description('Check which pairs are paused (borrowLimit == 0) via on-chain RPC call')
  .action(async () => {
    try {
      if (!process.env.ETH_RPC_URL) {
        console.error('Error: ETH_RPC_URL not set in environment');
        process.exit(1);
      }

      const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
      const db = new DatabaseClient(dbPath);
      await db.init();

      const { createRPCPairFetcherFromEnv } = await import('./fetchers/rpc-pair');
      const fetcher = createRPCPairFetcherFromEnv(db);

      console.log('\n=== Pair Pause Status (on-chain) ===');
      console.log('='.repeat(70));

      const results = await fetcher.checkAllPairsPauseStatus();
      for (const r of results) {
        if (r.paused === null) {
          console.log(`  ${r.name.padEnd(18)} UNKNOWN  (call reverted — may not be a standard pair)`);
        } else if (r.paused) {
          console.log(`  ${r.name.padEnd(18)} PAUSED`);
        } else {
          const limitStr = ` (limit: ${(Number(r.borrowLimit!) / 1e18).toLocaleString(undefined, { maximumFractionDigits: 0 })} reUSD)`;
          console.log(`  ${r.name.padEnd(18)} ACTIVE  ${limitStr}`);
        }
      }

      const pausedCount = results.filter(r => r.paused === true).length;
      const unknownCount = results.filter(r => r.paused === null).length;
      console.log(`\n${pausedCount}/${results.length} paused${unknownCount > 0 ? `, ${unknownCount} unknown` : ''}\n`);

      db.close();
    } catch (error) {
      console.error('Check failed:', error);
      process.exit(1);
    }
  });

// Check RSUP reward accrual status for all pairs via SimpleRewardStreamer
program
  .command('check-rewards')
  .description('Check RSUP reward status for all pairs via on-chain SimpleRewardStreamer')
  .action(async () => {
    try {
      if (!process.env.ETH_RPC_URL) {
        console.error('Error: ETH_RPC_URL not set in environment');
        process.exit(1);
      }

      const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
      const db = new DatabaseClient(dbPath);
      await db.init();

      const { createRPCPairFetcherFromEnv } = await import('./fetchers/rpc-pair');
      const fetcher = createRPCPairFetcherFromEnv(db);

      console.log('\n=== RSUP Reward Status (on-chain SimpleRewardStreamer) ===');
      console.log('='.repeat(85));

      const status = await fetcher.checkAllPairsRewardStatus();

      const ratePerDay = Number(status.rewardRate) / 1e18 * 86400;
      const now = Math.floor(Date.now() / 1000);
      const active = now < status.periodFinish;
      const finishDate = new Date(status.periodFinish * 1000).toISOString().split('T')[0];

      console.log(`  Reward rate:   ${ratePerDay.toFixed(2)} RSUP/day`);
      console.log(`  Period finish: ${finishDate} (${active ? 'ACTIVE' : 'EXPIRED'})`);
      console.log(`  Total weight:  ${(Number(status.totalWeight) / 1e18).toFixed(4)}`);
      console.log('');
      console.log(
        '  ' +
        'Pair'.padEnd(18) +
        'Weight'.padStart(12) +
        'Share'.padStart(8) +
        'Earned RSUP'.padStart(16) +
        '  Status'
      );
      console.log('  ' + '-'.repeat(62));

      for (const p of status.pairs) {
        const weightStr = (Number(p.weight) / 1e18).toFixed(4);
        const earnedStr = (Number(p.earnedRSUP) / 1e18).toFixed(2);
        const pctStr = `${p.weightPct.toFixed(1)}%`;
        const accruing = p.weight > 0n && active;
        const statusStr = accruing ? 'ACCRUING' : (p.weight === 0n ? 'NO WEIGHT' : 'PERIOD ENDED');
        console.log(
          '  ' +
          p.name.padEnd(18) +
          weightStr.padStart(12) +
          pctStr.padStart(8) +
          earnedStr.padStart(16) +
          `  ${statusStr}`
        );
      }

      console.log('');
      db.close();
    } catch (error) {
      console.error('Check failed:', error);
      process.exit(1);
    }
  });

program.parse();
