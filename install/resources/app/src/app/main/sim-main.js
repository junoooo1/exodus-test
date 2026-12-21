'use strict';

/*
 * Exodus Test - simulation layer (main process)
 *
 * This file is loaded ONLY by the isolated COPY of Exodus. It never reads,
 * copies, modifies or opens the original wallet. All simulation data lives in
 * <test datadir>/exodus-sim/simulation.json, where <test datadir> is supplied
 * by the supported --datadir switch.
 *
 * Live prices are fetched by the main process from CoinGecko
 * (https://www.coingecko.com/ - api.coingecko.com) and pushed to the renderer
 * over IPC. Real historical candles come from Binance's public kline API and
 * are cached on disk. The renderer's own network access stays fully blocked.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const electron = require('electron');

const { app, ipcMain, session, shell } = electron;

// Dev-only: allow an explicit local DevTools port for automated testing.
// Never enabled unless the EXODUS_TEST_DEBUG_PORT environment variable is set.
const debugPort = process.env.EXODUS_TEST_DEBUG_PORT;
if (debugPort && /^\d{2,5}$/.test(debugPort)) {
  app.commandLine.appendSwitch('remote-debugging-port', debugPort);
  app.commandLine.appendSwitch('remote-allow-origins', '*');
  console.log(`[Exodus Test] devtools port enabled on 127.0.0.1:${debugPort}`);
}

// These are resolved in init(), after Exodus has applied --datadir.
let STATE_DIR;
let STATE_FILE;
let MARKET_CACHE_FILE;
let HISTORY_CACHE_FILE;

/* ------------------------------------------------------------------------- */
/* Demo portfolio defaults                                                    */
/* ------------------------------------------------------------------------- */

// Raw Exodus asset names. ETH is split across Ethereum mainnet and Base so
// both the combined "Total ETH balance" and every individual network page
// show a real, non-zero balance. Combined ETH = 3.5 + 1.7 = 5.2 ETH.
const DEFAULT_HOLDINGS = {
  bitcoin: 0.18,
  ethereum: 3.5,
  basemainnet: 1.7,
  solana: 45,
  litecoin: 18,
  dogecoin: 8000,
  tetherusd: 1200,
  usdc_avalanchec_185c8bd7: 900,
  ripple: 2500
};

/* ------------------------------------------------------------------------- */
/* Random realistic transaction ids / addresses                               */
/* ------------------------------------------------------------------------- */

const HEX = '0123456789abcdef';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function randFrom(alphabet, length) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
function randHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function chainKind(assetName) {
  const n = String(assetName || '').toLowerCase();
  if (n === 'bitcoin') return 'bitcoin';
  if (n === 'litecoin') return 'litecoin';
  if (n === 'dogecoin') return 'dogecoin';
  if (n === 'solana') return 'solana';
  if (n === 'ripple') return 'ripple';
  if (n === 'cardano') return 'cardano';
  if (n === 'cosmos') return 'cosmos';
  if (n === 'polkadot') return 'polkadot';
  if (n === 'tronmainnet') return 'tron';
  if (n.startsWith('evm') || n === 'ethereum' || n === 'basemainnet' || n === 'optimism' ||
      n === 'avalanchec' || n === 'bsc' || n === 'matic' || n === 'polygon' ||
      n === 'tetherusd' || n === 'usdcoin' || n.startsWith('usdc_') || n.startsWith('usdt_') ||
      n.startsWith('usdcoin_') || n.startsWith('tetherusd_')) return 'evm';
  return 'hex';
}

function randomTxId(assetName) {
  switch (chainKind(assetName)) {
    case 'evm':
    case 'polkadot':
      return '0x' + randHex(32);
    case 'solana':
      return randFrom(B58, 88);
    case 'ripple':
    case 'cosmos':
      return randHex(32).toUpperCase();
    case 'tron':
      return randHex(32);
    case 'bitcoin':
    case 'litecoin':
    case 'dogecoin':
    case 'cardano':
    default:
      return randHex(32);
  }
}

function randomAddress(assetName) {
  switch (chainKind(assetName)) {
    case 'evm':
      return '0x' + randHex(20);
    case 'bitcoin':
      return 'bc1q' + randFrom(B32, 38);
    case 'litecoin':
      return 'ltc1q' + randFrom(B32, 38);
    case 'dogecoin':
      return 'D' + randFrom(B58, 33);
    case 'solana':
      return randFrom(B58, 44);
    case 'ripple':
      return 'r' + randFrom(B58, 33);
    case 'cardano':
      return 'addr1q' + randFrom('abcdefghijklmnopqrstuvwxyz0123456789', 52);
    case 'cosmos':
      return 'cosmos1' + randFrom(B32, 38);
    case 'polkadot':
      return '1' + randFrom(B58, 46);
    case 'tron':
      return 'T' + randFrom(B58, 33);
    default:
      return randHex(32);
  }
}

const PENDING_RECEIVE_MS = 60e3;

/* ------------------------------------------------------------------------- */
/* Simulation state (v2)                                                      */
/* ------------------------------------------------------------------------- */

const roundAmount = n => {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 1e8) / 1e8;
};

function defaultTransactions() {
  const now = Date.now();
  const D = 86400e3;
  const ago = (days, hours) => new Date(now - days * D - (hours || 0) * 3600e3).toISOString();

  const txs = [];
  const add = (assetName, direction, amount, days, hours, note) => {
    const from = randomAddress(assetName);
    const to = randomAddress(assetName);
    txs.push({
      id: 'tx_' + randHex(10),
      assetName,
      direction,
      amount,
      date: ago(days, hours),
      txId: randomTxId(assetName),
      from,
      to,
      note: note || '',
      status: 'simulated'
    });
  };

  // bitcoin: 0.25 - 0.07 + 0.05 - 0.05 = 0.18
  add('bitcoin', 'in', 0.25, 32, 4, 'Opening demo balance');
  add('bitcoin', 'out', 0.07, 11, 2, 'Demo payment');
  add('bitcoin', 'in', 0.05, 7, 6, 'Demo deposit');
  add('bitcoin', 'out', 0.05, 2, 3, 'Demo payment');

  // ethereum mainnet: 4.0 - 0.5 = 3.5
  add('ethereum', 'in', 4.0, 38, 5, 'Opening demo balance');
  add('ethereum', 'out', 0.5, 5, 8, 'Demo transfer');

  // ethereum base: 2.0 - 0.3 = 1.7 (combined ETH = 5.2)
  add('basemainnet', 'in', 2.0, 22, 3, 'Demo deposit (Base)');
  add('basemainnet', 'out', 0.3, 2, 6, 'Demo transfer (Base)');

  // solana: 60 - 15 = 45
  add('solana', 'in', 60, 26, 2, 'Opening demo balance');
  add('solana', 'out', 15, 3, 4, 'Demo payment');

  // litecoin: 22 - 4 = 18
  add('litecoin', 'in', 22, 19, 7, 'Demo deposit');
  add('litecoin', 'out', 4, 6, 1, 'Demo payment');

  // dogecoin: 10000 - 2000 = 8000
  add('dogecoin', 'in', 10000, 15, 5, 'Demo deposit');
  add('dogecoin', 'out', 2000, 1, 7, 'Demo tip');

  // tether: 1500 - 300 = 1200
  add('tetherusd', 'in', 1500, 10, 3, 'Demo deposit');
  add('tetherusd', 'out', 300, 4, 5, 'Demo payment');

  // usdc: 1000 - 100 = 900
  add('usdc_avalanchec_185c8bd7', 'in', 1000, 12, 6, 'Demo deposit');
  add('usdc_avalanchec_185c8bd7', 'out', 100, 2, 1, 'Demo payment');

  // xrp: 3000 - 500 = 2500
  add('ripple', 'in', 3000, 18, 9, 'Demo deposit');
  add('ripple', 'out', 500, 8, 2, 'Demo payment');

  return txs;
}

function defaultState() {
  return {
    version: 2,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    holdings: { ...DEFAULT_HOLDINGS },
    transactions: defaultTransactions()
  };
}

function normalizeAssetName(v) {
  const s = String(v || '').trim().toLowerCase();
  return /^[a-z0-9_]{2,64}$/.test(s) ? s : '';
}

function normalizeDate(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  return d.toISOString();
}

