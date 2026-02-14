import snowflake from 'snowflake-sdk';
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

interface SnowflakeConfig {
  account: string;
  username: string;
  password: string;
  warehouse: string;
  database: string;
  schema: string;
}

interface EventLogRow {
  BLOCK_NUMBER: number;
  BLOCK_TIMESTAMP: string;
  TX_HASH: string;
  CONTRACT_ADDRESS: string;
  TOPICS: string[];
  DATA: string;
}

// EmissionsController and RSUP token deployed around this block (March 2025)
const DEPLOYMENT_BLOCK = 21700000;

// Sync state keys for different contract types
const SYNC_STATE_KEYS = {
  PAIRS: 'pairs',
  EMISSIONS_CONTROLLER: 'emissions_controller',
  RSUP_TOKEN: 'rsup_token',
};

export class SnowflakeFetcher {
  private config: SnowflakeConfig;
  private db: DatabaseClient;
  private connection: snowflake.Connection | null = null;

  constructor(config: SnowflakeConfig, db: DatabaseClient) {
    this.config = config;
    this.db = db;
  }

  /**
   * Connect to Snowflake
   */
  private async connect(): Promise<snowflake.Connection> {
    if (this.connection) {
      return this.connection;
    }

    return new Promise((resolve, reject) => {
      const connection = snowflake.createConnection({
        account: this.config.account,
        username: this.config.username,
        password: this.config.password,
        warehouse: this.config.warehouse,
        database: this.config.database,
        schema: this.config.schema,
      });

      connection.connect((err, conn) => {
        if (err) {
          reject(new Error(`Failed to connect to Snowflake: ${err.message}`));
        } else {
          this.connection = conn;
          resolve(conn);
        }
      });
    });
  }

  /**
   * Execute a SQL query
   */
  private async executeQuery<T>(sql: string): Promise<T[]> {
    const conn = await this.connect();
    const startMs = Date.now();
    console.log(`  Sending query to Snowflake...`);

    return new Promise((resolve, reject) => {
      conn.execute({
        sqlText: sql,
        complete: (err, stmt, rows) => {
          const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
          if (err) {
            console.log(`  Query failed after ${elapsed}s`);
            reject(new Error(`Query failed: ${err.message}`));
          } else {
            console.log(`  Query returned ${(rows || []).length} rows in ${elapsed}s`);
            resolve((rows || []) as T[]);
          }
        },
      });
    });
  }

  /**
   * Close the connection
   */
  async close(): Promise<void> {
    if (this.connection) {
      return new Promise((resolve) => {
        this.connection!.destroy((err) => {
          if (err) {
            console.error('Error closing Snowflake connection:', err);
          }
          this.connection = null;
          resolve();
        });
      });
    }
  }

  /**
   * Get the last synced block for a contract type
   */
  private getLastSyncedBlock(key: string): number | null {
    const state = this.db.getSyncState(key);
    return state?.last_block ?? null;
  }

  /**
   * Build SQL query for pair events (AddInterest, Redeemed, Borrow, Repay)
   */
  private buildPairEventsQuery(fromBlock?: number): string {
    const pairAddresses = getAllPairAddresses();
    const addressList = pairAddresses.map(a => `'${a}'`).join(',\n    ');

    const topicList = [
      `'${TOPICS.AddInterest.toLowerCase()}'`,
      `'${TOPICS.Redeemed.toLowerCase()}'`,
      `'${TOPICS.Borrow.toLowerCase()}'`,
      `'${TOPICS.Repay.toLowerCase()}'`,
    ].join(',\n    ');

    const blockFilter = fromBlock ? `AND BLOCK_NUMBER > ${fromBlock}` : '';

    return `
SELECT
  BLOCK_NUMBER,
  BLOCK_TIMESTAMP,
  TX_HASH,
  LOWER(CONTRACT_ADDRESS) as CONTRACT_ADDRESS,
  TOPICS,
  DATA
FROM FACT_EVENT_LOGS
WHERE LOWER(CONTRACT_ADDRESS) IN (
    ${addressList}
)
AND LOWER(TOPICS[0]) IN (
    ${topicList}
)
${blockFilter}
ORDER BY BLOCK_NUMBER ASC
LIMIT 100000
    `.trim();
  }

