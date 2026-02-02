import { ethers } from 'ethers';
import { DatabaseClient } from '../db/client';
import { PROTOCOL_CONTRACTS, PAIRS } from '../config/contracts';

// EmissionsController ABI (view functions only)
const EMISSIONS_CONTROLLER_ABI = [
  'function emissionsRate() view returns (uint256)',
  'function getEpoch() view returns (uint256)',
  'function epochLength() view returns (uint256)',
  'function nextReceiverId() view returns (uint256)',
  'function idToReceiver(uint256 id) view returns (bool active, address receiver, uint24 weight)',
];

// SimpleReceiver ABI
const SIMPLE_RECEIVER_ABI = [
  'function name() view returns (string)',
];

// RSUP Token ABI
const RSUP_TOKEN_ABI = [
  'function totalSupply() view returns (uint256)',
];

// Known receiver types
const RECEIVER_TYPES = {
  DEBT: 'debt',
  INSURANCE: 'insurance',
  INCENTIVES: 'incentives',
  RETENTION: 'retention',
  OTHER: 'other',
} as const;

export interface ReceiverInfo {
  id: number;
  address: string;
  name: string;
  type: string;
  weight: number;
  active: boolean;
  sharePercent: number;
}

export interface EmissionsData {
  currentRateAnnual: number;
  epochLengthDays: number;
  currentEpoch: number;
  totalWeight: number;
  receivers: ReceiverInfo[];
  rsupTotalSupply: number;
  annualRSUPEmissions: number;
  weeklyRSUPEmissions: number;
  debtReceiverShare: number;  // Percentage of emissions going to borrowers
}

export interface PairEmissionsAPY {
  pairAddress: string;
  pairName: string;
  feeShare: number;           // Share of total fees (%)
  weeklyRSUP: number;
  annualRSUP: number;
  emissionsAPY: number;
}

export class EmissionsCalculator {
  private provider: ethers.JsonRpcProvider;
  private db: DatabaseClient;
  private emissionsController: ethers.Contract;
  private rsupToken: ethers.Contract;
  private emissionsData: EmissionsData | null = null;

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
   * Identify receiver type from name
   */
  private getReceiverType(name: string): string {
    const nameLower = name.toLowerCase();
    if (nameLower.includes('debt')) return RECEIVER_TYPES.DEBT;
    if (nameLower.includes('insurance')) return RECEIVER_TYPES.INSURANCE;
    if (nameLower.includes('incentive')) return RECEIVER_TYPES.INCENTIVES;
    if (nameLower.includes('retention')) return RECEIVER_TYPES.RETENTION;
    return RECEIVER_TYPES.OTHER;
  }