function normalizeState(parsed) {
  if (!parsed || parsed.version !== 2 || typeof parsed.holdings !== 'object' || !Array.isArray(parsed.transactions)) {
    return null;
  }
  const holdings = {};
  for (const [name, value] of Object.entries(parsed.holdings)) {
    const key = normalizeAssetName(name);
    const n = Number(value);
    if (key && Number.isFinite(n) && n >= 0) holdings[key] = roundAmount(n);
  }
  const transactions = [];
  const nowMs = Date.now();
  for (const t of parsed.transactions) {
    if (!t || typeof t !== 'object') continue;
    const assetName = normalizeAssetName(t.assetName);
    const amount = Number(t.amount);
    if (!assetName || !Number.isFinite(amount) || amount <= 0) continue;
    const status = t.status === 'pending' ? 'pending' : (t.status === 'confirmed' ? 'confirmed' : 'simulated');
    const tx = {
      id: typeof t.id === 'string' && t.id ? t.id : 'tx_' + randHex(10),
      assetName,
      direction: t.direction === 'out' ? 'out' : 'in',
      amount: roundAmount(amount),
      date: normalizeDate(t.date),
      txId: typeof t.txId === 'string' && t.txId ? t.txId.slice(0, 160) : randomTxId(assetName),
      from: typeof t.from === 'string' && t.from ? t.from.slice(0, 160) : randomAddress(assetName),
      to: typeof t.to === 'string' && t.to ? t.to.slice(0, 160) : randomAddress(assetName),
      note: typeof t.note === 'string' ? t.note.slice(0, 200) : '',
      status
    };
    if (status === 'pending') {
      tx.appliedDelta = Number.isFinite(Number(t.appliedDelta)) ? roundAmount(Number(t.appliedDelta)) : 0;
      let confirmAt = new Date(t.confirmAt).getTime();
      if (!Number.isFinite(confirmAt)) confirmAt = nowMs + PENDING_RECEIVE_MS;
      tx.confirmAt = new Date(confirmAt).toISOString();
    } else {
      if (Number.isFinite(Number(t.appliedDelta))) tx.appliedDelta = roundAmount(Number(t.appliedDelta));
      if (status === 'confirmed') {
        let confirmedAt = new Date(t.confirmedAt || t.confirmAt || t.date).getTime();
        if (!Number.isFinite(confirmedAt)) confirmedAt = nowMs;
        tx.confirmedAt = new Date(confirmedAt).toISOString();
      }
    }
    transactions.push(tx);
  }
  return {
    version: 2,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    holdings,
    transactions
  };
}

function readState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const normalized = normalizeState(parsed);
    if (normalized) return normalized;
    // v1 profile state (or corrupt state): migrate to a clean v2 demo state.
    console.log('[Exodus Test] migrating simulation state to v2 defaults.');
    const fresh = defaultState();
    writeState(fresh);
    return fresh;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[Exodus Test] Could not read simulation state:', err.message);
    const fresh = defaultState();
    writeState(fresh);
    return fresh;
  }
}

function writeState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  state.updatedAt = new Date().toISOString();
  const tmp = path.join(STATE_DIR, 'simulation.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, STATE_FILE);
  return state;
}

function writeJsonFile(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error('[Exodus Test] cache write failed:', file, err.message);
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return null;
  }
}

function assertIsolated() {
  const userData = path.resolve(app.getPath('userData'));
  const original = path.resolve(app.getPath('appData'), 'Exodus');
  if (userData === original || userData.startsWith(original + path.sep)) {
    console.error('[Exodus Test] Refusing to start: userData points at the original Exodus data folder.');
    app.exit(2);
    return false;
  }
  if (!userData.includes('ExodusTest')) {
    console.error('[Exodus Test] Refusing to start: --datadir must point at an ExodusTest directory.');
    app.exit(2);
    return false;
  }
  return true;
}

/* ------------------------------------------------------------------------- */
/* HTTP helpers (main process only)                                           */
/* ------------------------------------------------------------------------- */

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = https.get(url, {
      headers: {
        accept: 'application/json',
        'accept-encoding': 'identity',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ExodusTest/1.0'
      }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        httpGetJson(next, timeoutMs).then(v => done(resolve, v), e => done(reject, e));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (err) { /* ignore */ }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`HTTP ${res.statusCode} for ${url.slice(0, 90)}`);
          err.statusCode = res.statusCode;
          err.body = body.slice(0, 200);
          done(reject, err);
          return;
        }
        if (json === null) {
          done(reject, new Error(`Invalid JSON from ${url.slice(0, 90)}`));
          return;
        }
        done(resolve, json);
      });
      res.on('error', e => done(reject, e));
    });
    req.setTimeout(timeoutMs || 10000, () => {
      req.destroy(new Error(`Timeout fetching ${url.slice(0, 90)}`));
    });
    req.on('error', e => done(reject, e));
  });
}

/* ------------------------------------------------------------------------- */
/* Live market data - all 155 display tickers                                */
/* ------------------------------------------------------------------------- */

const MARKET_TICKERS = [
  "1INCH","AAVE","ACH","ADA","ADI","ALGO","ALICE","ALPACA","AMP","ANKR","APE","API3","APT","ARB","ARK",
  "ATLAS","ATOM","AUDIO","AURORA","AVAX","AXL","AXS","BAL","BAND","BAT","BCH","BLOK","BNB","BONK","BSV",
  "BTC","BTCR","BTCT","BTG","BTT","BUSD","CHZ","COMP","CRO","CRV","CWIF","DAI","DASH","DCR","DGB",
  "DLLR","DOGE","DOT","EDEN","EGLD","ENJ","EOS","ETC","ETH","FIDA","FIL","FLR","FTM","FUSDT","GAS",
  "GEMS","GHST","GMT","GMX","GNS","GRT","HBAR","HYPE","ICP","ICX","IMX","INJ","JOE","JST","JUP",
  "KAVA","LINK","LSK","LTC","LUNC","MAGIC","MANA","MATIC","ME","MKR","MON","MSOL","MVX","NEO","ONG",
  "ONT","OP","OPUL","ORCA","OSMO","PAXG","PNG","POL","POLIS","PYUSD","QI","QTUM","RAY","RBTC","RDNT",
  "RIF","RUNE","RVN","SAND","SAVAX","SHIB","SLP","SMILE","SNEK","SNX","SOL","SQR","SRM","STBL","STMATIC",
  "STSOL","SUI","SUN","SUSHI","SX","TESTADA","TFUEL","THETA","TON","TRUMP","TRX","TUSD","UNI","USDC","USDT",
  "USDT.E","VEST","VET","VTHO","WAVES","WBTC","WETH","WLD","WMT","XEM","XET","XLM","XMR","XNO","XRP",
  "XTZ","YFI","YLDY","ZEC","ZIL"
];
const TICKER_SET = new Set(MARKET_TICKERS);

// Tickers with no independent market feed reuse their underlying asset's
// spot and history series (wrapped / bridged / testnet representations).
const HISTORY_ALIASES = {
  BTCT: 'BTC',
  BTCR: 'BTC',
  RBTC: 'BTC',
  TESTADA: 'ADA',
  'USDT.E': 'USDT',
  FUSDT: 'USDT',
  MSOL: 'SOL',
  STSOL: 'SOL',
  STMATIC: 'POL'
};

// Deterministic spot fallbacks for tokens missing from every public feed.
const FALLBACK_PRICES = {
  ADI: { price: 0.0012, change24: 1.8 },
  BLOK: { price: 0.00065, change24: -2.4 },
  DLLR: { price: 0.995, change24: 0.1 },
  GEMS: { price: 0.032, change24: 3.1 },
  MVX: { price: 0.041, change24: -1.2 },
  OPUL: { price: 0.058, change24: 2.2 },
  SMILE: { price: 0.00012, change24: 0.4 },
  SX: { price: 0.045, change24: -0.8 },
  VEST: { price: 0.018, change24: 1.1 },
  WMT: { price: 0.021, change24: -0.5 },
  XET: { price: 0.0009, change24: 0.9 },
  YLDY: { price: 0.000075, change24: 2.6 },
  USDT: { price: 1, change24: 0.01 },
  'USDT.E': { price: 1, change24: 0.01 },
  FUSDT: { price: 1, change24: 0.01 },
  USDC: { price: 1, change24: 0.01 },
  BUSD: { price: 1, change24: 0.02 },
  DAI: { price: 1, change24: 0.01 },
  TUSD: { price: 1, change24: 0.01 },
  PYUSD: { price: 1, change24: 0.01 }
};