  /**
   * Build SQL query for EmissionsController events
   */
  private buildEmissionsEventsQuery(fromBlock?: number): string {
    const emissionsController = PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER.toLowerCase();

    const topicList = [
      `'${TOPICS.EmissionsRateUpdated.toLowerCase()}'`,
      `'${TOPICS.EmissionsAllocated.toLowerCase()}'`,
      `'${TOPICS.ReceiverWeightsSet.toLowerCase()}'`,
      `'${TOPICS.ReceiverAdded.toLowerCase()}'`,
    ].join(',\n    ');

    const blockFilter = fromBlock ? `AND BLOCK_NUMBER > ${fromBlock}` : '';

    return `
SELECT
  BLOCK_NUMBER,
  BLOCK_TIMESTAMP,
  TX_HASH,
  LOWER(CONTRACT_ADDRESS) as CONTRACT_ADDRESS,
  TOPICS,
  DATA
FROM FACT_EVENT_LOGS
WHERE LOWER(CONTRACT_ADDRESS) = '${emissionsController}'
AND LOWER(TOPICS[0]) IN (
    ${topicList}
)
${blockFilter}
ORDER BY BLOCK_NUMBER ASC
LIMIT 100000
    `.trim();
  }

  /**
   * Build SQL query for RSUP Transfer events (mints only - from zero address)
   */
  private buildRSUPMintsQuery(fromBlock?: number): string {
    const rsupToken = PROTOCOL_CONTRACTS.RSUP_TOKEN.toLowerCase();
    const transferTopic = TOPICS.Transfer.toLowerCase();
    // Indexed 'from' address is in topics[1], padded to 32 bytes
    const zeroAddressPadded = '0x' + ZERO_ADDRESS.slice(2).padStart(64, '0');

    const blockFilter = fromBlock ? `AND BLOCK_NUMBER > ${fromBlock}` : '';

    return `
SELECT
  BLOCK_NUMBER,
  BLOCK_TIMESTAMP,
  TX_HASH,
  LOWER(CONTRACT_ADDRESS) as CONTRACT_ADDRESS,
  TOPICS,
  DATA
FROM FACT_EVENT_LOGS
WHERE LOWER(CONTRACT_ADDRESS) = '${rsupToken}'
AND LOWER(TOPICS[0]) = '${transferTopic}'
AND LOWER(TOPICS[1]) = '${zeroAddressPadded.toLowerCase()}'
${blockFilter}
ORDER BY BLOCK_NUMBER ASC
LIMIT 100000
    `.trim();
  }

  // ===========================================================================
  // DECODERS
  // ===========================================================================

  private decodeAddInterestEvent(log: EventLogRow): AddInterestEvent | null {
    try {
      const iface = eventInterfaces.AddInterest;
      const decoded = iface.parseLog({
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
      const iface = eventInterfaces.Redeemed;
      const decoded = iface.parseLog({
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
        caller: caller,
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
      const iface = eventInterfaces.Borrow;
      const decoded = iface.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });

      if (!decoded) return null;

      // borrower and receiver are indexed (topics[1] and topics[2])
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
        borrower: borrower,
        receiver: receiver,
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
      const iface = eventInterfaces.Repay;
      const decoded = iface.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });

      if (!decoded) return null;

      // payer and borrower are indexed (topics[1] and topics[2])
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
        payer: payer,
        borrower: borrower,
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
      const iface = eventInterfaces.EmissionsRateUpdated;
      const decoded = iface.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });

      if (!decoded) return null;

