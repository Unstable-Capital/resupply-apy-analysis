import { ethers } from 'ethers';
import https from 'https';
import { DatabaseClient } from '../db/client';
import {
  PROTOCOL_CONTRACTS,
  TOPICS,
  eventInterfaces,
} from '../config/contracts';
import {
  EmissionsRateUpdatedEvent,
  EmissionsAllocatedEvent,
  RSUPTransferEvent,
} from '../types';

// Etherscan V2 API - requires chainid parameter
const ETHERSCAN_API_BASE = 'https://api.etherscan.io/v2/api';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

interface EtherscanLogResult {
  status: string;
  message: string;
  result: EtherscanLog[] | string;
}

interface EtherscanLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  timeStamp: string;
  gasPrice: string;
  gasUsed: string;
  logIndex: string;
  transactionHash: string;
  transactionIndex: string;
}

export class EtherscanFetcher {
  private apiKey: string;
  private db: DatabaseClient;

  constructor(apiKey: string, db: DatabaseClient) {
    this.apiKey = apiKey;
    this.db = db;
  }

  /**
   * Make HTTPS request with IPv4 preference
   */
  private httpsGet(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const request = https.get(url, { family: 4 }, (response) => {
        let data = '';
        response.on('data', (chunk) => { data += chunk; });
        response.on('end', () => resolve(data));
      });
      request.on('error', reject);
      request.setTimeout(30000, () => {
        request.destroy();
        reject(new Error('Request timeout'));
      });
    });
  }

  /**
   * Fetch logs from Etherscan API with retry logic
   */
  private async fetchLogs(
    address: string,
    topic0: string,
    topic1?: string,
    fromBlock: number = 0,
    toBlock: string = 'latest',
    retries: number = 3
  ): Promise<EtherscanLog[]> {
    const params = new URLSearchParams({
      chainid: '1', // Ethereum mainnet
      module: 'logs',
      action: 'getLogs',
      address: address,
      topic0: topic0,
      fromBlock: fromBlock.toString(),
      toBlock: toBlock,
      apikey: this.apiKey,
    });

    if (topic1) {
      params.set('topic1', topic1);
      params.set('topic0_1_opr', 'and');
    }

    const url = `${ETHERSCAN_API_BASE}?${params}`;

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        // Rate limiting - Etherscan free tier is 5 calls/sec
        await this.delay(250);

        const responseText = await this.httpsGet(url);
        const data = JSON.parse(responseText) as EtherscanLogResult;

        if (data.status !== '1') {
          if (data.message === 'No records found') {
            return [];
          }
          throw new Error(`Etherscan API error: ${data.message} - ${data.result}`);
        }

        return data.result as EtherscanLog[];
      } catch (error) {
        console.log(`  Attempt ${attempt}/${retries} failed: ${(error as Error).message}`);
        if (attempt === retries) {
          throw error;
        }
        // Exponential backoff
        await this.delay(1000 * attempt);
      }
    }

    return [];
  }

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Sync EmissionsRateUpdated events
   */
  async syncEmissionsRateUpdates(fromBlock?: number): Promise<{
    count: number;
    lastBlock: number;
  }> {
    console.log('Fetching EmissionsRateUpdated events from Etherscan...');

    const logs = await this.fetchLogs(
      PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER,
      TOPICS.EmissionsRateUpdated,
      undefined,
      fromBlock
    );

    console.log(`Fetched ${logs.length} EmissionsRateUpdated events`);

    const events: EmissionsRateUpdatedEvent[] = [];
    let lastBlock = fromBlock ?? 0;

    for (const log of logs) {
      const decoded = eventInterfaces.EmissionsRateUpdated.parseLog({
        topics: log.topics,
        data: log.data,
      });

      if (decoded) {
        const blockNumber = parseInt(log.blockNumber, 16);
        lastBlock = Math.max(lastBlock, blockNumber);

        events.push({
          blockNumber,
          timestamp: parseInt(log.timeStamp, 16),
          txHash: log.transactionHash,
          oldRate: BigInt(decoded.args[0]),
          newRate: BigInt(decoded.args[1]),
        });
      }
    }

    if (events.length > 0) {
      this.db.insertEmissionRates(events);
    }

    this.db.updateSyncState('emissions_rate_etherscan', lastBlock);

    return { count: events.length, lastBlock };
  }

  /**
   * Sync EmissionsAllocated events
   */
  async syncEmissionsAllocated(fromBlock?: number): Promise<{
    count: number;
    lastBlock: number;
  }> {
    console.log('Fetching EmissionsAllocated events from Etherscan...');

    const logs = await this.fetchLogs(
      PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER,
      TOPICS.EmissionsAllocated,
      undefined,
      fromBlock
    );

    console.log(`Fetched ${logs.length} EmissionsAllocated events`);

    const events: EmissionsAllocatedEvent[] = [];
    let lastBlock = fromBlock ?? 0;

    for (const log of logs) {
      const decoded = eventInterfaces.EmissionsAllocated.parseLog({
        topics: log.topics,
        data: log.data,
      });

      if (decoded) {
        const blockNumber = parseInt(log.blockNumber, 16);
        lastBlock = Math.max(lastBlock, blockNumber);

        // receiver is indexed (topics[1])
        const receiver = log.topics[1]
          ? ethers.getAddress('0x' + log.topics[1].slice(26))
          : decoded.args[0];

        events.push({
          blockNumber,
          timestamp: parseInt(log.timeStamp, 16),
          txHash: log.transactionHash,
          receiver,
          amount: BigInt(decoded.args[1]),
        });
      }
    }

    if (events.length > 0) {
      this.db.insertEmissionsAllocated(events);
    }

    this.db.updateSyncState('emissions_allocated_etherscan', lastBlock);

    return { count: events.length, lastBlock };
  }

  /**
   * Sync RSUP mint events (Transfer from zero address)
   */
  async syncRSUPMints(fromBlock?: number): Promise<{
    count: number;
    lastBlock: number;
  }> {
    console.log('Fetching RSUP mint events from Etherscan...');

    // topic1 = from address (indexed), padded zero address
    const zeroAddressPadded = '0x' + ZERO_ADDRESS.slice(2).padStart(64, '0');

    const logs = await this.fetchLogs(
      PROTOCOL_CONTRACTS.RSUP_TOKEN,
      TOPICS.Transfer,
      zeroAddressPadded,
      fromBlock
    );

    console.log(`Fetched ${logs.length} RSUP mint events`);

    const events: RSUPTransferEvent[] = [];
    let lastBlock = fromBlock ?? 0;

    for (const log of logs) {
      const decoded = eventInterfaces.Transfer.parseLog({
        topics: log.topics,
        data: log.data,
      });

      if (decoded) {
        const blockNumber = parseInt(log.blockNumber, 16);
        lastBlock = Math.max(lastBlock, blockNumber);

        const to = log.topics[2]
          ? ethers.getAddress('0x' + log.topics[2].slice(26))
          : decoded.args[1];

        events.push({
          blockNumber,
          timestamp: parseInt(log.timeStamp, 16),
          txHash: log.transactionHash,
          from: ZERO_ADDRESS,
          to,
          value: BigInt(decoded.args[2]),
        });
      }
    }

    if (events.length > 0) {
      this.db.insertRSUPMints(events);
    }

    this.db.updateSyncState('rsup_mints_etherscan', lastBlock);

    return { count: events.length, lastBlock };
  }

  /**
   * Sync all emissions-related events
   */
  async syncAll(fromBlock?: number): Promise<{
    rateUpdates: number;
    allocations: number;
    mints: number;
    lastBlock: number;
  }> {
    const rateResult = await this.syncEmissionsRateUpdates(fromBlock);
    const allocResult = await this.syncEmissionsAllocated(fromBlock);
    const mintResult = await this.syncRSUPMints(fromBlock);

    const lastBlock = Math.max(
      rateResult.lastBlock,
      allocResult.lastBlock,
      mintResult.lastBlock
    );

    return {
      rateUpdates: rateResult.count,
      allocations: allocResult.count,
      mints: mintResult.count,
      lastBlock,
    };
  }
}

/**
 * Create Etherscan fetcher from environment
 */
export function createEtherscanFetcherFromEnv(db: DatabaseClient): EtherscanFetcher {
  const apiKey = process.env.ETHERSCAN_API_KEY;
  if (!apiKey) {
    throw new Error('ETHERSCAN_API_KEY not set in environment');
  }
  return new EtherscanFetcher(apiKey, db);
}
