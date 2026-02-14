import { ethers } from 'ethers';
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
  ReceiverWeightsSetEvent,
} from '../types';

// EmissionsController ABI (view functions + events)
const EMISSIONS_CONTROLLER_ABI = [
  'function emissionsRate() view returns (uint256)',
  'function getEpoch() view returns (uint256)',
  'function epochLength() view returns (uint256)',
  'function getSchedule() view returns (uint256[])',
  'function tailRate() view returns (uint256)',
  'function nextReceiverId() view returns (uint256)',
  'function idToReceiver(uint256 id) view returns (bool active, address receiver, uint24 weight)',
  'function allocated(address receiver) view returns (uint56 lastAllocEpoch, uint200 amount)',
  'function startTime() view returns (uint256)',
  'function lastEmissionsUpdate() view returns (uint256)',
  'function unallocated() view returns (uint256)',
  'event EmissionsRateUpdated(uint256 indexed epoch, uint256 rate)',
  'event EmissionsAllocated(address indexed receiver, uint256 indexed epoch, bool indexed unallocated, uint256 amount)',
  'event ReceiverAdded(uint256 indexed id, address indexed receiver)',
  'event ReceiverWeightsSet(uint256[] receiverIds, uint256[] weights)',
];

// RSUP Token ABI
const RSUP_TOKEN_ABI = [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export interface EmissionsState {
  currentRate: bigint;
  currentEpoch: number;
  epochLength: number;
  schedule: bigint[];
  tailRate: bigint;
  startTime: number;
  lastUpdate: number;
  unallocated: bigint;
  receivers: ReceiverInfo[];
}

export interface ReceiverInfo {
  id: number;
  address: string;
  weight: number;
  active: boolean;
  allocatedAmount: bigint;
  lastAllocEpoch: number;
}

export class RPCEmissionsFetcher {
  private provider: ethers.JsonRpcProvider;
  private db: DatabaseClient;
  private emissionsController: ethers.Contract;
  private rsupToken: ethers.Contract;

  constructor(rpcUrl: string, db: DatabaseClient) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
    this.db = db;

    this.emissionsController = new ethers.Contract(
      PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER,
      EMISSIONS_CONTROLLER_ABI,
      this.provider
    );

    this.rsupToken = new ethers.Contract(
      PROTOCOL_CONTRACTS.RSUP_TOKEN,
      RSUP_TOKEN_ABI,
      this.provider
    );
  }

  /**
   * Get current emissions state from contract
   */
  async getCurrentState(): Promise<EmissionsState> {
    const [
      currentRate,
      currentEpoch,
      epochLength,
      schedule,
      tailRate,
      startTime,
      lastUpdate,
      unallocated,
      nextReceiverId,
    ] = await Promise.all([
      this.emissionsController.emissionsRate(),
      this.emissionsController.getEpoch(),
      this.emissionsController.epochLength(),
      this.emissionsController.getSchedule(),
      this.emissionsController.tailRate(),
      this.emissionsController.startTime(),
      this.emissionsController.lastEmissionsUpdate(),
      this.emissionsController.unallocated(),
      this.emissionsController.nextReceiverId(),
    ]);

    // Fetch all receivers
    const receivers: ReceiverInfo[] = [];
    const receiverCount = Number(nextReceiverId);

    for (let i = 0; i < receiverCount; i++) {
      const [active, address, weight] = await this.emissionsController.idToReceiver(i);
      const [lastAllocEpoch, allocatedAmount] = await this.emissionsController.allocated(address);

      receivers.push({
        id: i,
        address,
        weight: Number(weight),
        active,
        allocatedAmount: BigInt(allocatedAmount),
        lastAllocEpoch: Number(lastAllocEpoch),
      });
    }

    return {
      currentRate: BigInt(currentRate),
      currentEpoch: Number(currentEpoch),
      epochLength: Number(epochLength),
      schedule: schedule.map((s: bigint) => BigInt(s)),
      tailRate: BigInt(tailRate),
      startTime: Number(startTime),
      lastUpdate: Number(lastUpdate),
      unallocated: BigInt(unallocated),
      receivers,
    };
  }

  /**
   * Get current RSUP total supply
   */
  async getRSUPSupply(): Promise<bigint> {
    return this.rsupToken.totalSupply();
  }

  /**
   * Fetch logs in chunks to handle RPC provider block range limits
   */
  private async getLogsInChunks(
    filter: { address: string; topics: string[]; fromBlock: number; toBlock: number },
    chunkSize: number = 10000
  ): Promise<ethers.Log[]> {
    const allLogs: ethers.Log[] = [];
    let currentFrom = filter.fromBlock;

    while (currentFrom <= filter.toBlock) {
      const currentTo = Math.min(currentFrom + chunkSize - 1, filter.toBlock);

      try {
        const logs = await this.provider.getLogs({
          ...filter,
          fromBlock: currentFrom,
          toBlock: currentTo,
        });
        allLogs.push(...logs);

        if (currentTo < filter.toBlock) {
          process.stdout.write(`\r  Fetched blocks ${currentFrom} - ${currentTo} (${allLogs.length} events so far)`);
        }
      } catch (error: any) {
        // If chunk is too large, reduce size and retry
        if (error.message?.includes('block range') || error.code === -32600) {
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

    console.log(''); // newline after progress
    return allLogs;
  }

  /**
   * Sync historical emissions events from RPC
   */
  async syncEmissionsEvents(fromBlock?: number): Promise<{
    rateUpdates: number;
    allocations: number;
    lastBlock: number;
  }> {
    const currentBlock = await this.provider.getBlockNumber();
    // EmissionsController deployed around block 21700000 (March 2025)
    const startBlock = fromBlock ?? 21700000;

    console.log(`Fetching EmissionsRateUpdated events (blocks ${startBlock} to ${currentBlock})...`);

    const rateLogs = await this.getLogsInChunks({
      address: PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER,
      topics: [TOPICS.EmissionsRateUpdated],
      fromBlock: startBlock,
      toBlock: currentBlock,
    });
    console.log(`Found ${rateLogs.length} EmissionsRateUpdated events`);

    const rateEvents: EmissionsRateUpdatedEvent[] = [];
    for (const log of rateLogs) {
      const block = await this.provider.getBlock(log.blockNumber);
      const decoded = eventInterfaces.EmissionsRateUpdated.parseLog({
        topics: log.topics as string[],
        data: log.data,
      });

      if (decoded && block) {
        // ABI: EmissionsRateUpdated(uint256 indexed epoch, uint256 rate)
        // Map epoch → oldRate, rate → newRate to fit existing DB schema
        rateEvents.push({
          blockNumber: log.blockNumber,
          timestamp: block.timestamp,
          txHash: log.transactionHash,
          oldRate: BigInt(decoded.args[0]),  // epoch
          newRate: BigInt(decoded.args[1]),  // rate
        });
      }
    }

    if (rateEvents.length > 0) {
      this.db.insertEmissionRates(rateEvents);
    }

    console.log(`Fetching EmissionsAllocated events (blocks ${startBlock} to ${currentBlock})...`);

    const allocLogs = await this.getLogsInChunks({
      address: PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER,
      topics: [TOPICS.EmissionsAllocated],
      fromBlock: startBlock,
      toBlock: currentBlock,
    });
    console.log(`Found ${allocLogs.length} EmissionsAllocated events`);

    const allocEvents: EmissionsAllocatedEvent[] = [];
    for (const log of allocLogs) {
      const block = await this.provider.getBlock(log.blockNumber);
      const decoded = eventInterfaces.EmissionsAllocated.parseLog({
        topics: log.topics as string[],
        data: log.data,
      });

      if (decoded && block) {
        // ABI: EmissionsAllocated(address indexed receiver, uint256 indexed epoch, bool indexed unallocated, uint256 amount)
        allocEvents.push({
          blockNumber: log.blockNumber,
          timestamp: block.timestamp,
          txHash: log.transactionHash,
          receiver: decoded.args[0],  // receiver (indexed)
          amount: BigInt(decoded.args[3]),  // amount (4th param, in data)
        });
      }
    }

    if (allocEvents.length > 0) {
      this.db.insertEmissionsAllocated(allocEvents);
    }

    // Update sync state
    this.db.updateSyncState('emissions_controller_rpc', currentBlock);

    return {
      rateUpdates: rateEvents.length,
      allocations: allocEvents.length,
      lastBlock: currentBlock,
    };
  }

  /**
   * Sync receiver weight change events from RPC
   */
  async syncReceiverWeights(fromBlock?: number): Promise<{
    weightUpdates: number;
    lastBlock: number;
  }> {
    const currentBlock = await this.provider.getBlockNumber();
    // EmissionsController deployed around block 21700000 (March 2025)
    const startBlock = fromBlock ?? 21700000;

    console.log(`Fetching ReceiverWeightsSet events (blocks ${startBlock} to ${currentBlock})...`);

    const weightLogs = await this.getLogsInChunks({
      address: PROTOCOL_CONTRACTS.EMISSIONS_CONTROLLER,
      topics: [TOPICS.ReceiverWeightsSet],
      fromBlock: startBlock,
      toBlock: currentBlock,
    });
    console.log(`Found ${weightLogs.length} ReceiverWeightsSet events`);

    const weightEvents: ReceiverWeightsSetEvent[] = [];
    for (const log of weightLogs) {
      const block = await this.provider.getBlock(log.blockNumber);
      const decoded = eventInterfaces.ReceiverWeightsSet.parseLog({
        topics: log.topics as string[],
        data: log.data,
      });

      if (decoded && block) {
        // ABI: ReceiverWeightsSet(uint256[] receiverIds, uint256[] weights)
        // Need to resolve IDs to addresses via idToReceiver() calls
        const receiverIds = (decoded.args[0] as bigint[]).map(id => Number(id));
        const weights = (decoded.args[1] as bigint[]).map(w => BigInt(w));

        const receivers: string[] = [];
        for (const id of receiverIds) {
          try {
            const [, address] = await this.emissionsController.idToReceiver(id);
            receivers.push((address as string).toLowerCase());
          } catch {
            console.warn(`  Warning: Could not resolve receiver ID ${id}`);
            receivers.push(`unknown-id-${id}`);
          }
        }

        weightEvents.push({
          blockNumber: log.blockNumber,
          timestamp: block.timestamp,
          txHash: log.transactionHash,
          receivers,
          weights,
        });
      }
    }

    if (weightEvents.length > 0) {
      this.db.insertReceiverWeights(weightEvents);
    }

    // Update sync state
    this.db.updateSyncState('receiver_weights_rpc', currentBlock);

    return {
      weightUpdates: weightEvents.length,
      lastBlock: currentBlock,
    };
  }

  /**
   * Sync RSUP mint events from RPC
   */
  async syncRSUPMints(fromBlock?: number): Promise<{
    mints: number;
    lastBlock: number;
  }> {
    const currentBlock = await this.provider.getBlockNumber();
    // RSUP token deployed around block 21700000 (March 2025)
    const startBlock = fromBlock ?? 21700000;

    console.log(`Fetching RSUP mint events (blocks ${startBlock} to ${currentBlock})...`);

    const mintLogs = await this.getLogsInChunks({
      address: PROTOCOL_CONTRACTS.RSUP_TOKEN,
      topics: [
        TOPICS.Transfer,
        ethers.zeroPadValue(ZERO_ADDRESS, 32), // from = 0x0
      ],
      fromBlock: startBlock,
      toBlock: currentBlock,
    });
    console.log(`Found ${mintLogs.length} RSUP mint events`);

    const mintEvents: RSUPTransferEvent[] = [];
    for (const log of mintLogs) {
      const block = await this.provider.getBlock(log.blockNumber);
      const decoded = eventInterfaces.Transfer.parseLog({
        topics: log.topics as string[],
        data: log.data,
      });

      if (decoded && block) {
        const to = log.topics[2]
          ? ethers.getAddress('0x' + log.topics[2].slice(26))
          : decoded.args[1];

        mintEvents.push({
          blockNumber: log.blockNumber,
          timestamp: block.timestamp,
          txHash: log.transactionHash,
          from: ZERO_ADDRESS,
          to,
          value: BigInt(decoded.args[2]),
        });
      }
    }

    if (mintEvents.length > 0) {
      this.db.insertRSUPMints(mintEvents);
    }

    // Update sync state
    this.db.updateSyncState('rsup_token_rpc', currentBlock);

    return {
      mints: mintEvents.length,
      lastBlock: currentBlock,
    };
  }

  /**
   * Calculate current emissions APY for a receiver (pair)
   * Requires: TVL of the pair, RSUP price
   */
  calculateEmissionsAPY(
    receiverWeight: number,
    totalWeight: number,
    emissionsRate: bigint,
    epochLength: number,
    rsupPrice: number,
    pairTVL: number
  ): number {
    if (totalWeight === 0 || pairTVL === 0) return 0;

    // Emissions per year for this receiver
    const epochsPerYear = (365.25 * 24 * 60 * 60) / epochLength;
    const shareOfEmissions = receiverWeight / totalWeight;
    const emissionsPerEpoch = Number(emissionsRate) / 1e18;
    const yearlyEmissions = emissionsPerEpoch * epochsPerYear * shareOfEmissions;

    // Value of emissions in USD
    const yearlyEmissionsUSD = yearlyEmissions * rsupPrice;

    // APY = yearly emissions value / TVL
    return (yearlyEmissionsUSD / pairTVL) * 100;
  }

  /**
   * Format emissions state for display
   */
  static formatState(state: EmissionsState): string {
    const lines: string[] = [];

    lines.push('=== Emissions Controller State ===');
    lines.push(`Current Rate: ${(Number(state.currentRate) / 1e18).toFixed(4)} RSUP/epoch`);
    lines.push(`Current Epoch: ${state.currentEpoch}`);
    lines.push(`Epoch Length: ${state.epochLength} seconds (${(state.epochLength / 86400).toFixed(1)} days)`);
    lines.push(`Tail Rate: ${(Number(state.tailRate) / 1e18).toFixed(4)} RSUP/epoch`);
    lines.push(`Unallocated: ${(Number(state.unallocated) / 1e18).toLocaleString()} RSUP`);
    lines.push(`Start Time: ${new Date(state.startTime * 1000).toISOString()}`);
    lines.push(`Last Update: ${new Date(state.lastUpdate * 1000).toISOString()}`);

    lines.push('\n=== Emissions Schedule ===');
    state.schedule.forEach((rate, i) => {
      lines.push(`  Epoch ${i}: ${(Number(rate) / 1e18).toFixed(4)} RSUP`);
    });

    lines.push('\n=== Receivers ===');
    const totalWeight = state.receivers.reduce((sum, r) => sum + r.weight, 0);
    for (const receiver of state.receivers) {
      const pct = totalWeight > 0 ? ((receiver.weight / totalWeight) * 100).toFixed(2) : '0';
      const status = receiver.active ? '✓' : '✗';
      lines.push(`  ${status} ${receiver.address.slice(0, 10)}... weight=${receiver.weight} (${pct}%)`);
      lines.push(`      Allocated: ${(Number(receiver.allocatedAmount) / 1e18).toLocaleString()} RSUP`);
    }

    return lines.join('\n');
  }
}

/**
 * Create RPC emissions fetcher from environment
 */
export function createRPCEmissionsFetcherFromEnv(db: DatabaseClient): RPCEmissionsFetcher {
  const rpcUrl = process.env.ETH_RPC_URL;
  if (!rpcUrl) {
    throw new Error('ETH_RPC_URL not set in environment');
  }
  return new RPCEmissionsFetcher(rpcUrl, db);
}
