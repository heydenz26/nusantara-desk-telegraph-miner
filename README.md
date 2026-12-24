# Nusantara Desk — Telegraph Miner

Deterministic, source-cited intelligence for the Telegraph network
(Season II Part 2, Miners/Providers track). One Node.js ≥20 service,
**standard library only, zero API keys, zero paid upstreams**. Every endpoint
reads live public sources at request time, cross-checks across independent
feeds where a second keyless source exists, and **fails closed** (HTTP
400/502, `confidence: 0`, explicit `error`) instead of guessing.

## Live deployment

- Service: https://nusantara-desk.lostdenz2601.workers.dev (Cloudflare Workers)
- Miner YAML: https://nusantara-desk-yaml.surge.sh/miner.yaml
  (SHA-256 `0xd56ef1c3885203968910b4d7bfc3607b167a32f24e197b1bbf5f3524d122d712`,
  identical to `miner.yaml` in this repo)
- Telegraph registration (Ethereum Sepolia testnet): registrationId **7086**,
  slug `nusantara-desk`, 19 intents, test-USDC bond $2.50 locked.
- Validation history, honestly: the node first rejected the YAML schema
  (missing top-level `input_schema`/`output_schema`), then on
  24 Dec 2026 17:39 WIB rejected `ONCHAIN_TX_LOOKUP_GENERAL` validation
  (1 of 5 graded answers close enough; 3 needed). Root cause: the
  validator's canonical request carries only `tx_hash` with no chain, and
  the old `/tx` handler defaulted to searching Ethereum only. The handler
  now searches 18 EVM chains plus Bitcoin and Solana when no chain is
  given (see below), canonical parameter names were fixed
  (`tx_hash`, `from_currency`/`to_currency`, `record_type`), and a second
  `updateMiner` re-registered the miner. That round was rejected again
  24 Dec 2026 20:50 WIB (`ONCHAIN_TX_LOOKUP_GENERAL`: answered 3 of 5,
  1 of 5 graded close enough). Root cause, measured live: sequential RPC
  fallback (up to 3 endpoints per chain at 3.5 s, 3 sequential search
  waves, 6-8 s describe timeouts) made `/tx` take 10-16 s when one RPC
  was slow from Workers egress, so the validator timed out. Fixed by
  racing RPCs in parallel with short caps and searching all 18 chains in
  one batch: live `/tx` now answers in roughly 0.4-1.5 s server-side
  (found) and under ~2.6 s (not found), verified 17/17 + 21/21 other
  intents on the deployed Workers version, and a third `updateMiner`
  re-registered the miner. As of this commit node re-validation is
  **pending** — this repo does not claim routable/active status.

Cloudflare Workers cannot access peer certificates, so the live deployment
declares **19 intents / 16 endpoints** and `/ssl` fails closed with 501.
The Node host version (`server.mjs`) additionally implements
`SSL_VERIFICATION_CERT` via a real TLS handshake (20 intents / 17 endpoints).

## Intents served (live Workers deployment)

| Intent | Endpoint | Live source(s) | Cross-check |
|---|---|---|---|
| `FX_NOW_EUR` / `FX_NOW_CAD` / `FX_NOW_SEK` | `GET /fx?currency=EUR` | Frankfurter (ECB) + open.er-api.com | median, spread reported |
| `CURRENCY_EXCHANGE_CONVERT` | `GET /convert?amount=100&from=USD&to=IDR` | same FX pair | median |
| `CRYPTO_PRICE_USD` | `GET /crypto-price?symbol=BTC` | Coinbase + Bitstamp + Kraken | median; refuse >200 bps spread |
| `WEATHER_CHECK_TEMPERATURE` | `GET /temperature?location=Jakarta` | Open-Meteo geocoding + current | MET Norway fallback (observed Open-Meteo HTTP 429) |
| `WEATHER_FORECAST_GENERAL` | `GET /forecast?location=Jakarta&days=3` | Open-Meteo daily | MET Norway fallback, aggregated by UTC date |
| `AIR_QUALITY_INDEX_GENERAL` | `GET /air-quality?location=Jakarta` | Open-Meteo air quality | — |
| `GAS_PRICE_GENERAL` | `GET /gas-price?chain=ethereum` | public JSON-RPC `eth_gasPrice` | failover across RPCs |
| `WALLET_BALANCE_CHECK_GENERAL` | `GET /wallet-balance?address=0x…&chain=base` | `eth_getBalance` / ERC-20 `balanceOf` | block-anchored |
| `TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL` | `GET /token-supply?token=0x…&chain=ethereum` | `totalSupply`+`decimals`+`symbol` | block-anchored |
| `ONCHAIN_TX_LOOKUP_GENERAL` | `GET /tx?tx_hash=0x…` (chain optional) | tx + receipt + head block; without `chain`, searches 18 EVM chains + Bitcoin + Solana | confirmations computed; fields cross-checked vs raw RPC in testing |
| `URL_SCAN_VERDICT`, `URL_SAFE_GENERAL` | `GET /url-scan?url=https://…` | deterministic heuristics + Cloudflare DoH | 30-case labeled eval set in `eval-pool/` |
| `ACADEMIC_SEARCH_GENERAL` | `GET /academic-search?query=CRISPR` | Crossref | resolvable DOIs |
| `CVE_LOOKUP_CVSS` | `GET /cve?id=CVE-2021-44228` | CVE.org services (CNA + ADP metrics) | — |
| `DNS_RECORD_LOOKUP_GENERAL` | `GET /dns?name=example.com&type=A` | Cloudflare DoH + Google DoH | resolver agreement flag |
| `IP_GEOLOCATION_GENERAL` | `GET /ip-geo?ip=8.8.8.8` | ipwho.is → ipinfo.io → db-ip | fallback chain (observed 429s) |
| `TVL_LOOKUP_GENERAL` | `GET /tvl?protocol=aave` | DefiLlama | — |

