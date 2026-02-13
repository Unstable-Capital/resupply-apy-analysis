#!/usr/bin/env node

// Enable proxy support from environment variables (http_proxy, https_proxy)
import { bootstrap } from 'global-agent';
bootstrap();

import { Command } from 'commander';
import * as dotenv from 'dotenv';
import { DatabaseClient } from './db/client';
import { createSnowflakeFetcherFromEnv } from './fetchers/snowflake';
import { DefiLlamaFetcher } from './fetchers/defillama';
import { createEtherscanFetcherFromEnv } from './fetchers/etherscan';
import { createRPCEmissionsFetcherFromEnv, RPCEmissionsFetcher } from './fetchers/rpc-emissions';
import { RSUPPriceFetcher } from './fetchers/rsup-price';
import { RealReturnAnalyzer } from './analysis/real-return';
import { PAIRS, PROTOCOL_CONTRACTS } from './config/contracts';

// Load environment variables
dotenv.config();

const program = new Command();

program
  .name('resupply-analysis')
  .description('Calculate real returns from looping in Resupply protocol')
  .version('1.0.0');

// Sync all events from Snowflake (pair events + emissions + RSUP mints)
program
  .command('sync')
  .description('Sync all events from Snowflake (incremental by default)')
  .option('--full', 'Full sync from beginning (ignore last synced block)')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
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
      console.log(`RSUP Mints: ${result.rsupMints}`);
      console.log(`Last Block: ${result.lastBlock}`);

      await fetcher.close();
    } catch (error) {
      if (error instanceof Error && error.message.includes('SNOWFLAKE_')) {
        console.error(`Error: ${error.message}`);
        console.error('\nPlease set the following environment variables in .env:');
        console.error('  SNOWFLAKE_ACCOUNT - Your Snowflake account identifier');
        console.error('  SNOWFLAKE_USERNAME - Your Snowflake username');
        console.error('  SNOWFLAKE_PASSWORD - Your Snowflake password');
        console.error('  SNOWFLAKE_DATABASE - The Flipside database name');
        console.error('\nSee .env.example for details.');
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

// Sync emissions via Etherscan API
program
  .command('sync-emissions')
  .description('Sync emissions events via Etherscan API (alternative to Snowflake)')
  .option('--source <source>', 'Data source: etherscan or rpc', 'etherscan')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();

      if (options.source === 'rpc') {
        if (!process.env.ETH_RPC_URL) {
          console.error('Error: ETH_RPC_URL not set in environment');
          console.error('Set it in .env or export ETH_RPC_URL=<your-rpc-url>');
          process.exit(1);
        }

        const fetcher = createRPCEmissionsFetcherFromEnv(db);

        // First, get current state
        console.log('Fetching current emissions state from contract...\n');
        const state = await fetcher.getCurrentState();
        console.log(RPCEmissionsFetcher.formatState(state));

        // Get RSUP supply
        const supply = await fetcher.getRSUPSupply();
        console.log(`\nRSUP Total Supply: ${(Number(supply) / 1e18).toLocaleString()} RSUP`);

        // Sync historical events
        console.log('\n=== Syncing Historical Events ===');
        const emissionsResult = await fetcher.syncEmissionsEvents();
        const weightsResult = await fetcher.syncReceiverWeights();
        const mintsResult = await fetcher.syncRSUPMints();

        console.log('\nSync complete:');
        console.log(`  EmissionsRateUpdated: ${emissionsResult.rateUpdates}`);
        console.log(`  EmissionsAllocated: ${emissionsResult.allocations}`);
        console.log(`  ReceiverWeightsSet: ${weightsResult.weightUpdates}`);
        console.log(`  RSUP Mints: ${mintsResult.mints}`);
        console.log(`  Last Block: ${Math.max(emissionsResult.lastBlock, weightsResult.lastBlock, mintsResult.lastBlock)}`);
      } else {
        if (!process.env.ETHERSCAN_API_KEY) {
          console.error('Error: ETHERSCAN_API_KEY not set in environment');
          console.error('Get a free API key at: https://etherscan.io/myapikey');
          process.exit(1);
        }

        const fetcher = createEtherscanFetcherFromEnv(db);
        const result = await fetcher.syncAll();

        console.log('\nSync complete:');
        console.log(`  EmissionsRateUpdated: ${result.rateUpdates}`);
        console.log(`  EmissionsAllocated: ${result.allocations}`);
        console.log(`  RSUP Mints: ${result.mints}`);
        console.log(`  Last Block: ${result.lastBlock}`);
      }
    } catch (error) {
      console.error('Emissions sync failed:', error);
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

      // Get pair TVLs
      const defiLlama = new DefiLlamaFetcher(db);
      const pairTVLs = new Map<string, number>();
      for (const [, pairConfig] of Object.entries(PAIRS)) {
        const pairAddress = pairConfig.address.toLowerCase();
        const currentAPY = await defiLlama.getCurrentAPY(pairAddress);
        if (currentAPY?.tvlUsd) {
          pairTVLs.set(pairAddress, currentAPY.tvlUsd);
        }
      }

      const pairEmissions = await calculator.calculatePairEmissionsAPY(rsupPrice, pairTVLs);
      console.log(EmissionsCalculator.formatPairEmissions(pairEmissions, rsupPrice));
    } catch (error) {
      console.error('Failed to fetch emissions state:', error);
      process.exit(1);
    } finally {
      db.close();
    }
  });

// Analyze returns for a specific pair
program
  .command('analyze')
  .description('Calculate real returns for a specific pair')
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

      const result = await analyzer.calculateRealReturn(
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

// Show summary of all pairs
program
  .command('summary')
  .description('Show summary of all pairs with rewards APY')
  .option('--rsup-price <price>', 'RSUP price in USD (overrides DB price)')
  .action(async (options) => {
    const dbPath = process.env.DATABASE_PATH || './data/resupply.db';
    const db = new DatabaseClient(dbPath);

    try {
      await db.init();
      const analyzer = new RealReturnAnalyzer(db);

      // Override RSUP price if explicitly provided via flag
      if (options.rsupPrice) {
        const rsupPrice = parseFloat(options.rsupPrice);
        if (!isNaN(rsupPrice) && rsupPrice > 0) {
          analyzer.setRSUPPrice(rsupPrice);
        }
      }

      const summaries = await analyzer.getSummary();
      console.log(RealReturnAnalyzer.formatSummaryTable(summaries, analyzer.getRSUPPrice()));
    } catch (error) {
      console.error('Summary failed:', error);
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

program.parse();