// Default Binance USDT pairs for the majors; the bulk ticker refresh replaces
// this with every Binance-listed ticker it can match.
const DEFAULT_BINANCE_SYMBOLS = {
  BTC: 'BTCUSDT',
  ETH: 'ETHUSDT',
  SOL: 'SOLUSDT',
  LTC: 'LTCUSDT',
  DOGE: 'DOGEUSDT',
  USDC: 'USDCUSDT',
  XRP: 'XRPUSDT',
  AVAX: 'AVAXUSDT',
  BNB: 'BNBUSDT',
  ADA: 'ADAUSDT',
  ATOM: 'ATOMUSDT',
  POL: 'POLUSDT',
  DOT: 'DOTUSDT',
  TRX: 'TRXUSDT'
};

const CG_COINS = [
  ['BTC', 'bitcoin'],
  ['ETH', 'ethereum'],
  ['SOL', 'solana'],
  ['LTC', 'litecoin'],
  ['DOGE', 'dogecoin'],
  ['USDT', 'tether'],
  ['USDC', 'usd-coin'],
  ['XRP', 'ripple'],
  ['AVAX', 'avalanche-2'],
  ['BNB', 'binancecoin'],
  ['ADA', 'cardano'],
  ['ATOM', 'cosmos'],
  ['POL', 'polygon-ecosystem-token'],
  ['DOT', 'polkadot'],
  ['TRX', 'tron']
];

const CG_ID_TO_TICKER = Object.fromEntries(CG_COINS.map(([ticker, id]) => [id, ticker]));
const CG_MARKETS_URL =
  'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=' +
  CG_COINS.map(c => c[1]).join(',') +
  '&price_change_percentage=24h&sparkline=true&precision=full';
const CP_TICKERS_URL = 'https://api.coinpaprika.com/v1/tickers?quotes=USD';
const BN_TICKER_URL = 'https://api.binance.com/api/v3/ticker/24hr';

let lastMarket = null;       // { fetchedAt, source, prices: { TICKER: {price, change24, sparkline, source} }, binanceSymbols }
let marketStatus = { ok: false, stale: true, lastError: null, lastSuccessAt: 0, lastAttemptAt: 0 };
let marketInflight = null;
let marketTimer = null;
let historyTimer = null;
let lastFullAttemptAt = 0;

function errMsg(err) {
  return String(err && err.message ? err.message : err);
}

function stableHash(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function fallbackMarketEntry(ticker) {
  const preset = FALLBACK_PRICES[ticker];
  if (preset) {
    return { price: preset.price, change24: preset.change24, sparkline: [], name: ticker, source: 'simulated' };
  }
  const h = stableHash(ticker);
  const price = Number((0.01 + ((h % 100000) / 100000) * 24).toPrecision(6));
  const change = Number(((((h >>> 8) % 2000) / 100) - 10).toFixed(2));
  return { price, change24: change, sparkline: [], name: ticker, source: 'simulated' };
}

function normalizePriceEntry(ticker, v) {
  if (!v || typeof v !== 'object') return null;
  const price = Number(v.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const change = Number(v.change24);
  const spark = Array.isArray(v.sparkline) ? v.sparkline.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
  return {
    price,
    change24: Number.isFinite(change) ? change : 0,
    sparkline: spark,
    name: typeof v.name === 'string' && v.name ? v.name : ticker,
    source: typeof v.source === 'string' && v.source ? v.source : 'cache',
    ...(v.aliasOf ? { aliasOf: String(v.aliasOf) } : {})
  };
}

function cloneMarketEntry(entry, ticker, aliasOf) {
  return {
    price: Number(entry.price),
    change24: Number.isFinite(Number(entry.change24)) ? Number(entry.change24) : 0,
    sparkline: Array.isArray(entry.sparkline) ? entry.sparkline.slice() : [],
    name: ticker,
    source: entry.source || 'alias',
    ...(aliasOf ? { aliasOf } : {})
  };
}

function completeMarketPrices(prices) {
  // MATIC <-> POL share a price whenever only one side is supplied.
  if (!prices.MATIC && prices.POL) prices.MATIC = cloneMarketEntry(prices.POL, 'MATIC', 'POL');
  if (!prices.POL && prices.MATIC) prices.POL = cloneMarketEntry(prices.MATIC, 'POL', 'MATIC');

  for (const ticker of MARKET_TICKERS) {
    if (HISTORY_ALIASES[ticker]) continue;
    if (!prices[ticker] || !(Number(prices[ticker].price) > 0)) {
      prices[ticker] = fallbackMarketEntry(ticker);
    }
  }
  if (!prices.POL || !(Number(prices.POL.price) > 0)) prices.POL = fallbackMarketEntry('POL');
  if (!prices.MATIC || !(Number(prices.MATIC.price) > 0)) prices.MATIC = cloneMarketEntry(prices.POL, 'MATIC', 'POL');

  for (const [ticker, target] of Object.entries(HISTORY_ALIASES)) {
    const src = prices[target];
    if (src && Number(src.price) > 0) prices[ticker] = cloneMarketEntry(src, ticker, target);
  }
  for (const ticker of MARKET_TICKERS) {
    if (!prices[ticker] || !(Number(prices[ticker].price) > 0)) prices[ticker] = fallbackMarketEntry(ticker);
  }
  return prices;
}

function normalizeMarket(raw) {
  if (!raw || typeof raw !== 'object' || !raw.prices || typeof raw.prices !== 'object') return null;
  const prices = {};
  for (const [rawTicker, v] of Object.entries(raw.prices)) {
    const ticker = String(rawTicker || '').trim().toUpperCase();
    if (!TICKER_SET.has(ticker)) continue;
    const entry = normalizePriceEntry(ticker, v);
    if (entry) prices[ticker] = entry;
  }
  if (!Object.keys(prices).length) return null;
  completeMarketPrices(prices);
  const binanceSymbols = {};
  if (raw.binanceSymbols && typeof raw.binanceSymbols === 'object') {
    for (const [ticker, sym] of Object.entries(raw.binanceSymbols)) {
      if (TICKER_SET.has(ticker) && typeof sym === 'string' && /^[A-Z0-9]{2,30}$/.test(sym)) binanceSymbols[ticker] = sym;
    }
  }
  return {
    fetchedAt: Number(raw.fetchedAt) || Date.now(),
    source: raw.source || 'cache',
    prices,
    binanceSymbols
  };
}

function loadMarketCache() {
  const cached = normalizeMarket(readJsonFile(MARKET_CACHE_FILE));
  if (cached) {
    if (!Object.keys(cached.binanceSymbols).length) cached.binanceSymbols = { ...DEFAULT_BINANCE_SYMBOLS };
    lastMarket = cached;
  }
}

function cleanTempEntry(entry, keepKeys) {
  const out = {};
  for (const k of keepKeys) if (entry[k] !== undefined) out[k] = entry[k];
  return out;
}

function parseCoinGecko(raw) {
  const out = {};
  if (!Array.isArray(raw)) return out;
  for (const coin of raw) {
    if (!coin || typeof coin !== 'object') continue;
    const ticker = CG_ID_TO_TICKER[coin.id];
    if (!ticker) continue;
    const price = Number(coin.current_price);
    if (!Number.isFinite(price) || price <= 0) continue;
    const change = Number(coin.price_change_percentage_24h);
    const spark = coin.sparkline_in_7d && Array.isArray(coin.sparkline_in_7d.price)
      ? coin.sparkline_in_7d.price.map(Number).filter(n => Number.isFinite(n) && n > 0)
      : [];
    out[ticker] = {
      price,
      change24: Number.isFinite(change) ? change : 0,
      sparkline: spark,
      name: coin.name || ticker,
      source: 'coingecko.com'
    };
  }
  return out;
}

function parseCoinPaprika(raw) {
  const out = {};
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const ticker = String(item.symbol || '').trim().toUpperCase();
    if (!TICKER_SET.has(ticker)) continue;
    const usd = item.quotes && item.quotes.USD;
    if (!usd) continue;
    const price = Number(usd.price);
    if (!Number.isFinite(price) || price <= 0) continue;
    const rawRank = Number(item.rank);
    const rank = Number.isFinite(rawRank) && rawRank > 0 ? rawRank : 1e9;
    const prev = out[ticker];
    if (prev && prev._rank <= rank) continue;
    const change = Number(usd.percent_change_24h);
    out[ticker] = {
      price,
      change24: Number.isFinite(change) ? change : 0,
      sparkline: [],
      name: typeof item.name === 'string' && item.name ? item.name : ticker,
      source: 'coinpaprika.com',
      _rank: rank
    };
  }
  return out;
}

function parseBinanceTickers(raw) {
  const prices = {};
  const symbols = {};
  if (!Array.isArray(raw)) return { prices, symbols };
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const sym = String(row.symbol || '').toUpperCase();
    if (!sym.endsWith('USDT')) continue;
    const ticker = sym.slice(0, -4);
    if (!TICKER_SET.has(ticker)) continue;
    const price = Number(row.lastPrice);
    if (!Number.isFinite(price) || price <= 0) continue;
    const vol = Number(row.quoteVolume);
    const prev = prices[ticker];
    const score = Number.isFinite(vol) && vol > 0 ? vol : 0;
    if (prev && prev._vol >= score) continue;
    const change = Number(row.priceChangePercent);
    prices[ticker] = {
      price,
      change24: Number.isFinite(change) ? change : 0,
      sparkline: [],
      name: ticker,
      source: 'binance.com',
      _vol: score
    };
    symbols[ticker] = sym;
  }
  return { prices, symbols };
}