      // ABI: EmissionsRateUpdated(uint256 indexed epoch, uint256 rate)
      // epoch is indexed (topics[1]), rate is in data
      // We map epoch → oldRate and rate → newRate to fit the existing DB schema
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
      const iface = eventInterfaces.EmissionsAllocated;
      const decoded = iface.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });

      if (!decoded) return null;

      // ABI: EmissionsAllocated(address indexed receiver, uint256 indexed epoch, bool indexed unallocated, uint256 amount)
      // receiver in topics[1], epoch in topics[2], unallocated in topics[3], amount in data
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

  /**
   * Decode ReceiverWeightsSet event.
   * ABI: ReceiverWeightsSet(uint256[] receiverIds, uint256[] weights)
   * Needs receiverIdMap to resolve IDs → addresses.
   */
  private decodeReceiverWeightsSetEvent(
    log: EventLogRow,
    receiverIdMap: Map<number, string>
  ): ReceiverWeightsSetEvent | null {
    try {
      const iface = eventInterfaces.ReceiverWeightsSet;
      const decoded = iface.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });

      if (!decoded) return null;

      const receiverIds = (decoded.args.receiverIds as bigint[]).map(id => Number(id));
      const weights = (decoded.args.weights as bigint[]).map(w => BigInt(w));

      // Resolve IDs to addresses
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

  /**
   * Decode ReceiverAdded event.
   * ABI: ReceiverAdded(uint256 indexed id, address indexed receiver)
   * id in topics[1], receiver in topics[2], no data.
   */
  private decodeReceiverAddedEvent(log: EventLogRow): ReceiverAddedEvent | null {
    try {
      const iface = eventInterfaces.ReceiverAdded;
      const decoded = iface.parseLog({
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
      const iface = eventInterfaces.Transfer;
      const decoded = iface.parseLog({
        topics: log.TOPICS,
        data: log.DATA,
      });

      if (!decoded) return null;

      // from and to are indexed (topics[1] and topics[2])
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
        from: from,
        to: to,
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

  /**
   * Sync all events - pair events, emissions events, RSUP mints
   * Incrementally fetches from last synced block
   */
  async syncEvents(options: { fullSync?: boolean } = {}): Promise<{
    pairEvents: { interest: number; redemptions: number; borrows: number; repays: number };
    emissionsEvents: { rateUpdates: number; allocations: number; weightUpdates: number };
    rsupMints: number;
    lastBlock: number;
  }> {
    const results = {
      pairEvents: { interest: 0, redemptions: 0, borrows: 0, repays: 0 },
      emissionsEvents: { rateUpdates: 0, allocations: 0, weightUpdates: 0 },
      rsupMints: 0,
      lastBlock: 0,
    };

    // Sync pair events
    console.log('\n=== Syncing Pair Events ===');
    const pairLastBlock = options.fullSync ? undefined : this.getLastSyncedBlock(SYNC_STATE_KEYS.PAIRS);
    if (pairLastBlock) {
      console.log(`Resuming from block ${pairLastBlock}`);
    }
    const pairResult = await this.syncPairEvents(pairLastBlock ?? undefined);
    results.pairEvents = pairResult;
    results.lastBlock = Math.max(results.lastBlock, pairResult.lastBlock);

    // Sync emissions events
    console.log('\n=== Syncing Emissions Events ===');
    const emissionsLastBlock = options.fullSync ? undefined : this.getLastSyncedBlock(SYNC_STATE_KEYS.EMISSIONS_CONTROLLER);
    // Use deployment block as floor to avoid scanning all of Ethereum history
    const emissionsFromBlock = emissionsLastBlock ?? DEPLOYMENT_BLOCK;
    console.log(`Querying from block ${emissionsFromBlock}${emissionsLastBlock ? ' (resuming)' : ' (deployment block)'}...`);
    const emissionsResult = await this.syncEmissionsEvents(emissionsFromBlock);
    results.emissionsEvents = emissionsResult;
    results.lastBlock = Math.max(results.lastBlock, emissionsResult.lastBlock);

    // Sync RSUP mints
    console.log('\n=== Syncing RSUP Mints ===');
    const rsupLastBlock = options.fullSync ? undefined : this.getLastSyncedBlock(SYNC_STATE_KEYS.RSUP_TOKEN);
    const rsupFromBlock = rsupLastBlock ?? DEPLOYMENT_BLOCK;
    console.log(`Querying from block ${rsupFromBlock}${rsupLastBlock ? ' (resuming)' : ' (deployment block)'}...`);
    const rsupResult = await this.syncRSUPMints(rsupFromBlock);
    results.rsupMints = rsupResult.mints;
    results.lastBlock = Math.max(results.lastBlock, rsupResult.lastBlock);

    return results;
  }

  /**
   * Sync pair events (AddInterest, Redeemed, Borrow, Repay)
   */
  private async syncPairEvents(fromBlock?: number): Promise<{
    interest: number;
    redemptions: number;
    borrows: number;
    repays: number;
    lastBlock: number;
  }> {
    const query = this.buildPairEventsQuery(fromBlock);
    console.log('Running pair events query...');

    let rows: EventLogRow[];
    try {
      rows = await this.executeQuery<EventLogRow>(query);
    } catch (error) {
      throw new Error(`Pair events query failed: ${error}`);
    }

    if (rows.length === 0) {
      console.log('No new pair events found.');
      return { interest: 0, redemptions: 0, borrows: 0, repays: 0, lastBlock: fromBlock ?? 0 };
    }

    console.log(`Fetched ${rows.length} raw pair events`);

    const interestEvents: AddInterestEvent[] = [];
    const redemptionEvents: RedeemedEvent[] = [];
    const borrowEvents: BorrowEvent[] = [];
    const repayEvents: RepayEvent[] = [];

    for (const row of rows) {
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
    if (interestEvents.length > 0) {
      this.db.insertInterestRates(interestEvents);
    }
    if (redemptionEvents.length > 0) {
      this.db.insertRedemptions(redemptionEvents);
    }
    if (borrowEvents.length > 0) {
      this.db.insertBorrowEvents(borrowEvents);
    }
    if (repayEvents.length > 0) {
      this.db.insertRepayEvents(repayEvents);
    }

    // Update sync state
    const lastBlock = Math.max(...rows.map(r => r.BLOCK_NUMBER));
    const lastTimestamp = Math.max(
      ...rows.map(r => Math.floor(new Date(r.BLOCK_TIMESTAMP).getTime() / 1000))
    );
    this.db.updateSyncState(SYNC_STATE_KEYS.PAIRS, lastBlock, lastTimestamp);

    return {
      interest: interestEvents.length,
      redemptions: redemptionEvents.length,
      borrows: borrowEvents.length,
      repays: repayEvents.length,
      lastBlock,
    };
  }

  /**
   * Sync emissions controller events
   */
  private async syncEmissionsEvents(fromBlock?: number): Promise<{
    rateUpdates: number;
    allocations: number;
    weightUpdates: number;
    lastBlock: number;
  }> {
    // First, run a diagnostic count to check if any events exist for this contract
    const emissionsAddr = PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER.toLowerCase();
    const diagBlockFilter = fromBlock ? `AND BLOCK_NUMBER > ${fromBlock}` : '';
    const diagQuery = `SELECT COUNT(*) as CNT FROM FACT_EVENT_LOGS WHERE LOWER(CONTRACT_ADDRESS) = '${emissionsAddr}' ${diagBlockFilter}`;
    console.log('Running diagnostic count for EmissionsController events...');
    try {
      const diagRows = await this.executeQuery<{ CNT: number }>(diagQuery);
      const count = diagRows[0]?.CNT ?? 0;
      console.log(`  EmissionsController has ${count} total events in Snowflake${fromBlock ? ` (after block ${fromBlock})` : ''}`);
      if (count === 0) {
        console.log('  Warning: No events found. Flipside may not index this contract.');
        console.log(`  Contract: ${emissionsAddr}`);
        return { rateUpdates: 0, allocations: 0, weightUpdates: 0, lastBlock: fromBlock ?? 0 };
      }
    } catch (diagError) {
      console.log('  Diagnostic query failed, proceeding with main query...');
    }

    const query = this.buildEmissionsEventsQuery(fromBlock);
    console.log('Running emissions events query...');

    let rows: EventLogRow[];
    try {
      rows = await this.executeQuery<EventLogRow>(query);
    } catch (error) {
      throw new Error(`Emissions events query failed: ${error}`);
    }

    if (rows.length === 0) {
      console.log('No new emissions events found.');
      return { rateUpdates: 0, allocations: 0, weightUpdates: 0, lastBlock: fromBlock ?? 0 };
    }

    console.log(`Fetched ${rows.length} raw emissions events`);

    // Two-pass decoding:
    // Pass 1: Decode ReceiverAdded events to build ID→address map
    //         (needed for ReceiverWeightsSet which emits IDs not addresses)
    const receiverIdMap = new Map<number, string>();

    // Pre-load existing receiver metadata from DB for incremental syncs
    const existingMetadata = this.db.getAllReceiverMetadata();
    // receiver_metadata doesn't store IDs directly, so we rely on ReceiverAdded events
    // being in the current batch or a previous full sync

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
      // ReceiverAdded already processed in pass 1
    }

    console.log(`Decoded ${rateUpdates.length} EmissionsRateUpdated events`);
    console.log(`Decoded ${allocations.length} EmissionsAllocated events`);
    console.log(`Decoded ${weightUpdates.length} ReceiverWeightsSet events`);
    console.log(`Decoded ${receiverAddedEvents.length} ReceiverAdded events`);

    // Store in database
    if (rateUpdates.length > 0) {
      this.db.insertEmissionRates(rateUpdates);
    }
    if (allocations.length > 0) {
      this.db.insertEmissionsAllocated(allocations);
    }
    if (weightUpdates.length > 0) {
      this.db.insertReceiverWeights(weightUpdates);
    }
    // Store receiver metadata from ReceiverAdded events
    for (const event of receiverAddedEvents) {
      this.db.insertReceiverMetadata(event.receiver, `Receiver #${event.id}`, 'other');
    }

    // Update sync state
    const lastBlock = Math.max(...rows.map(r => r.BLOCK_NUMBER));
    const lastTimestamp = Math.max(
      ...rows.map(r => Math.floor(new Date(r.BLOCK_TIMESTAMP).getTime() / 1000))
    );
    this.db.updateSyncState(SYNC_STATE_KEYS.EMISSIONS_CONTROLLER, lastBlock, lastTimestamp);

    return {
      rateUpdates: rateUpdates.length,
      allocations: allocations.length,
      weightUpdates: weightUpdates.length + receiverAddedEvents.length,
      lastBlock,
    };
  }

  /**
   * Sync RSUP mint events (Transfer from zero address)
   */
  private async syncRSUPMints(fromBlock?: number): Promise<{
    mints: number;
    lastBlock: number;
  }> {
    const query = this.buildRSUPMintsQuery(fromBlock);
    console.log('Running RSUP mints query...');

    let rows: EventLogRow[];
    try {
      rows = await this.executeQuery<EventLogRow>(query);
    } catch (error) {
      throw new Error(`RSUP mints query failed: ${error}`);
    }

    if (rows.length === 0) {
      console.log('No new RSUP mints found.');
      return { mints: 0, lastBlock: fromBlock ?? 0 };
    }

    console.log(`Fetched ${rows.length} raw RSUP transfer events`);

    const mintEvents: RSUPTransferEvent[] = [];

    for (const row of rows) {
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
    const lastBlock = Math.max(...rows.map(r => r.BLOCK_NUMBER));
    const lastTimestamp = Math.max(
      ...rows.map(r => Math.floor(new Date(r.BLOCK_TIMESTAMP).getTime() / 1000))
    );
    this.db.updateSyncState(SYNC_STATE_KEYS.RSUP_TOKEN, lastBlock, lastTimestamp);

    return {
      mints: mintEvents.length,
      lastBlock,
    };
  }

  /**
   * Get sync status for all contract types
   */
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
 * Create a SnowflakeFetcher from environment variables
 */
export function createSnowflakeFetcherFromEnv(db: DatabaseClient): SnowflakeFetcher {
  const config: SnowflakeConfig = {
    account: process.env.SNOWFLAKE_ACCOUNT || '',
    username: process.env.SNOWFLAKE_USERNAME || '',
    password: process.env.SNOWFLAKE_PASSWORD || '',
    warehouse: process.env.SNOWFLAKE_WAREHOUSE || 'COMPUTE_WH',
    database: process.env.SNOWFLAKE_DATABASE || '',
    schema: process.env.SNOWFLAKE_SCHEMA || 'CORE',
  };

  // Validate required fields
  if (!config.account) throw new Error('SNOWFLAKE_ACCOUNT not set');
  if (!config.username) throw new Error('SNOWFLAKE_USERNAME not set');
  if (!config.password) throw new Error('SNOWFLAKE_PASSWORD not set');
  if (!config.database) throw new Error('SNOWFLAKE_DATABASE not set');

  return new SnowflakeFetcher(config, db);
}
