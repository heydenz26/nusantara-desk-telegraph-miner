// Nusantara Desk — Telegraph Miner service (Node >=20, stdlib only, no API keys).
// Every endpoint reads live public sources at request time, cross-checks where
// a second keyless source exists, and fails closed (HTTP 502, confidence 0)
// instead of guessing when upstreams disagree or are unreachable.
// node:http / node:tls are imported lazily so the same handlers can run on
// Cloudflare Workers (worker.mjs) where only fetch-style handlers exist.
const IS_NODE = typeof process !== "undefined" && !!process.versions?.node;
const PORT = (IS_NODE && process.env.PORT) || 8787;

const TIMEOUT_MS = 8000;

async function getJSON(url, opts = {}) {
  const { timeoutMs, signal: extSignal, ...fetchOpts } = opts;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || TIMEOUT_MS);
  const signal = extSignal && typeof AbortSignal.any === "function" ? AbortSignal.any([ctl.signal, extSignal]) : ctl.signal;
  try {
    const r = await fetch(url, { ...fetchOpts, signal, headers: { accept: "application/json", "user-agent": "nusantara-desk-miner/1.0", ...(opts.headers || {}) } });
    const text = await r.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    if (!r.ok) throw new Error(`upstream ${r.status} ${url.split("?")[0]}: ${String(text).slice(0, 160)}`);
    return body;
  } finally { clearTimeout(t); }
}
async function getText(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { "user-agent": "nusantara-desk-miner/1.0" } });
    const text = await r.text();
    if (!r.ok) throw new Error(`upstream ${r.status} ${url.split("?")[0]}`);
    return text;
  } finally { clearTimeout(t); }
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const nowISO = () => new Date().toISOString();
function envelope(fields) {
  return { as_of: nowISO(), confidence: 0.9, ...fields };
}
function need(q, name) { const v = q.get(name); if (!v) throw Object.assign(new Error(`missing required parameter: ${name}`), { status: 400 }); return v; }

// ---------- FX (Frankfurter/ECB + open.er-api cross-check) ----------
async function fxRate(from, to) {
  from = from.toUpperCase(); to = to.toUpperCase();
  const [a, b] = await Promise.allSettled([
    getJSON(`https://api.frankfurter.dev/v1/latest?base=${from}&symbols=${to}`),
    getJSON(`https://open.er-api.com/v6/latest/${from}`),
  ]);
  const readings = [];
  if (a.status === "fulfilled" && a.value?.rates?.[to]) readings.push({ source: "Frankfurter (ECB reference)", rate: a.value.rates[to], date: a.value.date });
  if (b.status === "fulfilled" && b.value?.rates?.[to]) readings.push({ source: "open.er-api.com", rate: b.value.rates[to], date: b.value.time_last_update_utc || null });
  if (!readings.length) throw new Error(`no FX source answered for ${from}/${to}`);
  const rate = median(readings.map(r => r.rate));
  const spreadBps = readings.length > 1 ? Math.abs(readings[0].rate - readings[1].rate) / rate * 10000 : 0;
  return { rate, readings, spreadBps };
}
async function hFx(q) {
  const currency = (q.get("currency") || q.get("quote") || q.get("to") || "EUR").toUpperCase();
  if (!["EUR", "CAD", "SEK"].includes(currency)) throw Object.assign(new Error(`FX_NOW serves EUR, CAD, SEK; got ${currency}. Use /convert for other pairs.`), { status: 400 });
  const { rate, readings, spreadBps } = await fxRate("USD", currency);
  return envelope({
    answer: `1 USD = ${rate} ${currency} (mid-market, ${readings.map(r => r.source).join(" + ")}).`,
    verdict: "ok", rate, base: "USD", quote: currency, currency,
    confidence: readings.length > 1 && spreadBps < 50 ? 0.97 : 0.85,
    reason: `Median of ${readings.length} keyless source(s); cross-source spread ${spreadBps.toFixed(1)} bps.`,
    summary: `USD/${currency} mid-market rate ${rate}.`,
    sources: readings,
  });
}
async function hConvert(q) {
  const amount = Number(need(q, "amount"));
  const fromRaw = q.get("from") || q.get("from_currency") || q.get("source_currency") || q.get("base");
  const toRaw = q.get("to") || q.get("to_currency") || q.get("target_currency") || q.get("quote");
  if (!fromRaw || !toRaw) throw Object.assign(new Error("missing required parameter: from_currency/to_currency"), { status: 400 });
  const from = fromRaw.toUpperCase(), to = toRaw.toUpperCase();
  if (!Number.isFinite(amount)) throw Object.assign(new Error("amount must be a number"), { status: 400 });
  const { rate, readings, spreadBps } = await fxRate(from, to);
  const converted = amount * rate;
  return envelope({
    answer: `${amount} ${from} = ${converted.toFixed(4)} ${to} at rate ${rate} ${to} per ${from}.`,
    verdict: "ok", amount, from, to, rate, converted_amount: converted,
    confidence: readings.length > 1 && spreadBps < 50 ? 0.97 : 0.85,
    reason: `Median of ${readings.length} source(s); spread ${spreadBps.toFixed(1)} bps.`,
    summary: `${amount} ${from} converts to ${converted.toFixed(4)} ${to}.`,
    sources: readings,
  });
}

// ---------- Crypto spot USD (Coinbase + Kraken + Bitstamp median) ----------
const CRYPTO_NAMES = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL", binancecoin: "BNB", ripple: "XRP", dogecoin: "DOGE", cardano: "ADA", litecoin: "LTC" };
async function hCrypto(q) {
  let symbol = (q.get("symbol") || q.get("asset") || q.get("ticker") || "").trim();
  if (!symbol) throw Object.assign(new Error("missing required parameter: symbol"), { status: 400 });
  symbol = (CRYPTO_NAMES[symbol.toLowerCase()] || symbol).toUpperCase().replace(/[-_/ ]?USD[T]?$/, "");
  const krakenPair = { BTC: "XBTUSD", ETH: "ETHUSD", SOL: "SOLUSD", XRP: "XRPUSD", DOGE: "XDGUSD", ADA: "ADAUSD", LTC: "LTCUSD" }[symbol];
  const jobs = [
    ["Coinbase", getJSON(`https://api.coinbase.com/v2/prices/${symbol}-USD/spot`).then(d => Number(d.data.amount))],
    ["Bitstamp", getJSON(`https://www.bitstamp.net/api/v2/ticker/${symbol.toLowerCase()}usd/`).then(d => Number(d.last))],
  ];
  if (krakenPair) jobs.push(["Kraken", getJSON(`https://api.kraken.com/0/public/Ticker?pair=${krakenPair}`).then(d => { const k = Object.keys(d.result)[0]; return Number(d.result[k].c[0]); })]);
  const settled = await Promise.allSettled(jobs.map(j => j[1]));
  const readings = settled.map((s, i) => s.status === "fulfilled" && Number.isFinite(s.value) && s.value > 0 ? { source: jobs[i][0], price_usd: s.value } : null).filter(Boolean);
  if (!readings.length) throw new Error(`no venue lists ${symbol}-USD or all venues unreachable`);
  const price = median(readings.map(r => r.price_usd));
  const spreadBps = readings.length > 1 ? (Math.max(...readings.map(r => r.price_usd)) - Math.min(...readings.map(r => r.price_usd))) / price * 10000 : 0;
  if (spreadBps > 200) throw new Error(`venues disagree by ${spreadBps.toFixed(0)} bps for ${symbol}; refusing to guess`);
  return envelope({
    answer: `${symbol} = ${price} USD (median of ${readings.map(r => r.source).join(", ")}).`,
    verdict: "ok", symbol, price_usd: price, price,
    confidence: readings.length >= 3 ? 0.98 : readings.length === 2 ? 0.94 : 0.85,
    reason: `Median spot across ${readings.length} keyless venue(s); spread ${spreadBps.toFixed(1)} bps.`,
    summary: `Current ${symbol} price ${price} USD.`,
    sources: readings,
  });
}