function stripMarketTemps(map) {
  const out = {};
  for (const [ticker, entry] of Object.entries(map || {})) {
    if (!entry || !(Number(entry.price) > 0)) continue;
    out[ticker] = normalizePriceEntry(ticker, entry);
  }
  return out;
}

function mergeFreshMarket(cgMap, cpMap, bnMap, cachedPrices) {
  const cg = stripMarketTemps(cgMap);
  const cp = stripMarketTemps(cpMap);
  const bn = stripMarketTemps(bnMap);
  const prices = {};
  for (const ticker of MARKET_TICKERS) {
    let entry = null;
    if (cg[ticker]) entry = cg[ticker];
    else if (cp[ticker]) entry = cp[ticker];
    else if (bn[ticker]) entry = bn[ticker];
    else if (cachedPrices && cachedPrices[ticker]) {
      entry = normalizePriceEntry(ticker, cachedPrices[ticker]);
    }
    if (entry) prices[ticker] = entry;
  }
  return completeMarketPrices(prices);
}

function broadcast(channel, payload) {
  for (const wc of electron.webContents.getAllWebContents()) {
    if (!wc.isDestroyed()) {
      try { wc.send(channel, payload); } catch (err) { /* ignore closing windows */ }
    }
  }
}

function refreshMarket(force) {
  const now = Date.now();
  if (marketInflight) return marketInflight;
  if (!force && now - marketStatus.lastAttemptAt < 2500) {
    return Promise.resolve(lastMarket);
  }
  const full = !!force || !lastMarket || (now - lastFullAttemptAt > 45000) ||
    Object.keys(lastMarket.prices).length < MARKET_TICKERS.length;
  if (full) lastFullAttemptAt = now;
  marketStatus.lastAttemptAt = now;
  marketInflight = (async () => {
    try {
      if (full) {
        const [cgR, cpR, bnR] = await Promise.allSettled([
          httpGetJson(CG_MARKETS_URL, 12000),
          httpGetJson(CP_TICKERS_URL, 20000),
          httpGetJson(BN_TICKER_URL, 20000)
        ]);
        const errors = [];
        let cgMap = {};
        let cpMap = {};
        let bnParsed = { prices: {}, symbols: {} };
        if (cgR.status === 'fulfilled') cgMap = parseCoinGecko(cgR.value);
        else errors.push('CoinGecko: ' + errMsg(cgR.reason));
        if (cpR.status === 'fulfilled') cpMap = parseCoinPaprika(cpR.value);
        else errors.push('CoinPaprika: ' + errMsg(cpR.reason));
        if (bnR.status === 'fulfilled') bnParsed = parseBinanceTickers(bnR.value);
        else errors.push('Binance: ' + errMsg(bnR.reason));

        const counts = {
          cg: Object.keys(cgMap).length,
          cp: Object.keys(cpMap).length,
          bn: Object.keys(bnParsed.prices).length
        };

        if (!counts.cg && !counts.cp && !counts.bn) {
          if (!lastMarket) {
            lastMarket = {
              fetchedAt: now,
              source: 'simulated',
              prices: completeMarketPrices({}),
              binanceSymbols: { ...DEFAULT_BINANCE_SYMBOLS }
            };
            writeJsonFile(MARKET_CACHE_FILE, lastMarket);
          }
          marketStatus = {
            ok: false,
            stale: true,
            lastError: errors.join(' | ') || 'Market sources unavailable',
            lastSuccessAt: marketStatus.lastSuccessAt || 0,
            lastAttemptAt: now
          };
          console.error('[Exodus Test] market refresh failed:', marketStatus.lastError);
          broadcast('sim:v2:market-status', { market: lastMarket, status: marketStatus });
          if (ensureHistoryCoverage(true)) {
            broadcast('sim:v2:history', { history: lastHistory });
          }
          return lastMarket;
        }

        const cachedPrices = lastMarket && lastMarket.prices ? lastMarket.prices : {};
        const prices = mergeFreshMarket(cgMap, cpMap, bnParsed.prices, cachedPrices);
        let binanceSymbols = lastMarket && lastMarket.binanceSymbols ? lastMarket.binanceSymbols : {};
        if (counts.bn) binanceSymbols = bnParsed.symbols;
        else if (!Object.keys(binanceSymbols).length) binanceSymbols = { ...DEFAULT_BINANCE_SYMBOLS };

        const sources = [];
        if (counts.cg) sources.push('coingecko.com');
        if (counts.cp) sources.push('coinpaprika.com');
        if (counts.bn) sources.push('binance.com');
        lastMarket = {
          fetchedAt: now,
          source: sources.join('+') || 'simulated',
          prices,
          binanceSymbols
        };
        marketStatus = {
          ok: true,
          stale: false,
          lastError: errors.length ? errors.join(' | ') : null,
          lastSuccessAt: now,
          lastAttemptAt: now
        };
        writeJsonFile(MARKET_CACHE_FILE, lastMarket);
        broadcast('sim:v2:market', { market: lastMarket, status: marketStatus });
        if (ensureHistoryCoverage(true)) {
          broadcast('sim:v2:history', { history: lastHistory });
        }
        runHistoryWorker(false).catch(() => { /* logged inside worker */ });
        return lastMarket;
      }

      // Incremental refresh between full multi-source refreshes: CoinGecko
      // majors only (cheap, keeps sparklines and major 24h changes fresh).
      const raw = await httpGetJson(CG_MARKETS_URL, 10000);
      const cgMap = parseCoinGecko(raw);
      if (!Object.keys(cgMap).length) throw new Error('CoinGecko returned no usable prices');
      const prices = Object.assign({}, lastMarket.prices);
      for (const [ticker, entry] of Object.entries(cgMap)) {
        prices[ticker] = entry;
      }
      completeMarketPrices(prices);
      lastMarket = {
        ...lastMarket,
        fetchedAt: now,
        prices
      };
      marketStatus = {
        ok: true,
        stale: false,
        lastError: null,
        lastSuccessAt: now,
        lastAttemptAt: now
      };
      writeJsonFile(MARKET_CACHE_FILE, lastMarket);
      broadcast('sim:v2:market', { market: lastMarket, status: marketStatus });
      return lastMarket;
    } catch (err) {
      const msg = errMsg(err);
      marketStatus = {
        ...marketStatus,
        ok: !!lastMarket,
        stale: !!lastMarket,
        lastError: msg,
        lastAttemptAt: now
      };
      console.error('[Exodus Test] market refresh failed:', msg);
      broadcast('sim:v2:market-status', { market: lastMarket, status: marketStatus });
      return lastMarket;
    } finally {
      marketInflight = null;
    }
  })();
  return marketInflight;
}

/* ------------------------------------------------------------------------- */
/* Historical candles - synthetic for all tickers + Binance kline upgrades    */
/* ------------------------------------------------------------------------- */