Chains for EVM endpoints: ethereum, base, arbitrum, optimism, polygon, bsc,
avalanche, sepolia (public RPCs with automatic failover). `/tx` without a
chain additionally searches linea, scroll, gnosis, zksync, blast, mantle,
celo, fantom, cronos, moonbeam, plus Bitcoin (bare txid) and Solana
(base58 signature); an explicit `chain` (name, alias, or numeric chain_id)
is always honoured.

## Response contract

Every answer: `answer` (value first, plain language), `verdict`, `confidence`
(0–1), `reason`, `summary`, `as_of` (ISO), `sources` (named, with readings),
plus intent fields by name (`rate`, `price_usd`, `temperature_celsius`,
`gas_price_gwei`, `balance`, `total_supply`, `status`, `risk_score`,
`cvss_base_score`, `tvl_usd`, …). Errors: real HTTP status, `error`,
`verdict: "unknown"`, `confidence: 0`. POST with JSON body is accepted on all
endpoints (body fields merge into query params).

## Run / verify

```bash
node server.mjs            # PORT env, default 8787
node test.mjs              # boots locally, 35 live cases vs real upstreams
node verify-eval.mjs       # URL-scan accuracy vs eval-pool/url-scan-cases.jsonl
```

No dependencies, no build step, no keys. Deploy on any Node ≥20 host, or on
Cloudflare Workers via `worker.mjs` + `wrangler.toml` (`npx wrangler deploy`).

## Verification evidence (24 Dec 2026)

- Local live tests: **27 PASS / 0 FAIL** against real upstreams, including
  fail-closed cases (fake symbol → 502, malformed address → 400).
  `test.mjs` now carries 35 cases after adding no-chain multi-chain
  `/tx` lookups (Sepolia/Ethereum/Base/BSC/Polygon/Bitcoin/Solana +
  not-found negative control).
- URL-scan eval: **30/30** on the labeled construction set in `eval-pool/`.
  This measures the heuristic rules on our own cases; it is **not** a
  live threat-feed accuracy claim.
- Live Workers deployment: **26 PASS / 0 FAIL** endpoint checks, including
  `/health` 200, `/ssl` 501 fail-closed, impersonation URL scored
  dangerous 100/100 and `binance.com` likely_safe 0/100.
- Sepolia registration transactions (testnet, no real funds):
  - mint 10 testUSDC: `0x34bd96c86cbd49993d985c5d513f780c9cd34f4184ebb34963d4584a0ce04187`
  - approve exact 2.5 testUSDC: `0x7bb7ea3de0f55b6167257785d42f384eb35078f081dce8952967aa0393bf262b`
  - registerMiner: `0x63bf239187c9ca1fac0e35946f4d40ef7d5956be04954508c8baec266f0ccb6b`
  - updateMiner (YAML schema fix): `0xc9e28e7299778ae43e96c033f786bc1dd58eb655058283ce083ef4ec06751b91`
  - updateMiner (multi-chain `/tx` + canonical params fix):
    `0x2fc4b62a9ad1a21e57b43b10a25d1de8bb2719bd358d2e917c90eb526d4822b4`
    (block 12402663, bond unchanged)
  - updateMiner (parallel RPC racing / latency fix):
    `0xf506aa8b25527392ba1b7d6711439c555c534b0e454219c7d7bd1a69fed68e3e`
    (block 12403385, bond unchanged)
- Post-fix live verification (24 Dec 2026 evening WIB, Workers version
  `93a59fe7`): **`/tx` 17 PASS / 0 FAIL** — real txs on
  Ethereum/Base/BSC/Polygon/Arbitrum/Sepolia with no chain parameter,
  contract creation, large value, reverted, a 2016 block-1,000,000 tx,
  Bitcoin genesis, a failed Solana tx, and negative controls
  (nonexistent hash, malformed hash, wrong explicit chain), fields
  compared against independent raw RPC `eth_getTransactionByHash` +
  receipt. Other intents re-verified live: **21 PASS / 0 FAIL**
  (including canonical-parameter convert/DNS and `/ssl` 501).

## Provenance, limits, honesty

- All data is read live from the named public sources above; nothing is
  proprietary or cached beyond the node's own 30 s `cache_ttl_sec`.
- FX ECB reference rates update daily; open.er-api daily. Crypto spot is
  median last-trade across three venues. Weather/AQI are Open-Meteo model
  values at geocoded coordinates, with MET Norway as independent fallback
  when Open-Meteo rate-limits the host IP (observed in testing).
  IP geolocation is city-level approximate. URL scan is deterministic
  heuristics + DNS, not a full threat-feed scan — the response says so.
  CVE CVSS may come from CISA ADP enrichment when the CNA publishes none.
  Gas is the `eth_gasPrice` suggestion, not a fee guarantee.
- Rate limits are the upstreams' public limits; YAML declares
  `rate_limit_per_sec: 5` so the node throttles before upstreams do.
- Costs: $0 production spend (free Workers tier, keyless upstreams);
  Sepolia testnet bond only, no real funds.
- Built for Telegraph Season II Part 2 (17 Dec 2026 – 1 Jan 2027 UTC)
  with AI-agent assistance; every claim above is backed by the test
  outputs and transaction hashes listed here.

## Licence

MIT — see `LICENSE`. Upstream data remains under each source's own terms.
