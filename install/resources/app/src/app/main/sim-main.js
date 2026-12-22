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

// Deterministic character picker used when an address must be stable across
// reloads (e.g. migrating old provider labels to a random wallet address).
function seededPicker(seed) {
  let block = null;
  let pos = 0;
  let counter = 0;
  const nextByte = () => {
    if (!block || pos >= block.length) {
      block = crypto.createHash('sha256').update(String(seed) + ':' + (counter++)).digest();
      pos = 0;
    }
    return block[pos++];
  };
  return (alphabet, length) => {
    let out = '';
    for (let i = 0; i < length; i++) out += alphabet[nextByte() % alphabet.length];
    return out;
  };
}

function randomAddress(assetName, seed) {
  const hasSeed = seed !== undefined && seed !== null && seed !== '';
  const pick = hasSeed ? seededPicker('address:' + assetName + ':' + seed) : randFrom;
  switch (chainKind(assetName)) {
    case 'evm':
      return '0x' + pick(HEX, 40);
    case 'bitcoin':
      return 'bc1q' + pick(B32, 38);
    case 'litecoin':
      return 'ltc1q' + pick(B32, 38);
    case 'dogecoin':
      return 'D' + pick(B58, 33);
    case 'solana':
      return pick(B58, 44);
    case 'ripple':
      return 'r' + pick(B58, 33);
    case 'cardano':
      return 'addr1q' + pick('abcdefghijklmnopqrstuvwxyz0123456789', 52);
    case 'cosmos':
      return 'cosmos1' + pick(B32, 38);
    case 'polkadot':
      return '1' + pick(B58, 46);
    case 'tron':
      return 'T' + pick(B58, 33);
    default:
      return pick(HEX, 32);
  }
}

// Old buys used a provider label as the sender ("Exodus Buy" / "Exodus Pay").
// Buys should look like they came from a random wallet instead.
function isProviderFromLabel(value) {
  const s = String(value || '').trim();
  return /^exodus\s+(buy|pay|purchase|sell)\b/i.test(s) || /^moonpay\b/i.test(s);
}

const PENDING_RECEIVE_MS = 60e3;
const MAX_SCHEDULED_BUYS = 200;
const MAX_SCHEDULE_DELAY_MS = 30 * 24 * 60 * 60 * 1000;