// ---------- Weather (Open-Meteo geocoding + forecast, keyless) ----------
async function geocode(q) {
  const lat = q.get("lat") || q.get("latitude"), lon = q.get("lon") || q.get("longitude");
  if (lat && lon) return { name: q.get("location") || `${lat},${lon}`, latitude: Number(lat), longitude: Number(lon), country: null };
  const location = need(q, "location");
  try {
    const d = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`, { timeoutMs: 3500 });
    if (!d.results?.length) throw new Error("no geocoding result");
    const r = d.results[0];
    return { name: r.name, latitude: r.latitude, longitude: r.longitude, country: r.country || null };
  } catch {
    const d = await getJSON(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(location)}&format=json&limit=1`, { timeoutMs: 3500 });
    if (!Array.isArray(d) || !d.length) throw Object.assign(new Error(`location not resolvable: ${location}`), { status: 400 });
    return { name: d[0].display_name.split(",")[0], latitude: Number(d[0].lat), longitude: Number(d[0].lon), country: d[0].display_name.split(",").pop().trim() };
  }
}
async function metNorway(place) {
  return getJSON(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${place.latitude.toFixed(4)}&lon=${place.longitude.toFixed(4)}`, { timeoutMs: 4000 });
}
async function hTemperature(q) {
  const place = await geocode(q);
  let d;
  try {
    d = await getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,wind_speed_10m&timezone=auto`, { timeoutMs: 4000 });
    if (typeof d.current?.temperature_2m !== "number") throw new Error("no current temperature");
  } catch (e) {
    // Open-Meteo free tier is per-IP daily-capped (observed HTTP 429); MET Norway
    // is the independent keyless fallback so one capped source cannot kill the intent.
    const m = await metNorway(place);
    const first = m.properties?.timeseries?.[0];
    const temp = first?.data?.instant?.details?.air_temperature;
    if (typeof temp !== "number") throw new Error(`both weather sources failed (Open-Meteo: ${e.message}; MET Norway: no reading)`);
    return envelope({
      answer: `Current air temperature in ${place.name}${place.country ? ", " + place.country : ""} is ${temp} °C.`,
      verdict: "ok", location: place.name, country: place.country, latitude: place.latitude, longitude: place.longitude,
      temperature_celsius: temp, temperature: temp,
      relative_humidity_percent: first.data.instant.details.relative_humidity ?? null,
      wind_speed_kmh: first.data.instant.details.wind_speed != null ? first.data.instant.details.wind_speed * 3.6 : null,
      observed_at: first.time, timezone: null,
      confidence: 0.9,
      reason: "MET Norway locationforecast (Open-Meteo fallback path) at geocoded coordinates.",
      summary: `${place.name} is currently ${temp} °C.`,
      sources: [{ source: "MET Norway", url: "https://api.met.no" }],
    });
  }
  const temp = d.current.temperature_2m;
  return envelope({
    answer: `Current air temperature in ${place.name}${place.country ? ", " + place.country : ""} is ${temp} °C.`,
    verdict: "ok", location: place.name, country: place.country, latitude: place.latitude, longitude: place.longitude,
    temperature_celsius: temp, temperature: temp,
    relative_humidity_percent: d.current.relative_humidity_2m ?? null,
    wind_speed_kmh: d.current.wind_speed_10m ?? null,
    observed_at: d.current.time, timezone: d.timezone,
    confidence: 0.92,
    reason: "Open-Meteo current conditions at geocoded coordinates.",
    summary: `${place.name} is currently ${temp} °C.`,
    sources: [{ source: "Open-Meteo", url: "https://api.open-meteo.com" }],
  });
}
async function hForecast(q) {
  const place = await geocode(q);
  const days = Math.min(7, Math.max(1, Number(q.get("days") || 3)));
  let d;
  try {
    d = await getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max&forecast_days=${days}&timezone=auto`, { timeoutMs: 4000 });
    if (!d.daily?.time?.length) throw new Error("no forecast");
  } catch (e) {
    const m = await metNorway(place);
    const byDate = new Map();
    for (const ts of m.properties?.timeseries || []) {
      const date = ts.time.slice(0, 10);
      const t = ts.data?.instant?.details?.air_temperature;
      const w = ts.data?.instant?.details?.wind_speed;
      const p = ts.data?.next_6_hours?.details?.precipitation_amount;
      if (typeof t !== "number") continue;
      const cur = byDate.get(date) || { date, temp_max_c: -Infinity, temp_min_c: Infinity, precip_probability_max_percent: null, wind_max_kmh: null, precip_mm_6h_max: null };
      cur.temp_max_c = Math.max(cur.temp_max_c, t); cur.temp_min_c = Math.min(cur.temp_min_c, t);
      if (typeof w === "number") cur.wind_max_kmh = Math.max(cur.wind_max_kmh ?? 0, w * 3.6);
      if (typeof p === "number") cur.precip_mm_6h_max = Math.max(cur.precip_mm_6h_max ?? 0, p);
      byDate.set(date, cur);
    }
    const daily = [...byDate.values()].slice(0, days);
    if (!daily.length) throw new Error(`both weather sources failed (Open-Meteo: ${e.message}; MET Norway: no series)`);
    return envelope({
      answer: `${days}-day forecast for ${place.name}: ` + daily.map(x => `${x.date} ${x.temp_min_c}–${x.temp_max_c} °C`).join("; ") + ".",
      verdict: "ok", location: place.name, country: place.country, daily, timezone: "UTC",
      confidence: 0.88, reason: "MET Norway locationforecast aggregated by UTC date (Open-Meteo fallback path).",
      summary: `${place.name} ${days}-day forecast retrieved.`,
      sources: [{ source: "MET Norway", url: "https://api.met.no" }],
    });
  }
  const daily = (d.daily?.time || []).map((date, i) => ({
    date, temp_max_c: d.daily.temperature_2m_max[i], temp_min_c: d.daily.temperature_2m_min[i],
    precip_probability_max_percent: d.daily.precipitation_probability_max?.[i] ?? null,
    wind_max_kmh: d.daily.wind_speed_10m_max?.[i] ?? null,
  }));
  if (!daily.length) throw new Error("Open-Meteo returned no forecast");
  return envelope({
    answer: `${days}-day forecast for ${place.name}: ` + daily.map(x => `${x.date} ${x.temp_min_c}–${x.temp_max_c} °C, rain chance up to ${x.precip_probability_max_percent}%`).join("; ") + ".",
    verdict: "ok", location: place.name, country: place.country, daily, timezone: d.timezone,
    confidence: 0.9, reason: "Open-Meteo daily forecast at geocoded coordinates.",
    summary: `${place.name} ${days}-day forecast retrieved.`,
    sources: [{ source: "Open-Meteo", url: "https://api.open-meteo.com" }],
  });
}
async function hAirQuality(q) {
  const place = await geocode(q);
  const d = await getJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${place.latitude}&longitude=${place.longitude}&current=pm2_5,pm10,ozone,us_aqi,european_aqi&timezone=auto`, { timeoutMs: 4000 });
  const c = d.current || {};
  if (c.us_aqi == null && c.pm2_5 == null) throw new Error("Open-Meteo returned no air-quality reading");
  return envelope({
    answer: `Air quality in ${place.name}: US AQI ${c.us_aqi}, PM2.5 ${c.pm2_5} µg/m³, PM10 ${c.pm10} µg/m³, ozone ${c.ozone} µg/m³.`,
    verdict: "ok", location: place.name, us_aqi: c.us_aqi ?? null, european_aqi: c.european_aqi ?? null,
    pm2_5: c.pm2_5 ?? null, pm10: c.pm10 ?? null, ozone: c.ozone ?? null, observed_at: c.time,
    confidence: 0.88, reason: "Open-Meteo air-quality model at geocoded coordinates.",
    summary: `${place.name} US AQI ${c.us_aqi}.`,
    sources: [{ source: "Open-Meteo Air Quality", url: "https://air-quality-api.open-meteo.com" }],
  });
}

