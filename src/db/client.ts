import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import * as fs from 'fs';
import * as path from 'path';
import { SCHEMA_SQL, MIGRATION_ADD_TOTAL_BORROW, MIGRATION_ADD_RECEIVER_NAME } from './schema';
import {
  InterestRateRow,
  RedemptionRow,
  UnderlyingRateRow,
  SyncStateRow,
  AddInterestEvent,
  RedeemedEvent,
  EmissionsRateUpdatedEvent,
  EmissionsAllocatedEvent,
  RSUPTransferEvent,
  ReceiverWeightsSetEvent,
  EmissionRateRow,
  EmissionsAllocatedRow,
  RSUPSupplyRow,
  ReceiverWeightRow,
  BorrowEvent,
  RepayEvent,
  BorrowEventRow,
} from '../types';

export class DatabaseClient {
  private db: SqlJsDatabase | null = null;
  private dbPath: string;
  private initPromise: Promise<void> | null = null;

  // In-memory caches for read-heavy, rarely-changing data
  private poolMappingCache = new Map<string, { defillama_pool_id: string; pool_symbol: string | null; pool_project: string | null } | undefined>();
  private receiverMetadataCache = new Map<string, { receiver_name: string; receiver_type: string; description: string | null } | undefined>();

  constructor(dbPath: string = './data/resupply.db') {
    this.dbPath = dbPath;
    // Ensure directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private async ensureInitialized(): Promise<SqlJsDatabase> {
    if (this.db) return this.db;

    if (!this.initPromise) {
      this.initPromise = this.initialize();
    }
    await this.initPromise;
    return this.db!;
  }

  private async initialize(): Promise<void> {
    const SQL = await initSqlJs();

    // Load existing database if it exists
    if (fs.existsSync(this.dbPath)) {
      const buffer = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(buffer);
    } else {
      this.db = new SQL.Database();
    }

    // Initialize schema
    this.db.run(SCHEMA_SQL);

    // Run migrations
    this.runMigrations();

    this.save();
  }

  private save(): void {
    if (this.db) {
      const data = this.db.export();
      const buffer = Buffer.from(data);
      fs.writeFileSync(this.dbPath, buffer);
    }
  }

  private runMigrations(): void {
    if (!this.db) return;

    // Check if total_borrow_at_event column exists on redemptions
    try {
      this.db.exec(`SELECT total_borrow_at_event FROM redemptions LIMIT 0`);
    } catch {
      try {
        this.db.run(MIGRATION_ADD_TOTAL_BORROW);
      } catch (e: any) {
        if (!e.message?.includes('duplicate column')) throw e;
      }
    }

    // Check if receiver_name column exists on receiver_weights
    try {
      this.db.exec(`SELECT receiver_name FROM receiver_weights LIMIT 0`);
    } catch {
      try {
        this.db.run(MIGRATION_ADD_RECEIVER_NAME);
      } catch (e: any) {
        if (!e.message?.includes('duplicate column')) throw e;
      }
    }
  }

  close(): void {
    if (this.db) {
      this.save();
      this.db.close();
      this.db = null;
    }
  }

  // Synchronous methods that require initialization first
  private getDb(): SqlJsDatabase {
    if (!this.db) {
      throw new Error('Database not initialized. Call ensureInitialized() first.');
    }
    return this.db;
  }

  async init(): Promise<void> {
    await this.ensureInitialized();
  }