function stripSimulatedLabel(value) {
  return String(value == null ? '' : value)
    .replace(/\s*\(\s*simulated\s*\)\s*/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* ------------------------------------------------------------------------- */
/* Simulation state (v2)                                                      */
/* ------------------------------------------------------------------------- */

const roundAmount = n => {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 1e8) / 1e8;
};

function defaultState() {
  // Every fresh profile starts empty: all balances are zero and there are no
  // simulated transactions. Use the Insert menu (or edit balances) to add your own.
  const nowIso = new Date().toISOString();
  return {
    version: 2,
    createdAt: nowIso,
    updatedAt: nowIso,
    walletCreatedAt: nowIso,
    holdings: {},
    staking: {},
    stakingEvents: [],
    transactions: [],
    scheduledBuys: []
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
  if (!parsed || parsed.version !== 2 || !parsed.holdings || typeof parsed.holdings !== 'object' || !Array.isArray(parsed.transactions)) {
    return null;
  }
  const holdings = {};
  for (const [name, value] of Object.entries(parsed.holdings || {})) {
    const key = normalizeAssetName(name);
    const n = Number(value);
    if (key && Number.isFinite(n) && n >= 0) holdings[key] = roundAmount(n);
  }
  const nowMs = Date.now();
  // Staking positions (simulated): { staked, rewards, apy, since, lastAccrual }.
  // Missing/invalid blocks are simply dropped so older backups keep loading.
  const staking = {};
  if (parsed.staking && typeof parsed.staking === 'object' && !Array.isArray(parsed.staking)) {
    for (const [name, pos] of Object.entries(parsed.staking)) {
      const key = normalizeAssetName(name);
      if (!key || !pos || typeof pos !== 'object') continue;
      const staked = Number(pos.staked);
      if (!Number.isFinite(staked) || staked <= 0) continue;
      const apyRaw = Number(pos.apy);
      const apy = Number.isFinite(apyRaw) && apyRaw >= 0 && apyRaw <= 1000 ? apyRaw : 0;
      const rewardsRaw = Number(pos.rewards);
      const rewards = Number.isFinite(rewardsRaw) && rewardsRaw > 0 ? roundAmount(rewardsRaw) : 0;
      let sinceMs = new Date(pos.since).getTime();
      if (!Number.isFinite(sinceMs)) sinceMs = nowMs;
      let lastMs = new Date(pos.lastAccrual).getTime();
      if (!Number.isFinite(lastMs)) lastMs = nowMs;
      if (lastMs > nowMs) lastMs = nowMs;
      staking[key] = {
        staked: roundAmount(staked),
        rewards,
        apy: roundAmount(apy),
        since: new Date(sinceMs).toISOString(),
        lastAccrual: new Date(lastMs).toISOString()
      };
    }
  }
  // Staking activity log (simulated): one entry per stake/unstake/reward
  // event. Kept separately from state.transactions so the Studio transactions
  // list only shows transfers, buys, swaps and reward claims; these drive the
  // native Exodus History staking rows. Older backups without it load empty.
  const stakingEvents = [];
  if (Array.isArray(parsed.stakingEvents)) {
    for (const ev of parsed.stakingEvents) {
      if (stakingEvents.length >= 5000) break;
      if (!ev || typeof ev !== 'object') continue;
      const assetName = normalizeAssetName(ev.assetName);
      const kind = ev.kind === 'stake' || ev.kind === 'unstake' || ev.kind === 'reward' ? ev.kind : '';
      const amount = Number(ev.amount);
      if (!assetName || !kind || !Number.isFinite(amount) || amount <= 0 || amount > 1e15) continue;
      const out = {
        id: typeof ev.id === 'string' && ev.id ? ev.id.slice(0, 80) : 'se_' + randHex(10),
        assetName,
        kind,
        amount: roundAmount(amount),
        date: normalizeDate(ev.date),
        txId: typeof ev.txId === 'string' && ev.txId ? ev.txId.slice(0, 160) : randomTxId(assetName)
      };
      if (typeof ev.address === 'string' && ev.address) out.address = stripSimulatedLabel(ev.address).slice(0, 160);
      const apyRaw = Number(ev.apy);
      if (Number.isFinite(apyRaw) && apyRaw >= 0 && apyRaw <= 1000) out.apy = roundAmount(apyRaw);
      const rewardsRaw = Number(ev.rewardsClaimed);
      if (Number.isFinite(rewardsRaw) && rewardsRaw > 0) out.rewardsClaimed = roundAmount(rewardsRaw);
      stakingEvents.push(out);
    }
  }
  const transactions = [];
  for (const t of parsed.transactions) {
    if (!t || typeof t !== 'object') continue;
    const assetName = normalizeAssetName(t.assetName);
    const amount = Number(t.amount);
    if (!assetName || !Number.isFinite(amount) || amount <= 0) continue;
    const status = t.status === 'pending' ? 'pending' : (t.status === 'confirmed' ? 'confirmed' : 'simulated');
    const txId = typeof t.txId === 'string' && t.txId ? t.txId.slice(0, 160) : randomTxId(assetName);
    const rawFrom = typeof t.from === 'string' ? stripSimulatedLabel(t.from).slice(0, 160) : '';
    // Buys must look like they came from a random wallet, never a provider
    // label ("Exodus Buy" / "Exodus Pay"). Stable per transaction via txId.
    const fromLabel = !rawFrom || isProviderFromLabel(rawFrom);
    const tx = {
      id: typeof t.id === 'string' && t.id ? t.id : 'tx_' + randHex(10),
      assetName,
      direction: t.direction === 'out' ? 'out' : 'in',
      amount: roundAmount(amount),
      date: normalizeDate(t.date),
      txId,
      from: fromLabel ? randomAddress(assetName, txId) : rawFrom,
      to: typeof t.to === 'string' && t.to ? stripSimulatedLabel(t.to).slice(0, 160) || randomAddress(assetName) : randomAddress(assetName),
      note: typeof t.note === 'string' ? stripSimulatedLabel(t.note).slice(0, 200) : '',
      status
    };
    if (t.kind === 'buy' && status !== 'pending') tx.kind = 'buy';
    else if (t.kind === 'sell' && status !== 'pending') tx.kind = 'sell';
    else if (t.kind === 'swap' && status !== 'pending') {
      const fromAsset = normalizeAssetName(t.swapFromAsset);
      const fromAmount = Number(t.swapFromAmount);
      if (fromAsset && fromAsset !== assetName && Number.isFinite(fromAmount) && fromAmount > 0) {
        tx.kind = 'swap';
        tx.swapFromAsset = fromAsset;
        tx.swapFromAmount = roundAmount(fromAmount);
        const swapUsd = Number(t.swapUsd);
        if (Number.isFinite(swapUsd) && swapUsd >= 0) tx.swapUsd = Math.round(swapUsd * 100) / 100;
      }
    } else if (t.kind === 'reward' && status !== 'pending') {
      tx.kind = 'reward';
      const rApy = Number(t.apy);
      if (Number.isFinite(rApy) && rApy >= 0 && rApy <= 1000) tx.apy = roundAmount(rApy);
    }
    // Native Buy & Sell (onramp) metadata. Only meaningful on confirmed
    // buy/sell transactions; older backups without these fields are unchanged.
    if (t.source === 'onramp' && (tx.kind === 'buy' || tx.kind === 'sell') && status !== 'pending') {
      tx.source = 'onramp';
      tx.provider = (typeof t.provider === 'string' && t.provider ? t.provider : 'moonpay').slice(0, 32);
      tx.paymentMethodType = (typeof t.paymentMethodType === 'string' && t.paymentMethodType ? t.paymentMethodType : 'card').slice(0, 32);
      if (typeof t.orderId === 'string' && t.orderId) tx.orderId = t.orderId.slice(0, 120);
      const fiatAmount = Number(t.fiatAmount);
      if (Number.isFinite(fiatAmount) && fiatAmount > 0) tx.fiatAmount = Math.round(fiatAmount * 100) / 100;
      tx.fiatAsset = 'USD';
      const price = Number(t.price);
      if (Number.isFinite(price) && price > 0) tx.price = price;
      const fee = Number(t.fee);
      if (Number.isFinite(fee) && fee >= 0) tx.fee = Math.round(fee * 100) / 100;
    }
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
  // Scheduled (delayed) buys waiting to execute. Older backups load with none.
  const scheduledBuys = [];
  if (Array.isArray(parsed.scheduledBuys)) {
    for (const sb of parsed.scheduledBuys) {
      if (scheduledBuys.length >= MAX_SCHEDULED_BUYS) break;
      if (!sb || typeof sb !== 'object') continue;
      const assetName = normalizeAssetName(sb.assetName);
      const usd = Math.round((Number(sb.usd) || 0) * 100) / 100;
      const units = roundAmount(sb.units);
      const price = Number(sb.price);
      const createdMs = new Date(sb.createdAt).getTime();
      const dueMs = new Date(sb.dueAt).getTime();
      if (!assetName || !(usd > 0) || !(units > 0) || !Number.isFinite(createdMs) || !Number.isFinite(dueMs)) continue;
      scheduledBuys.push({
        id: typeof sb.id === 'string' && sb.id ? sb.id.slice(0, 80) : 'sb_' + randHex(8),
        assetName,
        usd,
        units,
        price: Number.isFinite(price) && price > 0 ? price : 0,
        createdAt: new Date(createdMs).toISOString(),
        dueAt: new Date(dueMs).toISOString()
      });
    }
  }
  const createdFallback = typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString();
  let walletCreatedAt = createdFallback;
  if (parsed.walletCreatedAt !== undefined) {
    const wcMs = new Date(parsed.walletCreatedAt).getTime();
    if (Number.isFinite(wcMs)) walletCreatedAt = new Date(wcMs).toISOString();
  }
  return {
    version: 2,
    createdAt: createdFallback,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    walletCreatedAt,
    holdings,
    staking,
    stakingEvents,
    transactions,
    scheduledBuys
  };
}

function readState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const normalized = normalizeState(parsed);
    if (normalized) return normalized;
    // v1 profile state (or corrupt state): migrate to a clean zero v2 state.
    console.log('[Exodus Test] migrating simulation state to clean v2 defaults.');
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
    const daily = parseSeries(h.daily, 5000);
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

async function fetchKlines(pair, interval, limit, startTime, endTime) {
  let url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=${interval}&limit=${limit}`;
  if (Number.isFinite(Number(startTime))) url += '&startTime=' + Math.floor(Number(startTime));
  if (Number.isFinite(Number(endTime))) url += '&endTime=' + Math.floor(Number(endTime));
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

async function fetchKlinesSafe(pair, interval, limit, startTime, endTime) {
  try { return await fetchKlines(pair, interval, limit, startTime, endTime); } catch (err) { return []; }
}

// Merge daily series (open-time ms -> close price), newer values win on
// duplicate timestamps, sorted oldest -> newest.
function mergeDailySeries(existing, fresh) {
  const byT = new Map();
  for (const list of [existing, fresh]) {
    if (!Array.isArray(list)) continue;
    for (const pt of list) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const t = Number(pt[0]);
      const p = Number(pt[1]);
      if (Number.isFinite(t) && Number.isFinite(p) && p > 0) byT.set(t, [t, p]);
    }
  }
  return Array.from(byT.values()).sort((a, b) => a[0] - b[0]);
}

// Extend an entry's daily series backwards to targetStartMs with a
// deterministic synthetic walk anchored to the oldest real candle. Prices
// drift slightly lower the further back you go, with plausible volatility.
function extendDailyBackwardSynthetic(entry, ticker, targetStartMs) {
  if (!entry) return false;
  if (!Array.isArray(entry.daily) || !entry.daily.length) return false;
  const daily = entry.daily.slice().sort((a, b) => a[0] - b[0]);
  const oldest = daily[0];
  const oldestT = Number(oldest[0]);
  if (!Number.isFinite(oldestT)) return false;
  if (oldestT <= targetStartMs + DAY_MS * 0.5) return false;
  const anchorPrice = Number(oldest[1]);
  if (!(anchorPrice > 0)) return false;
  const rnd = mulberry32(stableHash(String(ticker) + ':backfill'));
  const minP = anchorPrice * 0.015;
  const maxP = anchorPrice * 30;
  const out = [];
  let t = Math.floor(oldestT / DAY_MS) * DAY_MS - DAY_MS;
  let price = anchorPrice;
  let guard = 0;
  while (t >= targetStartMs && guard < 6500) {
    guard++;
    const g = (rnd() + rnd() + rnd() + rnd() - 2) * 1.7320508;
    const dailyLog = 0.00045 + 0.030 * g;
    price *= Math.exp(-dailyLog);
    if (!Number.isFinite(price) || price <= 0) price = anchorPrice;
    if (price < minP) price = minP * (1 + rnd() * 0.12);
    if (price > maxP) price = maxP * (1 - rnd() * 0.12);
    out.push([t, Number(price.toPrecision(10))]);
    t -= DAY_MS;
  }
  if (!out.length) return false;
  out.reverse();
  entry.daily = out.concat(daily);
  return true;
}

// Daily close price nearest at-or-before timeMs (timestamps are UTC midnights).
function historyDailyPriceAt(entry, timeMs) {
  const daily = entry && Array.isArray(entry.daily) ? entry.daily : null;
  if (!daily || !daily.length) return null;
  const cutoff = Number(timeMs) + 12 * HOUR_MS;
  let lo = 0;
  let hi = daily.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Number(daily[mid][0]) <= cutoff) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (best < 0) best = 0;
  const p = Number(daily[best][1]);
  return Number.isFinite(p) && p > 0 ? p : null;
}

function historyPriceForTicker(ticker, timeMs, fallback) {
  const t = String(ticker || '').trim().toUpperCase();
  if (t) {
    if (!lastHistory) lastHistory = { fetchedAt: 0, bySymbol: {} };
    if (!lastHistory.bySymbol) lastHistory.bySymbol = {};
    let entry = lastHistory.bySymbol[t];
    if (!entry && lastMarket && lastMarket.prices && lastMarket.prices[t] && Number(lastMarket.prices[t].price) > 0) {
      entry = makeSyntheticEntry(t, lastMarket.prices[t].price, lastMarket.prices[t].change24);
      lastHistory.bySymbol[t] = entry;
    }
    const p = historyDailyPriceAt(entry, timeMs);
    if (p > 0) return p;
  }
  const fb = Number(fallback);
  if (Number.isFinite(fb) && fb > 0) return fb;
  if (t && lastMarket && lastMarket.prices && lastMarket.prices[t] && Number(lastMarket.prices[t].price) > 0) {
    return Number(lastMarket.prices[t].price);
  }
  return 1;
}

// Page Binance 1d klines backwards (1000 days per call) for a real-history
// ticker until the requested start date is covered (or pages run out).
async function fetchOlderDaily(ticker, pair, targetStartMs) {
  const by = lastHistory && lastHistory.bySymbol ? lastHistory.bySymbol : null;
  const entry = by ? by[ticker] : null;
  if (!entry || !entry.real || !pair) return false;
  let daily = Array.isArray(entry.daily) ? entry.daily.slice() : [];
  const times = daily.map(p => Number(p[0])).filter(Number.isFinite);
  if (!times.length) return false;
  let earliest = Math.min.apply(null, times);
  let changed = false;
  const maxPages = 14;
  for (let page = 0; page < maxPages && earliest > targetStartMs; page++) {
    const rows = await fetchKlinesSafe(pair, '1d', 1000, undefined, Math.max(0, earliest - 1));
    if (!rows.length) break;
    let oldestRow = Infinity;
    for (const r of rows) if (r[0] < oldestRow) oldestRow = r[0];
    if (!Number.isFinite(oldestRow) || oldestRow >= earliest) break;
    daily = mergeDailySeries(daily, rows);
    earliest = oldestRow;
    changed = true;
  }
  if (changed) entry.daily = daily;
  return changed;
}

let historyDepthChain = Promise.resolve();

// Guarantee that daily price history exists back to (createdAt - 4 days) for
// the requested tickers, so the native portfolio chart can price an old
// wallet. Real tickers page real klines; everything else gets a deterministic
// synthetic backward extension. Serialized so concurrent calls don't race.
function ensureHistoryDepth(createdMs, tickers) {
  const run = async () => {
    const created = Number(createdMs);
    if (!Number.isFinite(created) || created <= 0) return { ok: false, error: 'Invalid creation date.' };
    const targetStartMs = Math.floor((created - 4 * DAY_MS) / DAY_MS) * DAY_MS;
    if (!lastHistory) lastHistory = { fetchedAt: 0, bySymbol: {} };
    if (!lastHistory.bySymbol) lastHistory.bySymbol = {};
    const by = lastHistory.bySymbol;
    if (lastMarket) ensureHistoryCoverage(false);
    const symbols = Object.assign({}, DEFAULT_BINANCE_SYMBOLS, (lastMarket && lastMarket.binanceSymbols) || {});
    const wanted = [];
    const seen = new Set();
    const rawList = Array.isArray(tickers) ? tickers : [];
    for (const raw of rawList) {
      if (raw == null) continue;
      let sym = String(raw).trim().toUpperCase();
      if (!sym) continue;
      if (HISTORY_ALIASES[sym]) sym = HISTORY_ALIASES[sym];
      if (sym === 'MATIC') sym = 'POL';
      if (seen.has(sym)) continue;
      seen.add(sym);
      wanted.push(sym);
    }
    for (const sym of wanted) {
      if (by[sym]) continue;
      const m = lastMarket && lastMarket.prices ? lastMarket.prices[sym] : null;
      if (m && Number(m.price) > 0) {
        by[sym] = makeSyntheticEntry(sym, Number(m.price), m.change24);
      }
    }
    let changed = false;
    let paged = 0;
    for (const sym of wanted) {
      const entry = by[sym];
      if (!entry) continue;
      const pair = symbols[sym];
      if (entry.real && pair) {
        try {
          if (await fetchOlderDaily(sym, pair, targetStartMs)) { changed = true; paged++; }
        } catch (err) { /* kline history is best-effort */ }
      }
      const daily = Array.isArray(entry.daily) ? entry.daily : [];
      const dTimes = daily.map(p => Number(p[0])).filter(Number.isFinite);
      const oldest = dTimes.length ? Math.min.apply(null, dTimes) : Infinity;
      if (!(oldest <= targetStartMs + DAY_MS * 0.5)) {
        if (extendDailyBackwardSynthetic(entry, sym, targetStartMs)) {
          entry.updatedAt = Date.now();
          changed = true;
        }
      }
    }
    if (applyHistoryAliases(by)) changed = true;
    if (changed) {
      lastHistory.fetchedAt = Date.now();
      writeJsonFile(HISTORY_CACHE_FILE, lastHistory);
      broadcast('sim:v2:history', { history: lastHistory });
    }
    return {
      ok: true,
      changed,
      paged,
      tickers: wanted,
      from: new Date(targetStartMs).toISOString()
    };
  };
  const next = historyDepthChain.then(run, run);
  historyDepthChain = next.catch(() => {});
  return next;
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
        const syn = makeSyntheticEntry(ticker, m.price, m.change24);
        // Keep any older synthetic backfill (from wallet-age chart depth) so
        // refreshing the recent 370 days never truncates an old chart.
        if (Array.isArray(cur.daily) && cur.daily.length) {
          const firstT = Number(syn.daily[0] && syn.daily[0][0]);
          if (Number.isFinite(firstT)) {
            const older = cur.daily.filter(pt => Array.isArray(pt) && Number(pt[0]) < firstT - DAY_MS * 0.5);
            if (older.length) syn.daily = mergeDailySeries(older, syn.daily);
          }
        }
        by[ticker] = syn;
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
  // Merge fresh 1d candles with any older daily history already stored
  // (e.g. a synthetic backfill to the wallet creation date).
  const prevDaily = prev && Array.isArray(prev.daily) ? prev.daily : [];
  const mergedDaily = d.length >= 30 ? mergeDailySeries(prevDaily, d) : (base.daily || (syn && syn.daily) || []);
  by[ticker] = {
    minutely: m.length >= 12 ? m : (base.minutely || (syn && syn.minutely)),
    hourly: h.length >= 24 ? h : (base.hourly || (syn && syn.hourly)),
    daily: mergedDaily,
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

/* ---- Delayed (scheduled) buys ------------------------------------------- */

let scheduledBuyTimer = null;

function executeDueScheduledBuys() {
  let state;
  try { state = readState(); } catch (err) { return false; }
  if (!Array.isArray(state.scheduledBuys) || !state.scheduledBuys.length) return false;
  const nowMs = Date.now();
  const due = [];
  const keep = [];
  for (const sb of state.scheduledBuys) {
    const dueMs = new Date(sb && sb.dueAt).getTime();
    if (Number.isFinite(dueMs) && dueMs <= nowMs) due.push(sb);
    else keep.push(sb);
  }
  if (!due.length) return false;
  due.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());
  const executed = [];
  for (const sb of due) {
    const assetName = normalizeAssetName(sb.assetName);
    const units = roundAmount(sb.units);
    const usd = Math.round((Number(sb.usd) || 0) * 100) / 100;
    if (!assetName || !(units > 0) || !(usd > 0)) continue;
    const dueMs = new Date(sb.dueAt).getTime();
    const iso = new Date(Number.isFinite(dueMs) ? dueMs : nowMs).toISOString();
    const tx = {
      id: 'tx_' + randHex(10),
      assetName,
      direction: 'in',
      kind: 'buy',
      amount: units,
      appliedDelta: units,
      date: iso,
      txId: randomTxId(assetName),
      from: randomAddress(assetName),
      to: randomAddress(assetName),
      note: 'Bought for $' + usd.toFixed(2),
      status: 'confirmed',
      confirmedAt: iso
    };
    attachOnrampFields(tx, {
      source: 'onramp',
      provider: 'moonpay',
      paymentMethodType: 'card',
      orderId: 'sim_' + randHex(12),
      fiatAmount: usd,
      price: Number(sb.price) > 0 ? Number(sb.price) : undefined
    });
    state.transactions.push(tx);
    state.holdings[assetName] = roundAmount((state.holdings[assetName] || 0) + units);
    executed.push({ assetName, units, usd });
  }
  state.scheduledBuys = keep;
  writeState(state);
  broadcast('sim:v2:state', { state, scheduledExecuted: executed });
  return true;
}

function scheduleScheduledBuysTimer() {
  if (scheduledBuyTimer) {
    clearTimeout(scheduledBuyTimer);
    scheduledBuyTimer = null;
  }
  let state;
  try { state = readState(); } catch (err) { return; }
  if (!Array.isArray(state.scheduledBuys) || !state.scheduledBuys.length) return;
  const nowMs = Date.now();
  let earliest = Infinity;
  for (const sb of state.scheduledBuys) {
    const dueMs = new Date(sb && sb.dueAt).getTime();
    if (Number.isFinite(dueMs) && dueMs < earliest) earliest = dueMs;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(40, earliest - nowMs + 40);
  scheduledBuyTimer = setTimeout(() => {
    scheduledBuyTimer = null;
    try {
      executeDueScheduledBuys();
    } catch (err) {
      console.error('[Exodus Test] scheduled buy execution failed:', errMsg(err));
    }
    scheduleScheduledBuysTimer();
  }, Math.min(delay, 2147483640));
}

function cleanTxFields(tx, payload, assetName) {
  if (payload.date !== undefined) tx.date = normalizeDate(payload.date);
  if (payload.note !== undefined) tx.note = stripSimulatedLabel(String(payload.note || '')).slice(0, 200);
  if (payload.from !== undefined) {
    const fromVal = stripSimulatedLabel(String(payload.from || '')).slice(0, 160);
    tx.from = (!fromVal || isProviderFromLabel(fromVal)) ? randomAddress(assetName) : fromVal;
  }
  if (payload.to !== undefined) tx.to = stripSimulatedLabel(String(payload.to || '')).slice(0, 160) || randomAddress(assetName);
  if (payload.txId !== undefined) tx.txId = String(payload.txId || '').slice(0, 160).trim() || randomTxId(assetName);
  return tx;
}

// Copy optional native Buy & Sell order metadata onto a simulated buy/sell
// transaction. Everything is normalized to USD so the native FiatOrder History
// and the Studio always agree.
function attachOnrampFields(tx, payload) {
  const input = payload || {};
  if (input.source !== 'onramp') return tx;
  tx.source = 'onramp';
  tx.provider = String(input.provider || 'moonpay').slice(0, 32).trim() || 'moonpay';
  tx.paymentMethodType = String(input.paymentMethodType || input.paymentMethod || 'card').slice(0, 32).trim() || 'card';
  const orderId = String(input.orderId || '').slice(0, 120).trim();
  if (orderId) tx.orderId = orderId;
  const fiatAmount = Math.round((Number(input.fiatAmount) || 0) * 100) / 100;
  if (Number.isFinite(fiatAmount) && fiatAmount > 0) tx.fiatAmount = fiatAmount;
  tx.fiatAsset = 'USD';
  const price = Number(input.price);
  if (Number.isFinite(price) && price > 0) tx.price = price;
  const fee = Number(input.fee);
  if (Number.isFinite(fee) && fee >= 0) tx.fee = Math.round(fee * 100) / 100;
  return tx;
}

function stripOnrampFields(tx) {
  delete tx.source;
  delete tx.provider;
  delete tx.paymentMethodType;
  delete tx.orderId;
  delete tx.fiatAmount;
  delete tx.fiatAsset;
  delete tx.price;
  delete tx.fee;
  return tx;
}

// Staking rewards accrue continuously (simulated): staked * apy/100 * elapsed / year.
const STAKE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function accrueStaking(state, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!state.staking || typeof state.staking !== 'object' || Array.isArray(state.staking)) {
    state.staking = {};
    return 0;
  }
  let changed = 0;
  for (const pos of Object.values(state.staking)) {
    if (!pos || typeof pos !== 'object') continue;
    const apy = Number(pos.apy);
    const staked = Number(pos.staked);
    if (!(apy > 0) || !(staked > 0)) {
      pos.lastAccrual = new Date(now).toISOString();
      continue;
    }
    const last = new Date(pos.lastAccrual).getTime();
    if (!Number.isFinite(last)) {
      pos.lastAccrual = new Date(now).toISOString();
      continue;
    }
    const elapsed = now - last;
    if (!(elapsed > 0)) continue;
    const gain = staked * (apy / 100) * (elapsed / STAKE_YEAR_MS);
    if (!(gain > 0)) continue;
    const before = Number(pos.rewards) || 0;
    const after = roundAmount(before + gain);
    // Only advance lastAccrual when the 8-decimal reward balance actually
    // moved, so very small positions keep accruing instead of rounding to zero.
    if (after > before) {
      pos.rewards = after;
      pos.lastAccrual = new Date(now).toISOString();
      changed++;
    }
  }
  return changed;
}

/* ---- Wallet age / fake history helpers ---------------------------------- */

const ASSET_TICKER_FALLBACK = {
  bitcoin: 'BTC', ethereum: 'ETH', ripple: 'XRP', solana: 'SOL', litecoin: 'LTC', dogecoin: 'DOGE',
  cardano: 'ADA', cosmos: 'ATOM', polkadot: 'DOT', tronmainnet: 'TRX', binancecoin: 'BNB',
  polygon: 'POL', matic: 'POL', avalanchec: 'AVAX', tetherusd: 'USDT', 'usdt_matic': 'USDT',
  usdcoin: 'USDC', bitcoincash: 'BCH', algorand: 'ALGO', stellar: 'XLM', vechain: 'VET',
  filecoin: 'FIL', chainlink: 'LINK', uniswap: 'UNI', aave: 'AAVE', maker: 'MKR', shiba: 'SHIB',
  hedera: 'HBAR', ethereumclassic: 'ETC', bitcoin_cash: 'BCH', bitcoin_sv: 'BSV',
  internetcomputer: 'ICP', aptos: 'APT', injective: 'INJ', kava: 'KAVA', tezos: 'XTZ',
  optimism: 'OP', arbitrum: 'ARB', sui: 'SUI', ton: 'TON', near: 'NEAR', polkadot: 'DOT',
  binancecoin_bsc: 'BNB', avalanche: 'AVAX', 'avax_c': 'AVAX'
};

function normalizeTickerSym(v) {
  let s = String(v || '').trim().toUpperCase();
  if (!s) return '';
  const compact = s.replace(/\s+/g, '');
  if (HISTORY_ALIASES[compact]) return HISTORY_ALIASES[compact];
  if (compact === 'MATIC') return 'POL';
  if (!/^[A-Z0-9._-]{1,20}$/.test(s)) return '';
  return s;
}

function fallbackTickerForAsset(assetName) {
  const raw = String(assetName || '').trim().toLowerCase();
  if (ASSET_TICKER_FALLBACK[raw]) return ASSET_TICKER_FALLBACK[raw];
  const up = raw.toUpperCase();
  if (TICKER_SET.has(up)) return HISTORY_ALIASES[up] || (up === 'MATIC' ? 'POL' : up);
  // Try the first alphanumeric token (e.g. "usdt_matic" -> USDT)
  const head = raw.split(/[_\s-]+/)[0].toUpperCase();
  if (head && TICKER_SET.has(head)) return HISTORY_ALIASES[head] || (head === 'MATIC' ? 'POL' : head);
  return up.replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'BTC';
}

/* ---- Fake-history timeline helpers -------------------------------------- */

// Fake-history density: several transactions in every month, with extra
// activity across the most recent 12 months. The count input acts as a
// minimum; the generator always raises it to meet this monthly floor.
const HISTORY_MIN_PER_MONTH = 7;      // older months
const HISTORY_RECENT_PER_MONTH = 10;  // last 12 months
const HISTORY_MAX_EVENTS = 3000;
const HISTORY_RECENT_MONTHS = 12;

// Split [startMs, endMs] into calendar-month buckets (UTC). The first and
// last buckets may be partial months.
function buildHistoryPeriods(startMs, endMs) {
  const out = [];
  let cur = startMs;
  let guard = 0;
  while (cur < endMs && guard < 2400) {
    guard++;
    const d = new Date(cur);
    let next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
    if (!(next > cur)) next = cur + 28 * DAY_MS;
    const segEnd = Math.min(endMs, next);
    out.push({ start: cur, end: segEnd });
    cur = segEnd;
  }
  if (!out.length) out.push({ start: startMs, end: Math.max(startMs + 1000, endMs) });
  return out;
}

// Minimum total events needed for ~7 per older month and ~10 per recent month.
function historyMinTotal(periods) {
  const n = periods.length;
  let total = 0;
  for (let i = 0; i < n; i++) {
    total += i >= n - HISTORY_RECENT_MONTHS ? HISTORY_RECENT_PER_MONTH : HISTORY_MIN_PER_MONTH;
  }
  return total;
}

// Distribute `totalEvents` across the month buckets proportionally: recent
// months weigh 10, older months weigh 7. Sums exactly to totalEvents. If a
// very old wallet hits the event cap, every month still gets at least a few
// transactions (base share plus weighted remainder when proportion would drop
// below 4 in the oldest months).
function allocateHistoryCounts(periods, totalEvents) {
  const n = periods.length;
  const counts = new Array(n).fill(0);
  if (!n || !(totalEvents > 0)) return counts;
  const total = Math.max(0, Math.round(totalEvents));
  const weights = [];
  let wsum = 0;
  for (let i = 0; i < n; i++) {
    const w = i >= n - HISTORY_RECENT_MONTHS ? HISTORY_RECENT_PER_MONTH : HISTORY_MIN_PER_MONTH;
    weights.push(w);
    wsum += w;
  }
  if (total * 3 >= wsum * 2) {
    const fracs = [];
    let assigned = 0;
    for (let i = 0; i < n; i++) {
      const raw = (total * weights[i]) / wsum;
      const fl = Math.floor(raw);
      counts[i] = fl;
      assigned += fl;
      fracs.push({ i, frac: raw - fl, w: weights[i] });
    }
    fracs.sort((a, b) => (b.frac - a.frac) || (b.w - a.w) || (b.i - a.i));
    let k = 0;
    while (assigned < total && fracs.length) {
      counts[fracs[k % fracs.length].i]++;
      assigned++;
      k++;
    }
    return counts;
  }
  const base = Math.floor(total / n);
  let assigned = 0;
  for (let i = 0; i < n; i++) {
    counts[i] = base;
    assigned += base;
  }
  let rem = total - assigned;
  const order = weights
    .map((w, i) => ({ i, frac: (rem * w) / wsum - Math.floor((rem * w) / wsum), w }))
    .sort((a, b) => (b.frac - a.frac) || (b.w - a.w) || (a.i - b.i));
  let k = 0;
  while (rem > 0 && order.length) {
    counts[order[k % order.length].i]++;
    rem--;
    k++;
  }
  return counts;
}

// Generate `n` sorted timestamps inside [pStart, pEnd] (one month bucket).
// Transactions are clustered onto active days (~1.6 per active day) so
// several land in the same week while every month still has multiple days
// with activity.
function generatePeriodTimestamps(pStart, pEnd, n, rnd) {
  const out = [];
  if (!(n > 0)) return out;
  const sp = Math.max(1000, pEnd - pStart);
  if (n === 1) {
    out.push(Math.round(pStart + sp * (0.08 + 0.84 * rnd())));
    return out;
  }
  if (sp <= 3 * DAY_MS) {
    for (let i = 0; i < n; i++) out.push(Math.round(pStart + sp * ((i + 0.1 + 0.8 * rnd()) / n)));
    out.sort((a, b) => a - b);
    return out;
  }
  const dayCount = Math.max(1, Math.min(n, Math.round(n / 1.6)));
  const firstDay = Math.floor(pStart / DAY_MS) * DAY_MS;
  const lastDay = Math.floor(pEnd / DAY_MS) * DAY_MS;
  const daySlots = Math.max(1, Math.round((lastDay - firstDay) / DAY_MS) + 1);
  const days = [];
  for (let i = 0; i < dayCount; i++) {
    // The first active day sits right at the start of the month; for the
    // oldest month that lines the first transaction up with wallet creation.
    const slot = i === 0
      ? (0.01 + 0.08 * rnd()) / dayCount
      : (i + 0.2 + 0.6 * rnd()) / dayCount;
    let idx = Math.floor(Math.max(0, Math.min(1, slot)) * daySlots);
    if (idx >= daySlots) idx = daySlots - 1;
    const day = firstDay + idx * DAY_MS;
    days.push(Math.max(firstDay, Math.min(lastDay, day)));
  }
  days.sort((a, b) => a - b);
  const per = new Array(days.length).fill(1);
  for (let i = days.length; i < n; i++) per[Math.floor(rnd() * days.length)]++;
  for (let d = 0; d < days.length; d++) {
    for (let k = 0; k < per[d]; k++) {
      let t = days[d] + Math.floor((0.06 + 0.88 * rnd()) * DAY_MS);
      if (t < pStart) t = pStart + Math.floor(rnd() * Math.min(DAY_MS, sp));
      if (t > pEnd) t = pEnd - Math.floor(rnd() * Math.min(12 * HOUR_MS, Math.max(1000, sp / 10)));
      if (t < pStart) t = pStart;
      if (t > pEnd) t = pEnd;
      out.push(Math.round(t));
    }
  }
  out.sort((a, b) => a - b);
  return out;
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
    const rawFrom = stripSimulatedLabel(String(input.from || '').trim());
    const from = (!rawFrom || isProviderFromLabel(rawFrom)) ? randomAddress(assetName) : rawFrom.slice(0, 160);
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

  // Add Money (USD -> coin): instantly credit the bought coin and log a
  // confirmed "Bought" transaction. Simulation only, no real purchase.
  buyAsset(payload) {
    const input = payload || {};
    const state = readState();
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select an asset.' };
    const usd = roundAmount(input.usd);
    if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: 'Enter a USD amount greater than zero.' };
    if (usd > 1e12) return { ok: false, error: 'That USD amount is too large.' };
    const units = Number(input.units);
    const amount = roundAmount(units);
    if (!Number.isFinite(units) || !(amount > 0)) return { ok: false, error: 'That USD amount buys too little of this coin.' };
    if (units > 1e15) return { ok: false, error: 'That coin amount is too large.' };
    const nowMs = Date.now();
    const tx = {
      id: 'tx_' + randHex(10),
      assetName,
      direction: 'in',
      kind: 'buy',
      amount,
      appliedDelta: amount,
      date: normalizeDate(input.date || nowMs),
      txId: randomTxId(assetName),
      from: randomAddress(assetName),
      to: randomAddress(assetName),
      note: String(input.note || '').slice(0, 200) || ('Bought for $' + usd.toFixed(2)),
      status: 'confirmed'
    };
    let confirmedAt = new Date(nowMs).toISOString();
    tx.confirmedAt = confirmedAt;
    attachOnrampFields(tx, input);
    state.transactions.push(tx);
    state.holdings[assetName] = roundAmount((state.holdings[assetName] || 0) + amount);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, transaction: tx };
  },

  // Sell Crypto (native Buy & Sell): remove the sold coin from holdings, credit
  // the net USD proceeds to cash_usd, and log a confirmed "sell" transaction.
  // Simulation only, no real sale.
  sellAsset(payload) {
    const input = payload || {};
    const state = readState();
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName || assetName === 'cash_usd') return { ok: false, error: 'Select an asset.' };
    const usd = Math.round((Number(input.usd) || 0) * 100) / 100;
    if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: 'Enter a USD amount greater than zero.' };
    if (usd > 1e12) return { ok: false, error: 'That USD amount is too large.' };
    const units = Number(input.units);
    const amount = roundAmount(units);
    if (!Number.isFinite(units) || !(amount > 0)) return { ok: false, error: 'That coin amount is too small.' };
    if (units > 1e15) return { ok: false, error: 'That coin amount is too large.' };
    const available = state.holdings[assetName] || 0;
    if (amount > available + 1e-9) return { ok: false, error: 'Insufficient balance for this sale.' };
    const debit = roundAmount(Math.min(amount, available));
    if (!(debit > 0)) return { ok: false, error: 'Insufficient balance for this sale.' };
    const nowMs = Date.now();
    const iso = new Date(nowMs).toISOString();
    const tx = {
      id: 'tx_' + randHex(10),
      assetName,
      direction: 'out',
      kind: 'sell',
      amount: debit,
      appliedDelta: -debit,
      date: normalizeDate(input.date || nowMs),
      txId: randomTxId(assetName),
      from: randomAddress(assetName),
      to: 'Exodus Sell',
      note: String(input.note || '').slice(0, 200) || ('Sold for $' + usd.toFixed(2)),
      status: 'confirmed',
      confirmedAt: iso
    };
    attachOnrampFields(tx, input);
    state.holdings[assetName] = Math.max(0, roundAmount(available - debit));
    state.holdings.cash_usd = roundAmount((state.holdings.cash_usd || 0) + usd);
    state.transactions.push(tx);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, transaction: tx };
  },

  // Swap: exchange one simulated holding for another at the renderer's live
  // quote. Logs a single confirmed "swap" transaction carrying both legs so
  // deleting it can reverse the exchange exactly.
  swapAssets(payload) {
    const input = payload || {};
    const state = readState();
    const fromAsset = normalizeAssetName(input.fromAsset);
    const toAsset = normalizeAssetName(input.toAsset);
    if (!fromAsset || !toAsset) return { ok: false, error: 'Select both assets to swap.' };
    if (fromAsset === toAsset) return { ok: false, error: 'Choose two different assets to swap.' };
    const fromAmount = roundAmount(input.fromAmount);
    if (!Number.isFinite(fromAmount) || fromAmount <= 0) return { ok: false, error: 'Enter an amount greater than zero.' };
    if (fromAmount > 1e15) return { ok: false, error: 'That swap amount is too large.' };
    const available = state.holdings[fromAsset] || 0;
    if (fromAmount > available + 1e-9) return { ok: false, error: 'Insufficient balance for this swap.' };
    const toAmount = roundAmount(input.toAmount);
    if (!Number.isFinite(toAmount) || toAmount <= 0) return { ok: false, error: 'That swap amount is too small.' };
    if (toAmount > 1e15) return { ok: false, error: 'That swap output is too large.' };
    const nowMs = Date.now();
    const swapUsdRaw = Number(input.swapUsd);
    const swapUsd = Number.isFinite(swapUsdRaw) && swapUsdRaw >= 0 ? Math.round(swapUsdRaw * 100) / 100 : 0;
    const fromLabel = String(input.fromLabel || fromAsset).slice(0, 40);
    const toLabel = String(input.toLabel || toAsset).slice(0, 40);
    const tx = {
      id: 'tx_' + randHex(10),
      assetName: toAsset,
      direction: 'in',
      kind: 'swap',
      amount: toAmount,
      appliedDelta: toAmount,
      swapFromAsset: fromAsset,
      swapFromAmount: fromAmount,
      swapUsd,
      date: normalizeDate(input.date || nowMs),
      txId: randomTxId(toAsset),
      from: ('Swap \u2014 ' + fromLabel).slice(0, 160),
      to: randomAddress(toAsset),
      note: String(input.note || ('Swapped ' + fromLabel + ' \u2192 ' + toLabel)).slice(0, 200),
      status: 'confirmed',
      confirmedAt: new Date(nowMs).toISOString()
    };
    state.holdings[fromAsset] = Math.max(0, roundAmount(available - fromAmount));
    state.holdings[toAsset] = roundAmount((state.holdings[toAsset] || 0) + toAmount);
    state.transactions.push(tx);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, transaction: tx };
  },

  // Staking (simulated): move coins from the spendable holding into a staking
  // position. Rewards accrue continuously at the given APY until claimed or
  // unstaked. No network, no validator, purely local JSON.
  stake(payload) {
    const input = payload || {};
    const state = readState();
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select an asset to stake.' };
    const amount = roundAmount(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: 'Enter an amount greater than zero.' };
    if (amount > 1e15) return { ok: false, error: 'That staking amount is too large.' };
    const apyRaw = Number(input.apy);
    if (!Number.isFinite(apyRaw) || apyRaw <= 0 || apyRaw > 1000) return { ok: false, error: 'Staking is not available for this asset.' };
    const apy = roundAmount(apyRaw);
    const available = state.holdings[assetName] || 0;
    if (amount > available + 1e-9) return { ok: false, error: 'Insufficient balance to stake that amount.' };
    const nowMs = Date.now();
    accrueStaking(state, nowMs);
    state.holdings[assetName] = Math.max(0, roundAmount(available - amount));
    const existing = state.staking[assetName];
    const iso = new Date(nowMs).toISOString();
    if (existing && existing.staked > 0) {
      existing.staked = roundAmount(existing.staked + amount);
      existing.apy = apy;
      if (!existing.since) existing.since = iso;
      if (!existing.lastAccrual) existing.lastAccrual = iso;
      if (state.holdings[assetName] === 0) delete state.holdings[assetName];
    } else {
      state.staking[assetName] = { staked: amount, rewards: 0, apy, since: iso, lastAccrual: iso };
      if (state.holdings[assetName] === 0) delete state.holdings[assetName];
    }
    if (!Array.isArray(state.stakingEvents)) state.stakingEvents = [];
    state.stakingEvents.push({
      id: 'se_' + randHex(10),
      assetName,
      kind: 'stake',
      amount: roundAmount(amount),
      apy,
      date: iso,
      txId: randomTxId(assetName),
      address: randomAddress(assetName)
    });
    if (state.stakingEvents.length > 5000) state.stakingEvents = state.stakingEvents.slice(-5000);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, position: state.staking[assetName] };
  },

  unstake(payload) {
    const input = payload || {};
    const state = readState();
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select a staking position.' };
    const pos = state.staking[assetName];
    if (!pos || !(Number(pos.staked) > 0)) return { ok: false, error: 'No staked balance for this asset.' };
    const nowMs = Date.now();
    accrueStaking(state, nowMs);
    const staked = Number(pos.staked);
    const rewards = roundAmount(Number(pos.rewards) || 0);
    let amount = staked;
    const partial = input.amount !== undefined && input.amount !== null && input.amount !== '';
    if (partial) {
      const requested = roundAmount(input.amount);
      if (!Number.isFinite(requested) || requested <= 0) return { ok: false, error: 'Enter an unstake amount greater than zero.' };
      amount = Math.min(staked, requested);
    }
    const remaining = roundAmount(staked - amount);
    let credited = amount;
    let claimed = 0;
    if (remaining <= 0) {
      // Full unstake: auto-claim any accrued rewards to the spendable balance.
      claimed = rewards;
      credited = roundAmount(amount + rewards);
      delete state.staking[assetName];
    } else {
      pos.staked = remaining;
    }
    state.holdings[assetName] = roundAmount((state.holdings[assetName] || 0) + credited);
    const eventApy = roundAmount(Number(pos.apy) || 0);
    const eventIso = new Date(nowMs).toISOString();
    if (!Array.isArray(state.stakingEvents)) state.stakingEvents = [];
    const unstakeEvent = {
      id: 'se_' + randHex(10),
      assetName,
      kind: 'unstake',
      amount: roundAmount(amount),
      apy: eventApy,
      date: eventIso,
      txId: randomTxId(assetName),
      address: randomAddress(assetName)
    };
    if (claimed > 0) unstakeEvent.rewardsClaimed = roundAmount(claimed);
    state.stakingEvents.push(unstakeEvent);
    if (claimed > 0) {
      state.stakingEvents.push({
        id: 'se_' + randHex(10),
        assetName,
        kind: 'reward',
        amount: roundAmount(claimed),
        apy: eventApy,
        date: eventIso,
        txId: randomTxId(assetName),
        address: randomAddress(assetName)
      });
    }
    if (state.stakingEvents.length > 5000) state.stakingEvents = state.stakingEvents.slice(-5000);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, assetName, unstaked: amount, rewardsClaimed: claimed, credited };
  },

  claimRewards(payload) {
    const input = payload || {};
    const state = readState();
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select a staking position.' };
    const pos = state.staking[assetName];
    if (!pos || !(Number(pos.staked) > 0)) return { ok: false, error: 'No staked balance for this asset.' };
    const nowMs = Date.now();
    accrueStaking(state, nowMs);
    const amount = roundAmount(Number(pos.rewards) || 0);
    if (!(amount > 0)) return { ok: false, error: 'No staking rewards to claim yet.' };
    const apy = roundAmount(Number(pos.apy) || 0);
    pos.rewards = 0;
    pos.lastAccrual = new Date(nowMs).toISOString();
    state.holdings[assetName] = roundAmount((state.holdings[assetName] || 0) + amount);
    const tx = {
      id: 'tx_' + randHex(10),
      assetName,
      direction: 'in',
      kind: 'reward',
      apy,
      amount,
      appliedDelta: amount,
      date: new Date(nowMs).toISOString(),
      txId: randomTxId(assetName),
      from: 'Staking rewards',
      to: randomAddress(assetName),
      note: ('Staking rewards \u00b7 ' + apy + '% APY').slice(0, 200),
      status: 'confirmed',
      confirmedAt: new Date(nowMs).toISOString()
    };
    state.transactions.push(tx);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, transaction: tx, amount };
  },

  updateTx(payload) {
    const input = payload || {};
    const state = readState();
    const tx = state.transactions.find(t => t.id === input.id);
    if (!tx) return { ok: false, error: 'Transaction not found.' };
    if (tx.kind === 'swap' || tx.kind === 'reward') {
      return { ok: false, error: 'Swap and staking reward transactions cannot be edited. Delete and recreate instead.' };
    }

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
    if (tx.kind === 'buy' && (newDir === 'out' || newAsset !== oldAsset)) {
      delete tx.kind;
      stripOnrampFields(tx);
    }
    if (tx.kind === 'sell' && (newDir !== 'out' || newAsset !== oldAsset)) {
      // No longer a sale: return any cash credited by the simulated sale and
      // drop the onramp order metadata.
      const fiat = Math.round((Number(tx.fiatAmount) || 0) * 100) / 100;
      if (fiat > 0) holdings.cash_usd = Math.max(0, roundAmount((holdings.cash_usd || 0) - fiat));
      delete tx.kind;
      stripOnrampFields(tx);
    }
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
    if (tx.kind === 'swap') {
      // Reverse the other leg too: return the swapped-from coins to the wallet.
      const fromAsset = normalizeAssetName(tx.swapFromAsset);
      const fromAmount = roundAmount(Number(tx.swapFromAmount));
      if (fromAsset && fromAsset !== tx.assetName && Number.isFinite(fromAmount) && fromAmount > 0) {
        state.holdings[fromAsset] = roundAmount((state.holdings[fromAsset] || 0) + fromAmount);
      }
    }
    if (tx.kind === 'sell') {
      // Deleting a simulated sale restores the sold crypto (above) and removes
      // the net USD that was credited to Cash.
      const fiat = Math.round((Number(tx.fiatAmount) || 0) * 100) / 100;
      if (fiat > 0) {
        state.holdings.cash_usd = Math.max(0, roundAmount((Number(state.holdings.cash_usd) || 0) - fiat));
      }
    }
    writeState(state);
    broadcast('sim:v2:state', { state });
    schedulePendingTimer();
    return { ok: true, state };
  },

  setBalances(payload) {
    const input = payload && payload.balances && typeof payload.balances === 'object' ? payload.balances : {};
    const clearStaking = !!(payload && payload.clearStaking === true);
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
    if (!count && !clearStaking) return { ok: false, error: 'No balances to update.' };
    if (clearStaking) {
      state.staking = {};
      state.stakingEvents = [];
    }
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
    if (raw.staking && typeof raw.staking === 'object' && !Array.isArray(raw.staking) && Object.keys(raw.staking).length > 2000) {
      return { ok: false, error: 'Backup has too many staking positions.' };
    }
    if (raw.stakingEvents !== undefined && raw.stakingEvents !== null && !Array.isArray(raw.stakingEvents)) {
      return { ok: false, error: 'Invalid simulation backup file.' };
    }
    if (Array.isArray(raw.stakingEvents) && raw.stakingEvents.length > 5000) {
      return { ok: false, error: 'Backup has too many staking events.' };
    }
    if (raw.scheduledBuys !== undefined && raw.scheduledBuys !== null && !Array.isArray(raw.scheduledBuys)) {
      return { ok: false, error: 'Invalid simulation backup file.' };
    }
    if (Array.isArray(raw.scheduledBuys) && raw.scheduledBuys.length > MAX_SCHEDULED_BUYS) {
      return { ok: false, error: 'Backup has too many scheduled buys.' };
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
    // Execute any imported scheduled buys that are already due, then arm the timer.
    try { executeDueScheduledBuys(); } catch (err) { /* ignore */ }
    scheduleScheduledBuysTimer();
    return { ok: true, state: normalized };
  },

  openData() {
    shell.openPath(STATE_DIR).catch(() => {});
    return { ok: true };
  },

  reset() {
    // Reset Demo wipes every simulated balance, staking position and transaction.
    const state = defaultState();
    writeState(state);
    broadcast('sim:v2:state', { state });
    schedulePendingTimer();
    scheduleScheduledBuysTimer();
    return { ok: true, state };
  },

  refresh() {
    refreshMarket(true);
    refreshHistory(false);
    return { ok: true, market: lastMarket, history: lastHistory };
  },

  /* ---- Wallet age & fake history ---------------------------------------- */

  setWalletCreatedAt(payload) {
    const input = payload || {};
    const state = readState();
    const ms = new Date(input.createdAt !== undefined ? input.createdAt : input.date).getTime();
    if (!Number.isFinite(ms)) return { ok: false, error: 'Enter a valid wallet creation date.' };
    const nowMs = Date.now();
    if (ms > nowMs + 24 * HOUR_MS) return { ok: false, error: 'Creation date cannot be in the future.' };
    const clamped = Math.min(ms, nowMs);
    state.walletCreatedAt = new Date(clamped).toISOString();
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, walletCreatedAt: state.walletCreatedAt, ageMs: Math.max(0, nowMs - clamped) };
  },

  async ensureHistoryDepth(payload) {
    const input = payload || {};
    const state = readState();
    let createdMs = Number(input.createdMs);
    if (!Number.isFinite(createdMs)) {
      createdMs = new Date(input.createdAt !== undefined ? input.createdAt : (state.walletCreatedAt || state.createdAt)).getTime();
    }
    if (!Number.isFinite(createdMs)) createdMs = Date.now() - 365 * DAY_MS;
    for (const t of state.transactions || []) {
      const tm = new Date(t.date).getTime();
      if (Number.isFinite(tm) && tm < createdMs) createdMs = tm;
    }
    for (const ev of state.stakingEvents || []) {
      const tm = new Date(ev.date).getTime();
      if (Number.isFinite(tm) && tm < createdMs) createdMs = tm;
    }
    const supplied = input.assetTickers && typeof input.assetTickers === 'object' ? input.assetTickers : {};
    const rawTickers = Array.isArray(input.tickers) ? input.tickers.slice() : [];
    // Also include tickers for every held/staked asset, even without a mapping.
    const seenNames = {};
    for (const t of rawTickers) { if (t != null) seenNames[String(t).toUpperCase()] = true; }
    const consider = (name) => {
      const tick = normalizeTickerSym(supplied[name]) || fallbackTickerForAsset(name);
      if (!tick) return;
      if (seenNames[tick]) return;
      rawTickers.push(tick);
      seenNames[tick] = true;
    };
    Object.keys(state.holdings || {}).forEach(name => { if (name !== 'cash_usd' && state.holdings[name] > 0) consider(name); });
    Object.keys(state.staking || {}).forEach(name => { if (state.staking[name] && state.staking[name].staked > 0) consider(name); });
    (state.transactions || []).forEach(t => { if (t && t.assetName) consider(t.assetName); if (t && t.kind === 'swap' && t.swapFromAsset) consider(t.swapFromAsset); });
    return ensureHistoryDepth(createdMs, rawTickers);
  },

  async generateHistory(payload) {
    const input = payload || {};
    const state = readState();
    const nowMs = Date.now();
    const countRaw = Math.round(Number(input.count));
    const count = Math.max(4, Math.min(HISTORY_MAX_EVENTS, Number.isFinite(countRaw) ? countRaw : 200));
    const createdInput = input.createdAt !== undefined && input.createdAt !== null && input.createdAt !== '' ? input.createdAt : state.walletCreatedAt;
    let createdMs = new Date(createdInput).getTime();
    if (!Number.isFinite(createdMs)) createdMs = new Date(state.createdAt).getTime();
    if (!Number.isFinite(createdMs)) createdMs = nowMs - 365 * DAY_MS;
    if (createdMs > nowMs - 2 * DAY_MS) createdMs = nowMs - 2 * DAY_MS;
    const createdIso = new Date(createdMs).toISOString();
    const replace = input.replace !== false;

    const targets = {};
    for (const [rawName, rawVal] of Object.entries(state.holdings || {})) {
      const name = normalizeAssetName(rawName);
      if (!name || name === 'cash_usd') continue;
      const v = roundAmount(rawVal);
      if (v > 0) targets[name] = roundAmount((targets[name] || 0) + v);
    }
    for (const [rawName, pos] of Object.entries(state.staking || {})) {
      const name = normalizeAssetName(rawName);
      if (!name || name === 'cash_usd' || !pos) continue;
      const v = roundAmount((Number(pos.staked) || 0) + (Number(pos.rewards) || 0));
      if (v > 0) targets[name] = roundAmount((targets[name] || 0) + v);
    }
    const assetNames = Object.keys(targets);
    if (!assetNames.length) return { ok: false, error: 'Add a coin balance first \u2014 fake history needs holdings to end at.' };

    const tickerOf = {};
    const priceOf = {};
    for (const name of assetNames) {
      const suppliedTick = input.assetTickers && typeof input.assetTickers === 'object' ? input.assetTickers[name] : '';
      tickerOf[name] = normalizeTickerSym(suppliedTick) || fallbackTickerForAsset(name);
      const suppliedPx = input.assetPrices && typeof input.assetPrices === 'object' ? Number(input.assetPrices[name]) : NaN;
      const mp = lastMarket && lastMarket.prices && tickerOf[name] ? lastMarket.prices[tickerOf[name]] : null;
      let px = Number.isFinite(suppliedPx) && suppliedPx > 0 ? suppliedPx : (mp && Number(mp.price) > 0 ? Number(mp.price) : 1);
      if (!(px > 0)) px = 1;
      priceOf[name] = px;
    }

    const baseNeed = {};
    if (replace) {
      for (const name of assetNames) baseNeed[name] = targets[name];
    } else {
      const net = {};
      for (const t of state.transactions || []) {
        if (!t || !t.assetName) continue;
        if (t.kind === 'swap') {
          const fa = normalizeAssetName(t.swapFromAsset);
          const fAmt = roundAmount(t.swapFromAmount);
          if (fa && fAmt > 0) net[fa] = roundAmount((net[fa] || 0) - fAmt);
          net[t.assetName] = roundAmount((net[t.assetName] || 0) + t.amount);
        } else {
          const delta = t.direction === 'out' ? -t.amount : t.amount;
          net[t.assetName] = roundAmount((net[t.assetName] || 0) + delta);
        }
      }
      for (const ev of state.stakingEvents || []) {
        if (!ev || !ev.assetName) continue;
        const delta = ev.kind === 'stake' ? -ev.amount : ev.amount;
        net[ev.assetName] = roundAmount((net[ev.assetName] || 0) + delta);
      }
      for (const name of assetNames) {
        const have = roundAmount(net[name] || 0);
        const need = roundAmount(targets[name] - have);
        if (need < -Math.max(1e-8, targets[name] * 1e-6)) {
          return { ok: false, error: 'Existing transactions already exceed your ' + (tickerOf[name] || name) + ' balance. Enable "Replace existing history" or use Make Picture Older instead.' };
        }
        baseNeed[name] = Math.max(0, need);
      }
    }

    const active = assetNames.filter(n => baseNeed[n] > 1e-8);
    if (!active.length) return { ok: false, error: 'Existing history already matches your balances. Enable "Replace existing history" to regenerate it.' };

    // Guarantee daily price history back to the creation date for the native
    // portfolio chart before we price historical buys/swaps.
    const allTickers = assetNames.map(n => tickerOf[n]).filter(Boolean);
    await ensureHistoryDepth(createdMs, allTickers);

    const startLimit = createdMs + Math.min(60e3, Math.max(MINUTE_MS, (nowMs - createdMs) * 0.002));
    const endLimit = Math.max(startLimit + MINUTE_MS, nowMs - 30 * MINUTE_MS);
    const span = Math.max(MINUTE_MS, endLimit - startLimit);
    // Calendar-month activity buckets across the whole wallet age. The count
    // input is treated as a minimum: the total is raised to meet the monthly
    // floor (~7 per older month, ~10 per month in the last 12 months).
    const periods = buildHistoryPeriods(startLimit, endLimit);
    const minTotal = historyMinTotal(periods);
    const totalCount = Math.min(HISTORY_MAX_EVENTS, Math.max(count, minTotal, active.length + 2));
    const rnd = mulberry32(stableHash('history:' + createdMs + ':' + totalCount + ':' + active.join(',')));

    // 1) Plan swaps (~10% of count, at most 14). Source coins get extra
    //    acquisitions to cover what they spend; destinations need less.
    const swapPlan = [];
    const swapIn = {};
    const swapOut = {};
    if (active.length >= 2 && totalCount >= 10) {
      const wantSwaps = Math.min(14, Math.max(1, Math.round(totalCount * 0.1)), Math.max(0, totalCount - active.length - 2));
      const plannedIn = {};
      const maxIn = {};
      for (const n of active) { plannedIn[n] = 0; maxIn[n] = baseNeed[n] * 0.35; }
      for (let i = 0; i < wantSwaps; i++) {
        const destCandidates = active.filter(n => (maxIn[n] - plannedIn[n]) > Math.max(1e-8, baseNeed[n] * 0.04));
        if (!destCandidates.length) break;
        const d = destCandidates[Math.floor(rnd() * destCandidates.length)];
        const remainingCap = maxIn[d] - plannedIn[d];
        const toUnits = roundAmount(remainingCap * (0.35 + rnd() * 0.65));
        if (!(toUnits > 0)) continue;
        const srcCandidates = active.filter(n => n !== d);
        const s = srcCandidates[Math.floor(rnd() * srcCandidates.length)];
        const fromAmount = roundAmount(((toUnits * priceOf[d]) * (0.985 - rnd() * 0.02)) / priceOf[s]);
        if (!(fromAmount > 0)) continue;
        plannedIn[d] = roundAmount(plannedIn[d] + toUnits);
        swapIn[d] = roundAmount((swapIn[d] || 0) + toUnits);
        swapOut[s] = roundAmount((swapOut[s] || 0) + fromAmount);
        swapPlan.push({
          fromAsset: s,
          toAsset: d,
          fromAmount,
          toAmount: toUnits,
          swapUsd: Math.round(toUnits * priceOf[d] * 100) / 100
        });
      }
    }

    const acqNeed = {};
    for (const n of assetNames) acqNeed[n] = roundAmount(baseNeed[n] + (swapOut[n] || 0) - (swapIn[n] || 0));
    const activeAcq = assetNames.filter(n => acqNeed[n] > 1e-8);
    if (!activeAcq.length) return { ok: false, error: 'Nothing to generate for these balances.' };

    // 2) Split acquisition events across assets proportional to sqrt(value),
    //    then across time with weights (i+1)^2 so early amounts are tiny and
    //    the final events bring the wallet up to its current holdings.
    const valueOf = {};
    let totalSqrt = 0;
    for (const n of activeAcq) {
      const v = Math.max(acqNeed[n] * priceOf[n], 1e-6);
      valueOf[n] = v;
      totalSqrt += Math.sqrt(v);
    }
    const chunkBudget = Math.max(activeAcq.length, totalCount - swapPlan.length);
    const chunksFor = {};
    const fracs = [];
    let assigned = 0;
    for (const n of activeAcq) {
      const exact = chunkBudget * (Math.sqrt(valueOf[n]) / totalSqrt);
      const fl = Math.floor(exact);
      const c = Math.max(1, fl);
      chunksFor[n] = c;
      assigned += c;
      fracs.push({ n, frac: exact - fl });
    }
    while (assigned > chunkBudget) {
      let pick = null;
      for (const n of activeAcq) {
        if (chunksFor[n] > 1 && (!pick || chunksFor[n] > chunksFor[pick])) pick = n;
      }
      if (!pick) break;
      chunksFor[pick]--;
      assigned--;
    }
    fracs.sort((a, b) => b.frac - a.frac);
    let fi = 0;
    while (assigned < chunkBudget && fracs.length) {
      const n = fracs[fi % fracs.length].n;
      chunksFor[n]++;
      assigned++;
      fi++;
      if (fi > fracs.length * 4 + 4) break;
    }

    // 2b) Build a month-by-month activity schedule across the whole wallet
    // age: every month gets several transactions (extra in the last 12
    // months), clustered onto active days/weeks. Each asset's chunk i (larger
    // later) maps to a progress quantile in that schedule, so value still
    // grows from almost nothing to today's holdings.
    const periodCounts = allocateHistoryCounts(periods, chunkBudget);
    let schedTimes = [];
    for (let p = 0; p < periods.length; p++) {
      const pts = generatePeriodTimestamps(periods[p].start, periods[p].end, periodCounts[p], rnd);
      for (const pt of pts) schedTimes.push(pt);
    }
    schedTimes.sort((a, b) => a - b);
    if (schedTimes.length > chunkBudget) schedTimes = schedTimes.slice(schedTimes.length - chunkBudget);
    while (schedTimes.length < chunkBudget) {
      schedTimes.push(Math.round(startLimit + span * (0.2 + 0.75 * rnd())));
      schedTimes.sort((a, b) => a - b);
    }

    // Each asset's chunks are ordered from first (small) to last (large) and
    // spread across the full timeline. Assign them to schedule slots by their
    // desired progress quantile: the sorted rank becomes the exact slot, so
    // every month keeps its planned transaction count (no month is skipped or
    // thinned out) while each asset still grows smoothly from early to late.
    const plannedChunks = [];
    for (const n of activeAcq) {
      const c = chunksFor[n];
      const wsum = c * (c + 1) * (2 * c + 1) / 6;
      let remaining = acqNeed[n];
      for (let i = 0; i < c; i++) {
        let units;
        if (i === c - 1) {
          units = remaining;
        } else {
          units = roundAmount(acqNeed[n] * ((i + 1) * (i + 1)) / wsum);
          if (units > remaining) units = remaining;
        }
        remaining = roundAmount(remaining - units);
        plannedChunks.push({
          asset: n,
          units,
          desired: ((i + 0.5) / c) * chunkBudget,
          order: i
        });
      }
    }
    plannedChunks.sort((a, b) => (a.desired - b.desired) || (a.asset < b.asset ? -1 : (a.asset > b.asset ? 1 : 0)) || (a.order - b.order));
    const events = [];
    const allChunks = [];
    for (let slot = 0; slot < plannedChunks.length; slot++) {
      const ch = plannedChunks[slot];
      if (!(ch.units > 0)) continue;
      const baseT = schedTimes[Math.min(chunkBudget - 1, slot)];
      let t = Math.round(baseT + (rnd() - 0.5) * 18 * MINUTE_MS);
      if (t < startLimit) t = startLimit;
      if (t > endLimit) t = endLimit;
      allChunks.push({ asset: ch.asset, units: ch.units, t });
    }

    let buys = 0;
    let receives = 0;
    for (const ch of allChunks) {
      const iso = new Date(ch.t).toISOString();
      if (rnd() < 0.55) {
        const px = historyPriceForTicker(tickerOf[ch.asset], ch.t, priceOf[ch.asset]);
        let fiat = Math.round(ch.units * px * 100) / 100;
        if (!(fiat >= 0.01)) fiat = 0.01;
        events.push({
          id: 'tx_' + randHex(10),
          assetName: ch.asset,
          direction: 'in',
          kind: 'buy',
          amount: ch.units,
          appliedDelta: ch.units,
          date: iso,
          txId: randomTxId(ch.asset),
          from: randomAddress(ch.asset),
          to: randomAddress(ch.asset),
          note: 'Bought for $' + fiat.toFixed(2),
          status: 'confirmed',
          confirmedAt: iso,
          source: 'onramp',
          provider: 'moonpay',
          paymentMethodType: 'card',
          orderId: 'sim_' + randHex(12),
          fiatAmount: fiat,
          fiatAsset: 'USD',
          price: px
        });
        buys++;
      } else {
        events.push({
          id: 'tx_' + randHex(10),
          assetName: ch.asset,
          direction: 'in',
          amount: ch.units,
          appliedDelta: ch.units,
          date: iso,
          txId: randomTxId(ch.asset),
          from: randomAddress(ch.asset),
          to: randomAddress(ch.asset),
          note: '',
          status: 'confirmed',
          confirmedAt: iso
        });
        receives++;
      }
    }

    // 3) Schedule swaps mid/late, then repair each swap so the source coin
    //    has already been acquired before it is swapped away.
    if (swapPlan.length) {
      const acqByAsset = {};
      for (const ch of allChunks) {
        if (!acqByAsset[ch.asset]) acqByAsset[ch.asset] = [];
        acqByAsset[ch.asset].push(ch);
      }
      Object.keys(acqByAsset).forEach(k => acqByAsset[k].sort((a, b) => a.t - b.t));
      const ordered = swapPlan
        .map(sp => ({ sp, t: Math.round(startLimit + (0.45 + 0.5 * rnd()) * span) }))
        .sort((a, b) => a.t - b.t);
      const cumOut = {};
      let lastSwapT = 0;
      const maxT = nowMs - 2 * MINUTE_MS;
      for (const item of ordered) {
        const sp = item.sp;
        const s = sp.fromAsset;
        const required = roundAmount((cumOut[s] || 0) + sp.fromAmount);
        const list = acqByAsset[s] || [];
        let cum = 0;
        let readyT = createdMs;
        for (const ch of list) {
          cum = roundAmount(cum + ch.units);
          readyT = ch.t + 15 * MINUTE_MS;
          if (cum >= required - 1e-9) break;
        }
        let t = Math.max(item.t, readyT);
        if (t <= lastSwapT) t = lastSwapT + 45e3;
        if (t > maxT) t = maxT;
        item.t = t;
        cumOut[s] = required;
        lastSwapT = t;
      }
      for (const item of ordered) {
        const sp = item.sp;
        const iso = new Date(item.t).toISOString();
        const fromTick = tickerOf[sp.fromAsset] || sp.fromAsset;
        const toTick = tickerOf[sp.toAsset] || sp.toAsset;
        events.push({
          id: 'tx_' + randHex(10),
          assetName: sp.toAsset,
          direction: 'in',
          kind: 'swap',
          amount: sp.toAmount,
          appliedDelta: sp.toAmount,
          swapFromAsset: sp.fromAsset,
          swapFromAmount: sp.fromAmount,
          swapUsd: sp.swapUsd,
          date: iso,
          txId: randomTxId(sp.toAsset),
          from: ('Swap \u2014 ' + fromTick).slice(0, 160),
          to: randomAddress(sp.toAsset),
          note: ('Swapped ' + fromTick + ' \u2192 ' + toTick).slice(0, 200),
          status: 'confirmed',
          confirmedAt: iso
        });
      }
    }

    events.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
    if (replace) {
      state.transactions = events;
      state.stakingEvents = [];
    } else {
      state.transactions = (state.transactions || []).concat(events);
      if (state.transactions.length > 5000) state.transactions = state.transactions.slice(-5000);
    }
    state.walletCreatedAt = createdIso;
    writeState(state);
    broadcast('sim:v2:state', { state });
    const times = events.map(e => new Date(e.date).getTime()).filter(Number.isFinite);
    let totalValue = 0;
    for (const n of assetNames) totalValue += targets[n] * priceOf[n];
    const spanYears = Math.max(1 / 12, (nowMs - createdMs) / (365.25 * DAY_MS));
    const spanMonths = Math.max(1, (nowMs - createdMs) / (30.44 * DAY_MS));
    return {
      ok: true,
      state,
      generated: events.length,
      buys,
      receives,
      swaps: swapPlan.length,
      avgPerYear: Math.round((events.length / spanYears) * 10) / 10,
      avgPerMonth: Math.round((events.length / spanMonths) * 10) / 10,
      fromDate: new Date(Math.min.apply(null, times)).toISOString(),
      toDate: new Date(Math.max.apply(null, times)).toISOString(),
      totalValue: Math.round(totalValue * 100) / 100
    };
  },

  async stretchHistoryDates(payload) {
    const input = payload || {};
    const state = readState();
    const nowMs = Date.now();
    const createdInput = input.createdAt !== undefined && input.createdAt !== null && input.createdAt !== '' ? input.createdAt : state.walletCreatedAt;
    const createdMs = new Date(createdInput).getTime();
    if (!Number.isFinite(createdMs)) return { ok: false, error: 'Enter a valid wallet creation date first.' };
    if (createdMs > nowMs - DAY_MS) return { ok: false, error: 'Set the wallet creation date at least a day in the past first.' };
    const txs = (state.transactions || []).filter(t => t && t.status !== 'pending');
    const evs = Array.isArray(state.stakingEvents) ? state.stakingEvents : [];
    let earliest = Infinity;
    let latest = -Infinity;
    const scan = (iso) => {
      const ms = new Date(iso).getTime();
      if (!Number.isFinite(ms)) return;
      if (ms < earliest) earliest = ms;
      if (ms > latest) latest = ms;
    };
    for (const t of txs) scan(t.date);
    for (const ev of evs) scan(ev.date);
    if (!Number.isFinite(earliest) || !Number.isFinite(latest)) {
      return { ok: false, error: 'No dated history yet. Generate fake history first.' };
    }
    if (createdMs >= earliest - 60e3) {
      return { ok: false, error: 'Wallet creation date must be earlier than the oldest transaction (' + new Date(earliest).toISOString().slice(0, 10) + '). Pick an earlier date or use a preset.' };
    }
    const spanIn = Math.max(0, latest - earliest);
    const outEnd = nowMs - 60e3;
    const spanOut = outEnd - createdMs;
    if (!(spanOut > 0)) return { ok: false, error: 'Creation date is too close to now.' };
    const mapTime = (iso) => {
      const ms = new Date(iso).getTime();
      if (!Number.isFinite(ms)) return createdMs;
      if (spanIn < 1000) return createdMs;
      const frac = Math.max(0, Math.min(1, (ms - earliest) / spanIn));
      return Math.round(createdMs + frac * spanOut);
    };
    let moved = 0;
    const tickerSet = new Set();
    for (const t of txs) {
      if (!t) continue;
      const iso = new Date(mapTime(t.date)).toISOString();
      t.date = iso;
      if (t.confirmedAt !== undefined || t.kind || t.status === 'confirmed') t.confirmedAt = iso;
      moved++;
      if (t.assetName) tickerSet.add(t.assetName);
      if (t.kind === 'swap' && t.swapFromAsset) tickerSet.add(t.swapFromAsset);
    }
    for (const ev of evs) {
      if (!ev) continue;
      ev.date = new Date(mapTime(ev.date)).toISOString();
      if (ev.assetName) tickerSet.add(ev.assetName);
    }
    const supplied = input.assetTickers && typeof input.assetTickers === 'object' ? input.assetTickers : {};
    const tickList = Array.from(tickerSet).map(n => normalizeTickerSym(supplied[n]) || fallbackTickerForAsset(n));
    await ensureHistoryDepth(createdMs, tickList);
    state.walletCreatedAt = new Date(createdMs).toISOString();
    writeState(state);
    broadcast('sim:v2:state', { state });
    return {
      ok: true,
      state,
      moved,
      stakingMoved: evs.length,
      oldestBefore: new Date(earliest).toISOString(),
      newestBefore: new Date(latest).toISOString(),
      fromDate: new Date(createdMs).toISOString(),
      toDate: new Date(outEnd).toISOString()
    };
  },

  /* ---- Delayed (scheduled) buys ----------------------------------------- */

  scheduleBuy(payload) {
    const input = payload || {};
    const state = readState();
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName || assetName === 'cash_usd') return { ok: false, error: 'Select an asset.' };
    const usd = Math.round((Number(input.usd) || 0) * 100) / 100;
    if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: 'Enter a USD amount greater than zero.' };
    if (usd > 1e12) return { ok: false, error: 'That USD amount is too large.' };
    const units = roundAmount(input.units);
    if (!Number.isFinite(units) || !(units > 0)) return { ok: false, error: 'That USD amount buys too little of this coin.' };
    if (units > 1e15) return { ok: false, error: 'That coin amount is too large.' };
    let delayMs = Number(input.delayMs);
    if (!Number.isFinite(delayMs) || delayMs <= 0) delayMs = (Number(input.delaySeconds) || 0) * 1000;
    if (!(delayMs > 0)) return { ok: false, error: 'Enter a delay greater than zero.' };
    if (delayMs < 1000) delayMs = 1000;
    if (delayMs > MAX_SCHEDULE_DELAY_MS) return { ok: false, error: 'Delay cannot be longer than 30 days.' };
    if (!Array.isArray(state.scheduledBuys)) state.scheduledBuys = [];
    if (state.scheduledBuys.length >= MAX_SCHEDULED_BUYS) return { ok: false, error: 'Too many scheduled buys (limit ' + MAX_SCHEDULED_BUYS + ').' };
    const nowMs = Date.now();
    const price = Number(input.price);
    const sb = {
      id: 'sb_' + randHex(8),
      assetName,
      usd,
      units,
      price: Number.isFinite(price) && price > 0 ? price : 0,
      createdAt: new Date(nowMs).toISOString(),
      dueAt: new Date(nowMs + Math.round(delayMs)).toISOString()
    };
    state.scheduledBuys.push(sb);
    writeState(state);
    broadcast('sim:v2:state', { state });
    scheduleScheduledBuysTimer();
    return { ok: true, state, scheduledBuy: sb };
  },

  cancelScheduledBuy(payload) {
    const state = readState();
    const id = payload && payload.id;
    if (!Array.isArray(state.scheduledBuys)) state.scheduledBuys = [];
    const before = state.scheduledBuys.length;
    state.scheduledBuys = state.scheduledBuys.filter(sb => !sb || sb.id !== id);
    if (state.scheduledBuys.length === before) return { ok: false, error: 'Scheduled buy not found.' };
    writeState(state);
    broadcast('sim:v2:state', { state });
    scheduleScheduledBuysTimer();
    return { ok: true, state };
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
  // Confirm any pending incoming transfers and execute any scheduled buys
  // that matured while the app was closed, then keep timers armed for the rest.
  confirmDueTransactions();
  schedulePendingTimer();
  try { executeDueScheduledBuys(); } catch (err) { /* ignore */ }
  scheduleScheduledBuysTimer();

  // Seed memory from disk caches before the first window asks for data.
  loadMarketCache();
  loadHistoryCache();
  if (lastMarket) {
    marketStatus = { ok: true, stale: true, lastError: null, lastSuccessAt: lastMarket.fetchedAt, lastAttemptAt: 0 };
    // Backfill/refresh the synthetic 155-ticker history immediately so every
    // asset has a chart before the first paint.
    ensureHistoryCoverage(true);
  }
  // Make sure daily price history reaches back to the wallet creation date /
  // oldest transaction so old portfolio charts price correctly on first paint.
  try {
    const bootState = readState();
    let earliest = new Date(bootState.walletCreatedAt || bootState.createdAt).getTime();
    if (!Number.isFinite(earliest)) earliest = Date.now();
    const tickSet = new Set();
    const addName = (n) => {
      if (!n || n === 'cash_usd') return;
      tickSet.add(fallbackTickerForAsset(n));
    };
    for (const t of bootState.transactions || []) {
      const tm = new Date(t.date).getTime();
      if (Number.isFinite(tm) && tm < earliest) earliest = tm;
      addName(t.assetName);
      if (t.kind === 'swap') addName(t.swapFromAsset);
    }
    for (const ev of bootState.stakingEvents || []) {
      const tm = new Date(ev.date).getTime();
      if (Number.isFinite(tm) && tm < earliest) earliest = tm;
      addName(ev.assetName);
    }
    for (const [name, v] of Object.entries(bootState.holdings || {})) { if (v > 0) addName(name); }
    for (const [name, pos] of Object.entries(bootState.staking || {})) { if (pos && pos.staked > 0) addName(name); }
    if (tickSet.size) {
      ensureHistoryDepth(earliest, Array.from(tickSet)).catch(() => { /* best effort */ });
    }
  } catch (err) { /* ignore depth warmup errors */ }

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
  if (scheduledBuyTimer) clearTimeout(scheduledBuyTimer);
  if (historySaveTimer) clearTimeout(historySaveTimer);
});

if (app.isReady()) {
  init();
} else {
  app.once('ready', init);
}