// ---------- EVM public RPC ----------
const CHAINS = {
  ethereum: { id: 1, symbol: "ETH", rpcs: ["https://eth.drpc.org", "https://ethereum-rpc.publicnode.com", "https://cloudflare-eth.com", "https://rpc.mevblocker.io"] },
  base: { id: 8453, symbol: "ETH", rpcs: ["https://base.drpc.org", "https://base-rpc.publicnode.com", "https://mainnet.base.org"] },
  arbitrum: { id: 42161, symbol: "ETH", rpcs: ["https://arbitrum.drpc.org", "https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"] },
  optimism: { id: 10, symbol: "ETH", rpcs: ["https://optimism.drpc.org", "https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io"] },
  polygon: { id: 137, symbol: "POL", rpcs: ["https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"] },
  bsc: { id: 56, symbol: "BNB", rpcs: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.binance.org"] },
  avalanche: { id: 43114, symbol: "AVAX", rpcs: ["https://avalanche.drpc.org", "https://avalanche-c-chain-rpc.publicnode.com", "https://api.avax.network/ext/bc/C/rpc"] },
  sepolia: { id: 11155111, symbol: "ETH", rpcs: ["https://sepolia.drpc.org", "https://ethereum-sepolia-rpc.publicnode.com", "https://rpc.sepolia.org"] },
  linea: { id: 59144, symbol: "ETH", rpcs: ["https://rpc.linea.build", "https://linea-rpc.publicnode.com"] },
  scroll: { id: 534352, symbol: "ETH", rpcs: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"] },
  gnosis: { id: 100, symbol: "xDAI", rpcs: ["https://rpc.gnosischain.com", "https://gnosis-rpc.publicnode.com"] },
  fantom: { id: 250, symbol: "FTM", rpcs: ["https://rpcapi.fantom.network", "https://fantom-rpc.publicnode.com"] },
  celo: { id: 42220, symbol: "CELO", rpcs: ["https://forno.celo.org", "https://celo-rpc.publicnode.com"] },
  blast: { id: 81457, symbol: "ETH", rpcs: ["https://rpc.blast.io", "https://blast-rpc.publicnode.com"] },
  mantle: { id: 5000, symbol: "MNT", rpcs: ["https://rpc.mantle.xyz", "https://mantle-rpc.publicnode.com"] },
  zksync: { id: 324, symbol: "ETH", rpcs: ["https://mainnet.era.zksync.io", "https://zksync-era-rpc.publicnode.com"] },
  cronos: { id: 25, symbol: "CRO", rpcs: ["https://evm.cronos.org", "https://cronos-evm-rpc.publicnode.com"] },
  moonbeam: { id: 1284, symbol: "GLMR", rpcs: ["https://rpc.api.moonbeam.network", "https://moonbeam-rpc.publicnode.com"] },
};
const CHAIN_ALIASES = { eth: "ethereum", mainnet: "ethereum", "ethereum mainnet": "ethereum", "eth mainnet": "ethereum", arb: "arbitrum", "arbitrum one": "arbitrum", op: "optimism", "op mainnet": "optimism", "optimism mainnet": "optimism", matic: "polygon", "polygon pos": "polygon", "polygon mainnet": "polygon", bnb: "bsc", "bnb chain": "bsc", "bnb smart chain": "bsc", "bsc mainnet": "bsc", "binance smart chain": "bsc", avax: "avalanche", "avalanche c-chain": "avalanche", "avax c-chain": "avalanche", "base mainnet": "base", "zksync era": "zksync", "zk sync": "zksync", xdai: "gnosis", "gnosis chain": "gnosis" };
function chainOf(q) {
  const raw = (q.get("chain") || q.get("network") || q.get("chain_id") || "ethereum").toLowerCase().trim();
  let name = CHAIN_ALIASES[raw] || raw;
  if (/^\d+$/.test(raw)) name = Object.keys(CHAINS).find(k => CHAINS[k].id === Number(raw)) || raw;
  const c = CHAINS[name];
  if (!c) throw Object.assign(new Error(`unsupported chain: ${raw}. Supported: ${Object.keys(CHAINS).join(", ")}, bitcoin, solana`), { status: 400 });
  return { name, ...c };
}
async function rpc(chain, method, params) {
  // Race up to 3 RPCs in parallel (first success wins, losers aborted).
  // Sequential fallback with multi-second timeouts made /tx take 10-16s
  // live when one RPC was slow from Workers egress (validator timeouts).
  return rpcTry(chain, method, params, 3500);
}
const hexToBig = (h) => BigInt(h);
async function hGas(q) {
  const chain = chainOf(q);
  const readings = [];
  await Promise.all(chain.rpcs.map(async (url) => {
    try {
      const d = await getJSON(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] }), timeoutMs: 2500 });
      if (d.result) readings.push({ rpc: url, gas_price_gwei: Number(BigInt(d.result)) / 1e9 });
    } catch { /* other RPCs race in parallel */ }
  }));
  if (!readings.length) throw new Error(`no ${chain.name} RPC answered eth_gasPrice`);
  const gwei = median(readings.map(r => r.gas_price_gwei));
  const block = await rpc(chain, "eth_blockNumber", []).catch(() => null);
  return envelope({
    answer: `Current gas price on ${chain.name} is ${gwei} gwei (median of ${readings.length} public RPC(s)).`,
    verdict: "ok", chain: chain.name, chain_id: chain.id, gas_price_gwei: gwei,
    block_number: block ? Number(BigInt(block.result)) : null,
    confidence: readings.length > 1 ? 0.97 : 0.9,
    reason: "eth_gasPrice read live from public JSON-RPC endpoints.",
    summary: `${chain.name} gas ${gwei} gwei.`,
    sources: readings,
  });
}
async function hWalletBalance(q) {
  const chain = chainOf(q);
  const address = need(q, "address");
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw Object.assign(new Error("address must be a 0x-prefixed 40-hex EVM address"), { status: 400 });
  const token = q.get("token") || q.get("token_address");
  if (token) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(token)) throw Object.assign(new Error("token must be a 0x-prefixed 40-hex contract address"), { status: 400 });
    const data = "0x70a08231" + address.slice(2).toLowerCase().padStart(64, "0");
    const [bal, dec, sym] = await Promise.all([
      rpc(chain, "eth_call", [{ to: token, data }, "latest"]),
      rpc(chain, "eth_call", [{ to: token, data: "0x313ce567" }, "latest"]).catch(() => null),
      rpc(chain, "eth_call", [{ to: token, data: "0x95d89b41" }, "latest"]).catch(() => null),
    ]);
    const decimals = dec ? Number(BigInt(dec.result)) : 18;
    const raw = hexToBig(bal.result);
    const balance = Number(raw) / 10 ** decimals;
    let symbol = "tokens";
    if (sym?.result && sym.result.length > 130) { try { symbol = Buffer.from(sym.result.slice(130), "hex").toString("utf8").replace(/\0/g, "").trim() || symbol; } catch { /* keep default */ } }
    return envelope({
      answer: `${address} holds ${balance} ${symbol} (ERC-20 ${token}) on ${chain.name}.`,
      verdict: "ok", chain: chain.name, address, token, symbol, decimals, balance, balance_raw: raw.toString(),
      confidence: 0.97, reason: "balanceOf/decimals/symbol read live via eth_call.",
      summary: `${balance} ${symbol} on ${chain.name}.`,
      sources: [{ rpc: bal.rpc }],
    });
  }
  const [bal, block] = await Promise.all([rpc(chain, "eth_getBalance", [address, "latest"]), rpc(chain, "eth_blockNumber", [])]);
  const wei = hexToBig(bal.result);
  const balance = Number(wei) / 1e18;
  return envelope({
    answer: `${address} holds ${balance} ${chain.symbol} on ${chain.name} at block ${Number(BigInt(block.result))}.`,
    verdict: "ok", chain: chain.name, chain_id: chain.id, address, symbol: chain.symbol,
    balance, balance_wei: wei.toString(), block_number: Number(BigInt(block.result)),
    confidence: 0.97, reason: "eth_getBalance read live from public JSON-RPC.",
    summary: `${balance} ${chain.symbol} on ${chain.name}.`,
    sources: [{ rpc: bal.rpc }],
  });
}
async function hTokenSupply(q) {
  const chain = chainOf(q);
  const token = q.get("token") || q.get("address") || q.get("contract");
  if (!token || !/^0x[0-9a-fA-F]{40}$/.test(token)) throw Object.assign(new Error("token/address must be a 0x-prefixed 40-hex contract address"), { status: 400 });
  const [sup, dec, sym, block] = await Promise.all([
    rpc(chain, "eth_call", [{ to: token, data: "0x18160ddd" }, "latest"]),
    rpc(chain, "eth_call", [{ to: token, data: "0x313ce567" }, "latest"]).catch(() => null),
    rpc(chain, "eth_call", [{ to: token, data: "0x95d89b41" }, "latest"]).catch(() => null),
    rpc(chain, "eth_blockNumber", []),
  ]);
  const decimals = dec ? Number(BigInt(dec.result)) : 18;
  const raw = hexToBig(sup.result);
  const totalSupply = Number(raw) / 10 ** decimals;
  let symbol = "tokens";
  if (sym?.result && sym.result.length > 130) { try { symbol = Buffer.from(sym.result.slice(130), "hex").toString("utf8").replace(/\0/g, "").trim() || symbol; } catch { /* keep */ } }
  return envelope({
    answer: `Total supply of ${symbol} (${token}) on ${chain.name} is ${totalSupply} at block ${Number(BigInt(block.result))}.`,
    verdict: "ok", chain: chain.name, token, symbol, decimals, total_supply: totalSupply, total_supply_raw: raw.toString(),
    block_number: Number(BigInt(block.result)),
    confidence: 0.97, reason: "totalSupply/decimals/symbol read live via eth_call at latest block.",
    summary: `${symbol} total supply ${totalSupply}.`,
    sources: [{ rpc: sup.rpc }],
  });
}
const METHOD_NAMES = {
  "0xa9059cbb": "transfer(address,uint256)", "0x23b872dd": "transferFrom(address,address,uint256)",
  "0x095ea7b3": "approve(address,uint256)", "0x70a08231": "balanceOf(address)",
  "0x18160ddd": "totalSupply()", "0x313ce567": "decimals()", "0x95d89b41": "symbol()",
  "0x38ed1739": "swapExactTokensForTokens", "0x7ff36ab5": "swapExactETHForTokens",
  "0x18cbafe5": "swapExactTokensForETH", "0x5f575529": "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  "0x791ac947": "swapExactTokensForETHSupportingFeeOnTransferTokens", "0xb6f9de95": "swapExactETHForTokensSupportingFeeOnTransferTokens",
  "0x414bf389": "exactInputSingle", "0xc04b8d59": "exactInput", "0xdb3e2198": "exactOutputSingle",
  "0x3593564c": "execute(bytes,bytes[],uint256)", "0x24856bc3": "execute(bytes,bytes[])",
  "0xd0e30db0": "deposit()", "0x2e1a7d4d": "withdraw(uint256)", "0xa694fc3a": "stake(uint256)",
  "0x2e17de78": "unstake(uint256)", "0x3d18b912": "getReward()", "0xe9fad8ee": "exit()",
  "0x42842e0e": "safeTransferFrom(address,address,uint256)", "0xb88d4fde": "safeTransferFrom(address,address,uint256,bytes)",
  "0x6352211e": "ownerOf(uint256)", "0x40c10f19": "mint(address,uint256)", "0xa0712d68": "mint(uint256)",
  "0x1249c58b": "mint()", "0x6a627842": "mint(address)", "0x42966c68": "burn(uint256)",
  "0x8da5cb5b": "owner()", "0xf2fde38b": "transferOwnership(address)", "0x715018a6": "renounceOwnership()",
  "0x4e71d92d": "claim()", "0x379607f5": "claim(uint256)", "0x2f52ebb7": "claim(address)",
  "0x1cff79cd": "execute(address,uint256,bytes)", "0xb61d27f6": "execute(address,uint256,bytes)",
  "0x61d27f64": "executeBatch(address[],uint256[],bytes[])",
  "0x5ae401dc": "multicall(uint256,bytes[])", "0xac9650d8": "multicall(bytes[])",
  "0x0162e2d0": "multicall(bytes[])", "0x1f0464d1": "multicall(bytes32,bytes[])",
};
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
// Race RPCs in parallel: first successful JSON-RPC response wins (a null
// result is a valid answer), losers are aborted. count = how many RPCs to
// race (Workers free plan caps subrequests per request, so keep counts
// small); offset/prefer pick which RPCs enter the race.
async function rpcTry(chain, method, params, timeoutMs = 3000, firstOnly = false, offset = 0, prefer = null, count = null) {
  let urls = chain.rpcs.slice(offset);
  if (prefer && urls.includes(prefer)) urls = [prefer, ...urls.filter(u => u !== prefer)];
  urls = urls.slice(0, count ?? (firstOnly ? 1 : 3));
  if (!urls.length) throw new Error(`no RPC configured for ${chain.name}`);
  return new Promise((resolve, reject) => {
    let remaining = urls.length, settled = false, lastErr = null;
    const ctls = urls.map(() => new AbortController());
    urls.forEach((url, i) => {
      getJSON(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), timeoutMs, signal: ctls[i].signal })
        .then(d => {
          if (d.error) throw new Error(d.error.message || JSON.stringify(d.error));
          if (!settled) { settled = true; ctls.forEach((c, j) => { if (j !== i) c.abort(); }); resolve({ result: d.result, rpc: url }); }
        })
        .catch(e => { lastErr = e; if (--remaining === 0 && !settled) reject(lastErr || new Error(`no RPC answered for ${chain.name}`)); });
    });
  });
}
async function tokenMeta(chain, token, prefer = null) {
  const [dec, sym] = await Promise.all([
    rpcTry(chain, "eth_call", [{ to: token, data: "0x313ce567" }, "latest"], 1600, true, 0, prefer).catch(() => null),
    rpcTry(chain, "eth_call", [{ to: token, data: "0x95d89b41" }, "latest"], 1600, true, 0, prefer).catch(() => null),
  ]);
  let decimals = 18, symbol = "tokens";
  try { if (dec?.result) decimals = Number(BigInt(dec.result)); } catch { /* keep */ }
  if (sym?.result && sym.result.length > 130) { try { symbol = Buffer.from(sym.result.slice(130), "hex").toString("utf8").replace(/\0/g, "").trim() || symbol; } catch { /* keep */ } }
  else if (sym?.result && sym.result.length === 66) { try { symbol = Buffer.from(sym.result.slice(2), "hex").toString("utf8").replace(/\0/g, "").trim() || symbol; } catch { /* keep */ } }
  return { decimals, symbol };
}
async function describeEvmTx(chain, hash, t, rpcUrl) {
  const [receipt, head, block] = await Promise.all([
    rpcTry(chain, "eth_getTransactionReceipt", [hash], 3200, false, 0, rpcUrl).catch(() => ({ result: null })),
    rpcTry(chain, "eth_blockNumber", [], 2500, false, 0, rpcUrl, 2).catch(() => ({ result: null })),
    t.blockNumber ? rpcTry(chain, "eth_getBlockByNumber", [t.blockNumber, false], 3200, false, 0, rpcUrl).catch(() => ({ result: null })) : Promise.resolve({ result: null }),
  ]);
  let r = receipt.result;
  const blockNumber = t.blockNumber ? Number(BigInt(t.blockNumber)) : null;
  if (!r && blockNumber) {
    // Mined tx but receipt fetch failed transiently: retry once before
    // claiming anything (never report a mined tx as pending).
    r = (await rpcTry(chain, "eth_getTransactionReceipt", [hash], 3200, false, 0, rpcUrl).catch(() => ({ result: null }))).result;
  }
  const headNum = head.result ? Number(BigInt(head.result)) : null;
  const input0 = t.input || t.data || "0x";
  const status = !blockNumber ? "pending"
    : !r ? "mined"
    : r.status === "0x1" || r.status === 1 ? "success"
    : r.status === "0x0" || r.status === 0 ? "reverted"
    // Pre-Byzantium receipts carry a state root instead of status; a plain
    // value transfer or a tx with logs in that era succeeded.
    : (input0 === "0x" || (r.logs && r.logs.length)) ? "success" : "mined";
  const valueWei = BigInt(t.value || "0x0");
  const valueNative = Number(valueWei) / 1e18;
  const gasUsed = r?.gasUsed ? Number(BigInt(r.gasUsed)) : null;
  const effGasPriceGwei = r?.effectiveGasPrice ? Number(BigInt(r.effectiveGasPrice)) / 1e9 : (t.gasPrice ? Number(BigInt(t.gasPrice)) / 1e9 : null);
  const feeNative = gasUsed != null && effGasPriceGwei != null ? gasUsed * effGasPriceGwei / 1e9 : null;
  const timestamp = block.result?.timestamp ? new Date(Number(BigInt(block.result.timestamp)) * 1000).toISOString() : null;
  const input = t.input || t.data || "0x";
  const selector = input.length >= 10 ? input.slice(0, 10).toLowerCase() : null;
  const method = selector ? (METHOD_NAMES[selector] || null) : null;
  // Decode ERC-20 Transfer logs (cap distinct tokens for metadata lookups).
  const rawTransfers = (r?.logs || []).filter(l => (l.topics?.[0] || "").toLowerCase() === TRANSFER_TOPIC && l.topics.length >= 3);
  const tokenAddrs = [...new Set(rawTransfers.map(l => l.address.toLowerCase()))].slice(0, 3);
  const metas = {};
  await Promise.all(tokenAddrs.map(async a => { metas[a] = await tokenMeta(chain, a, rpcUrl).catch(() => ({ decimals: 18, symbol: "tokens" })); }));
  const tokenTransfers = rawTransfers.slice(0, 10).map(l => {
    const meta = metas[l.address.toLowerCase()] || { decimals: 18, symbol: "tokens" };
    const raw = BigInt(l.data && l.data !== "0x" ? l.data : "0x0");
    return {
      token: l.address, symbol: meta.symbol, decimals: meta.decimals,
      from: "0x" + l.topics[1].slice(-40), to: "0x" + l.topics[2].slice(-40),
      amount: Number(raw) / 10 ** meta.decimals, amount_raw: raw.toString(),
    };
  });
  const transferText = tokenTransfers.length
    ? " Token transfers: " + tokenTransfers.map(x => `${x.amount} ${x.symbol} (${x.token}) from ${x.from} to ${x.to}`).join("; ") + "."
    : "";
  return envelope({
    answer: `Transaction ${hash} on ${chain.name} (chain id ${chain.id}): status ${status}${timestamp ? `, mined at ${timestamp}` : ""}, from ${t.from} to ${t.to || "(contract creation)"}, native value ${valueNative} ${chain.symbol} (${valueWei.toString()} wei), block ${blockNumber}, confirmations ${blockNumber && headNum ? headNum - blockNumber + 1 : 0}, gas used ${gasUsed}, effective gas price ${effGasPriceGwei} gwei, transaction fee ${feeNative} ${chain.symbol}${method ? `, method ${method}` : selector ? `, method selector ${selector}` : ", plain native transfer (no calldata)"}${r?.contractAddress ? `, created contract ${r.contractAddress}` : ""}.${transferText}`,
    verdict: status, chain: chain.name, chain_id: chain.id, hash, tx_hash: hash, status,
    from: t.from, to: t.to, value_native: valueNative, value_wei: valueWei.toString(), symbol: chain.symbol,
    block_number: blockNumber, block_timestamp: timestamp, timestamp,
    confirmations: blockNumber && headNum ? headNum - blockNumber + 1 : 0,
    gas_used: gasUsed, gas_limit: t.gas ? Number(BigInt(t.gas)) : null,
    effective_gas_price_gwei: effGasPriceGwei, fee_native: feeNative,
    nonce: t.nonce ? Number(BigInt(t.nonce)) : null,
    method, method_selector: selector, input_size_bytes: Math.max(0, (input.length - 2) / 2),
    contract_address: r?.contractAddress || null, log_count: r?.logs?.length ?? null,
    token_transfers: tokenTransfers,
    confidence: 0.98, reason: "Transaction, receipt, block timestamp and ERC-20 Transfer logs read live from public JSON-RPC.",
    summary: `${status} tx on ${chain.name}, ${valueNative} ${chain.symbol}${tokenTransfers.length ? `, ${tokenTransfers.length} token transfer(s)` : ""}.`,
    sources: [{ rpc: rpcUrl }],
  });
}
async function hTxBitcoin(txid) {
  // Race two explorers (3s cap); third only if both fail. Sequential 9s
  // timeouts could stall a bare-64-hex lookup for ~27s.
  let d = null, source = null;
  const bases = ["https://btcscan.org/api", "https://blockstream.info/api", "https://mempool.space/api"];
  const attempt = (base) => getJSON(`${base}/tx/${txid}`, { timeoutMs: 3000 }).then(r => ({ r, base }));
  try { const w = await Promise.any([attempt(bases[0]), attempt(bases[1])]); d = w.r; source = w.base; }
  catch { try { const w = await attempt(bases[2]); d = w.r; source = w.base; } catch { /* not found / unreachable */ } }
  if (!d || !d.txid) return null;
  const inSats = (d.vin || []).reduce((s, v) => s + (v.prevout?.value || 0), 0);
  const outSats = (d.vout || []).reduce((s, v) => s + (v.value || 0), 0);
  const confirmed = !!d.status?.confirmed;
  const timestamp = d.status?.block_time ? new Date(d.status.block_time * 1000).toISOString() : null;
  const outs = (d.vout || []).map(v => ({ address: v.scriptpubkey_address || null, value_btc: (v.value || 0) / 1e8 }));
  return envelope({
    answer: `Bitcoin transaction ${txid}: status ${confirmed ? "confirmed" : "unconfirmed (mempool)"}${timestamp ? `, mined at ${timestamp}` : ""}, block height ${d.status?.block_height ?? null}, total output ${outSats / 1e8} BTC across ${outs.length} output(s)${outs[0]?.address ? `, first output ${outs[0].value_btc} BTC to ${outs[0].address}` : ""}, fee ${d.fee != null ? d.fee / 1e8 : null} BTC (${d.fee ?? null} sats), size ${d.size ?? null} bytes, weight ${d.weight ?? null}.`,
    verdict: confirmed ? "success" : "pending", chain: "bitcoin", hash: txid, tx_hash: txid,
    status: confirmed ? "confirmed" : "pending", block_number: d.status?.block_height ?? null,
    block_timestamp: timestamp, timestamp, value_native: outSats / 1e8, symbol: "BTC",
    fee_native: d.fee != null ? d.fee / 1e8 : null, fee_sats: d.fee ?? null,
    inputs: (d.vin || []).length, outputs: outs, size_bytes: d.size ?? null, weight: d.weight ?? null,
    confidence: 0.98, reason: "Bitcoin transaction read live from public block explorer API.",
    summary: `${confirmed ? "confirmed" : "pending"} BTC tx, ${outSats / 1e8} BTC output.`,
    sources: [{ api: source }],
  });
}
async function hTxSolana(sig) {
  // Public Solana RPCs rate-limit shared egress IPs intermittently, so race
  // three endpoints in parallel and retry once; first non-null result wins.
  const urls = ["https://solana-mainnet.gateway.tatum.io", "https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com", "https://api.mainnet.solana.com"];
  let d = null; const solanaErrors = [];
  for (const ver of [1, 0]) {
    if (d) break;
    const attempts = urls.map(url =>
      getJSON(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: ver, commitment: "confirmed" }] }), timeoutMs: 3500 })
        .then(r => r.result ? { ok: r.result } : { err: `${url.split("/")[2]} v${ver}: ${r.error ? JSON.stringify(r.error).slice(0, 80) : "null result"}` })
        .catch(e => ({ err: `${url.split("/")[2]} v${ver}: ${e.message.slice(0, 80)}` })));
    const results = await Promise.all(attempts);
    d = results.find(r => r.ok)?.ok || null;
    if (!d) solanaErrors.push(...results.map(r => r.err));
  }
  if (!d) return { __notFound: true, errors: [...new Set(solanaErrors)].slice(0, 6) };
  const err = d.meta?.err || null;
  const status = err ? "failed" : "success";
  const timestamp = d.blockTime ? new Date(d.blockTime * 1000).toISOString() : null;
  const keys = d.transaction?.message?.accountKeys || [];
  const signer = keys[0]?.pubkey || keys[0] || null;
  const feeSol = d.meta?.fee != null ? d.meta.fee / 1e9 : null;
  const programs = [...new Set((d.transaction?.message?.instructions || []).map(i => i.programId || i.program || (i.programIdIndex != null ? (keys[i.programIdIndex]?.pubkey || keys[i.programIdIndex]) : null)).filter(Boolean))];
  return envelope({
    answer: `Solana transaction ${sig}: status ${status}${err ? ` (error ${JSON.stringify(err)})` : ""}${timestamp ? `, block time ${timestamp}` : ""}, slot ${d.slot}, fee payer ${signer}, fee ${feeSol} SOL (${d.meta?.fee ?? null} lamports), programs invoked: ${programs.join(", ") || "none parsed"}.`,
    verdict: status, chain: "solana", hash: sig, tx_hash: sig, status,
    from: signer, slot: d.slot, block_number: d.slot, block_timestamp: timestamp, timestamp,
    fee_native: feeSol, symbol: "SOL", error: err, programs,
    confidence: 0.98, reason: "Solana transaction read live from public JSON-RPC getTransaction.",
    summary: `${status} Solana tx at slot ${d.slot}, fee ${feeSol} SOL.`,
    sources: [{ rpc: "https://api.mainnet-beta.solana.com" }],
  });
}
async function hTx(q) {
  const rawHash = (q.get("tx_hash") || q.get("hash") || q.get("transaction_hash") || q.get("txid") || q.get("signature") || "").trim();
  if (!rawHash) throw Object.assign(new Error("missing required parameter: tx_hash"), { status: 400 });
  const chainRaw = (q.get("chain") || q.get("network") || q.get("chain_id") || "").toLowerCase().trim();
  const isEvmHash = /^0x[0-9a-fA-F]{64}$/.test(rawHash);
  const isBare64 = /^[0-9a-fA-F]{64}$/.test(rawHash);
  const isSolSig = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(rawHash);
  // Explicit non-EVM chain, or Solana-shaped signature with no chain given.
  if (chainRaw === "bitcoin" || chainRaw === "btc") {
    const txid = rawHash.replace(/^0x/, "").toLowerCase();
    const r = await hTxBitcoin(txid);
    if (r) return r;
    return envelope({ answer: `Bitcoin transaction ${txid} was not found.`, verdict: "not_found", chain: "bitcoin", hash: txid, tx_hash: txid, status: "not_found", confidence: 0.95, reason: "Public Bitcoin explorer APIs returned no such transaction.", summary: "Transaction not found.", sources: [{ api: "blockstream.info" }] });
  }
  if (chainRaw === "solana" || chainRaw === "sol" || (!chainRaw && isSolSig && !isEvmHash && !isBare64)) {
    const r = await hTxSolana(rawHash);
    if (r && !r.__notFound) return r;
    return envelope({ answer: `Solana transaction ${rawHash} was not found.`, verdict: "not_found", chain: "solana", hash: rawHash, tx_hash: rawHash, status: "not_found", confidence: 0.6, reason: `Public Solana RPC getTransaction returned no result. Upstream outcomes: ${(r?.errors || []).join("; ") || "none recorded"}.`, summary: "Transaction not found.", sources: [{ rpc: "https://api.mainnet-beta.solana.com" }] });
  }
  if (!isEvmHash && !isBare64) throw Object.assign(new Error("tx_hash must be a 0x-prefixed 64-hex EVM hash, a 64-hex Bitcoin txid, or a base58 Solana signature"), { status: 400 });
  const hash = isEvmHash ? rawHash.toLowerCase() : "0x" + rawHash.toLowerCase();
  if (chainRaw) {
    const chain = chainOf(q);
    const tx = await rpcTry(chain, "eth_getTransactionByHash", [hash]);
    if (!tx.result) return envelope({
      answer: `Transaction ${hash} was not found on ${chain.name}.`,
      verdict: "not_found", chain: chain.name, chain_id: chain.id, hash, tx_hash: hash, status: "not_found", confidence: 0.95,
      reason: "eth_getTransactionByHash returned null on public RPC.",
      summary: "Transaction not found.", sources: [{ rpc: tx.rpc }],
    });
    return describeEvmTx(chain, hash, tx.result, tx.rpc);
  }
  // No chain named (the canonical ONCHAIN_TX_LOOKUP_GENERAL request carries
  // only tx_hash): search ALL supported EVM chains in ONE parallel batch,
  // one primary RPC per chain with a 2.2s cap, exiting the moment a chain
  // has the tx. The old 3 sequential waves of 6 (each RPC tried up to 3
  // endpoints at 3.5s) took 10-16s live and the validator timed out on
  // 2 of 5 asks. Chains whose primary RPC errors (not null) get one retry
  // on their second RPC, only if nothing was found. Bare 64-hex ids also
  // check Bitcoin in the same batch. Subrequests: 18 search + <=9 describe
  // race + <=6 token-meta = well under the Workers free-plan cap of 50.
  const evmNames = ["ethereum", "base", "arbitrum", "polygon", "bsc", "optimism",
    "avalanche", "linea", "scroll", "gnosis", "zksync", "blast",
    "mantle", "celo", "fantom", "cronos", "moonbeam", "sepolia"];
  let answered = 0;
  const searchBatch = (jobs) => new Promise(resolve => {
    let remaining = jobs.length, done = false;
    const errors = [];
    if (!remaining) return resolve({ hit: null, errors });
    for (const job of jobs) {
      job.then(hit => {
        if (hit?.error) errors.push(hit.error);
        else answered++;
        if (hit && !hit.error && !done) { done = true; resolve({ hit, errors }); }
        else if (--remaining === 0 && !done) resolve({ hit: null, errors });
      }, () => { if (--remaining === 0 && !done) resolve({ hit: null, errors }); });
    }
  });
  const chainJob = (name, offset) => (async () => {
    const chain = { name, ...CHAINS[name] };
    // Top-6 priority chains race 2 RPCs; the rest 1 (+1 retry on error).
    const count = offset === 0 && evmNames.indexOf(name) < 6 ? 2 : offset > 0 ? 2 : 1;
    try {
      const tx = await rpcTry(chain, "eth_getTransactionByHash", [hash], offset === 0 ? 2200 : 1600, false, offset, null, count);
      return tx.result ? { chain, tx } : null;
    } catch { return { error: name }; }
  })();
  const jobs = evmNames.map(name => chainJob(name, 0));
  if (isBare64) jobs.push(hTxBitcoin(rawHash.toLowerCase()).then(r => r ? { bitcoin: r } : null).catch(() => null));
  let { hit, errors } = await searchBatch(jobs);
  if (!hit && errors.length) {
    const retry = await searchBatch(errors.map(name => chainJob(name, 1)));
    hit = retry.hit;
  }
  if (hit?.chain) return describeEvmTx(hit.chain, hash, hit.tx.result, hit.tx.rpc);
  if (hit?.bitcoin) return hit.bitcoin;
  return envelope({
    answer: `Transaction ${hash} was not found on any searched chain (${evmNames.join(", ")}${isBare64 ? ", bitcoin" : ""}).`,
    verdict: "not_found", hash, tx_hash: hash, status: "not_found", chains_searched: evmNames,
    confidence: answered >= evmNames.length / 2 ? 0.95 : 0.6,
    reason: `eth_getTransactionByHash returned null on ${answered} of ${evmNames.length} chain searches.`,
    summary: "Transaction not found on searched chains.", sources: [{ rpc: "public JSON-RPC endpoints per chain" }],
  });
}