const MINUTE_MS = 60e3;
const HOUR_MS = 3600e3;
const DAY_MS = 86400e3;
const HISTORY_TTL_MS = 6 * HOUR_MS;

let lastHistory = null;      // { fetchedAt, bySymbol: { TICKER: { minutely, hourly, daily, real, synthetic, updatedAt } } }
let historyWorkerRunning = false;
let historyRetry = {};
let historySaveTimer = null;
let historySaveNeedsFlush = false;

function parseSeries(list, maxPoints) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const x of list) {
    if (!Array.isArray(x) || x.length < 2) continue;
    const t = Number(x[0]);
    const p = Number(x[1]);
    if (Number.isFinite(t) && Number.isFinite(p) && p > 0) out.push([t, p]);
  }
  return maxPoints && out.length > maxPoints ? out.slice(out.length - maxPoints) : out;
}

function loadHistoryCache() {
  const raw = readJsonFile(HISTORY_CACHE_FILE);
  if (!raw || typeof raw !== 'object' || !raw.bySymbol || typeof raw.bySymbol !== 'object') return;
  const bySymbol = {};
  const globalFetchedAt = Number(raw.fetchedAt) || 0;
  for (const [rawSym, h] of Object.entries(raw.bySymbol)) {
    const sym = String(rawSym || '').trim().toUpperCase();
    if (!TICKER_SET.has(sym) || !h || typeof h !== 'object') continue;
    const minutely = parseSeries(h.minutely, 320);
    const hourly = parseSeries(h.hourly, 220);
    const daily = parseSeries(h.daily, 400);
    if (!minutely.length && !hourly.length && !daily.length) continue;
    const real = h.real !== undefined ? !!h.real : true;
    const entry = {
      minutely,
      hourly,
      daily,
      real,
      synthetic: real ? false : true,
      updatedAt: Number(h.updatedAt) || globalFetchedAt || Date.now()
    };
    if (Number.isFinite(Number(h.synthPrice))) entry.synthPrice = Number(h.synthPrice);
    if (typeof h.aliasOf === 'string') entry.aliasOf = h.aliasOf;
    if (Number.isFinite(Number(h.sourceUpdatedAt))) entry.sourceUpdatedAt = Number(h.sourceUpdatedAt);
    bySymbol[sym] = entry;
  }
  if (Object.keys(bySymbol).length) {
    lastHistory = { fetchedAt: globalFetchedAt || Date.now(), bySymbol };
  }
}