  /**
   * Fetch current emissions data from the contract
   */
  async fetchEmissionsData(): Promise<EmissionsData> {
    const [
      emissionsRate,
      currentEpoch,
      epochLength,
      nextReceiverId,
      rsupSupply,
    ] = await Promise.all([
      this.emissionsController.emissionsRate(),
      this.emissionsController.getEpoch(),
      this.emissionsController.epochLength(),
      this.emissionsController.nextReceiverId(),
      this.rsupToken.totalSupply(),
    ]);

    // Fetch all receivers with their names
    const receivers: ReceiverInfo[] = [];
    let totalWeight = 0;
    let debtReceiverWeight = 0;
    const receiverCount = Number(nextReceiverId);

    for (let i = 0; i < receiverCount; i++) {
      const [active, address, weight] = await this.emissionsController.idToReceiver(i);
      const weightNum = Number(weight);
      totalWeight += weightNum;

      // Get receiver name
      let name = 'Unknown';
      try {
        const receiver = new ethers.Contract(address, SIMPLE_RECEIVER_ABI, this.provider);
        name = await receiver.name();
      } catch (e) {
        // Couldn't get name
      }

      const type = this.getReceiverType(name);
      if (type === RECEIVER_TYPES.DEBT) {
        debtReceiverWeight = weightNum;
      }

      // Store receiver metadata
      this.db.insertReceiverMetadata(address, name, type);

      receivers.push({
        id: i,
        address: address.toLowerCase(),
        name,
        type,
        weight: weightNum,
        active,
        sharePercent: 0,
      });
    }

    // Calculate share percentages
    for (const receiver of receivers) {
      receiver.sharePercent = totalWeight > 0 ? (receiver.weight / totalWeight) * 100 : 0;
    }

    const rateAnnual = Number(emissionsRate) / 1e16;
    const epochLengthSec = Number(epochLength);
    const epochLengthDays = epochLengthSec / 86400;
    const rsupSupplyNum = Number(rsupSupply) / 1e18;
    const annualRSUP = rsupSupplyNum * (rateAnnual / 100);
    const weeklyRSUP = annualRSUP / 52;
    const debtReceiverShare = totalWeight > 0 ? (debtReceiverWeight / totalWeight) * 100 : 0;

    this.emissionsData = {
      currentRateAnnual: rateAnnual,
      epochLengthDays,
      currentEpoch: Number(currentEpoch),
      totalWeight,
      receivers,
      rsupTotalSupply: rsupSupplyNum,
      annualRSUPEmissions: annualRSUP,
      weeklyRSUPEmissions: weeklyRSUP,
      debtReceiverShare,
    };

    return this.emissionsData;
  }

  /**
   * Calculate fee share for each pair based on interest earned
   * Uses last 30 days of data by default
   */
  calculatePairFeeShares(days: number = 30): Map<string, number> {
    const endTime = Math.floor(Date.now() / 1000);
    const startTime = endTime - (days * 24 * 60 * 60);

    const interestByPair = this.db.getTotalInterestByPair(startTime, endTime);

    // Calculate total interest across all pairs
    let totalInterest = BigInt(0);
    for (const interest of interestByPair.values()) {
      totalInterest += interest;
    }

    // Calculate each pair's share
    const feeShares = new Map<string, number>();
    for (const [pairAddress, interest] of interestByPair) {
      const share = totalInterest > 0
        ? (Number(interest) / Number(totalInterest)) * 100
        : 0;
      feeShares.set(pairAddress, share);
    }

    return feeShares;
  }

  /**
   * Calculate emissions APY for each pair
   * @param rsupPrice RSUP price in USD
   * @param pairTVLs Map of pair address to TVL in USD
   */
  async calculatePairEmissionsAPY(
    rsupPrice: number,
    pairTVLs: Map<string, number>
  ): Promise<PairEmissionsAPY[]> {
    if (!this.emissionsData) {
      await this.fetchEmissionsData();
    }

    const data = this.emissionsData!;
    const feeShares = this.calculatePairFeeShares();

    // Calculate total debt receiver emissions
    const debtReceiverWeeklyRSUP = data.weeklyRSUPEmissions * (data.debtReceiverShare / 100);
    const debtReceiverAnnualRSUP = data.annualRSUPEmissions * (data.debtReceiverShare / 100);

    const results: PairEmissionsAPY[] = [];

    for (const [, pairConfig] of Object.entries(PAIRS)) {
      const pairAddress = pairConfig.address.toLowerCase();
      const tvl = pairTVLs.get(pairAddress) || 0;
      const feeShare = feeShares.get(pairAddress) || 0;

      // Pair's share of debt receiver emissions
      const weeklyRSUP = debtReceiverWeeklyRSUP * (feeShare / 100);
      const annualRSUP = debtReceiverAnnualRSUP * (feeShare / 100);
      const annualValue = annualRSUP * rsupPrice;
      const emissionsAPY = tvl > 0 ? (annualValue / tvl) * 100 : 0;

      results.push({
        pairAddress,
        pairName: pairConfig.name,
        feeShare,
        weeklyRSUP,
        annualRSUP,
        emissionsAPY,
      });
    }

    return results;
  }