// ---------- URL scan verdict (deterministic heuristics + DNS) ----------
const BRANDS = { binance: "binance.com", coinbase: "coinbase.com", metamask: "metamask.io", uniswap: "uniswap.org", opensea: "opensea.io", ledger: "ledger.com", trezor: "trezor.io", paypal: "paypal.com", google: "google.com", apple: "apple.com", microsoft: "microsoft.com", amazon: "amazon.com", netflix: "netflix.com", telegram: "telegram.org", discord: "discord.com", bybit: "bybit.com", okx: "okx.com", kraken: "kraken.com", trustwallet: "trustwallet.com", phantom: "phantom.app", galxe: "galxe.com", zealy: "zealy.io", layerzero: "layerzero.network", arbitrum: "arbitrum.io", optimism: "optimism.io", polygon: "polygon.technology", ethereum: "ethereum.org", solana: "solana.com" };
const SHORTENERS = new Set(["bit.ly", "tinyurl.com", "t.co", "goo.gl", "rb.gy", "cutt.ly", "shorturl.at", "is.gd", "s.id", "rebrand.ly"]);
const RISKY_TLDS = new Set(["zip", "mov", "top", "xyz", "click", "link", "live", "online", "site", "fun", "icu", "buzz", "work", "quest", "claim", "airdrop", "gift", "free"]);
const BAIT_WORDS = ["airdrop", "claim", "free", "bonus", "giveaway", "reward", "verify-wallet", "connect-wallet", "seed", "recovery", "validate", "sync-wallet", "double", "elon", "official-claim"];
async function doh(name, type) {
  return getJSON(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" } });
}
async function hUrlScan(q) {
  const raw = need(q, "url");
  let u;
  try { u = new URL(raw.includes("://") ? raw : "https://" + raw); } catch { throw Object.assign(new Error(`unparseable URL: ${raw}`), { status: 400 }); }
  const host = u.hostname.toLowerCase();
  const findings = [];
  let score = 0; // 0 safe .. 100 dangerous
  const registrable = host.split(".").slice(-2).join(".");
  for (const [brand, official] of Object.entries(BRANDS)) {
    if (host.includes(brand) && registrable !== official && !host.endsWith("." + official)) {
      findings.push(`brand impersonation: host contains "${brand}" but registrable domain is ${registrable}, not ${official}`); score += 55;
    }
  }
  if (host.startsWith("xn--") || host.includes(".xn--")) { findings.push("punycode host (possible homograph spoof)"); score += 30; }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) { findings.push("raw IP address host"); score += 35; }
  if (SHORTENERS.has(registrable)) { findings.push(`URL shortener (${registrable}) hides the real destination`); score += 25; }
  const tld = host.split(".").pop();
  if (RISKY_TLDS.has(tld)) { findings.push(`high-abuse TLD .${tld}`); score += 15; }
  if (u.protocol === "http:") { findings.push("plain HTTP, no TLS"); score += 15; }
  if (u.username || u.password) { findings.push("credentials embedded in URL (classic phishing trick)"); score += 40; }
  const pathText = (u.pathname + u.search).toLowerCase();
  const bait = BAIT_WORDS.filter(w => pathText.includes(w) || host.includes(w));
  if (bait.length) { findings.push(`bait words in host/path: ${bait.join(", ")}`); score += Math.min(30, bait.length * 12); }
  if (host.split(".").length >= 5) { findings.push("deeply nested subdomains"); score += 10; }
  if (host.replace(/[^0-9]/g, "").length >= 6) { findings.push("many digits in hostname"); score += 8; }
  if (host.includes("--")) { findings.push("double hyphen in hostname"); score += 8; }
  let dns = null;
  try {
    const d = await doh(host, "A");
    dns = { status: d.Status, answers: (d.Answer || []).map(a => a.data) };
    if (d.Status === 3) { findings.push("domain does not resolve (NXDOMAIN)"); score += 20; }
    else if (!dns.answers.length) { findings.push("no A records returned"); score += 10; }
  } catch { findings.push("DNS lookup failed; verdict is heuristic-only"); }
  score = Math.min(100, score);
  const verdict = score >= 50 ? "dangerous" : score >= 25 ? "suspicious" : "likely_safe";
  const safe = verdict === "likely_safe";
  return envelope({
    answer: `${raw} verdict: ${verdict} (risk score ${score}/100). ${findings.length ? "Findings: " + findings.join("; ") + "." : "No impersonation, shortener, bait-word, or DNS red flags found."}`,
    verdict, safe, risk_score: score, url: u.toString(), host, registrable_domain: registrable,
    findings, dns,
    confidence: dns ? 0.85 : 0.7,
    reason: "Deterministic checks: brand-impersonation vs official domains, punycode, shortener, TLD, bait words, embedded credentials, live DNS resolution. Not a substitute for a full threat-feed scan.",
    summary: `${host}: ${verdict} (${score}/100).`,
    sources: [{ source: "Cloudflare DoH", url: "https://cloudflare-dns.com" }],
  });
}

