# Project Notes

## RPC Event Sync (`sync --rpc`)

- Uses `eth_getLogs` in chunks via `src/fetchers/rpc-events.ts`
- Default chunk size: **10,000 blocks** per getLogs call
- Alchemy PAYG supports up to ~250k block range per call, but response size limit kicks in before that for high-event contracts
- 10k chunks are safe and efficient for all contract groups
- Block timestamps fetched separately via `getBlock` with concurrency of 10 and retry logic (3 attempts per block)
- Sync state keys are shared with SnowflakeFetcher (`pairs`, `emissions_controller`, `rsup_token`) — can switch between Snowflake and RPC seamlessly

## Full Data Refresh Sequence

```bash
npx ts-node src/index.ts sync --rpc        # on-chain events
npx ts-node src/index.ts sync-rates        # DefiLlama pool rates + RSUP prices
npx ts-node src/index.ts sync-borrows      # archive RPC totalBorrow snapshots
npx ts-node src/index.ts emissions         # seed/update emissions metadata
```

## RPC Provider

- Using Alchemy PAYG ($5/mo base + $0.45/M CU)
- `eth_getLogs` = 60 CU/call (flat, regardless of range)
- `eth_getBlockByNumber` = 20 CU/call
- Incremental sync costs ~7,500 CU (~$0.003)
- See `docs/data-providers.md` for full provider comparison

## Proxy

- `global-agent` bootstrap in `src/index.ts` reads `http_proxy`/`https_proxy` env vars
- If proxy is down, RPC calls will fail with ECONNRESET — unset proxy vars to bypass