  /**
   * Get emissions data (cached)
   */
  getEmissionsData(): EmissionsData | null {
    return this.emissionsData;
  }

  /**
   * Calculate historical emissions APY for a pair at a specific timestamp.
   * Uses stored receiver weights and emission rates from the database.
   * @param pairAddress The pair address
   * @param timestamp Unix timestamp
   * @param rsupPrice RSUP price in USD
   * @param pairTVL Pair TVL in USD at that time
   * @param feeShare Pair's fee share percentage at that time
   */
  calculateHistoricalEmissionsAPY(
    pairAddress: string,
    timestamp: number,
    rsupPrice: number,
    pairTVL: number,
    feeShare: number
  ): number {
    // Get receiver weights at that timestamp
    const weightsAt = this.db.getReceiverWeightsAt(timestamp);
    if (weightsAt.size === 0) {
      // No weight data, use current weights
      return 0;
    }

    // Get RSUP supply at that timestamp
    const supplyAt = this.db.getRSUPSupplyAt(timestamp);
    const rsupSupply = supplyAt ? Number(supplyAt.cumulative_supply) / 1e18 : 0;

    // Get emission rate at that timestamp
    const rates = this.db.getEmissionRates(undefined, timestamp);
    if (rates.length === 0) {
      return 0;
    }
    const rateAt = rates[rates.length - 1]; // Most recent rate before timestamp
    const rateAnnual = Number(rateAt.new_rate) / 1e16; // Convert to percentage

    // Calculate total weight and debt receiver weight
    let totalWeight = 0;
    let debtReceiverWeight = 0;
    for (const [address, data] of weightsAt) {
      totalWeight += data.weight;
      // Check if this is the debt receiver
      const metadata = this.db.getReceiverMetadata(address);
      if (metadata?.receiver_type === 'debt') {
        debtReceiverWeight = data.weight;
      }
    }

    if (totalWeight === 0 || pairTVL === 0) {
      return 0;
    }

    // Calculate emissions
    const annualRSUPEmissions = rsupSupply * (rateAnnual / 100);
    const debtReceiverShare = debtReceiverWeight / totalWeight;
    const debtReceiverAnnualRSUP = annualRSUPEmissions * debtReceiverShare;

    // Pair's share of debt emissions
    const pairAnnualRSUP = debtReceiverAnnualRSUP * (feeShare / 100);
    const annualValue = pairAnnualRSUP * rsupPrice;

    return (annualValue / pairTVL) * 100;
  }

  /**
   * Calculate average emissions APY for a pair over a time period.
   */
  calculateAverageEmissionsAPY(
    pairAddress: string,
    startTime: number,
    endTime: number,
    rsupPrice: number,
    avgTVL: number
  ): number {
    // Calculate fee share for this period
    const interestByPair = this.db.getTotalInterestByPair(startTime, endTime);
    let totalInterest = BigInt(0);
    for (const interest of interestByPair.values()) {
      totalInterest += interest;
    }

    const pairInterest = interestByPair.get(pairAddress.toLowerCase()) || BigInt(0);
    const feeShare = totalInterest > 0
      ? (Number(pairInterest) / Number(totalInterest)) * 100
      : 0;

    // Get average emission rate for the period
    const rates = this.db.getEmissionRates(startTime, endTime);
    if (rates.length === 0) {
      return 0;
    }

    // Use time-weighted average of rates
    let weightedSum = 0;
    let totalDuration = 0;
    for (let i = 0; i < rates.length; i++) {
      const rateStart = Math.max(rates[i].timestamp, startTime);
      const rateEnd = i < rates.length - 1 ? rates[i + 1].timestamp : endTime;
      const duration = rateEnd - rateStart;
      const rateAnnual = Number(rates[i].new_rate) / 1e16;
      weightedSum += rateAnnual * duration;
      totalDuration += duration;
    }
    const avgRate = totalDuration > 0 ? weightedSum / totalDuration : 0;

    // Get average RSUP supply
    const supplyAt = this.db.getRSUPSupplyAt(endTime);
    const rsupSupply = supplyAt ? Number(supplyAt.cumulative_supply) / 1e18 : 0;

    // Get weights at midpoint of period
    const midTime = Math.floor((startTime + endTime) / 2);
    const weightsAt = this.db.getReceiverWeightsAt(midTime);

    let totalWeight = 0;
    let debtReceiverWeight = 0;
    for (const [address, data] of weightsAt) {
      totalWeight += data.weight;
      const metadata = this.db.getReceiverMetadata(address);
      if (metadata?.receiver_type === 'debt') {
        debtReceiverWeight = data.weight;
      }
    }

    if (totalWeight === 0 || avgTVL === 0) {
      return 0;
    }

    const annualRSUPEmissions = rsupSupply * (avgRate / 100);
    const debtReceiverShare = debtReceiverWeight / totalWeight;
    const debtReceiverAnnualRSUP = annualRSUPEmissions * debtReceiverShare;
    const pairAnnualRSUP = debtReceiverAnnualRSUP * (feeShare / 100);
    const annualValue = pairAnnualRSUP * rsupPrice;

    return (annualValue / avgTVL) * 100;
  }