// ---------- Academic search (Crossref, keyless) ----------
async function hAcademic(q) {
  const query = need(q, "query");
  const rows = Math.min(10, Math.max(1, Number(q.get("limit") || 5)));
  // Race two Crossref query variants; single-upstream latency spiked to
  // ~6.7s live, which risks validator timeouts on this intent too.
  const sel = "DOI,title,author,published,container-title,is-referenced-by-count,URL,type";
  const d = await Promise.any([
    getJSON(`https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(query)}&rows=${rows}&select=${sel}`, { timeoutMs: 6000 }),
    getJSON(`https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${rows}&select=${sel}&sort=relevance`, { timeoutMs: 6000 }),
  ]);
  const items = (d.message?.items || []).map(it => ({
    title: it.title?.[0] || null, doi: it.DOI || null,
    authors: (it.author || []).slice(0, 5).map(a => [a.given, a.family].filter(Boolean).join(" ")),
    year: it.published?.["date-parts"]?.[0]?.[0] || null,
    venue: it["container-title"]?.[0] || null,
    citations: it["is-referenced-by-count"] ?? null, url: it.URL || (it.DOI ? `https://doi.org/${it.DOI}` : null), type: it.type || null,
  }));
  if (!items.length) throw new Error(`Crossref returned no works for: ${query}`);
  return envelope({
    answer: `Top Crossref results for "${query}": ` + items.map((x, i) => `${i + 1}. ${x.title} (${x.year || "n.d."}, ${x.venue || "venue n/a"}, DOI ${x.doi})`).join(" "),
    verdict: "ok", query, total_results: d.message["total-results"], results: items,
    confidence: 0.9, reason: "Live Crossref bibliographic search; DOIs are resolvable identifiers.",
    summary: `${items.length} scholarly works for "${query}".`,
    sources: [{ source: "Crossref", url: "https://api.crossref.org" }],
  });
}

