// Live verification: boots the miner on a local port and hits every endpoint
// with real inputs against real upstreams. Prints PASS/FAIL per endpoint and
// exits non-zero if any core endpoint fails.
import { spawn } from "node:child_process";

const PORT = 8799;
const base = `http://127.0.0.1:${PORT}`;
const child = spawn("node", ["server.mjs"], { cwd: new URL(".", import.meta.url).pathname, env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
let bootLog = "";
child.stdout.on("data", d => bootLog += d);
child.stderr.on("data", d => bootLog += d);
await new Promise(r => setTimeout(r, 800));

const CASES = [
  ["health", "/health", d => d.verdict === "ok"],
  ["FX_NOW_EUR", "/fx?currency=EUR", d => d.rate > 0.5 && d.rate < 1.5],
  ["FX_NOW_CAD", "/fx?currency=CAD", d => d.rate > 1 && d.rate < 2],
  ["FX_NOW_SEK", "/fx?currency=SEK", d => d.rate > 5 && d.rate < 15],
  ["CURRENCY_EXCHANGE_CONVERT", "/convert?amount=100&from=USD&to=IDR", d => d.converted_amount > 1000000],
  ["CRYPTO_PRICE_USD BTC", "/crypto-price?symbol=BTC", d => d.price_usd > 1000],
  ["CRYPTO_PRICE_USD ETH", "/crypto-price?symbol=ethereum", d => d.price_usd > 100],
  ["WEATHER_CHECK_TEMPERATURE London", "/temperature?location=London", d => typeof d.temperature_celsius === "number"],
  ["WEATHER_CHECK_TEMPERATURE Tokyo", "/temperature?location=Tokyo", d => typeof d.temperature_celsius === "number"],
  ["WEATHER_FORECAST_GENERAL", "/forecast?location=Jakarta&days=3", d => d.daily?.length === 3],
  ["AIR_QUALITY_INDEX_GENERAL", "/air-quality?location=Jakarta", d => d.us_aqi != null || d.pm2_5 != null],
  ["GAS_PRICE_GENERAL ethereum", "/gas-price?chain=ethereum", d => d.gas_price_gwei > 0],
  ["GAS_PRICE_GENERAL base", "/gas-price?chain=base", d => d.gas_price_gwei >= 0],
  ["WALLET_BALANCE_CHECK_GENERAL", "/wallet-balance?chain=ethereum&address=0x000000000000000000000000000000000000dEaD", d => typeof d.balance === "number"],
  ["TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL USDC", "/token-supply?chain=ethereum&token=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", d => d.total_supply > 1e9 && d.symbol === "USDC"],
  ["ONCHAIN_TX_LOOKUP_GENERAL notfound", "/tx?chain=ethereum&hash=0x" + "11".repeat(32), d => d.status === "not_found"],
  ["ONCHAIN_TX sepolia no-chain", "/tx?tx_hash=0xc9e28e7299778ae43e96c033f786bc1dd58eb655058283ce083ef4ec06751b91", d => d.status === "success" && d.chain === "sepolia" && d.block_number === 12401598 && !!d.block_timestamp],
  ["ONCHAIN_TX ethereum no-chain", "/tx?tx_hash=0x33338e343d8a4bd7b9710c592a804dd28d5814d99964b1ff1b427bae70ecbd11", d => d.chain === "ethereum" && ["success", "reverted"].includes(d.status) && !!d.from],
  ["ONCHAIN_TX base no-chain", "/tx?tx_hash=0x2e6f93f93993739406b04ab0eeb672566994b7aded329573d2136279c1b53ec0", d => d.chain === "base" && ["success", "reverted"].includes(d.status)],
  ["ONCHAIN_TX bsc no-chain", "/tx?tx_hash=0x1f67d5dee1999a3ec11515f9e2875eb40da12579e9d8870a28e0678c525e8ff1", d => d.chain === "bsc" && ["success", "reverted"].includes(d.status)],
  ["ONCHAIN_TX polygon no-chain", "/tx?tx_hash=0x46b4f38466b613f234fe070724493a2264cee6f007db1fcb1b33c179bb54a26a", d => d.chain === "polygon" && ["success", "reverted"].includes(d.status)],
  ["ONCHAIN_TX bitcoin bare txid", "/tx?tx_hash=4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b", d => d.chain === "bitcoin" && d.status === "confirmed" && d.block_number === 0],
  ["ONCHAIN_TX solana signature", "/tx?tx_hash=VMvGLGeA5zKXFWRxRtVSfWi6ojtEWY3MpCfb3Wgg76LFPeBjiFMzzCtfAgeLYAM6r5bihGMJUn7nz5RyFUx3gVL", d => d.chain === "solana" && d.slot > 0],
  ["ONCHAIN_TX notfound all chains", "/tx?tx_hash=0x" + "22".repeat(32), d => d.status === "not_found" && d.chains_searched?.length >= 8],
  ["URL_SCAN_VERDICT impersonation", "/url-scan?url=" + encodeURIComponent("https://binance-airdrop-claim.xyz/verify-wallet"), d => d.verdict === "dangerous" && d.risk_score >= 50],
  ["URL_SCAN_VERDICT legit", "/url-scan?url=" + encodeURIComponent("https://www.binance.com/en"), d => d.verdict === "likely_safe"],
  ["ACADEMIC_SEARCH_GENERAL", "/academic-search?query=" + encodeURIComponent("CRISPR gene editing"), d => d.results?.length > 0 && !!d.results[0].doi],
  ["CVE_LOOKUP_CVSS", "/cve?id=CVE-2021-44228", d => d.cvss_base_score >= 9],
  ["DNS_RECORD_LOOKUP_GENERAL", "/dns?name=example.com&type=A", d => d.records?.length > 0],
  ["IP_GEOLOCATION_GENERAL", "/ip-geo?ip=8.8.8.8", d => !!d.country],
  ["STOCK_PRICE_US_EQUITY", "/stock-price?symbol=AAPL", d => d.price_usd > 10],
  ["TVL_LOOKUP_GENERAL", "/tvl?protocol=aave", d => d.tvl_usd > 1e8],
  ["SSL_VERIFICATION_CERT", "/ssl?host=example.com", d => d.verdict === "valid" && d.days_left > 0],
  ["fail-closed bad symbol", "/crypto-price?symbol=ZZZZNOTREAL", d => d.confidence === 0 && !!d.error, true],
  ["fail-closed bad address", "/wallet-balance?address=0x123", d => d.confidence === 0 && !!d.error, true],
];

let pass = 0, fail = 0;
const rows = [];
for (const [name, path, check, expectError] of CASES) {
  const t0 = Date.now();
  try {
    const r = await fetch(base + path);
    const d = await r.json();
    const ok = check(d) && (expectError ? r.status >= 400 : r.status === 200);
    const ms = Date.now() - t0;
    rows.push({ name, ok, ms, status: r.status, answer: (d.answer || d.error || "").slice(0, 150) });
    ok ? pass++ : fail++;
    console.log(`${ok ? "PASS" : "FAIL"} ${name} (${ms}ms, HTTP ${r.status}) :: ${(d.answer || d.error || "").slice(0, 150)}`);
  } catch (e) {
    fail++;
    rows.push({ name, ok: false, ms: Date.now() - t0, status: 0, answer: e.message });
    console.log(`FAIL ${name} :: ${e.message}`);
  }
}
console.log(`\nTOTAL: ${pass} PASS / ${fail} FAIL of ${CASES.length} cases`);
console.log("boot log:", bootLog.trim());
child.kill();
process.exit(fail ? 1 : 0);