  /**
   * Format emissions data for display
   */
  static formatEmissionsData(data: EmissionsData): string {
    const lines: string[] = [];

    lines.push('=== RSUP Emissions Summary ===');
    lines.push(`Current Rate: ${data.currentRateAnnual.toFixed(2)}% annual`);
    lines.push(`Epoch: ${data.currentEpoch} (${data.epochLengthDays.toFixed(0)} days each)`);
    lines.push(`RSUP Supply: ${data.rsupTotalSupply.toLocaleString()} RSUP`);
    lines.push(`Annual Emissions: ${data.annualRSUPEmissions.toLocaleString()} RSUP`);
    lines.push(`Weekly Emissions: ${data.weeklyRSUPEmissions.toLocaleString()} RSUP`);
    lines.push('');
    lines.push('=== Receivers ===');

    for (const receiver of data.receivers) {
      const status = receiver.active ? '✓' : '✗';
      const weeklyShare = data.weeklyRSUPEmissions * (receiver.sharePercent / 100);
      lines.push(
        `  ${status} ${receiver.name.padEnd(25)} ` +
        `${receiver.sharePercent.toFixed(2).padStart(6)}% ` +
        `~${Math.round(weeklyShare).toLocaleString().padStart(10)} RSUP/week`
      );
    }

    lines.push('');
    lines.push(`Debt Receiver Share: ${data.debtReceiverShare.toFixed(2)}% → distributed to pairs by fees`);

    return lines.join('\n');
  }

  /**
   * Format pair emissions for display
   */
  static formatPairEmissions(emissions: PairEmissionsAPY[], rsupPrice: number): string {
    const lines: string[] = [];

    lines.push('=== Pair RSUP Emissions APY ===');
    lines.push(`RSUP Price: $${rsupPrice.toFixed(4)}`);
    lines.push('');
    lines.push('Pair                 | Fee Share | Weekly RSUP | Annual RSUP | APY');
    lines.push('-'.repeat(75));

    for (const e of emissions) {
      lines.push(
        `${e.pairName.padEnd(20)} | ` +
        `${e.feeShare.toFixed(2).padStart(7)}% | ` +
        `${Math.round(e.weeklyRSUP).toLocaleString().padStart(11)} | ` +
        `${Math.round(e.annualRSUP).toLocaleString().padStart(11)} | ` +
        `${e.emissionsAPY.toFixed(2)}%`
      );
    }

    return lines.join('\n');
  }
}

/**
 * Create emissions calculator from environment
 */
export function createEmissionsCalculatorFromEnv(db: DatabaseClient): EmissionsCalculator | null {
  const rpcUrl = process.env.ETH_RPC_URL;
  if (!rpcUrl) {
    return null;
  }
  return new EmissionsCalculator(rpcUrl, db);
}