// ---------- CVE lookup (CVE.org services, keyless) ----------
async function hCve(q) {
  const id = (q.get("id") || q.get("cve") || q.get("cve_id") || "").toUpperCase();
  if (!/^CVE-\d{4}-\d{4,}$/.test(id)) throw Object.assign(new Error("id must look like CVE-YYYY-NNNN"), { status: 400 });
  const d = await getJSON(`https://cveawg.mitre.org/api/cve/${id}`);
  const cna = d.containers?.cna || {};
  const allMetrics = [...(cna.metrics || []), ...((d.containers?.adp || []).flatMap(a => a.metrics || []))];
  const metric = allMetrics.find(m => m.cvssV3_1 || m.cvssV3_0 || m.cvssV4_0) || {};
  const cvss = metric.cvssV3_1 || metric.cvssV3_0 || metric.cvssV4_0 || {};
  const title = cna.title || d.cveMetadata?.state || id;
  const desc = cna.descriptions?.find(x => x.lang === "en")?.value || null;
  return envelope({
    answer: `${id}: ${title}. CVSS base score ${cvss.baseScore ?? "not published"} (${cvss.baseSeverity ?? "severity n/a"}). ${desc ? desc.slice(0, 300) : ""}`,
    verdict: "ok", cve_id: id, title, description: desc,
    cvss_base_score: cvss.baseScore ?? null, cvss_severity: cvss.baseSeverity ?? null,
    cvss_vector: cvss.vectorString ?? null,
    state: d.cveMetadata?.state || null, published: d.cveMetadata?.datePublished || null,
    affected: (cna.affected || []).slice(0, 5).map(a => ({ vendor: a.vendor, product: a.product })),
    confidence: 0.95, reason: "Live CVE record from CVE.org services (cveawg.mitre.org).",
    summary: `${id} CVSS ${cvss.baseScore ?? "n/a"}.`,
    sources: [{ source: "CVE.org", url: `https://www.cve.org/CVERecord?id=${id}` }],
  });
}

