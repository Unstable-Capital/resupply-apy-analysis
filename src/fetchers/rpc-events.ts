import { ethers } from 'ethers';
import { DatabaseClient } from '../db/client';
import {
  getAllPairAddresses,
  PROTOCOL_CONTRACTS,
  TOPICS,
  eventInterfaces,
  ZERO_ADDRESS,
} from '../config/contracts';
import {
  AddInterestEvent,
  RedeemedEvent,
  EmissionsRateUpdatedEvent,
  EmissionsAllocatedEvent,
  ReceiverWeightsSetEvent,
  ReceiverAddedEvent,
  RSUPTransferEvent,
  BorrowEvent,
  RepayEvent,
} from '../types';

// Same shape as SnowflakeFetcher's internal row format
interface EventLogRow {
  BLOCK_NUMBER: number;
  BLOCK_TIMESTAMP: string;
  TX_HASH: string;
  CONTRACT_ADDRESS: string;
  TOPICS: string[];
  DATA: string;
}

// EmissionsController and RSUP token deployed around this block
const DEPLOYMENT_BLOCK = 21700000;

// Sync state keys — same as SnowflakeFetcher for seamless switching
const SYNC_STATE_KEYS = {
  PAIRS: 'pairs',
  EMISSIONS_CONTROLLER: 'emissions_controller',
  RSUP_TOKEN: 'rsup_token',
};

export class RPCEventFetcher {
  private provider: ethers.JsonRpcProvider;
  private db: DatabaseClient;

