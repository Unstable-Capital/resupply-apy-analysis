import { DatabaseClient } from '../db/client';
import { PROTOCOL_CONTRACTS } from '../config/contracts';

const DEFILLAMA_COINS_CHART_URL = 'https://coins.llama.fi/chart';
const RSUP_COIN_KEY = `ethereum:${PROTOCOL_CONTRACTS.RSUP_TOKEN}`;

interface DefiLlamaPricePoint {
  timestamp: number;
  price: number;
}

interface DefiLlamaChartResponse {
  coins: {
    [key: string]: {
      symbol: string;
      confidence: number;
      decimals: number;
      prices: DefiLlamaPricePoint[];
    };
  };
}

export class RSUPPriceFetcher {
  private db: DatabaseClient;

  constructor(db: DatabaseClient) {
    this.db = db;
  }

  /**
   * Fetch RSUP price history from DefiLlama coins API.
   * Uses daily granularity going back to token launch (~March 2025).
   */
  async syncPrices(): Promise<{ pricesInserted: number }> {
    // Find the latest price we already have to do incremental sync
    const latest = this.db.getLatestRSUPPrice();
    const startTimestamp = latest ? latest.timestamp : 1742400000; // ~March 2025

    console.log('Fetching RSUP price history from DefiLlama...');
    if (latest) {
      console.log(`  Incremental sync from ${new Date(latest.timestamp * 1000).toISOString().split('T')[0]}`);
    }

    const url = `${DEFILLAMA_COINS_CHART_URL}/${RSUP_COIN_KEY}` +
      `?start=${startTimestamp}&span=1000&period=1d&searchWidth=3600`;

    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`DefiLlama coins API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as DefiLlamaChartResponse;
    const coinData = data.coins[RSUP_COIN_KEY];

    if (!coinData || !coinData.prices || coinData.prices.length === 0) {
      console.log('  No RSUP price data found on DefiLlama');
      return { pricesInserted: 0 };
    }

    console.log(`  Got ${coinData.prices.length} price points (confidence: ${coinData.confidence})`);

    let inserted = 0;
    for (const point of coinData.prices) {
      this.db.insertRSUPPrice(point.timestamp, point.price, 'defillama');
      inserted++;
    }

    if (inserted > 0) {
      const first = coinData.prices[0];
      const last = coinData.prices[coinData.prices.length - 1];
      console.log(`  Price range: $${first.price.toFixed(4)} (${new Date(first.timestamp * 1000).toISOString().split('T')[0]})` +
        ` → $${last.price.toFixed(4)} (${new Date(last.timestamp * 1000).toISOString().split('T')[0]})`);
    }

    return { pricesInserted: inserted };
  }
}