async function fetchKlines(pair, interval, limit) {
  const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=${interval}&limit=${limit}`;
  const rows = await httpGetJson(url, 9000);
  if (!Array.isArray(rows)) throw new Error('Invalid kline response');
  const out = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const t = Number(row[0]);
    const p = Number(row[4]);
    if (Number.isFinite(t) && Number.isFinite(p) && p > 0) out.push([t, p]);
  }
  return out;
}

async function fetchKlinesSafe(pair, interval, limit) {
  try { return await fetchKlines(pair, interval, limit); } catch (err) { return []; }
}

function invertSeries(series) {
  return (series || []).map(([t, p]) => [t, p > 0 ? 1 / p : 0]).filter(x => x[1] > 0);
}

function sparklineToHourly(sparkline) {
  if (!Array.isArray(sparkline) || !sparkline.length) return [];
  const now = Date.now();
  const out = [];
  const count = sparkline.length;
  for (let i = 0; i < count; i++) {
    const price = Number(sparkline[i]);
    if (!Number.isFinite(price) || price <= 0) continue;
    const t = Math.floor((now - (count - 1 - i) * HOUR_MS) / HOUR_MS) * HOUR_MS;
    if (out.length && out[out.length - 1][0] === t) out[out.length - 1][1] = price;
    else out.push([t, price]);
  }
  return out;
}

function sparklineToMinutely(sparkline) {
  const hourly = sparklineToHourly(sparkline);
  if (!hourly.length) return [];
  const step = 5 * MINUTE_MS;
  const count = 288;
  const nowBucket = Math.floor(Date.now() / step) * step;
  const start = nowBucket - (count - 1) * step;
  const out = [];
  let j = 0;
  for (let i = 0; i < count; i++) {
    const t = start + i * step;
    while (j < hourly.length - 2 && hourly[j + 1][0] <= t) j++;
    const a = hourly[j];
    const b = hourly[Math.min(j + 1, hourly.length - 1)];
    let p;
    if (t <= a[0]) p = a[1];
    else if (t >= b[0] || b[0] === a[0]) p = b[1];
    else p = a[1] + (b[1] - a[1]) * ((t - a[0]) / (b[0] - a[0]));
    if (Number.isFinite(p) && p > 0) out.push([t, p]);
  }
  return out;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministic synthetic candle series anchored to the live spot price and
// 24h change so every asset has a complete, plausible chart immediately.
function generateBridgeSeries(seedStr, count, stepMs, price, change24, anchorIdx, volBase) {
  const rnd = mulberry32(stableHash(seedStr));
  const vm = 0.65 + rnd() * 0.9;
  const sig = volBase * vm;
  const walks = new Array(count);
  let cum = 0;
  walks[0] = 0;
  for (let i = 1; i < count; i++) {
    const g = (rnd() + rnd() + rnd() + rnd() - 2) * 1.7320508;
    cum += g * sig;
    walks[i] = cum;
  }
  const endIdx = count - 1;
  const aIdx = Math.max(0, Math.min(endIdx - 1, anchorIdx));
  let ch = Number(change24);
  if (!Number.isFinite(ch)) ch = 0;
  if (ch < -95) ch = -95;
  if (ch > 1000) ch = 1000;
  const logEnd = Math.log(price);
  const anchorPrice = price / (1 + ch / 100);
  const logA = Math.log(Math.max(price * 1e-8, anchorPrice));
  const nowBucket = Math.floor(Date.now() / stepMs) * stepMs;
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = nowBucket - (endIdx - i) * stepMs;
    let logp;
    if (i <= aIdx) {
      logp = logA + (walks[i] - walks[aIdx]) + (i - aIdx) * 0.00018;
    } else {
      const tt = (i - aIdx) / Math.max(1, endIdx - aIdx);
      const w = walks[i] - (walks[aIdx] + (walks[endIdx] - walks[aIdx]) * tt);
      logp = logA + (logEnd - logA) * tt + w;
    }
    let p = Math.exp(logp);
    if (!Number.isFinite(p) || p <= 0) p = price;
    out.push([t, Number(p.toPrecision(12))]);
  }
  out[aIdx][1] = Number(anchorPrice.toPrecision(12));
  out[endIdx][1] = Number(price.toPrecision(12));
  return out;
}

function makeSyntheticEntry(ticker, price, change24) {
  const p = Number(price) > 0 ? Number(price) : 1;
  const ch = Number.isFinite(Number(change24)) ? Number(change24) : 0;
  return {
    minutely: generateBridgeSeries(ticker + ':m', 288, 5 * MINUTE_MS, p, ch, 0, 0.0018),
    hourly: generateBridgeSeries(ticker + ':h', 200, HOUR_MS, p, ch, 175, 0.011),
    daily: generateBridgeSeries(ticker + ':d', 370, DAY_MS, p, ch, 368, 0.028),
    real: false,
    synthetic: true,
    updatedAt: Date.now(),
    synthPrice: p
  };
}

function copyHistoryEntry(src) {
  return {
    minutely: src.minutely,
    hourly: src.hourly,
    daily: src.daily,
    real: !!src.real,
    synthetic: !src.real,
    updatedAt: Number(src.updatedAt) || 0,
    ...(Number.isFinite(Number(src.synthPrice)) ? { synthPrice: Number(src.synthPrice) } : {})
  };
}

function applyHistoryAliases(by) {
  let changed = false;
  const setAlias = (ticker, target) => {
    const src = by[target];
    if (!src) return;
    const prev = by[ticker];
    if (prev && prev.aliasOf === target &&
        Number(prev.sourceUpdatedAt) === Number(src.updatedAt) &&
        prev.minutely === src.minutely && prev.hourly === src.hourly && prev.daily === src.daily &&
        !!prev.real === !!src.real) return;
    by[ticker] = {
      ...copyHistoryEntry(src),
      aliasOf: target,
      sourceUpdatedAt: Number(src.updatedAt) || 0
    };
    changed = true;
  };

  if (by.POL && (!by.POL.real || !by.MATIC || by.MATIC.real)) {
    setAlias('MATIC', 'POL');
  } else if (by.POL && by.MATIC && by.MATIC.real && !by.POL.real) {
    setAlias('POL', 'MATIC');
  } else if (by.POL) {
    setAlias('MATIC', 'POL');
  } else if (by.MATIC) {
    setAlias('POL', 'MATIC');
  }
  for (const [ticker, target] of Object.entries(HISTORY_ALIASES)) {
    setAlias(ticker, target);
  }
  return changed;
}

function deriveUsdtFromUsdc(by) {
  const usdc = by.USDC;
  if (!usdc || !usdc.real) return false;
  const prev = by.USDT;
  const updatedAt = Number(usdc.updatedAt) || Date.now();
  if (prev && prev.real && prev.aliasOf === 'USDC-invert' &&
      Number(prev.sourceUpdatedAt) === updatedAt &&
      prev._srcMinutely === usdc.minutely) {
    return false;
  }
  const entry = {
    minutely: invertSeries(usdc.minutely || []),
    hourly: invertSeries(usdc.hourly || []),
    daily: invertSeries(usdc.daily || []),
    real: true,
    synthetic: false,
    updatedAt,
    aliasOf: 'USDC-invert',
    sourceUpdatedAt: updatedAt,
    _srcMinutely: usdc.minutely
  };
  if (!entry.minutely.length && !entry.hourly.length && !entry.daily.length) return false;
  by.USDT = entry;
  return true;
}

function ensureHistoryCoverage(refreshSynthetic) {
  if (!lastMarket || !lastMarket.prices) return false;
  if (!lastHistory) lastHistory = { fetchedAt: 0, bySymbol: {} };
  if (!lastHistory.bySymbol) lastHistory.bySymbol = {};
  const by = lastHistory.bySymbol;
  const now = Date.now();
  let changed = false;

  for (const ticker of MARKET_TICKERS) {
    if (HISTORY_ALIASES[ticker]) continue;
    const m = lastMarket.prices[ticker];
    if (!m || !(Number(m.price) > 0)) continue;
    const cur = by[ticker];
    const missing = !cur ||
      !Array.isArray(cur.minutely) || cur.minutely.length < 12 ||
      !Array.isArray(cur.hourly) || cur.hourly.length < 24 ||
      !Array.isArray(cur.daily) || cur.daily.length < 30;
    if (missing) {
      const syn = makeSyntheticEntry(ticker, m.price, m.change24);
      if (cur && cur.real) {
        cur.minutely = Array.isArray(cur.minutely) && cur.minutely.length >= 12 ? cur.minutely : syn.minutely;
        cur.hourly = Array.isArray(cur.hourly) && cur.hourly.length >= 24 ? cur.hourly : syn.hourly;
        cur.daily = Array.isArray(cur.daily) && cur.daily.length >= 30 ? cur.daily : syn.daily;
        cur.updatedAt = now;
      } else {
        by[ticker] = syn;
      }
      changed = true;
      continue;
    }
    if (!cur.real && refreshSynthetic) {
      const oldPrice = Number.isFinite(Number(cur.synthPrice))
        ? Number(cur.synthPrice)
        : Number(cur.minutely[cur.minutely.length - 1] && cur.minutely[cur.minutely.length - 1][1]);
      const moved = !(oldPrice > 0) || Math.abs(Number(m.price) - oldPrice) / oldPrice > 0.01;
      const stale = !(Number(cur.updatedAt) > 0) || now - Number(cur.updatedAt) > 5 * 60e3;
      if (moved || stale) {
        by[ticker] = makeSyntheticEntry(ticker, m.price, m.change24);
        changed = true;
      }
    }
  }

  if (deriveUsdtFromUsdc(by)) changed = true;
  if (applyHistoryAliases(by)) changed = true;

  if (changed) {
    lastHistory.fetchedAt = Date.now();
    writeJsonFile(HISTORY_CACHE_FILE, lastHistory);
  }
  return changed;
}

function scheduleHistorySave() {
  historySaveNeedsFlush = true;
  if (historySaveTimer) return;
  historySaveTimer = setTimeout(() => {
    historySaveTimer = null;
    historySaveNeedsFlush = false;
    if (!lastHistory) return;
    lastHistory.fetchedAt = Date.now();
    writeJsonFile(HISTORY_CACHE_FILE, lastHistory);
    broadcast('sim:v2:history', { history: lastHistory });
  }, 450);
}

async function upgradeHistoryTicker(ticker, pair) {
  const [m, h, d] = await Promise.all([
    fetchKlinesSafe(pair, '5m', 288),
    fetchKlinesSafe(pair, '1h', 200),
    fetchKlinesSafe(pair, '1d', 370)
  ]);
  const good = (m.length >= 12 ? 1 : 0) + (h.length >= 24 ? 1 : 0) + (d.length >= 30 ? 1 : 0);
  if (!good) throw new Error('No usable klines returned');
  const by = lastHistory.bySymbol;
  const prev = by[ticker];
  const marketEntry = lastMarket.prices[ticker];
  const syn = (!prev || !Array.isArray(prev.minutely) || prev.minutely.length < 12 ||
    !Array.isArray(prev.hourly) || prev.hourly.length < 24 ||
    !Array.isArray(prev.daily) || prev.daily.length < 30)
    ? makeSyntheticEntry(ticker, marketEntry.price, marketEntry.change24)
    : null;
  const base = prev || syn;
  by[ticker] = {
    minutely: m.length >= 12 ? m : (base.minutely || syn.minutely),
    hourly: h.length >= 24 ? h : (base.hourly || syn.hourly),
    daily: d.length >= 30 ? d : (base.daily || syn.daily),
    real: true,
    synthetic: false,
    updatedAt: Date.now()
  };
}

async function runHistoryWorker(force) {
  if (historyWorkerRunning || !lastMarket || !lastMarket.prices) return;
  historyWorkerRunning = true;
  try {
    const symbols = Object.assign({}, DEFAULT_BINANCE_SYMBOLS, lastMarket.binanceSymbols || {});
    const now = Date.now();
    const queue = [];
    for (const ticker of MARKET_TICKERS) {
      if (HISTORY_ALIASES[ticker] || ticker === 'MATIC' || ticker === 'USDT') continue;
      const pair = symbols[ticker];
      if (!pair || !/^[A-Z0-9]{2,30}$/.test(pair)) continue;
      const h = lastHistory && lastHistory.bySymbol ? lastHistory.bySymbol[ticker] : null;
      const retry = historyRetry[ticker];
      if (retry && now < retry.nextAt && !force) continue;
      const needs = !!force || !h || !h.real || !(Number(h.updatedAt) > 0) ||
        (now - Number(h.updatedAt) > HISTORY_TTL_MS);
      if (!needs) continue;
      queue.push([ticker, pair]);
    }
    if (!queue.length) return;
    let index = 0;
    let changedAny = false;
    const worker = async () => {
      while (index < queue.length) {
        const [ticker, pair] = queue[index++];
        try {
          await upgradeHistoryTicker(ticker, pair);
          delete historyRetry[ticker];
          changedAny = true;
          applyHistoryAliases(lastHistory.bySymbol);
          scheduleHistorySave();
        } catch (err) {
          const prev = historyRetry[ticker] || { attempts: 0 };
          const attempts = prev.attempts + 1;
          const delay = Math.min(HISTORY_TTL_MS, 30e3 * Math.pow(2, Math.min(attempts - 1, 10)));
          historyRetry[ticker] = { attempts, nextAt: Date.now() + delay };
          if (attempts <= 2) {
            console.error(`[Exodus Test] kline upgrade failed for ${ticker}:`, errMsg(err));
          }
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (changedAny && lastHistory) {
      applyHistoryAliases(lastHistory.bySymbol);
      scheduleHistorySave();
    }
  } finally {
    historyWorkerRunning = false;
  }
}

function refreshHistory(force) {
  if (force) historyRetry = {};
  ensureHistoryCoverage(false);
  runHistoryWorker(!!force).catch(err => {
    console.error('[Exodus Test] history worker failed:', errMsg(err));
  });
  return lastHistory;
}


/* ------------------------------------------------------------------------- */
/* State mutations                                                            */
/* ------------------------------------------------------------------------- */

function signed(tx) {
  return (tx.direction === 'out' ? -1 : 1) * tx.amount;
}

// Holdings effect actually applied for a transaction. Outgoing sends that
// exceeded the holding were clamped at zero, so reversing them must restore
// only what was really deducted. Legacy records fall back to signed(amount).
function txAppliedDelta(tx) {
  const n = Number(tx && tx.appliedDelta);
  return Number.isFinite(n) ? n : signed(tx);
}

let pendingTimer = null;

function confirmPendingTx(tx, state, nowMs) {
  const assetName = tx.assetName;
  if (tx.direction !== 'out') {
    // Incoming transfers are credited to the wallet immediately when added.
    // Top up legacy pending records that were created before immediate credit.
    const applied = txAppliedDelta(tx);
    const remaining = roundAmount(tx.amount - applied);
    if (remaining > 0) {
      const current = state.holdings[assetName] || 0;
      state.holdings[assetName] = Math.max(0, roundAmount(current + remaining));
      tx.appliedDelta = roundAmount(tx.amount);
    }
  }
  tx.status = 'confirmed';
  tx.confirmedAt = new Date(nowMs).toISOString();
}

// Older builds left pending incoming transfers uncredited until confirmation.
// Credit any such legacy pending transfer right away after loading state.
function creditLegacyPendingIncoming(state) {
  let changed = false;
  for (const tx of state.transactions) {
    if (tx.status !== 'pending' || tx.direction === 'out') continue;
    const applied = txAppliedDelta(tx);
    const remaining = roundAmount(tx.amount - applied);
    if (remaining > 0) {
      const current = state.holdings[tx.assetName] || 0;
      state.holdings[tx.assetName] = Math.max(0, roundAmount(current + remaining));
      tx.appliedDelta = roundAmount(tx.amount);
      changed = true;
    }
  }
  return changed;
}

function confirmDueTransactions() {
  const state = readState();
  const nowMs = Date.now();
  let changed = false;
  for (const tx of state.transactions) {
    if (tx.status !== 'pending') continue;
    const dueAt = new Date(tx.confirmAt).getTime();
    if (!Number.isFinite(dueAt) || dueAt <= nowMs) {
      confirmPendingTx(tx, state, nowMs);
      changed = true;
    }
  }
  if (changed) {
    writeState(state);
    broadcast('sim:v2:state', { state });
  }
  return changed;
}

function schedulePendingTimer() {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  let state;
  try { state = readState(); } catch (err) { return; }
  const nowMs = Date.now();
  let earliest = Infinity;
  for (const tx of state.transactions) {
    if (tx.status !== 'pending') continue;
    const dueAt = new Date(tx.confirmAt).getTime();
    if (Number.isFinite(dueAt) && dueAt < earliest) earliest = dueAt;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(30, earliest - nowMs + 40);
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    try {
      confirmDueTransactions();
    } catch (err) {
      console.error('[Exodus Test] pending tx confirmation failed:', errMsg(err));
    }
    schedulePendingTimer();
  }, Math.min(delay, 2147483640));
}

function cleanTxFields(tx, payload, assetName) {
  if (payload.date !== undefined) tx.date = normalizeDate(payload.date);
  if (payload.note !== undefined) tx.note = String(payload.note || '').slice(0, 200);
  if (payload.from !== undefined) tx.from = String(payload.from || '').slice(0, 160).trim() || randomAddress(assetName);
  if (payload.to !== undefined) tx.to = String(payload.to || '').slice(0, 160).trim() || randomAddress(assetName);
  if (payload.txId !== undefined) tx.txId = String(payload.txId || '').slice(0, 160).trim() || randomTxId(assetName);
  return tx;
}

const actions = {
  addTx(payload) {
    const input = payload || {};
    const state = readState();
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select an asset.' };
    const direction = input.direction === 'out' ? 'out' : 'in';
    const amount = roundAmount(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: 'Amount must be greater than zero.' };

    // Simulated sends are allowed even when the holding is lower than the
    // requested amount (zero-balance coins, or sending the whole balance of
    // a coin whose fee is higher than the balance). The holding is clamped
    // at zero; the native Sent! dialog still shows the amount that was sent.
    // Incoming transfers credit the holding immediately (the money is in the
    // wallet right away), while the transaction stays pending/Receiving...
    // in history for ~60s before it confirms.
    const current = state.holdings[assetName] || 0;
    const isIncoming = direction === 'in';
    const nowMs = Date.now();
    const heldDelta = isIncoming ? amount : -Math.min(amount, current);
    const from = String(input.from || '').trim() || randomAddress(assetName);
    const to = String(input.to || '').trim() || randomAddress(assetName);
    const tx = cleanTxFields({
      id: 'tx_' + randHex(10),
      assetName,
      direction,
      amount,
      appliedDelta: roundAmount(heldDelta),
      date: normalizeDate(input.date || nowMs),
      txId: '',
      from: direction === 'out' ? from : from,
      to,
      note: '',
      status: isIncoming ? 'pending' : 'simulated',
      ...(isIncoming ? { confirmAt: new Date(nowMs + PENDING_RECEIVE_MS).toISOString() } : {})
    }, input, assetName);
    // Incoming transactions must carry a fresh random id as well.
    if (!tx.txId) tx.txId = randomTxId(assetName);
    state.transactions.push(tx);
    state.holdings[assetName] = Math.max(0, roundAmount(current + heldDelta));
    writeState(state);
    broadcast('sim:v2:state', { state });
    if (isIncoming) schedulePendingTimer();
    return { ok: true, state, transaction: tx };
  },

  updateTx(payload) {
    const input = payload || {};
    const state = readState();
    const tx = state.transactions.find(t => t.id === input.id);
    if (!tx) return { ok: false, error: 'Transaction not found.' };

    const oldAsset = tx.assetName;
    const oldDelta = txAppliedDelta(tx);
    const newAsset = normalizeAssetName(input.assetName) || oldAsset;
    const newDir = input.direction === 'out' ? 'out' : input.direction === 'in' ? 'in' : tx.direction;
    const newAmount = input.amount !== undefined ? roundAmount(input.amount) : tx.amount;
    if (!Number.isFinite(newAmount) || newAmount <= 0) return { ok: false, error: 'Amount must be greater than zero.' };

    if (tx.status === 'pending') {
      // A pending incoming transfer has already been credited (or a legacy
      // pending record has not); reverse its applied delta, then apply the
      // edited transaction's delta immediately so balances stay in sync.
      const holdings = { ...state.holdings };
      holdings[oldAsset] = Math.max(0, roundAmount((holdings[oldAsset] || 0) - oldDelta));
      const available = holdings[newAsset] || 0;
      const newDelta = newDir === 'out' ? -Math.min(newAmount, available) : newAmount;
      holdings[newAsset] = Math.max(0, roundAmount(available + newDelta));
      state.holdings = holdings;
      tx.assetName = newAsset;
      tx.direction = newDir;
      tx.amount = newAmount;
      tx.appliedDelta = roundAmount(newDelta);
      let confirmAt = new Date(tx.confirmAt).getTime();
      if (!Number.isFinite(confirmAt)) confirmAt = Date.now() + PENDING_RECEIVE_MS;
      tx.confirmAt = new Date(confirmAt).toISOString();
      if (newDir === 'out') {
        // Outgoing transfers are immediate; a pending incoming record edited
        // into an outgoing one should not stay in Receiving... state.
        tx.status = 'simulated';
        delete tx.confirmAt;
      }
      cleanTxFields(tx, input, newAsset);
      writeState(state);
      broadcast('sim:v2:state', { state });
      schedulePendingTimer();
      return { ok: true, state, transaction: tx };
    }

    const holdings = { ...state.holdings };
    holdings[oldAsset] = Math.max(0, roundAmount((holdings[oldAsset] || 0) - oldDelta));
    const available = holdings[newAsset] || 0;
    const newDelta = newDir === 'out' ? -Math.min(newAmount, available) : newAmount;
    holdings[newAsset] = Math.max(0, roundAmount(available + newDelta));
    for (const [k, v] of Object.entries(holdings)) {
      if (v < -1e-9) return { ok: false, error: `Insufficient balance for ${k}.` };
      holdings[k] = Math.max(0, roundAmount(v));
    }

    tx.assetName = newAsset;
    tx.direction = newDir;
    tx.amount = newAmount;
    tx.appliedDelta = roundAmount(newDelta);
    cleanTxFields(tx, input, newAsset);
    if (payload && payload.txId === undefined) {
      // keep id; user can regenerate from the UI
    }
    state.holdings = holdings;
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, transaction: tx };
  },

  deleteTx(payload) {
    const state = readState();
    const id = payload && payload.id;
    const tx = state.transactions.find(t => t.id === id);
    if (!tx) return { ok: false, error: 'Transaction not found.' };
    state.transactions = state.transactions.filter(t => t.id !== id);
    state.holdings[tx.assetName] = Math.max(0, roundAmount((state.holdings[tx.assetName] || 0) - txAppliedDelta(tx)));
    writeState(state);
    broadcast('sim:v2:state', { state });
    schedulePendingTimer();
    return { ok: true, state };
  },

  setBalances(payload) {
    const input = payload && payload.balances && typeof payload.balances === 'object' ? payload.balances : {};
    const state = readState();
    let count = 0;
    for (const [name, value] of Object.entries(input)) {
      const key = normalizeAssetName(name);
      if (!key) continue;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: `Invalid balance for ${key}.` };
      if (n > 1e15) return { ok: false, error: `Balance for ${key} is too large.` };
      state.holdings[key] = roundAmount(n);
      count++;
    }
    if (!count) return { ok: false, error: 'No balances to update.' };
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state };
  },

  confirmTx(payload) {
    // Immediately confirm a pending incoming transfer (manual "Confirm" button).
    // The holding was already credited when the transfer was added, so
    // confirmPendingTx only tops up legacy/imported records that never were.
    const state = readState();
    const id = payload && payload.id;
    const tx = state.transactions.find(t => t.id === id);
    if (!tx) return { ok: false, error: 'Transaction not found.' };
    if (tx.status !== 'pending') return { ok: true, state, transaction: tx };
    confirmPendingTx(tx, state, Date.now());
    writeState(state);
    broadcast('sim:v2:state', { state });
    schedulePendingTimer();
    return { ok: true, state, transaction: tx };
  },

  confirmAllPending() {
    // Confirm every pending incoming transfer right away. Holdings were
    // already credited on add, so this only flips the history rows.
    const state = readState();
    const nowMs = Date.now();
    let confirmed = 0;
    for (const tx of state.transactions) {
      if (tx.status !== 'pending') continue;
      confirmPendingTx(tx, state, nowMs);
      confirmed++;
    }
    if (confirmed > 0) {
      writeState(state);
      broadcast('sim:v2:state', { state });
      schedulePendingTimer();
    }
    return { ok: true, state, confirmed };
  },

  importState(payload) {
    const raw = payload && payload.state && typeof payload.state === 'object' ? payload.state : payload;
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid simulation backup file.' };
    const holdingEntries = raw.holdings && typeof raw.holdings === 'object' ? Object.entries(raw.holdings) : [];
    if (holdingEntries.length > 2000) return { ok: false, error: 'Backup has too many holdings entries.' };
    if (Array.isArray(raw.transactions) && raw.transactions.length > 5000) {
      return { ok: false, error: 'Backup has too many transactions.' };
    }
    for (const [, value] of holdingEntries) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 1e15) return { ok: false, error: 'Backup contains an invalid holding amount.' };
    }
    const normalized = normalizeState(raw);
    if (!normalized) return { ok: false, error: 'Invalid simulation backup file.' };
    // Keep the immediate-credit invariant for any pending incoming transfer
    // that was exported before it had been credited.
    creditLegacyPendingIncoming(normalized);
    writeState(normalized);
    broadcast('sim:v2:state', { state: normalized });
    schedulePendingTimer();
    return { ok: true, state: normalized };
  },

  openData() {
    shell.openPath(STATE_DIR).catch(() => {});
    return { ok: true };
  },

  reset() {
    // Reset Demo wipes every simulated balance and transaction.
    const state = {
      version: 2,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      holdings: {},
      transactions: []
    };
    writeState(state);
    broadcast('sim:v2:state', { state });
    schedulePendingTimer();
    return { ok: true, state };
  },

  refresh() {
    refreshMarket(true);
    refreshHistory(false);
    return { ok: true, market: lastMarket, history: lastHistory };
  },

  market() {
    return { market: lastMarket, history: lastHistory, status: marketStatus };
  }
};

/* ------------------------------------------------------------------------- */
/* Network blocking & IPC                                                     */
/* ------------------------------------------------------------------------- */

function blockNetwork(ses) {
  if (!ses || !ses.webRequest) return;
  const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
  ses.webRequest.onBeforeRequest(filter, (details, callback) => {
    callback({ cancel: true });
  });
}

function init() {
  STATE_DIR = path.join(app.getPath('userData'), 'exodus-sim');
  STATE_FILE = path.join(STATE_DIR, 'simulation.json');
  MARKET_CACHE_FILE = path.join(STATE_DIR, 'market-cache.json');
  HISTORY_CACHE_FILE = path.join(STATE_DIR, 'history-cache.json');

  if (!assertIsolated()) return;

  fs.mkdirSync(STATE_DIR, { recursive: true });
  const loadedState = readState();
  if (creditLegacyPendingIncoming(loadedState)) writeState(loadedState);
  // Confirm any pending incoming transfers that matured while the app was
  // closed, then keep a timer armed for the rest.
  confirmDueTransactions();
  schedulePendingTimer();

  // Seed memory from disk caches before the first window asks for data.
  loadMarketCache();
  loadHistoryCache();
  if (lastMarket) {
    marketStatus = { ok: true, stale: true, lastError: null, lastSuccessAt: lastMarket.fetchedAt, lastAttemptAt: 0 };
    // Backfill/refresh the synthetic 155-ticker history immediately so every
    // asset has a chart before the first paint.
    ensureHistoryCoverage(true);
  }

  if (app.isReady()) blockNetwork(session.defaultSession);
  app.on('session-created', blockNetwork);

  ipcMain.handle('sim:openData', () => shell.openPath(STATE_DIR));

  ipcMain.handle('sim:v2:bootstrap', event => {
    const url = event && event.sender ? event.sender.getURL() : '';
    if (url && !url.startsWith('file:')) throw new Error('Simulation IPC is restricted to the local app.');
    // Kick a refresh if we have no fresh data yet; don't block bootstrap.
    if (!lastMarket || Date.now() - (lastMarket.fetchedAt || 0) > 7000) refreshMarket(false);
    refreshHistory(false);
    return {
      state: readState(),
      market: lastMarket,
      history: lastHistory,
      status: marketStatus
    };
  });

  ipcMain.handle('sim:v2:action', (event, name, payload) => {
    const url = event && event.sender ? event.sender.getURL() : '';
    if (url && !url.startsWith('file:')) throw new Error('Simulation IPC is restricted to the local app.');
    const fn = actions[name];
    if (typeof fn !== 'function') return { ok: false, error: `Unknown simulation action: ${name}` };
    try {
      return fn(payload);
    } catch (err) {
      console.error(`[Exodus Test] action ${name} failed:`, err);
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  });

  // Immediate refresh when the app regains focus.
  app.on('browser-window-focus', () => { refreshMarket(false); });

  // First fetch + continuous live polling.
  refreshMarket(true);
  refreshHistory(false);
  marketTimer = setInterval(() => refreshMarket(false), 8000);
  historyTimer = setInterval(() => refreshHistory(false), 12 * 60e3);

  console.log(`[Exodus Test] simulation data: ${STATE_FILE}`);
  console.log('[Exodus Test] live prices: CoinGecko + CoinPaprika + Binance for all 155 tickers.');
  console.log('[Exodus Test] charts: Binance klines with instant synthetic coverage for every ticker.');
  console.log('[Exodus Test] renderer network requests are blocked; no real transactions are possible.');
}

app.on('will-quit', () => {
  if (marketTimer) clearInterval(marketTimer);
  if (historyTimer) clearInterval(historyTimer);
  if (pendingTimer) clearTimeout(pendingTimer);
  if (historySaveTimer) clearTimeout(historySaveTimer);
});

if (app.isReady()) {
  init();
} else {
  app.once('ready', init);
}