  constructor(rpcUrl: string, db: DatabaseClient) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
    this.db = db;
  }

  // ===========================================================================
  // MAIN ENTRY
  // ===========================================================================

  async syncEvents(options: { fullSync?: boolean } = {}): Promise<{
    pairEvents: { interest: number; redemptions: number; borrows: number; repays: number };
    emissionsEvents: { rateUpdates: number; allocations: number; weightUpdates: number };
    rsupMints: number;
    lastBlock: number;
  }> {
    const currentBlock = await this.provider.getBlockNumber();
    console.log(`Current block: ${currentBlock}`);

    const results = {
      pairEvents: { interest: 0, redemptions: 0, borrows: 0, repays: 0 },
      emissionsEvents: { rateUpdates: 0, allocations: 0, weightUpdates: 0 },
      rsupMints: 0,
      lastBlock: 0,
    };

    // Sync pair events
    console.log('\n=== Syncing Pair Events (RPC) ===');
    const pairLastBlock = options.fullSync ? undefined : this.getLastSyncedBlock(SYNC_STATE_KEYS.PAIRS);
    if (pairLastBlock) {
      console.log(`Resuming from block ${pairLastBlock}`);
    }
    const pairFromBlock = pairLastBlock ?? DEPLOYMENT_BLOCK;
    const pairResult = await this.syncPairEvents(pairFromBlock, currentBlock);
    results.pairEvents = pairResult;
    results.lastBlock = Math.max(results.lastBlock, pairResult.lastBlock);

    // Sync emissions events
    console.log('\n=== Syncing Emissions Events (RPC) ===');
    const emissionsLastBlock = options.fullSync ? undefined : this.getLastSyncedBlock(SYNC_STATE_KEYS.EMISSIONS_CONTROLLER);
    const emissionsFromBlock = emissionsLastBlock ?? DEPLOYMENT_BLOCK;
    console.log(`Querying from block ${emissionsFromBlock}${emissionsLastBlock ? ' (resuming)' : ' (deployment block)'}...`);
    const emissionsResult = await this.syncEmissionsEvents(emissionsFromBlock, currentBlock);
    results.emissionsEvents = emissionsResult;
    results.lastBlock = Math.max(results.lastBlock, emissionsResult.lastBlock);

    // Sync RSUP mints
    console.log('\n=== Syncing RSUP Mints (RPC) ===');
    const rsupLastBlock = options.fullSync ? undefined : this.getLastSyncedBlock(SYNC_STATE_KEYS.RSUP_TOKEN);
    const rsupFromBlock = rsupLastBlock ?? DEPLOYMENT_BLOCK;
    console.log(`Querying from block ${rsupFromBlock}${rsupLastBlock ? ' (resuming)' : ' (deployment block)'}...`);
    const rsupResult = await this.syncRSUPMints(rsupFromBlock, currentBlock);
    results.rsupMints = rsupResult.mints;
    results.lastBlock = Math.max(results.lastBlock, rsupResult.lastBlock);

    return results;
  }

  // ===========================================================================
  // CHUNKED LOG FETCHING
  // ===========================================================================

  private async getLogsInChunks(
    filter: { address?: string | string[]; topics: (string | string[] | null)[]; fromBlock: number; toBlock: number },
    chunkSize: number = 10000
  ): Promise<ethers.Log[]> {
    const allLogs: ethers.Log[] = [];
    let currentFrom = filter.fromBlock;

    while (currentFrom <= filter.toBlock) {
      const currentTo = Math.min(currentFrom + chunkSize - 1, filter.toBlock);

      try {
        const logs = await this.provider.getLogs({
          address: filter.address,
          topics: filter.topics,
          fromBlock: currentFrom,
          toBlock: currentTo,
        });
        allLogs.push(...logs);

        if (currentTo < filter.toBlock) {
          process.stdout.write(`\r  Fetched blocks ${currentFrom} - ${currentTo} (${allLogs.length} events so far)`);
        }
      } catch (error: any) {
        // If chunk is too large, reduce size and retry
        if (error.message?.includes('block range') || error.message?.includes('query returned more than') || error.code === -32600) {
          const smallerChunk = Math.floor(chunkSize / 10);
          if (smallerChunk < 10) {
            throw new Error(`Block range too restrictive. Try a paid RPC plan.`);
          }
          console.log(`\n  Reducing chunk size to ${smallerChunk} blocks...`);
          const smallerLogs = await this.getLogsInChunks(
            { ...filter, fromBlock: currentFrom, toBlock: currentTo },
            smallerChunk
          );
          allLogs.push(...smallerLogs);
        } else {
          throw error;
        }
      }

      currentFrom = currentTo + 1;
    }

    if (allLogs.length > 0) {
      console.log(''); // newline after progress
    }
    return allLogs;
  }

  // ===========================================================================
  // TIMESTAMP FETCHING
  // ===========================================================================

  /**
   * Fetch a single block with retry logic.
   */
  private async getBlockWithRetry(blockNum: number, retries = 3): Promise<{ blockNum: number; timestamp: number }> {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const block = await this.provider.getBlock(blockNum);
        return { blockNum, timestamp: block?.timestamp ?? 0 };
      } catch (error) {
        if (attempt === retries) {
          console.warn(`\n  Warning: Failed to fetch block ${blockNum} after ${retries} attempts`);
          return { blockNum, timestamp: 0 };
        }
        // Wait before retry: 500ms, 1000ms, 1500ms
        await new Promise(resolve => setTimeout(resolve, attempt * 500));
      }
    }
    return { blockNum, timestamp: 0 };
  }

  /**
   * Batch-fetch block timestamps for all unique block numbers in a set of logs.
   * Uses concurrent requests with retry logic for resilience.
   */
  private async fetchBlockTimestamps(logs: ethers.Log[]): Promise<Map<number, number>> {
    const uniqueBlocks = [...new Set(logs.map(l => l.blockNumber))];
    const timestampMap = new Map<number, number>();

    if (uniqueBlocks.length === 0) return timestampMap;

    console.log(`  Fetching timestamps for ${uniqueBlocks.length} unique blocks...`);

    const concurrency = 10;
    for (let i = 0; i < uniqueBlocks.length; i += concurrency) {
      const batch = uniqueBlocks.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(blockNum => this.getBlockWithRetry(blockNum))
      );
      for (const { blockNum, timestamp } of results) {
        timestampMap.set(blockNum, timestamp);
      }

      if (i + concurrency < uniqueBlocks.length) {
        process.stdout.write(`\r  Fetched ${Math.min(i + concurrency, uniqueBlocks.length)}/${uniqueBlocks.length} block timestamps`);
      }
    }

    if (uniqueBlocks.length > concurrency) {
      console.log(''); // newline after progress
    }

    return timestampMap;
  }

  // ===========================================================================
  // LOG CONVERSION
  // ===========================================================================

  private logToEventLogRow(log: ethers.Log, timestamp: number): EventLogRow {
    return {
      BLOCK_NUMBER: log.blockNumber,
      BLOCK_TIMESTAMP: new Date(timestamp * 1000).toISOString(),
      TX_HASH: log.transactionHash,
      CONTRACT_ADDRESS: log.address.toLowerCase(),
      TOPICS: [...log.topics],
      DATA: log.data,
    };
  }

  // ===========================================================================
  // DECODERS (same logic as SnowflakeFetcher)
  // ===========================================================================

  private decodeAddInterestEvent(log: EventLogRow): AddInterestEvent | null {
    try {
      const decoded = eventInterfaces.AddInterest.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        pairAddress: log.CONTRACT_ADDRESS,
        interestEarned: BigInt(decoded.args[0].toString()),
        rate: BigInt(decoded.args[1].toString()),
      };
    } catch (error) {
      console.error('Failed to decode AddInterest event:', error);
      return null;
    }
  }

  private decodeRedeemedEvent(log: EventLogRow): RedeemedEvent | null {
    try {
      const decoded = eventInterfaces.Redeemed.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      const caller = log.TOPICS.length > 1
        ? ethers.getAddress('0x' + log.TOPICS[1].slice(26))
        : decoded.args[0];

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        pairAddress: log.CONTRACT_ADDRESS,
        caller,
        amount: BigInt(decoded.args[1].toString()),
        collateralFreed: BigInt(decoded.args[2].toString()),
        protocolFee: BigInt(decoded.args[3].toString()),
        debtReduction: BigInt(decoded.args[4].toString()),
      };
    } catch (error) {
      console.error('Failed to decode Redeemed event:', error);
      return null;
    }
  }

  private decodeBorrowEvent(log: EventLogRow): BorrowEvent | null {
    try {
      const decoded = eventInterfaces.Borrow.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      const borrower = log.TOPICS.length > 1
        ? ethers.getAddress('0x' + log.TOPICS[1].slice(26))
        : decoded.args[0];
      const receiver = log.TOPICS.length > 2
        ? ethers.getAddress('0x' + log.TOPICS[2].slice(26))
        : decoded.args[1];

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        pairAddress: log.CONTRACT_ADDRESS,
        borrower,
        receiver,
        borrowAmount: BigInt(decoded.args[2].toString()),
        sharesAdded: BigInt(decoded.args[3].toString()),
      };
    } catch (error) {
      console.error('Failed to decode Borrow event:', error);
      return null;
    }
  }

  private decodeRepayEvent(log: EventLogRow): RepayEvent | null {
    try {
      const decoded = eventInterfaces.Repay.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      const payer = log.TOPICS.length > 1
        ? ethers.getAddress('0x' + log.TOPICS[1].slice(26))
        : decoded.args[0];
      const borrower = log.TOPICS.length > 2
        ? ethers.getAddress('0x' + log.TOPICS[2].slice(26))
        : decoded.args[1];

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        pairAddress: log.CONTRACT_ADDRESS,
        payer,
        borrower,
        amountToRepay: BigInt(decoded.args[2].toString()),
        shares: BigInt(decoded.args[3].toString()),
      };
    } catch (error) {
      console.error('Failed to decode Repay event:', error);
      return null;
    }
  }

  private decodeEmissionsRateUpdatedEvent(log: EventLogRow): EmissionsRateUpdatedEvent | null {
    try {
      const decoded = eventInterfaces.EmissionsRateUpdated.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        oldRate: BigInt(decoded.args.epoch.toString()),
        newRate: BigInt(decoded.args.rate.toString()),
      };
    } catch (error) {
      console.error('Failed to decode EmissionsRateUpdated event:', error);
      return null;
    }
  }

  private decodeEmissionsAllocatedEvent(log: EventLogRow): EmissionsAllocatedEvent | null {
    try {
      const decoded = eventInterfaces.EmissionsAllocated.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        receiver: decoded.args.receiver,
        amount: BigInt(decoded.args.amount.toString()),
      };
    } catch (error) {
      console.error('Failed to decode EmissionsAllocated event:', error);
      return null;
    }
  }

  private decodeReceiverWeightsSetEvent(
    log: EventLogRow,
    receiverIdMap: Map<number, string>
  ): ReceiverWeightsSetEvent | null {
    try {
      const decoded = eventInterfaces.ReceiverWeightsSet.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      const receiverIds = (decoded.args.receiverIds as bigint[]).map(id => Number(id));
      const weights = (decoded.args.weights as bigint[]).map(w => BigInt(w));

      const receivers: string[] = [];
      for (const id of receiverIds) {
        const addr = receiverIdMap.get(id);
        if (!addr) {
          console.warn(`  Warning: Cannot resolve receiver ID ${id} to address. Skipping.`);
          return null;
        }
        receivers.push(addr);
      }

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        receivers,
        weights,
      };
    } catch (error) {
      console.error('Failed to decode ReceiverWeightsSet event:', error);
      return null;
    }
  }

  private decodeReceiverAddedEvent(log: EventLogRow): ReceiverAddedEvent | null {
    try {
      const decoded = eventInterfaces.ReceiverAdded.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        id: Number(decoded.args.id),
        receiver: (decoded.args.receiver as string).toLowerCase(),
      };
    } catch (error) {
      console.error('Failed to decode ReceiverAdded event:', error);
      return null;
    }
  }

  private decodeRSUPTransferEvent(log: EventLogRow): RSUPTransferEvent | null {
    try {
      const decoded = eventInterfaces.Transfer.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });
      if (!decoded) return null;

      const from = log.TOPICS.length > 1
        ? ethers.getAddress('0x' + log.TOPICS[1].slice(26))
        : decoded.args[0];
      const to = log.TOPICS.length > 2
        ? ethers.getAddress('0x' + log.TOPICS[2].slice(26))
        : decoded.args[1];

      return {
        blockNumber: log.BLOCK_NUMBER,
        timestamp: Math.floor(new Date(log.BLOCK_TIMESTAMP).getTime() / 1000),
        txHash: log.TX_HASH,
        from,
        to,
        value: BigInt(decoded.args[2].toString()),
      };
    } catch (error) {
      console.error('Failed to decode Transfer event:', error);
      return null;
    }
  }

  // ===========================================================================
  // SYNC METHODS
  // ===========================================================================

  private getLastSyncedBlock(key: string): number | null {
    const state = this.db.getSyncState(key);
    return state?.last_block ?? null;
  }

  private async syncPairEvents(fromBlock: number, toBlock: number): Promise<{
    interest: number;
    redemptions: number;
    borrows: number;
    repays: number;
    lastBlock: number;
  }> {
    const pairAddresses = getAllPairAddresses();

    console.log(`Fetching pair events (blocks ${fromBlock} to ${toBlock}, ${toBlock - fromBlock} blocks)...`);

    const logs = await this.getLogsInChunks({
      address: pairAddresses,
      topics: [[TOPICS.AddInterest, TOPICS.Redeemed, TOPICS.Borrow, TOPICS.Repay]],
      fromBlock,
      toBlock,
    });

    if (logs.length === 0) {
      console.log('No new pair events found.');
      return { interest: 0, redemptions: 0, borrows: 0, repays: 0, lastBlock: fromBlock };
    }

    console.log(`Fetched ${logs.length} raw pair events`);

    // Batch-fetch timestamps
    const timestampMap = await this.fetchBlockTimestamps(logs);

    // Convert to EventLogRow and decode
    const interestEvents: AddInterestEvent[] = [];
    const redemptionEvents: RedeemedEvent[] = [];
    const borrowEvents: BorrowEvent[] = [];
    const repayEvents: RepayEvent[] = [];

    for (const log of logs) {
      const timestamp = timestampMap.get(log.blockNumber) ?? 0;
      const row = this.logToEventLogRow(log, timestamp);
      const topic0 = row.TOPICS[0]?.toLowerCase();

      if (topic0 === TOPICS.AddInterest.toLowerCase()) {
        const event = this.decodeAddInterestEvent(row);
        if (event) interestEvents.push(event);
      } else if (topic0 === TOPICS.Redeemed.toLowerCase()) {
        const event = this.decodeRedeemedEvent(row);
        if (event) redemptionEvents.push(event);
      } else if (topic0 === TOPICS.Borrow.toLowerCase()) {
        const event = this.decodeBorrowEvent(row);
        if (event) borrowEvents.push(event);
      } else if (topic0 === TOPICS.Repay.toLowerCase()) {
        const event = this.decodeRepayEvent(row);
        if (event) repayEvents.push(event);
      }
    }

    console.log(`Decoded ${interestEvents.length} AddInterest events`);
    console.log(`Decoded ${redemptionEvents.length} Redeemed events`);
    console.log(`Decoded ${borrowEvents.length} Borrow events`);
    console.log(`Decoded ${repayEvents.length} Repay events`);

    // Store in database
    if (interestEvents.length > 0) this.db.insertInterestRates(interestEvents);
    if (redemptionEvents.length > 0) this.db.insertRedemptions(redemptionEvents);
    if (borrowEvents.length > 0) this.db.insertBorrowEvents(borrowEvents);
    if (repayEvents.length > 0) this.db.insertRepayEvents(repayEvents);

    // Update sync state
    const lastBlock = Math.max(...logs.map(l => l.blockNumber));
    const lastTimestamp = Math.max(...logs.map(l => timestampMap.get(l.blockNumber) ?? 0));
    this.db.updateSyncState(SYNC_STATE_KEYS.PAIRS, lastBlock, lastTimestamp);

    return {
      interest: interestEvents.length,
      redemptions: redemptionEvents.length,
      borrows: borrowEvents.length,
      repays: repayEvents.length,
      lastBlock,
    };
  }

  private async syncEmissionsEvents(fromBlock: number, toBlock: number): Promise<{
    rateUpdates: number;
    allocations: number;
    weightUpdates: number;
    lastBlock: number;
  }> {
    console.log(`Fetching emissions events (blocks ${fromBlock} to ${toBlock})...`);

    const logs = await this.getLogsInChunks({
      address: PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER,
      topics: [[
        TOPICS.EmissionsRateUpdated,
        TOPICS.EmissionsAllocated,
        TOPICS.ReceiverWeightsSet,
        TOPICS.ReceiverAdded,
      ]],
      fromBlock,
      toBlock,
    });

    if (logs.length === 0) {
      console.log('No new emissions events found.');
      return { rateUpdates: 0, allocations: 0, weightUpdates: 0, lastBlock: fromBlock };
    }

    console.log(`Fetched ${logs.length} raw emissions events`);

    // Batch-fetch timestamps
    const timestampMap = await this.fetchBlockTimestamps(logs);

    // Convert to EventLogRow
    const rows = logs.map(log => {
      const timestamp = timestampMap.get(log.blockNumber) ?? 0;
      return this.logToEventLogRow(log, timestamp);
    });

    // Two-pass decoding (same as SnowflakeFetcher):
    // Pass 1: Decode ReceiverAdded to build ID→address map
    const receiverIdMap = new Map<number, string>();
    const receiverAddedEvents: ReceiverAddedEvent[] = [];

    for (const row of rows) {
      const topic0 = row.TOPICS[0]?.toLowerCase();
      if (topic0 === TOPICS.ReceiverAdded.toLowerCase()) {
        const event = this.decodeReceiverAddedEvent(row);
        if (event) {
          receiverAddedEvents.push(event);
          receiverIdMap.set(event.id, event.receiver);
        }
      }
    }

    if (receiverAddedEvents.length > 0) {
      console.log(`  Built receiver ID map from ${receiverAddedEvents.length} ReceiverAdded events:`);
      for (const [id, addr] of receiverIdMap) {
        console.log(`    ID ${id} → ${addr}`);
      }
    }

    // Pass 2: Decode all other events
    const rateUpdates: EmissionsRateUpdatedEvent[] = [];
    const allocations: EmissionsAllocatedEvent[] = [];
    const weightUpdates: ReceiverWeightsSetEvent[] = [];

    for (const row of rows) {
      const topic0 = row.TOPICS[0]?.toLowerCase();

      if (topic0 === TOPICS.EmissionsRateUpdated.toLowerCase()) {
        const event = this.decodeEmissionsRateUpdatedEvent(row);
        if (event) rateUpdates.push(event);
      } else if (topic0 === TOPICS.EmissionsAllocated.toLowerCase()) {
        const event = this.decodeEmissionsAllocatedEvent(row);
        if (event) allocations.push(event);
      } else if (topic0 === TOPICS.ReceiverWeightsSet.toLowerCase()) {
        const event = this.decodeReceiverWeightsSetEvent(row, receiverIdMap);
        if (event) weightUpdates.push(event);
      }
    }

    console.log(`Decoded ${rateUpdates.length} EmissionsRateUpdated events`);
    console.log(`Decoded ${allocations.length} EmissionsAllocated events`);
    console.log(`Decoded ${weightUpdates.length} ReceiverWeightsSet events`);
    console.log(`Decoded ${receiverAddedEvents.length} ReceiverAdded events`);

    // Store in database
    if (rateUpdates.length > 0) this.db.insertEmissionRates(rateUpdates);
    if (allocations.length > 0) this.db.insertEmissionsAllocated(allocations);
    if (weightUpdates.length > 0) this.db.insertReceiverWeights(weightUpdates);
    for (const event of receiverAddedEvents) {
      this.db.insertReceiverMetadata(event.receiver, `Receiver #${event.id}`, 'other');
    }

    // Update sync state
    const lastBlock = Math.max(...logs.map(l => l.blockNumber));
    const lastTimestamp = Math.max(...logs.map(l => timestampMap.get(l.blockNumber) ?? 0));
    this.db.updateSyncState(SYNC_STATE_KEYS.EMISSIONS_CONTROLLER, lastBlock, lastTimestamp);

    return {
      rateUpdates: rateUpdates.length,
      allocations: allocations.length,
      weightUpdates: weightUpdates.length + receiverAddedEvents.length,
      lastBlock,
    };
  }

  private async syncRSUPMints(fromBlock: number, toBlock: number): Promise<{
    mints: number;
    lastBlock: number;
  }> {
    console.log(`Fetching RSUP mint events (blocks ${fromBlock} to ${toBlock})...`);

    const logs = await this.getLogsInChunks({
      address: PROTOCOL_CONTRACTS.RSUP_TOKEN,
      topics: [
        TOPICS.Transfer,
        ethers.zeroPadValue(ethers.ZeroAddress, 32), // from = 0x0 (mints only)
      ],
      fromBlock,
      toBlock,
    });

    if (logs.length === 0) {
      console.log('No new RSUP mints found.');
      return { mints: 0, lastBlock: fromBlock };
    }

    console.log(`Fetched ${logs.length} raw RSUP transfer events`);

    // Batch-fetch timestamps
    const timestampMap = await this.fetchBlockTimestamps(logs);

    const mintEvents: RSUPTransferEvent[] = [];

    for (const log of logs) {
      const timestamp = timestampMap.get(log.blockNumber) ?? 0;
      const row = this.logToEventLogRow(log, timestamp);
      const event = this.decodeRSUPTransferEvent(row);
      if (event && event.from === ZERO_ADDRESS) {
        mintEvents.push(event);
      }
    }

    console.log(`Decoded ${mintEvents.length} RSUP mint events`);

    // Store in database
    if (mintEvents.length > 0) {
      this.db.insertRSUPMints(mintEvents);
    }

    // Update sync state
    const lastBlock = Math.max(...logs.map(l => l.blockNumber));
    const lastTimestamp = Math.max(...logs.map(l => timestampMap.get(l.blockNumber) ?? 0));
    this.db.updateSyncState(SYNC_STATE_KEYS.RSUP_TOKEN, lastBlock, lastTimestamp);

    return {
      mints: mintEvents.length,
      lastBlock,
    };
  }

  // ===========================================================================
  // STATUS
  // ===========================================================================

  getSyncStatus(): {
    pairs: { lastBlock: number | null };
    emissionsController: { lastBlock: number | null };
    rsupToken: { lastBlock: number | null };
  } {
    return {
      pairs: { lastBlock: this.getLastSyncedBlock(SYNC_STATE_KEYS.PAIRS) },
      emissionsController: { lastBlock: this.getLastSyncedBlock(SYNC_STATE_KEYS.EMISSIONS_CONTROLLER) },
      rsupToken: { lastBlock: this.getLastSyncedBlock(SYNC_STATE_KEYS.RSUP_TOKEN) },
    };
  }
}

/**
 * Create an RPCEventFetcher from environment variables
 */
export function createRPCEventFetcherFromEnv(db: DatabaseClient): RPCEventFetcher {
  const rpcUrl = process.env.ETH_RPC_URL;
  if (!rpcUrl) {
    throw new Error('ETH_RPC_URL not set in environment');
  }
  return new RPCEventFetcher(rpcUrl, db);
}