// ---------- DNS records (DoH, two resolvers) ----------
async function hDns(q) {
  const name = (q.get("name") || q.get("hostname") || q.get("domain") || need(q, "name")).replace(/^https?:\/\//, "").split("/")[0];
  const type = (q.get("record_type") || q.get("type") || "A").toUpperCase();
  if (!["A", "AAAA", "MX", "TXT", "NS", "CNAME", "SOA", "CAA"].includes(type)) throw Object.assign(new Error(`unsupported record type: ${type}`), { status: 400 });
  const [a, b] = await Promise.allSettled([
    doh(name, type),
    getJSON(`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`),
  ]);
  const parse = (s) => s.status === "fulfilled" ? (s.value.Answer || []).map(x => ({ data: x.data, ttl: x.TTL })) : null;
  const cf = parse(a), gg = parse(b);
  const records = cf || gg;
  if (!records) throw new Error(`both DoH resolvers failed for ${name} ${type}`);
  const agree = cf && gg ? JSON.stringify(cf.map(r => r.data).sort()) === JSON.stringify(gg.map(r => r.data).sort()) : null;
  return envelope({
    answer: `${type} records for ${name}: ${records.length ? records.map(r => r.data).join(", ") : "none"}.`,
    verdict: records.length ? "ok" : "no_records", name, type, records,
    resolvers_agree: agree,
    confidence: agree ? 0.98 : 0.9,
    reason: "Cloudflare + Google DNS-over-HTTPS compared live.",
    summary: `${name} ${type}: ${records.length} record(s).`,
    sources: [{ source: "Cloudflare DoH" }, { source: "Google Public DNS" }],
  });
}

// ---------- IP geolocation (ipwho.is -> ipinfo.io -> db-ip, keyless) ----------
// Shared egress IPs (Workers) get rate-limited by single providers
// (observed ipwho.is + ipapi.co 429), so try three independent keyless
// sources and normalize; fail closed only if all three fail.
async function hIpGeo(q) {
  const ip = need(q, "ip");
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && !ip.includes(":")) throw Object.assign(new Error("ip must be an IPv4 or IPv6 address"), { status: 400 });
  const errors = [];
  let d = null, source = null;
  try {
    const w = await getJSON(`https://ipwho.is/${encodeURIComponent(ip)}`);
    if (w.success === false) throw new Error(w.message || "lookup failed");
    d = { city: w.city, region: w.region, country: w.country, country_code: w.country_code,
          latitude: w.latitude, longitude: w.longitude, isp: w.connection?.isp || null,
          asn: w.connection?.asn || null, timezone: w.timezone?.id || null };
    source = "ipwho.is";
  } catch (e) { errors.push(`ipwho.is: ${e.message}`); }
  if (!d) try {
    const f = await getJSON(`https://ipinfo.io/${encodeURIComponent(ip)}/json`);
    if (!f.country) throw new Error(f.error?.message || "lookup failed");
    const [lat, lon] = String(f.loc || ",").split(",").map(Number);
    const org = String(f.org || "");
    d = { city: f.city, region: f.region, country: f.country, country_code: f.country,
          latitude: Number.isFinite(lat) ? lat : null, longitude: Number.isFinite(lon) ? lon : null,
          isp: org.replace(/^AS\d+\s*/, "") || null,
          asn: (org.match(/^AS(\d+)/) || [])[1] || null, timezone: f.timezone || null };
    source = "ipinfo.io";
  } catch (e) { errors.push(`ipinfo.io: ${e.message}`); }
  if (!d) try {
    const b = await getJSON(`https://api.db-ip.com/v2/free/${encodeURIComponent(ip)}`);
    if (!b.countryName) throw new Error("lookup failed");
    d = { city: b.city, region: b.stateProv, country: b.countryName, country_code: b.countryCode,
          latitude: null, longitude: null, isp: null, asn: null, timezone: null };
    source = "db-ip.com";
  } catch (e) { errors.push(`db-ip: ${e.message}`); }
  if (!d) throw new Error(`all IP geolocation sources failed: ${errors.join("; ")}`);
  return envelope({
    answer: `${ip} geolocates to ${d.city}, ${d.region}, ${d.country} (ISP ${d.isp || "n/a"}, ASN ${d.asn || "n/a"}).`,
    verdict: "ok", ip, country: d.country, country_code: d.country_code, region: d.region, city: d.city,
    latitude: d.latitude, longitude: d.longitude, isp: d.isp, asn: d.asn, timezone: d.timezone,
    confidence: 0.85, reason: `${source} keyless geolocation; city-level accuracy varies by ISP allocation.`,
    summary: `${ip} -> ${d.city}, ${d.country}.`,
    sources: [{ source, url: `https://${source}` }],
  });
}

