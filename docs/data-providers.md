# Data Provider Options for Event Sync

Last updated: Feb 2026

## Background

The `sync` command fetches on-chain events (AddInterest, Redeemed, Borrow, Repay, emissions events, RSUP mints) and stores them in the local SQLite DB. Originally this used Flipside's Snowflake data share, which stopped working in Feb 2026 when they removed the `Ethereum Onchain Core Data` share. An RPC-based fallback (`sync --rpc`) was added to bridge the gap.

This document evaluates provider options for both approaches.

---

## RPC Providers

The RPC fetcher uses `eth_getLogs` to query events in chunks. The key constraints are:
- **Block range limit** per `eth_getLogs` call (varies by provider/tier)
- **Rate limit** (requests per second)
- **Cost** per call (compute-unit pricing)

For an incremental sync (~80k blocks), the fetcher makes ~29 `getLogs` calls + ~300 `getBlock` calls for timestamps.

### Provider Comparison

| Provider | Free Tier | getLogs Range (Free) | getLogs Range (Paid) | getLogs Cost | Pricing Model |
|---|---|---|---|---|---|
| **Alchemy** | 30M CU/mo | 10 blocks | Unlimited (Ethereum) | 60 CU | PAYG $0.45/M CU |
| **dRPC** | Rate-limited | Result-limited | Result-limited | 20 CU (flat) | $6/M requests |
| **Ankr** | 200M credits/mo | Not documented | Not documented | 255 credits | ~$0.10/M credits |
| **Infura** | 3M credits/day | 10K results max | 10K results max | ~100-255 credits | $50/mo+ tiers |
| **QuickNode** | 10M credits/mo | 5 blocks | 10K blocks | 6 credits | $49/mo+ tiers |
| **LlamaRPC** | Unlimited | Unknown | N/A | Free | Free, no SLA |

### Cost Estimate for Incremental Sync (~330 calls)

| Provider | Tier | Cost |
|---|---|---|
| Alchemy Free | Free | $0 (but 10-block limit = ~27,000 calls instead of 330) |
| Alchemy PAYG | $5/mo base | ~$0.003 usage |
| dRPC Growth | Pay per use | ~$0.002 |
| Ankr Freemium | Free | $0 |

### Recommendations

**Best overall for this project**: **Alchemy PAYG** ($5/mo) — unlimited block range on Ethereum means the default 10k chunk size works. Incremental syncs cost fractions of a penny. Can downgrade after a one-time catch-up.

**Best for getLogs-heavy workloads**: **dRPC** — flat 20 CU per request regardless of method (no 3x multiplier on getLogs like Alchemy). Pure pay-per-use, no monthly base.

**Best free tier**: **Ankr Freemium** (200M credits/mo) — most generous free allowance, though block range limits for getLogs are undocumented.

**Avoid for historical sync**: QuickNode free tier (5-block range limit), Alchemy free tier (10-block range limit). Both require tens of thousands of paginated calls for even a modest sync.

### Alchemy Tier Details

| | Free | Pay As You Go |
|---|---|---|
| Monthly cost | $0 | $5 base + $0.45/M CU |
| Included CU | 30M/mo (hard cap) | None (pure usage) |
| Throughput | 500 CU/s (~25 req/s) | 10,000 CU/s (~300 req/s) |
| eth_getLogs range | 10 blocks | Unlimited (Ethereum) |
| Response size cap | 150MB | 150MB |

CU costs: `eth_getLogs` = 60 CU, `eth_getBlockByNumber` = 20 CU, `eth_blockNumber` = 10 CU. Cost is flat per call regardless of block range or result count.

---

## Non-RPC Alternatives

### Flipside Snowflake (Current Status)

Flipside's Snowflake data shares are **still active** as of Feb 2026 — free core data across 35+ chains, you pay only Snowflake compute. However:

- Their SQL Studio, REST API, and Python/R SDKs were **sunset in July 2025**
- Snowflake is now the primary (only) data access path
- The `Ethereum Onchain Core Data` share may have been reorganized/renamed rather than fully removed
- Worth re-checking the [Snowflake Marketplace](https://snowflake.flipsidecrypto.xyz/) — the existing `SnowflakeFetcher` may work again if the share reappears

If Snowflake access is restored, it remains the fastest option (single SQL query returns all events vs hundreds of RPC calls).

### Envio HyperSync

Purpose-built for bulk historical event retrieval. Claims up to 2,000x faster than RPC.

- **HyperSync**: Native binary protocol for bulk data. Filters across logs, transactions, traces with field selection.
- **HyperRPC**: Drop-in RPC-compatible endpoint (can replace `ETH_RPC_URL` without code changes).
- **Pricing**: API tokens required since Nov 2025. Tiered pricing — contact via Discord for details.
- **Client libraries**: Rust, Python, JavaScript/TypeScript.
- **Chains**: 70+

Best option if full historical rebuilds become frequent. For occasional incremental syncs, RPC is simpler.

### Dune Analytics

SQL-based analytics with pre-indexed decoded event tables. API access on all tiers including free.

- **Free tier**: 2,500 credits/mo + $5 per 100 additional credits
- **Programmatic access**: REST API to execute queries and fetch results as JSON
- **Strengths**: Pre-decoded events, familiar SQL, community queries
- **Weaknesses**: Credit-based, slow for large scans, not designed for continuous sync

Could work as a one-off data pull but not ideal for the incremental sync pattern this tool uses.

### The Graph

Requires deploying a custom subgraph — not suitable for ad-hoc event queries across arbitrary contracts. Would need a dedicated subgraph for Resupply's contracts. High development overhead for this use case.

### Others

| Service | Model | Free Tier | Notes |
|---|---|---|---|
| **Goldsky** | Subgraph hosting + streaming | 1M events/mo | Requires pipeline config, not ad-hoc |
| **Subsquid** | TypeScript indexer SDK | 1 free squid | Requires writing indexer code |
| **Allium** | Enterprise REST APIs | Contact sales | No self-serve tier |

---

## Decision Matrix

| Scenario | Recommended Provider |
|---|---|
| **Incremental sync, occasional use** | Alchemy PAYG ($5/mo) or dRPC |
| **Free tier only** | Ankr Freemium (test getLogs range first) |
| **Full historical rebuild** | Envio HyperSync |
| **Snowflake access restored** | Flipside Snowflake (fastest, existing code works) |
| **One-off data export** | Dune Analytics API |