  // Interest rate methods
  insertInterestRate(event: AddInterestEvent): void {
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO interest_rates
      (pair_address, block_number, timestamp, rate_per_sec, interest_earned)
      VALUES (?, ?, ?, ?, ?)`,
      [
        event.pairAddress.toLowerCase(),
        event.blockNumber,
        event.timestamp,
        event.rate.toString(),
        event.interestEarned.toString(),
      ]
    );
    this.save();
  }

  insertInterestRates(events: AddInterestEvent[]): void {
    const db = this.getDb();
    for (const event of events) {
      db.run(
        `INSERT OR REPLACE INTO interest_rates
        (pair_address, block_number, timestamp, rate_per_sec, interest_earned)
        VALUES (?, ?, ?, ?, ?)`,
        [
          event.pairAddress.toLowerCase(),
          event.blockNumber,
          event.timestamp,
          event.rate.toString(),
          event.interestEarned.toString(),
        ]
      );
    }
    this.save();
  }

  getInterestRates(
    pairAddress: string,
    startTime?: number,
    endTime?: number
  ): InterestRateRow[] {
    const db = this.getDb();
    let sql = `SELECT * FROM interest_rates WHERE pair_address = ?`;
    const params: (string | number)[] = [pairAddress.toLowerCase()];

    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
    sql += ` ORDER BY timestamp ASC`;

    const stmt = db.prepare(sql);
    stmt.bind(params);

    const results: InterestRateRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as InterestRateRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  // Redemption methods
  insertRedemption(event: RedeemedEvent): void {
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO redemptions
      (pair_address, block_number, timestamp, tx_hash, caller, amount, collateral_freed, protocol_fee, debt_reduction)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.pairAddress.toLowerCase(),
        event.blockNumber,
        event.timestamp,
        event.txHash,
        event.caller.toLowerCase(),
        event.amount.toString(),
        event.collateralFreed.toString(),
        event.protocolFee.toString(),
        event.debtReduction.toString(),
      ]
    );
    this.save();
  }

  insertRedemptions(events: RedeemedEvent[]): void {
    const db = this.getDb();
    for (const event of events) {
      db.run(
        `INSERT OR REPLACE INTO redemptions
        (pair_address, block_number, timestamp, tx_hash, caller, amount, collateral_freed, protocol_fee, debt_reduction)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.pairAddress.toLowerCase(),
          event.blockNumber,
          event.timestamp,
          event.txHash,
          event.caller.toLowerCase(),
          event.amount.toString(),
          event.collateralFreed.toString(),
          event.protocolFee.toString(),
          event.debtReduction.toString(),
        ]
      );
    }
    this.save();
  }

  getRedemptions(
    pairAddress: string,
    startTime?: number,
    endTime?: number
  ): RedemptionRow[] {
    const db = this.getDb();
    let sql = `SELECT * FROM redemptions WHERE pair_address = ?`;
    const params: (string | number)[] = [pairAddress.toLowerCase()];

    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
    sql += ` ORDER BY timestamp ASC`;

    const stmt = db.prepare(sql);
    stmt.bind(params);

    const results: RedemptionRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as RedemptionRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  getTotalRedemptions(pairAddress: string): number {
    const db = this.getDb();
    const stmt = db.prepare(`SELECT COUNT(*) as count FROM redemptions WHERE pair_address = ?`);
    stmt.bind([pairAddress.toLowerCase()]);
    stmt.step();
    const result = stmt.getAsObject() as { count: number };
    stmt.free();
    return result.count;
  }

  // Underlying rates methods
  insertUnderlyingRate(
    poolId: string,
    timestamp: number,
    apyBase: number,
    apyReward: number | null,
    tvlUsd: number | null
  ): void {
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO underlying_rates
      (pool_id, timestamp, apy_base, apy_reward, tvl_usd)
      VALUES (?, ?, ?, ?, ?)`,
      [poolId, timestamp, apyBase, apyReward, tvlUsd]
    );
    this.save();
  }

  insertUnderlyingRates(
    rates: Array<{
      poolId: string;
      timestamp: number;
      apyBase: number;
      apyReward: number | null;
      tvlUsd: number | null;
    }>
  ): void {
    const db = this.getDb();
    for (const item of rates) {
      db.run(
        `INSERT OR REPLACE INTO underlying_rates
        (pool_id, timestamp, apy_base, apy_reward, tvl_usd)
        VALUES (?, ?, ?, ?, ?)`,
        [item.poolId, item.timestamp, item.apyBase, item.apyReward, item.tvlUsd]
      );
    }
    this.save();
  }

  getUnderlyingRates(
    poolId: string,
    startTime?: number,
    endTime?: number
  ): UnderlyingRateRow[] {
    const db = this.getDb();
    let sql = `SELECT * FROM underlying_rates WHERE pool_id = ?`;
    const params: (string | number)[] = [poolId];

    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
    sql += ` ORDER BY timestamp ASC`;

    const stmt = db.prepare(sql);
    stmt.bind(params);

    const results: UnderlyingRateRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as UnderlyingRateRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  getLatestUnderlyingRate(poolId: string): UnderlyingRateRow | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT * FROM underlying_rates
      WHERE pool_id = ?
      ORDER BY timestamp DESC
      LIMIT 1
    `);
    stmt.bind([poolId]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as unknown as UnderlyingRateRow;
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  // Sync state methods
  getSyncState(pairAddress: string): SyncStateRow | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`SELECT * FROM sync_state WHERE pair_address = ?`);
    stmt.bind([pairAddress.toLowerCase()]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as unknown as SyncStateRow;
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  updateSyncState(pairAddress: string, lastBlock: number, lastTimestamp?: number): void {
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO sync_state (pair_address, last_block, last_timestamp)
      VALUES (?, ?, ?)`,
      [pairAddress.toLowerCase(), lastBlock, lastTimestamp ?? null]
    );
    this.save();
  }

  getAllSyncStates(): SyncStateRow[] {
    const db = this.getDb();
    const stmt = db.prepare(`SELECT * FROM sync_state`);
    const results: SyncStateRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as SyncStateRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  // Pool mapping methods
  setPoolMapping(pairAddress: string, poolId: string, symbol?: string, project?: string): void {
    const key = pairAddress.toLowerCase();
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO pool_mapping
      (pair_address, defillama_pool_id, pool_symbol, pool_project)
      VALUES (?, ?, ?, ?)`,
      [key, poolId, symbol ?? null, project ?? null]
    );
    // Invalidate cache for this address
    this.poolMappingCache.delete(key);
    this.save();
  }

  getPoolMapping(pairAddress: string): { defillama_pool_id: string; pool_symbol: string | null; pool_project: string | null } | undefined {
    const key = pairAddress.toLowerCase();
    if (this.poolMappingCache.has(key)) {
      return this.poolMappingCache.get(key);
    }

    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT defillama_pool_id, pool_symbol, pool_project
      FROM pool_mapping
      WHERE pair_address = ?
    `);
    stmt.bind([key]);
    let result: { defillama_pool_id: string; pool_symbol: string | null; pool_project: string | null } | undefined;
    if (stmt.step()) {
      result = stmt.getAsObject() as { defillama_pool_id: string; pool_symbol: string | null; pool_project: string | null };
    }
    stmt.free();
    this.poolMappingCache.set(key, result);
    return result;
  }

  getAllPoolMappings(): Array<{ pair_address: string; defillama_pool_id: string; pool_symbol: string | null; pool_project: string | null }> {
    const db = this.getDb();
    const stmt = db.prepare(`SELECT * FROM pool_mapping`);
    const results: Array<{
      pair_address: string;
      defillama_pool_id: string;
      pool_symbol: string | null;
      pool_project: string | null;
    }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as {
        pair_address: string;
        defillama_pool_id: string;
        pool_symbol: string | null;
        pool_project: string | null;
      };
      results.push(row);
    }
    stmt.free();
    return results;
  }

  // Utility methods
  getLatestInterestRate(pairAddress: string): InterestRateRow | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT * FROM interest_rates
      WHERE pair_address = ?
      ORDER BY block_number DESC
      LIMIT 1
    `);
    stmt.bind([pairAddress.toLowerCase()]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as unknown as InterestRateRow;
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  getAverageRate(
    pairAddress: string,
    startTime: number,
    endTime: number
  ): { avgRate: number; count: number } {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT AVG(CAST(rate_per_sec AS REAL)) as avg_rate, COUNT(*) as count
      FROM interest_rates
      WHERE pair_address = ? AND timestamp >= ? AND timestamp <= ?
    `);
    stmt.bind([pairAddress.toLowerCase(), startTime, endTime]);
    stmt.step();
    const result = stmt.getAsObject() as { avg_rate: number | null; count: number };
    stmt.free();

    return {
      avgRate: result.avg_rate ?? 0,
      count: result.count,
    };
  }

  // ===========================================================================
  // EMISSION RATE METHODS
  // ===========================================================================

  insertEmissionRates(events: EmissionsRateUpdatedEvent[]): void {
    const db = this.getDb();
    for (const event of events) {
      db.run(
        `INSERT OR REPLACE INTO emission_rates
        (block_number, timestamp, tx_hash, old_rate, new_rate)
        VALUES (?, ?, ?, ?, ?)`,
        [
          event.blockNumber,
          event.timestamp,
          event.txHash,
          event.oldRate.toString(),
          event.newRate.toString(),
        ]
      );
    }
    this.save();
  }

  getEmissionRates(startTime?: number, endTime?: number): EmissionRateRow[] {
    const db = this.getDb();

    // When querying a time range, also include the most recent rate BEFORE the
    // range start. This captures the rate that was active at the beginning of
    // the period (e.g. a genesis rate at timestamp=0 that has never changed).
    if (startTime !== undefined) {
      // Use a single query: get all rates where timestamp < endTime that are
      // either (a) the latest rate before startTime, or (b) within the range.
      const params: number[] = [];
      let sql = `SELECT * FROM emission_rates WHERE timestamp < ?`;
      params.push(startTime);
      sql += ` ORDER BY timestamp DESC LIMIT 1`;

      // First: get the rate active at period start
      const preStmt = db.prepare(sql);
      preStmt.bind(params);
      const results: EmissionRateRow[] = [];
      while (preStmt.step()) {
        results.push(preStmt.getAsObject() as unknown as EmissionRateRow);
      }
      preStmt.free();

      // Then: get rates that changed during the period
      const rangeParams: number[] = [startTime];
      let rangeSql = `SELECT * FROM emission_rates WHERE timestamp >= ?`;
      if (endTime !== undefined) {
        rangeSql += ` AND timestamp <= ?`;
        rangeParams.push(endTime);
      }
      rangeSql += ` ORDER BY timestamp ASC`;

      const rangeStmt = db.prepare(rangeSql);
      rangeStmt.bind(rangeParams);
      while (rangeStmt.step()) {
        results.push(rangeStmt.getAsObject() as unknown as EmissionRateRow);
      }
      rangeStmt.free();

      return results;
    }

    // No time filter — return all
    let sql = `SELECT * FROM emission_rates`;
    if (endTime !== undefined) {
      sql += ` WHERE timestamp <= ?`;
    }
    sql += ` ORDER BY timestamp ASC`;

    const stmt = db.prepare(sql);
    if (endTime !== undefined) stmt.bind([endTime]);

    const results: EmissionRateRow[] = [];
    while (stmt.step()) {
      results.push(stmt.getAsObject() as unknown as EmissionRateRow);
    }
    stmt.free();
    return results;
  }

  getLatestEmissionRate(): EmissionRateRow | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT * FROM emission_rates
      ORDER BY block_number DESC
      LIMIT 1
    `);
    if (stmt.step()) {
      const row = stmt.getAsObject() as unknown as EmissionRateRow;
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  // ===========================================================================
  // EMISSIONS ALLOCATED METHODS
  // ===========================================================================

  insertEmissionsAllocated(events: EmissionsAllocatedEvent[]): void {
    const db = this.getDb();
    for (const event of events) {
      db.run(
        `INSERT OR REPLACE INTO emissions_allocated
        (block_number, timestamp, tx_hash, receiver_address, amount)
        VALUES (?, ?, ?, ?, ?)`,
        [
          event.blockNumber,
          event.timestamp,
          event.txHash,
          event.receiver.toLowerCase(),
          event.amount.toString(),
        ]
      );
    }
    this.save();
  }

  getEmissionsAllocated(
    receiverAddress?: string,
    startTime?: number,
    endTime?: number
  ): EmissionsAllocatedRow[] {
    const db = this.getDb();
    let sql = `SELECT * FROM emissions_allocated WHERE 1=1`;
    const params: (string | number)[] = [];

    if (receiverAddress) {
      sql += ` AND receiver_address = ?`;
      params.push(receiverAddress.toLowerCase());
    }
    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
    sql += ` ORDER BY timestamp ASC`;

    const stmt = db.prepare(sql);
    if (params.length > 0) stmt.bind(params);

    const results: EmissionsAllocatedRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as EmissionsAllocatedRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  // ===========================================================================
  // RECEIVER WEIGHTS METHODS
  // ===========================================================================

  /**
   * Insert receiver weight change events.
   * Each ReceiverWeightsSet event sets all receiver weights at once.
   */
  insertReceiverWeights(events: ReceiverWeightsSetEvent[]): void {
    const db = this.getDb();
    for (const event of events) {
      // Each event contains multiple receivers with their weights
      for (let i = 0; i < event.receivers.length; i++) {
        const receiver = event.receivers[i];
        const weight = Number(event.weights[i]);

        // Get receiver name from metadata if available
        const metadata = this.getReceiverMetadata(receiver);
        const receiverName = metadata?.receiver_name ?? null;

        db.run(
          `INSERT OR REPLACE INTO receiver_weights
          (block_number, timestamp, tx_hash, receiver_address, receiver_name, weight)
          VALUES (?, ?, ?, ?, ?, ?)`,
          [
            event.blockNumber,
            event.timestamp,
            event.txHash,
            receiver.toLowerCase(),
            receiverName,
            weight,
          ]
        );
      }
    }
    this.save();
  }

  /**
   * Get receiver weights at a specific timestamp.
   * Returns the most recent weight for each receiver as of that timestamp.
   */
  getReceiverWeightsAt(timestamp: number): Map<string, { weight: number; name: string | null }> {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT rw.receiver_address, rw.weight, rw.receiver_name
      FROM receiver_weights rw
      INNER JOIN (
        SELECT receiver_address, MAX(timestamp) as max_ts
        FROM receiver_weights
        WHERE timestamp <= ?
        GROUP BY receiver_address
      ) latest ON rw.receiver_address = latest.receiver_address AND rw.timestamp = latest.max_ts
    `);
    stmt.bind([timestamp]);

    const results = new Map<string, { weight: number; name: string | null }>();
    while (stmt.step()) {
      const row = stmt.getAsObject() as {
        receiver_address: string;
        weight: number;
        receiver_name: string | null;
      };
      results.set(row.receiver_address, {
        weight: row.weight,
        name: row.receiver_name,
      });
    }
    stmt.free();
    return results;
  }

  /**
   * Get all receiver weight history for a specific receiver.
   */
  getReceiverWeightHistory(receiverAddress: string): ReceiverWeightRow[] {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT * FROM receiver_weights
      WHERE receiver_address = ?
      ORDER BY timestamp ASC
    `);
    stmt.bind([receiverAddress.toLowerCase()]);

    const results: ReceiverWeightRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as ReceiverWeightRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  /**
   * Get latest receiver weights (current state).
   */
  getLatestReceiverWeights(): Map<string, { weight: number; name: string | null }> {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT rw.receiver_address, rw.weight, rw.receiver_name
      FROM receiver_weights rw
      INNER JOIN (
        SELECT receiver_address, MAX(timestamp) as max_ts
        FROM receiver_weights
        GROUP BY receiver_address
      ) latest ON rw.receiver_address = latest.receiver_address AND rw.timestamp = latest.max_ts
    `);

    const results = new Map<string, { weight: number; name: string | null }>();
    while (stmt.step()) {
      const row = stmt.getAsObject() as {
        receiver_address: string;
        weight: number;
        receiver_name: string | null;
      };
      results.set(row.receiver_address, {
        weight: row.weight,
        name: row.receiver_name,
      });
    }
    stmt.free();
    return results;
  }

  /**
   * Get all receiver weight events in a time range.
   */
  getReceiverWeightEvents(startTime?: number, endTime?: number): ReceiverWeightRow[] {
    const db = this.getDb();
    let sql = `SELECT * FROM receiver_weights WHERE 1=1`;
    const params: number[] = [];

    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
    sql += ` ORDER BY timestamp ASC, receiver_address ASC`;

    const stmt = db.prepare(sql);
    if (params.length > 0) stmt.bind(params);

    const results: ReceiverWeightRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as ReceiverWeightRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  // ===========================================================================
  // RSUP SUPPLY METHODS
  // ===========================================================================

  insertRSUPMints(events: RSUPTransferEvent[]): void {
    const db = this.getDb();

    // Get current cumulative supply
    let cumulativeSupply = BigInt(0);
    const latestSupply = this.getLatestRSUPSupply();
    if (latestSupply) {
      cumulativeSupply = BigInt(latestSupply.cumulative_supply);
    }

    for (const event of events) {
      cumulativeSupply += event.value;
      db.run(
        `INSERT OR REPLACE INTO rsup_supply
        (block_number, timestamp, mint_amount, cumulative_supply)
        VALUES (?, ?, ?, ?)`,
        [
          event.blockNumber,
          event.timestamp,
          event.value.toString(),
          cumulativeSupply.toString(),
        ]
      );
    }
    this.save();
  }

  getLatestRSUPSupply(): RSUPSupplyRow | undefined {
    const db = this.getDb();
    // The rsup_supply table has 2 entries per timestamp. Take the lower track (real globalSupply).
    const stmt = db.prepare(`
      SELECT id, block_number, timestamp, mint_amount, cumulative_supply
      FROM rsup_supply
      WHERE timestamp = (SELECT MAX(timestamp) FROM rsup_supply)
      ORDER BY CAST(cumulative_supply AS REAL) ASC
      LIMIT 1
    `);
    if (stmt.step()) {
      const row = stmt.getAsObject() as unknown as RSUPSupplyRow;
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  getRSUPSupplyAt(timestamp: number): RSUPSupplyRow | undefined {
    const db = this.getDb();
    // The rsup_supply table has 2 entries per timestamp (one from actual mint,
    // one from OFT cross-chain sync). The lower track matches on-chain globalSupply.
    // cumulative_supply is TEXT, so cast to REAL for numeric MIN.
    const stmt = db.prepare(`
      SELECT id, block_number, timestamp, mint_amount, cumulative_supply
      FROM rsup_supply
      WHERE timestamp = (SELECT MAX(timestamp) FROM rsup_supply WHERE timestamp <= ?)
      ORDER BY CAST(cumulative_supply AS REAL) ASC
      LIMIT 1
    `);
    stmt.bind([timestamp]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as unknown as RSUPSupplyRow;
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  // ===========================================================================
  // RSUP PRICE METHODS
  // ===========================================================================

  insertRSUPPrice(timestamp: number, priceUsd: number, source: string): void {
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO rsup_prices
      (timestamp, price_usd, source)
      VALUES (?, ?, ?)`,
      [timestamp, priceUsd, source]
    );
    this.save();
  }

  getLatestRSUPPrice(): { timestamp: number; price_usd: number; source: string } | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT * FROM rsup_prices
      ORDER BY timestamp DESC
      LIMIT 1
    `);
    if (stmt.step()) {
      const row = stmt.getAsObject() as { timestamp: number; price_usd: number; source: string };
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  getRSUPPriceAt(timestamp: number): { price_usd: number } | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT price_usd FROM rsup_prices
      WHERE timestamp <= ?
      ORDER BY timestamp DESC
      LIMIT 1
    `);
    stmt.bind([timestamp]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as { price_usd: number };
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  getAverageRSUPPrice(startTime: number, endTime: number): number | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT AVG(price_usd) as avg_price, COUNT(*) as count
      FROM rsup_prices
      WHERE timestamp >= ? AND timestamp <= ?
    `);
    stmt.bind([startTime, endTime]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as { avg_price: number | null; count: number };
      stmt.free();
      if (row.count === 0 || row.avg_price === null) return undefined;
      return row.avg_price;
    }
    stmt.free();
    return undefined;
  }

  // ===========================================================================
  // RECEIVER METADATA METHODS
  // ===========================================================================

  insertReceiverMetadata(
    receiverAddress: string,
    name: string,
    type: string,
    description?: string
  ): void {
    const key = receiverAddress.toLowerCase();
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO receiver_metadata
      (receiver_address, receiver_name, receiver_type, description)
      VALUES (?, ?, ?, ?)`,
      [key, name, type, description ?? null]
    );
    // Invalidate cache for this address
    this.receiverMetadataCache.delete(key);
    this.save();
  }

  getReceiverMetadata(receiverAddress: string): {
    receiver_name: string;
    receiver_type: string;
    description: string | null;
  } | undefined {
    const key = receiverAddress.toLowerCase();
    if (this.receiverMetadataCache.has(key)) {
      return this.receiverMetadataCache.get(key);
    }

    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT receiver_name, receiver_type, description
      FROM receiver_metadata
      WHERE receiver_address = ?
    `);
    stmt.bind([key]);
    let result: { receiver_name: string; receiver_type: string; description: string | null } | undefined;
    if (stmt.step()) {
      result = stmt.getAsObject() as {
        receiver_name: string;
        receiver_type: string;
        description: string | null;
      };
    }
    stmt.free();
    this.receiverMetadataCache.set(key, result);
    return result;
  }

  getAllReceiverMetadata(): Array<{
    receiver_address: string;
    receiver_name: string;
    receiver_type: string;
    description: string | null;
  }> {
    const db = this.getDb();
    const stmt = db.prepare(`SELECT * FROM receiver_metadata`);
    const results: Array<{
      receiver_address: string;
      receiver_name: string;
      receiver_type: string;
      description: string | null;
    }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as {
        receiver_address: string;
        receiver_name: string;
        receiver_type: string;
        description: string | null;
      };
      results.push(row);
    }
    stmt.free();
    return results;
  }

  /**
   * Get total interest earned per pair in a time period.
   * Uses pre-aggregated daily totals for performance (reads ~365 rows/year
   * instead of millions). Falls back to raw events if daily totals are empty.
   */
  getTotalInterestByPair(startTime?: number, endTime?: number): Map<string, bigint> {
    const db = this.getDb();

    // Try daily totals first
    const hasDailyTotals = this.hasInterestDailyTotals();
    if (hasDailyTotals) {
      let sql = `SELECT pair_address, total_interest FROM interest_daily_totals WHERE 1=1`;
      const params: number[] = [];

      if (startTime !== undefined) {
        // Include the day containing startTime
        const startDay = Math.floor(startTime / 86400) * 86400;
        sql += ` AND day_timestamp >= ?`;
        params.push(startDay);
      }
      if (endTime !== undefined) {
        const endDay = Math.floor(endTime / 86400) * 86400;
        sql += ` AND day_timestamp <= ?`;
        params.push(endDay);
      }

      const stmt = db.prepare(sql);
      if (params.length > 0) stmt.bind(params);

      const results = new Map<string, bigint>();
      while (stmt.step()) {
        const row = stmt.getAsObject() as { pair_address: string; total_interest: string };
        const current = results.get(row.pair_address) || BigInt(0);
        results.set(row.pair_address, current + BigInt(row.total_interest));
      }
      stmt.free();
      return results;
    }

    // Fallback: read raw events (slow for large datasets)
    let sql = `
      SELECT pair_address, interest_earned
      FROM interest_rates
      WHERE 1=1
    `;
    const params: number[] = [];

    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }

    const stmt = db.prepare(sql);
    if (params.length > 0) stmt.bind(params);

    const results = new Map<string, bigint>();
    while (stmt.step()) {
      const row = stmt.getAsObject() as { pair_address: string; interest_earned: string };
      const current = results.get(row.pair_address) || BigInt(0);
      results.set(row.pair_address, current + BigInt(row.interest_earned));
    }
    stmt.free();
    return results;
  }

  /**
   * Check if the interest_daily_totals table has any data.
   */
  private hasInterestDailyTotals(): boolean {
    const db = this.getDb();
    const stmt = db.prepare(`SELECT COUNT(*) as count FROM interest_daily_totals`);
    stmt.step();
    const result = stmt.getAsObject() as { count: number };
    stmt.free();
    return result.count > 0;
  }

  /**
   * Rebuild the interest_daily_totals materialized table from raw interest_rates.
   * Groups interest_earned by (pair_address, day) and sums as BigInt.
   * Should be called after syncing new interest rate events.
   */
  rebuildInterestDailyTotals(): void {
    const db = this.getDb();

    // Clear existing daily totals
    db.run(`DELETE FROM interest_daily_totals`);

    // Read all interest_rates ordered by pair and day, sum BigInts in JS
    const stmt = db.prepare(`
      SELECT pair_address, timestamp, interest_earned
      FROM interest_rates
      ORDER BY pair_address, timestamp
    `);

    // Accumulate per (pair, day)
    const dailyTotals = new Map<string, { total: bigint; count: number }>();

    while (stmt.step()) {
      const row = stmt.getAsObject() as {
        pair_address: string;
        timestamp: number;
        interest_earned: string;
      };
      const dayTs = Math.floor(row.timestamp / 86400) * 86400;
      const key = `${row.pair_address}|${dayTs}`;
      const existing = dailyTotals.get(key);
      if (existing) {
        existing.total += BigInt(row.interest_earned);
        existing.count++;
      } else {
        dailyTotals.set(key, { total: BigInt(row.interest_earned), count: 1 });
      }
    }
    stmt.free();

    // Batch insert
    for (const [key, data] of dailyTotals) {
      const [pairAddress, dayTsStr] = key.split('|');
      db.run(
        `INSERT OR REPLACE INTO interest_daily_totals
        (pair_address, day_timestamp, total_interest, event_count)
        VALUES (?, ?, ?, ?)`,
        [pairAddress, parseInt(dayTsStr), data.total.toString(), data.count]
      );
    }

    this.save();
  }

  // ===========================================================================
  // BORROW/REPAY EVENT METHODS
  // ===========================================================================

  insertBorrowEvents(events: BorrowEvent[]): void {
    const db = this.getDb();
    for (const event of events) {
      db.run(
        `INSERT OR REPLACE INTO borrow_events
        (pair_address, block_number, timestamp, tx_hash, event_type, amount)
        VALUES (?, ?, ?, ?, ?, ?)`,
        [
          event.pairAddress.toLowerCase(),
          event.blockNumber,
          event.timestamp,
          event.txHash,
          'borrow',
          event.borrowAmount.toString(),
        ]
      );
    }
    this.save();
  }

  insertRepayEvents(events: RepayEvent[]): void {
    const db = this.getDb();
    for (const event of events) {
      db.run(
        `INSERT OR REPLACE INTO borrow_events
        (pair_address, block_number, timestamp, tx_hash, event_type, amount)
        VALUES (?, ?, ?, ?, ?, ?)`,
        [
          event.pairAddress.toLowerCase(),
          event.blockNumber,
          event.timestamp,
          event.txHash,
          'repay',
          event.amountToRepay.toString(),
        ]
      );
    }
    this.save();
  }

  getBorrowEvents(
    pairAddress: string,
    startTime?: number,
    endTime?: number
  ): BorrowEventRow[] {
    const db = this.getDb();
    let sql = `SELECT * FROM borrow_events WHERE pair_address = ?`;
    const params: (string | number)[] = [pairAddress.toLowerCase()];

    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
    sql += ` ORDER BY timestamp ASC`;

    const stmt = db.prepare(sql);
    stmt.bind(params);

    const results: BorrowEventRow[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as unknown as BorrowEventRow;
      results.push(row);
    }
    stmt.free();
    return results;
  }

  /**
   * Calculate total borrow amount for a pair at a given timestamp.
   * DEPRECATED: Use getArchiveTotalBorrowAt() for accurate results.
   * This reconstructs from events which is fragile and doesn't account for
   * the effect of redemptions on totalBorrow correctly.
   * totalBorrow = Σ borrows - Σ repays - Σ debtReductions + Σ interestEarned
   */
  getTotalBorrowAt(pairAddress: string, timestamp: number): bigint {
    const db = this.getDb();
    const addr = pairAddress.toLowerCase();

    // Sum all borrows before timestamp
    const borrowStmt = db.prepare(`
      SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) as total
      FROM borrow_events
      WHERE pair_address = ? AND event_type = 'borrow' AND timestamp <= ?
    `);
    borrowStmt.bind([addr, timestamp]);
    borrowStmt.step();
    const totalBorrows = BigInt((borrowStmt.getAsObject() as { total: number }).total);
    borrowStmt.free();

    // Sum all repays before timestamp
    const repayStmt = db.prepare(`
      SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) as total
      FROM borrow_events
      WHERE pair_address = ? AND event_type = 'repay' AND timestamp <= ?
    `);
    repayStmt.bind([addr, timestamp]);
    repayStmt.step();
    const totalRepays = BigInt((repayStmt.getAsObject() as { total: number }).total);
    repayStmt.free();

    // Sum all debt reductions from redemptions before timestamp
    const redemptionStmt = db.prepare(`
      SELECT COALESCE(SUM(CAST(debt_reduction AS INTEGER)), 0) as total
      FROM redemptions
      WHERE pair_address = ? AND timestamp <= ?
    `);
    redemptionStmt.bind([addr, timestamp]);
    redemptionStmt.step();
    const totalDebtReductions = BigInt((redemptionStmt.getAsObject() as { total: number }).total);
    redemptionStmt.free();

    // Sum all interest earned before timestamp
    const interestStmt = db.prepare(`
      SELECT COALESCE(SUM(CAST(interest_earned AS INTEGER)), 0) as total
      FROM interest_rates
      WHERE pair_address = ? AND timestamp <= ?
    `);
    interestStmt.bind([addr, timestamp]);
    interestStmt.step();
    const totalInterest = BigInt((interestStmt.getAsObject() as { total: number }).total);
    interestStmt.free();

    // totalBorrow = borrows - repays - debtReductions + interest
    const totalBorrow = totalBorrows - totalRepays - totalDebtReductions + totalInterest;

    // Ensure non-negative
    return totalBorrow > 0n ? totalBorrow : 0n;
  }

  // ===========================================================================
  // ARCHIVE TOTAL BORROW METHODS
  // ===========================================================================

  /**
   * Get redemptions that don't have total_borrow_at_event populated.
   * Used by the backfill command.
   */
  getRedemptionsMissingTotalBorrow(): Array<{
    id: number;
    pair_address: string;
    block_number: number;
    timestamp: number;
  }> {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT id, pair_address, block_number, timestamp
      FROM redemptions
      WHERE total_borrow_at_event IS NULL
      ORDER BY block_number ASC
    `);

    const results: Array<{
      id: number;
      pair_address: string;
      block_number: number;
      timestamp: number;
    }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as {
        id: number;
        pair_address: string;
        block_number: number;
        timestamp: number;
      };
      results.push(row);
    }
    stmt.free();
    return results;
  }

  /**
   * Update a redemption's total_borrow_at_event value.
   * Called after fetching totalBorrow from archive RPC.
   */
  updateRedemptionTotalBorrow(redemptionId: number, totalBorrow: string): void {
    const db = this.getDb();
    db.run(
      `UPDATE redemptions SET total_borrow_at_event = ? WHERE id = ?`,
      [totalBorrow, redemptionId]
    );
    this.save();
  }

  /**
   * Get the archive-fetched totalBorrow for a redemption.
   * Returns the value from the total_borrow_at_event column, or falls back
   * to the event-reconstructed estimate if archive data is not available.
   */
  getArchiveTotalBorrowAt(pairAddress: string, blockNumber: number): bigint | null {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT total_borrow_at_event
      FROM redemptions
      WHERE pair_address = ? AND block_number = ? AND total_borrow_at_event IS NOT NULL
      LIMIT 1
    `);
    stmt.bind([pairAddress.toLowerCase(), blockNumber]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as { total_borrow_at_event: string };
      stmt.free();
      return BigInt(row.total_borrow_at_event);
    }
    stmt.free();
    return null;
  }

  /**
   * Check if all redemptions for a pair have archive totalBorrow data.
   */
  hasCompleteTotalBorrowData(pairAddress: string): boolean {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT COUNT(*) as missing
      FROM redemptions
      WHERE pair_address = ? AND total_borrow_at_event IS NULL
    `);
    stmt.bind([pairAddress.toLowerCase()]);
    stmt.step();
    const result = stmt.getAsObject() as { missing: number };
    stmt.free();
    return result.missing === 0;
  }

  // ===========================================================================
  // DAILY TOTAL BORROW SNAPSHOT METHODS
  // ===========================================================================

  /**
   * Insert a daily totalBorrow snapshot.
   */
  insertTotalBorrowSnapshot(
    pairAddress: string,
    blockNumber: number,
    timestamp: number,
    totalBorrow: string
  ): void {
    const db = this.getDb();
    db.run(
      `INSERT OR REPLACE INTO pair_total_borrow
      (pair_address, block_number, timestamp, total_borrow)
      VALUES (?, ?, ?, ?)`,
      [pairAddress.toLowerCase(), blockNumber, timestamp, totalBorrow]
    );
  }

  /**
   * Batch insert totalBorrow snapshots (call save() once at end).
   */
  insertTotalBorrowSnapshots(
    snapshots: Array<{
      pairAddress: string;
      blockNumber: number;
      timestamp: number;
      totalBorrow: string;
    }>
  ): void {
    const db = this.getDb();
    for (const s of snapshots) {
      db.run(
        `INSERT OR REPLACE INTO pair_total_borrow
        (pair_address, block_number, timestamp, total_borrow)
        VALUES (?, ?, ?, ?)`,
        [s.pairAddress.toLowerCase(), s.blockNumber, s.timestamp, s.totalBorrow]
      );
    }
    this.save();
  }

  /**
   * Get the latest totalBorrow snapshot for a pair.
   * Used for incremental sync (resume from last snapshot date).
   */
  getLatestTotalBorrowSnapshot(pairAddress: string): {
    timestamp: number;
    block_number: number;
    total_borrow: string;
  } | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT timestamp, block_number, total_borrow
      FROM pair_total_borrow
      WHERE pair_address = ?
      ORDER BY timestamp DESC
      LIMIT 1
    `);
    stmt.bind([pairAddress.toLowerCase()]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as {
        timestamp: number;
        block_number: number;
        total_borrow: string;
      };
      stmt.free();
      return row;
    }
    stmt.free();
    return undefined;
  }

  /**
   * Get totalBorrow at a specific timestamp (closest snapshot <= timestamp).
   * Used as denominator for emissions APY calculation.
   */
  getTotalBorrowSnapshotAt(pairAddress: string, timestamp: number): bigint | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT total_borrow FROM pair_total_borrow
      WHERE pair_address = ? AND timestamp <= ?
      ORDER BY timestamp DESC
      LIMIT 1
    `);
    stmt.bind([pairAddress.toLowerCase(), timestamp]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as { total_borrow: string };
      stmt.free();
      return BigInt(row.total_borrow);
    }
    stmt.free();
    return undefined;
  }

  /**
   * Get average totalBorrow over a time period for a pair.
   * Uses time-weighted average of daily snapshots.
   */
  getAverageTotalBorrow(
    pairAddress: string,
    startTime: number,
    endTime: number
  ): bigint | undefined {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT timestamp, total_borrow FROM pair_total_borrow
      WHERE pair_address = ? AND timestamp >= ? AND timestamp <= ?
      ORDER BY timestamp ASC
    `);
    stmt.bind([pairAddress.toLowerCase(), startTime, endTime]);

    const snapshots: Array<{ timestamp: number; totalBorrow: bigint }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as { timestamp: number; total_borrow: string };
      snapshots.push({ timestamp: row.timestamp, totalBorrow: BigInt(row.total_borrow) });
    }
    stmt.free();

    if (snapshots.length === 0) {
      return undefined;
    }

    if (snapshots.length === 1) {
      return snapshots[0].totalBorrow;
    }

    // Time-weighted average
    let weightedSum = 0;
    let totalDuration = 0;
    for (let i = 0; i < snapshots.length; i++) {
      const start = snapshots[i].timestamp;
      const end = i < snapshots.length - 1 ? snapshots[i + 1].timestamp : endTime;
      const duration = end - start;
      weightedSum += Number(snapshots[i].totalBorrow) * duration;
      totalDuration += duration;
    }

    return totalDuration > 0 ? BigInt(Math.floor(weightedSum / totalDuration)) : snapshots[0].totalBorrow;
  }

  /**
   * Get all existing snapshot timestamps for a pair.
   * Used for gap-aware sync — returns a Set so we can quickly check which dates are missing.
   */
  getExistingTotalBorrowTimestamps(pairAddress: string): Set<number> {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT timestamp FROM pair_total_borrow
      WHERE pair_address = ?
    `);
    stmt.bind([pairAddress.toLowerCase()]);

    const timestamps = new Set<number>();
    while (stmt.step()) {
      const row = stmt.getAsObject() as { timestamp: number };
      timestamps.add(row.timestamp);
    }
    stmt.free();
    return timestamps;
  }

  /**
   * Get snapshot count for a pair (for progress reporting).
   */
  getTotalBorrowSnapshotCount(pairAddress: string): number {
    const db = this.getDb();
    const stmt = db.prepare(`
      SELECT COUNT(*) as count FROM pair_total_borrow WHERE pair_address = ?
    `);
    stmt.bind([pairAddress.toLowerCase()]);
    stmt.step();
    const result = stmt.getAsObject() as { count: number };
    stmt.free();
    return result.count;
  }
}