// ---------- US equity price (Stooq CSV, keyless) ----------
async function hStock(q) {
  const symbol = (q.get("symbol") || q.get("ticker") || "").trim().toUpperCase();
  if (!/^[A-Z.\-]{1,10}$/.test(symbol)) throw Object.assign(new Error("symbol must be a US equity ticker like AAPL"), { status: 400 });
  // Primary: Yahoo Finance chart API (keyless). Fallback: Stooq CSV (keyless).
  try {
    const d = await getJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=5d`, { headers: { "user-agent": "Mozilla/5.0" } });
    const meta = d.chart?.result?.[0]?.meta;
    if (!meta?.regularMarketPrice) throw new Error("no Yahoo quote");
    return envelope({
      answer: `${symbol} last price ${meta.regularMarketPrice} ${meta.currency || "USD"} (exchange ${meta.exchangeName || "US"}, previous close ${meta.chartPreviousClose ?? "n/a"}).`,
      verdict: "ok", symbol, price_usd: meta.regularMarketPrice, currency: meta.currency || "USD",
      previous_close: meta.chartPreviousClose ?? null, exchange: meta.exchangeName || null,
      market_time: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
      confidence: 0.9, reason: "Yahoo Finance chart API keyless quote; may be delayed outside market hours.",
      summary: `${symbol} ${meta.regularMarketPrice} USD.`,
      sources: [{ source: "Yahoo Finance", url: `https://finance.yahoo.com/quote/${symbol}` }],
    });
  } catch { /* fall through to Stooq */ }
  const csv = await getText(`https://stooq.com/q/l/?s=${symbol.toLowerCase()}.us&f=sd2t2ohlcv&h&e=csv`);
  const lines = csv.trim().split("\n");
  if (lines.length < 2 || lines[1].includes("N/D")) throw new Error(`Stooq has no quote for ${symbol}`);
  const [sym, date, time, open, high, low, close, volume] = lines[1].split(",");
  return envelope({
    answer: `${symbol} last close ${close} USD on ${date} ${time} (open ${open}, high ${high}, low ${low}, volume ${volume}).`,
    verdict: "ok", symbol, price_usd: Number(close), open: Number(open), high: Number(high), low: Number(low),
    volume: Number(volume), date, time,
    confidence: 0.9, reason: "Stooq delayed US equity quote (keyless CSV). Delayed, not real-time tick data.",
    summary: `${symbol} ${close} USD (${date}).`,
    sources: [{ source: "Stooq", url: "https://stooq.com" }],
  });
}

// ---------- Protocol TVL (DefiLlama, keyless) ----------
async function hTvl(q) {
  const protocol = (q.get("protocol") || q.get("slug") || q.get("name") || "").trim().toLowerCase().replace(/\s+/g, "-");
  if (!protocol) throw Object.assign(new Error("missing required parameter: protocol"), { status: 400 });
  const d = await getJSON(`https://api.llama.fi/tvl/${encodeURIComponent(protocol)}`);
  const tvl = typeof d === "number" ? d : Number(d);
  if (!Number.isFinite(tvl)) throw new Error(`DefiLlama returned no TVL for ${protocol}`);
  return envelope({
    answer: `${protocol} total value locked is $${tvl.toLocaleString("en-US")} according to DefiLlama.`,
    verdict: "ok", protocol, tvl_usd: tvl,
    confidence: 0.92, reason: "DefiLlama public TVL endpoint, read live.",
    summary: `${protocol} TVL $${tvl.toLocaleString("en-US")}.`,
    sources: [{ source: "DefiLlama", url: `https://defillama.com/protocol/${protocol}` }],
  });
}

// ---------- TLS certificate (real handshake) ----------
async function hSsl(q) {
  const host = need(q, "host").replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
  const tls = (await import("node:tls")).default;
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: TIMEOUT_MS }, () => {
      const cert = socket.getPeerCertificate(true);
      const authorized = socket.authorized;
      const authError = socket.authorizationError ? String(socket.authorizationError) : null;
      socket.end();
      if (!cert || !cert.subject) return reject(new Error(`no certificate presented by ${host}`));
      const validFrom = new Date(cert.valid_from), validTo = new Date(cert.valid_to);
      const daysLeft = Math.floor((validTo - Date.now()) / 86400000);
      const expired = daysLeft < 0;
      resolve(envelope({
        answer: `TLS certificate for ${host}: issued by ${cert.issuer?.O || cert.issuer?.CN || "unknown"}, subject CN ${cert.subject?.CN || "n/a"}, valid ${cert.valid_from} to ${cert.valid_to} (${daysLeft} days left), chain authorized: ${authorized}.`,
        verdict: authorized && !expired ? "valid" : "invalid",
        host, authorized, authorization_error: authError, expired, days_left: daysLeft,
        subject: cert.subject, issuer: cert.issuer, valid_from: cert.valid_from, valid_to: cert.valid_to,
        serial_number: cert.serialNumber, fingerprint256: cert.fingerprint256,
        subject_alt_names: cert.subjectaltname || null,
        confidence: 0.98, reason: "Real TLS handshake from this service; chain validation by Node/OpenSSL.",
        summary: `${host} cert ${authorized && !expired ? "valid" : "INVALID"}, ${daysLeft} days left.`,
        sources: [{ source: "direct TLS handshake", host }],
      }));
    });
    socket.on("timeout", () => { socket.destroy(); reject(new Error(`TLS handshake timed out for ${host}`)); });
    socket.on("error", (e) => reject(new Error(`TLS handshake failed for ${host}: ${e.message}`)));
  });
}

const ROUTES = {
  "/health": async () => envelope({ answer: "Nusantara Desk miner is up.", verdict: "ok", service: "nusantara-desk", version: "1.0.0", endpoints: Object.keys(ROUTES), confidence: 1, reason: "health check", summary: "up", sources: [] }),
  "/fx": hFx, "/fx-rate": hFx,
  "/convert": hConvert,
  "/crypto-price": hCrypto,
  "/temperature": hTemperature,
  "/forecast": hForecast,
  "/air-quality": hAirQuality,
  "/gas-price": hGas,
  "/wallet-balance": hWalletBalance,
  "/token-supply": hTokenSupply,
  "/tx": hTx,
  "/url-scan": hUrlScan,
  "/academic-search": hAcademic,
  "/cve": hCve,
  "/dns": hDns,
  "/ip-geo": hIpGeo,
  "/stock-price": hStock,
  "/tvl": hTvl,
  "/ssl": hSsl,
};

// Shared request handling for Node (below) and Cloudflare Workers (worker.mjs).
async function handleRequest(pathname, searchParams, method = "GET", bodyText = "") {
  const handler = ROUTES[pathname];
  if (!handler) return { status: 404, body: { error: `unknown endpoint ${pathname}`, endpoints: Object.keys(ROUTES), verdict: "unknown", confidence: 0 } };
  let q = searchParams;
  if (method === "POST" && bodyText.trim()) {
    try { const body = JSON.parse(bodyText); q = new URLSearchParams(searchParams); for (const [k, v] of Object.entries(body)) if (!q.has(k)) q.set(k, String(v)); }
    catch { /* non-JSON body ignored */ }
  }
  try { return { status: 200, body: await handler(q) }; }
  catch (e) { return { status: e.status || 502, body: { error: e.message, verdict: "unknown", confidence: 0, as_of: nowISO() } }; }
}

let server = null;
if (IS_NODE && import.meta.url === `file://${process.argv[1]}`) {
  const http = (await import("node:http")).default;
  server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const u = new URL(req.url, "http://localhost");
    const { status, body } = await handleRequest(u.pathname, u.searchParams, req.method, Buffer.concat(chunks).toString("utf8"));
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(body, null, 2));
  });
  server.listen(PORT, () => console.log(`nusantara-desk miner listening on :${PORT}`));
}
export { server, ROUTES, handleRequest };
