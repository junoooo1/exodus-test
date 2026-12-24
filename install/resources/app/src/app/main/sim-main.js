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
const { spawn } = require('child_process');
const electron = require('electron');

const { app, ipcMain, session, shell } = electron;

// Load the updater while this file is still being required from the very first
// line of the native main bundle. Exodus hardens Module._resolveFilename later
// during startup and rejects relative require() calls after that, so a lazy
// require('./sim-updater') inside init() would fail.
let updaterFactory = null;
let updaterLoadError = null;
try { updaterFactory = require('./sim-updater').createUpdater; } catch (err) { updaterLoadError = err; }

// Build-time embedded registry token: generated at build time into two
// gitignored files beside this one (sim-embedded-token.dat = AES-256-GCM
// ciphertext, sim-embedded-key.js = XOR-split key shares). Loaded eagerly for
// the same Module._resolveFilename reason as the updater above.
let embeddedTokenKeyShards = null;
try {
  const keyModule = require('./sim-embedded-key');
  if (keyModule && Array.isArray(keyModule.shares)) embeddedTokenKeyShards = keyModule.shares;
} catch (err) { embeddedTokenKeyShards = null; }

// macOS: apps started from Finder/Dock get no --datadir argument. Point
// userData at the isolated ExodusTest folder under ~/Library/Application
// Support (the same folder the updater relaunches with) before the native main
// bundle reads arguments. An explicit --datadir still wins (applied later by
// the native main bundle).
if (process.platform === 'darwin') {
  // LaunchServices may append -psn_0_<pid> when launching from Finder; the
  // native argv whitelist would reject it, so drop it before it parses argv.
  for (let i = process.argv.length - 1; i >= 1; i--) {
    if (/^-psn_[0-9_]+$/.test(String(process.argv[i] || ''))) process.argv.splice(i, 1);
  }
  const hasDataDir = process.argv.slice(1).some(a => {
    const s = String(a || '');
    return s === '--datadir' || s.startsWith('--datadir=');
  });
  if (!hasDataDir) {
    try {
      app.setPath('userData', path.join(app.getPath('appData'), 'ExodusTest', 'userData'));
    } catch (err) {
      console.error('[Exodus Test] failed to set macOS default userData:', err && err.message ? err.message : err);
    }
  }
}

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
let FIAT_FX_FILE;
let HISTORY_CACHE_FILE;
let IDENTITY_FILE;
let NETWORK_CACHE_FILE;
let RELAY_DIR;
let FUSION_PROFILE_FILE;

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
// A peer transfer is published right when the sender's transaction completes,
// but the recipient only starts Receiving... two seconds after it was sent.
const PEER_DELIVERY_DELAY_MS = 2e3;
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

// Native Exodus portfolios are called wallet accounts (`exodus_0`,
// `exodus_1`, ...). `exodus_0` keeps the original top-level state fields so
// existing simulation.json files keep loading unchanged; every other
// portfolio stores its own holdings/staking ledger in state.accounts[id].
const WALLET_ACCOUNT_RE = /^exodus_(0|[1-9][0-9]{0,5})$/;

function normalizeWalletAccountName(value) {
  const s = String(value == null ? '' : value).trim();
  return WALLET_ACCOUNT_RE.test(s) ? s : 'exodus_0';
}

function emptyAccountLedger() {
  return { holdings: {}, staking: {}, unstaking: {}, stakingEvents: [] };
}

function ensureAccountState(state, walletAccount) {
  const acct = normalizeWalletAccountName(walletAccount);
  if (acct === 'exodus_0') return state;
  if (!state.accounts || typeof state.accounts !== 'object' || Array.isArray(state.accounts)) state.accounts = {};
  let acctState = state.accounts[acct];
  if (!acctState || typeof acctState !== 'object' || Array.isArray(acctState)) {
    acctState = emptyAccountLedger();
    state.accounts[acct] = acctState;
  }
  if (!acctState.holdings || typeof acctState.holdings !== 'object' || Array.isArray(acctState.holdings)) acctState.holdings = {};
  if (!acctState.staking || typeof acctState.staking !== 'object' || Array.isArray(acctState.staking)) acctState.staking = {};
  if (!acctState.unstaking || typeof acctState.unstaking !== 'object' || Array.isArray(acctState.unstaking)) acctState.unstaking = {};
  if (!Array.isArray(acctState.stakingEvents)) acctState.stakingEvents = [];
  return acctState;
}

// Read-only ledger lookup. Mutating actions use ledgerFor() so a new
// portfolio gets an entry even before it holds anything.
function ledgerOf(state, walletAccount) {
  const acct = normalizeWalletAccountName(walletAccount);
  if (acct === 'exodus_0') return state;
  const acctState = state && state.accounts && typeof state.accounts === 'object' && !Array.isArray(state.accounts)
    ? state.accounts[acct]
    : null;
  return acctState && typeof acctState === 'object' && !Array.isArray(acctState) ? acctState : null;
}

function ledgerFor(state, walletAccount) {
  const acct = normalizeWalletAccountName(walletAccount);
  if (acct === 'exodus_0') return state;
  return ensureAccountState(state, acct);
}

function allStateLedgers(state) {
  const out = [{ walletAccount: 'exodus_0', ledger: state }];
  const accounts = state && state.accounts && typeof state.accounts === 'object' && !Array.isArray(state.accounts)
    ? state.accounts
    : {};
  for (const acct of Object.keys(accounts).sort()) {
    if (!WALLET_ACCOUNT_RE.test(acct) || acct === 'exodus_0') continue;
    const acctState = ensureAccountState(state, acct);
    out.push({ walletAccount: acct, ledger: acctState });
  }
  return out;
}

function normalizeHoldingsMap(raw) {
  const holdings = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return holdings;
  let count = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (count >= 2000) break;
    const key = normalizeAssetName(name);
    const n = Number(value);
    if (!key || !Number.isFinite(n) || n < 0) continue;
    if (!(key in holdings)) count++;
    holdings[key] = roundAmount(n);
  }
  return holdings;
}

function normalizeStakingMap(raw, nowMs) {
  const staking = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return staking;
  let count = 0;
  for (const [name, pos] of Object.entries(raw)) {
    if (count >= 2000) break;
    const key = normalizeAssetName(name);
    if (!key || !pos || typeof pos !== 'object') continue;
    const stakedRaw = Number(pos.staked);
    const staked = Number.isFinite(stakedRaw) && stakedRaw > 0 ? roundAmount(stakedRaw) : 0;
    const rewardsRaw = Number(pos.rewards);
    const rewards = Number.isFinite(rewardsRaw) && rewardsRaw > 0 ? roundAmount(rewardsRaw) : 0;
    // Keep fully-unstaked entries while claimable rewards are still pending.
    if (!(staked > 0) && !(rewards > 0)) continue;
    const apyRaw = Number(pos.apy);
    const apy = Number.isFinite(apyRaw) && apyRaw >= 0 && apyRaw <= 1000 ? apyRaw : 0;
    let sinceMs = new Date(pos.since).getTime();
    if (!Number.isFinite(sinceMs)) sinceMs = nowMs;
    let lastMs = new Date(pos.lastAccrual).getTime();
    if (!Number.isFinite(lastMs)) lastMs = nowMs;
    if (lastMs > nowMs) lastMs = nowMs;
    staking[key] = {
      staked,
      rewards,
      apy: roundAmount(apy),
      since: new Date(sinceMs).toISOString(),
      lastAccrual: new Date(lastMs).toISOString()
    };
    count++;
  }
  return staking;
}

// Pending unbonding positions (simulated): per-asset list of
// { id, amount, apy, since, availableAt, auto }. `auto` positions are credited
// back to the spendable holding automatically once matured (claimUnstaked:
// "automatic"); manual positions become withdrawable and wait for a claim.
function normalizeUnstakingMap(raw, nowMs) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let assetCount = 0;
  for (const [name, list] of Object.entries(raw)) {
    if (assetCount >= 2000) break;
    const key = normalizeAssetName(name);
    if (!key || !Array.isArray(list)) continue;
    const positions = [];
    for (const p of list) {
      if (positions.length >= 500) break;
      if (!p || typeof p !== 'object') continue;
      const amount = roundAmount(p.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1e15) continue;
      const availableMs = new Date(p.availableAt).getTime();
      if (!Number.isFinite(availableMs)) continue;
      const sinceMs = new Date(p.since).getTime();
      const apyRaw = Number(p.apy);
      positions.push({
        id: typeof p.id === 'string' && p.id ? p.id.slice(0, 80) : 'up_' + randHex(10),
        amount,
        apy: Number.isFinite(apyRaw) && apyRaw >= 0 && apyRaw <= 1000 ? roundAmount(apyRaw) : 0,
        since: new Date(Number.isFinite(sinceMs) ? Math.min(sinceMs, nowMs) : nowMs).toISOString(),
        availableAt: new Date(availableMs).toISOString(),
        auto: p.auto === true
      });
    }
    if (positions.length) {
      out[key] = positions;
      assetCount++;
    }
  }
  return out;
}

function normalizeStakingEventsList(raw, forcedAccount) {
  const stakingEvents = [];
  if (!Array.isArray(raw)) return stakingEvents;
  for (const ev of raw) {
    if (stakingEvents.length >= 5000) break;
    if (!ev || typeof ev !== 'object') continue;
    const assetName = normalizeAssetName(ev.assetName);
    const kind = ev.kind === 'stake' || ev.kind === 'unstake' || ev.kind === 'reward' || ev.kind === 'withdraw' ? ev.kind : '';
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
    const acct = normalizeWalletAccountName(forcedAccount === undefined ? ev.walletAccount : forcedAccount);
    if (acct !== 'exodus_0') out.walletAccount = acct;
    if (typeof ev.address === 'string' && ev.address) out.address = stripSimulatedLabel(ev.address).slice(0, 160);
    const apyRaw = Number(ev.apy);
    if (Number.isFinite(apyRaw) && apyRaw >= 0 && apyRaw <= 1000) out.apy = roundAmount(apyRaw);
    const rewardsRaw = Number(ev.rewardsClaimed);
    if (Number.isFinite(rewardsRaw) && rewardsRaw > 0) out.rewardsClaimed = roundAmount(rewardsRaw);
    stakingEvents.push(out);
  }
  return stakingEvents;
}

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
    unstaking: {},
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
  const nowMs = Date.now();
  // Native portfolios beyond exodus_0 keep their own ledger under
  // state.accounts[exodus_N]; the original top-level fields stay canonical
  // for exodus_0 so existing profiles and backups keep their exact shape.
  const extraAccounts = {};
  const ensureExtraAccount = acct => {
    const id = normalizeWalletAccountName(acct);
    if (id === 'exodus_0') return null;
    if (!extraAccounts[id]) extraAccounts[id] = emptyAccountLedger();
    return extraAccounts[id];
  };
  if (parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
    for (const [acctRaw, data] of Object.entries(parsed.accounts)) {
      const acct = String(acctRaw || '');
      if (acct === 'exodus_0' || !WALLET_ACCOUNT_RE.test(acct)) continue;
      if (Object.keys(extraAccounts).length >= 100) break;
      const src = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      extraAccounts[acct] = {
        holdings: normalizeHoldingsMap(src.holdings),
        staking: normalizeStakingMap(src.staking, nowMs),
        unstaking: normalizeUnstakingMap(src.unstaking, nowMs),
        stakingEvents: normalizeStakingEventsList(src.stakingEvents, acct)
      };
    }
  }
  const holdings = normalizeHoldingsMap(parsed.holdings);
  // Staking positions (simulated): { staked, rewards, apy, since, lastAccrual }.
  // Missing/invalid blocks are simply dropped so older backups keep loading.
  const staking = normalizeStakingMap(parsed.staking, nowMs);
  // Pending unbonding positions (simulated); older backups load with none.
  const unstaking = normalizeUnstakingMap(parsed.unstaking, nowMs);
  // Staking activity log (simulated): one entry per stake/unstake/reward
  // event. Kept separately from state.transactions so the Studio transactions
  // list only shows transfers, buys, swaps and reward claims; these drive the
  // native Exodus History staking rows. Older backups without it load empty.
  const stakingEvents = normalizeStakingEventsList(parsed.stakingEvents, 'exodus_0');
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
    const walletAccount = normalizeWalletAccountName(t.walletAccount);
    if (walletAccount !== 'exodus_0') ensureExtraAccount(walletAccount);
    const tx = {
      id: typeof t.id === 'string' && t.id ? t.id : 'tx_' + randHex(10),
      walletAccount,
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
    } else if (t.kind === 'peer' || t.kind === 'own') {
      tx.kind = t.kind;
    }
    // Peer transfer metadata. Added by the GitHub / local relay peer registry;
    // older backups without these fields remain unchanged.
    if (typeof t.ownTransferId === 'string' && /^ot_[a-f0-9]{12,32}$/.test(t.ownTransferId)) {
      tx.ownTransferId = t.ownTransferId;
    }
    if (typeof t.peerId === 'string' && /^xt_[a-f0-9]{16}$/.test(t.peerId)) tx.peerId = t.peerId;
    if (t.peerChannel === 'relay' || t.peerChannel === 'github') tx.peerChannel = t.peerChannel;
    if (t.peerDelivery === 'delivered' || t.peerDelivery === 'pending' || t.peerDelivery === 'failed') {
      tx.peerDelivery = t.peerDelivery;
    }
    if (typeof t.peerTransferId === 'string' && /^tr_[a-f0-9]{16,32}$/.test(t.peerTransferId)) {
      tx.peerTransferId = t.peerTransferId;
    }
    if (typeof t.peerDeliveredAt === 'string') {
      const pdMs = new Date(t.peerDeliveredAt).getTime();
      if (Number.isFinite(pdMs)) tx.peerDeliveredAt = new Date(pdMs).toISOString();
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
  // Same-wallet portfolio transfers are stored as two transactions (outgoing
  // on the source portfolio, incoming on the destination portfolio) sharing
  // one txId. Native Exodus detects the counterpart transaction in another
  // portfolio account by matching txId with the opposite sent direction, which
  // is what renders the portfolio icon + name tooltip. Older states generated
  // independent random txIds per side; link those legacy pairs here so their
  // history entries get the same native icon.
  for (const tx of transactions) {
    if (tx.kind !== 'own' || !tx.ownTransferId || tx.direction !== 'in') continue;
    const out = transactions.find(o =>
      o !== tx &&
      o.direction === 'out' &&
      o.walletAccount !== tx.walletAccount &&
      o.assetName === tx.assetName &&
      o.amount === tx.amount &&
      o.from === tx.from &&
      o.to === tx.to &&
      o.date === tx.date &&
      (o.ownTransferId === tx.ownTransferId || !o.ownTransferId)
    );
    if (!out) continue;
    if (!out.ownTransferId) out.ownTransferId = tx.ownTransferId;
    const shared = out.txId || tx.txId;
    if (shared) {
      out.txId = shared;
      tx.txId = shared;
    }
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
      const walletAccount = normalizeWalletAccountName(sb.walletAccount);
      if (walletAccount !== 'exodus_0') ensureExtraAccount(walletAccount);
      scheduledBuys.push({
        id: typeof sb.id === 'string' && sb.id ? sb.id.slice(0, 80) : 'sb_' + randHex(8),
        walletAccount,
        assetName,
        usd,
        units,
        price: Number.isFinite(price) && price > 0 ? price : 0,
        createdAt: new Date(createdMs).toISOString(),
        dueAt: new Date(dueMs).toISOString()
      });
    }
  }
  // Same-wallet portfolio-to-portfolio sends wait the same short delivery
  // delay as peer transfers before appearing as Receiving... on the target
  // portfolio. Persisting the short queue keeps a quit during that window
  // from dropping the delivery.
  const ownTransfers = [];
  if (Array.isArray(parsed.ownTransfers)) {
    for (const ot of parsed.ownTransfers) {
      if (ownTransfers.length >= 500) break;
      if (!ot || typeof ot !== 'object') continue;
      const assetName = normalizeAssetName(ot.assetName);
      const amount = roundAmount(ot.amount);
      const deliverMs = new Date(ot.deliverAfter).getTime();
      const dateMs = new Date(ot.date).getTime();
      if (!assetName || !(amount > 0) || !Number.isFinite(deliverMs)) continue;
      const fromWalletAccount = normalizeWalletAccountName(ot.fromWalletAccount);
      const toWalletAccount = normalizeWalletAccountName(ot.toWalletAccount);
      if (toWalletAccount !== 'exodus_0') ensureExtraAccount(toWalletAccount);
      ownTransfers.push({
        id: typeof ot.id === 'string' && /^ot_[a-f0-9]{12,32}$/.test(ot.id) ? ot.id : 'ot_' + randHex(12),
        txId: typeof ot.txId === 'string' ? ot.txId.slice(0, 160) : '',
        fromWalletAccount,
        toWalletAccount,
        fromAddress: typeof ot.fromAddress === 'string' ? stripSimulatedLabel(ot.fromAddress).slice(0, 160) : '',
        toAddress: typeof ot.toAddress === 'string' ? stripSimulatedLabel(ot.toAddress).slice(0, 160) : '',
        assetName,
        amount,
        note: typeof ot.note === 'string' ? stripSimulatedLabel(ot.note).slice(0, 200) : '',
        date: new Date(Number.isFinite(dateMs) ? dateMs : nowMs).toISOString(),
        deliverAfter: new Date(deliverMs).toISOString()
      });
    }
  }
  const createdFallback = typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString();
  let walletCreatedAt = createdFallback;
  if (parsed.walletCreatedAt !== undefined) {
    const wcMs = new Date(parsed.walletCreatedAt).getTime();
    if (Number.isFinite(wcMs)) walletCreatedAt = new Date(wcMs).toISOString();
  }
  const state = {
    version: 2,
    createdAt: createdFallback,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    walletCreatedAt,
    holdings,
    staking,
    unstaking,
    stakingEvents,
    transactions,
    scheduledBuys
  };
  if (Object.keys(extraAccounts).length) state.accounts = extraAccounts;
  if (ownTransfers.length) state.ownTransfers = ownTransfers;
  return state;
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
/* Peer registry (private GitHub + local same-PC relay)                        */
/* ------------------------------------------------------------------------- */

// Profiles publish their public receive addresses to a private registry
// repository so the native Send address field can recognise another Exodus
// Test user. A shared folder on the same PC is used as a zero-setup fallback.
const PEER_GITHUB_REPO_DEFAULT = 'junoooo1/exodus-test-registry';
const PEER_GITHUB_BRANCH_DEFAULT = 'main';
const PEER_ID_RE = /^xt_[a-f0-9]{16}$/;
const TRANSFER_ID_RE = /^tr_[a-f0-9]{16,32}$/;
const PEER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PEER_BRANCH_RE = /^[A-Za-z0-9._\/-]{1,100}$/;
const PEER_MAX_ACCOUNTS = 100;
const PEER_MAX_ADDRESSES = 500;
const PEER_MAX_TOTAL_ADDRESSES = 5000;
const PEER_MAX_PROCESSED = 5000;
const PEER_MAX_NAME = 48;
const GH_MAX_RESPONSE = 8 * 1024 * 1024;
const GH_REFRESH_AUTH_MS = 15e3;
const GH_REFRESH_ANON_MS = 5 * 60e3;
const GH_AUTH_POSITIVE_MS = 10 * 60e3;
const GH_AUTH_NEGATIVE_MS = 2 * 60e3;

let peerIdentity = null;
let networkCache = null;
let relayPeers = {};
let localRelay = { dir: '', peers: {}, lastPollAt: 0, available: false, lastError: '' };
let networkRev = 0;
let networkLastSig = '';
let networkSync = {
  refreshing: false,
  publishing: false,
  lastRefreshAt: 0,
  lastRefreshOk: false,
  lastRefreshError: '',
  lastPublishAt: 0,
  lastPublishOk: false,
  lastPublishError: ''
};
let ghAuthCache = { token: '', source: 'none', expiresAt: 0 };
// Last GitHub /user + /repos permission check for the current token (keyed by
// a hash of the token so the token itself is never kept twice or exposed).
let ghAuthVerify = { sig: '', ok: null, canPush: false, at: 0 };
let ghQueue = Promise.resolve();
let githubRefreshQueued = false;
let githubPublishQueued = false;
let githubPublishForce = false;
let relayTimer = null;
let relayDeliverTimer = null;
let githubTimer = null;
let githubDeliverTimer = null;
let lastGithubFocusTrigger = 0;
let simUpdater = null;

function sanitizePeerName(value, fallback) {
  const s = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PEER_MAX_NAME);
  return s || (fallback || '');
}

function orderedPeerAddresses(addresses) {
  const out = {};
  const input = addresses && typeof addresses === 'object' && !Array.isArray(addresses) ? addresses : {};
  for (const key of Object.keys(input).sort()) out[key] = input[key];
  return out;
}

function orderedPeerAccounts(accounts) {
  const out = {};
  const input = accounts && typeof accounts === 'object' && !Array.isArray(accounts) ? accounts : {};
  const keys = Object.keys(input).filter(k => WALLET_ACCOUNT_RE.test(k));
  keys.sort((a, b) => {
    const ia = Number(a.slice(7)) || 0;
    const ib = Number(b.slice(7)) || 0;
    return ia - ib || a.localeCompare(b);
  });
  for (const key of keys) out[key] = input[key];
  return out;
}

function normalizePeerAddressMap(raw, limit) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : PEER_MAX_ADDRESSES;
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (count >= max) break;
    const key = normalizeAssetName(rawKey);
    if (!key || key === 'cash_usd') continue;
    if (typeof rawValue !== 'string') continue;
    const address = rawValue.trim();
    if (address.length < 6 || address.length > 240 || !/^[\x20-\x7e]+$/.test(address)) continue;
    if (!(key in out)) count++;
    out[key] = address;
  }
  return orderedPeerAddresses(out);
}

function defaultPeerAccountLabel(id, index) {
  return index === 0 ? 'Exodus' : 'Portfolio ' + index;
}

function makePeerAccount(id, raw) {
  const indexFromId = Number(String(id).slice(7)) || 0;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const idxRaw = Number(src.index);
  const index = Number.isFinite(idxRaw) && idxRaw >= 0 && idxRaw <= 1000000 ? Math.floor(idxRaw) : indexFromId;
  const label = sanitizePeerName(src.label, '') || defaultPeerAccountLabel(id, index);
  const addresses = normalizePeerAddressMap(src.addresses, PEER_MAX_ADDRESSES);
  return { id, label: label.slice(0, PEER_MAX_NAME), index, addresses };
}

function countPeerAddresses(accounts) {
  let total = 0;
  for (const acct of Object.values(accounts || {})) {
    total += Object.keys((acct && acct.addresses) || {}).length;
  }
  return total;
}

function defaultPeerName() {
  return 'Exodus Test User ' + String(crypto.randomInt(1000, 10000));
}

function newPeerIdentity() {
  const nowIso = new Date().toISOString();
  return {
    version: 1,
    peerId: 'xt_' + randHex(8),
    name: defaultPeerName(),
    addresses: {},
    accounts: {
      exodus_0: { id: 'exodus_0', label: 'Exodus', index: 0, addresses: {} }
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    processedTransfers: [],
    sync: { publishedHash: '', selfSha: '', publishedAt: '' }
  };
}

function normalizePeerIdentity(parsed) {
  const base = newPeerIdentity();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== 1) return base;
  const peerId = typeof parsed.peerId === 'string' && PEER_ID_RE.test(parsed.peerId) ? parsed.peerId : base.peerId;
  const name = sanitizePeerName(parsed.name, '') || defaultPeerName();
  const accounts = {};
  if (parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
    let total = 0;
    let acctCount = 0;
    for (const [rawId, rawAcct] of Object.entries(parsed.accounts)) {
      const id = String(rawId || '');
      if (!WALLET_ACCOUNT_RE.test(id)) continue;
      if (acctCount >= PEER_MAX_ACCOUNTS) break;
      const acct = makePeerAccount(id, rawAcct);
      const size = Object.keys(acct.addresses).length;
      if (total + size > PEER_MAX_TOTAL_ADDRESSES) {
        const allowed = Math.max(0, PEER_MAX_TOTAL_ADDRESSES - total);
        const trimmed = {};
        for (const key of Object.keys(acct.addresses).slice(0, allowed)) trimmed[key] = acct.addresses[key];
        acct.addresses = trimmed;
      }
      total += Object.keys(acct.addresses).length;
      accounts[id] = acct;
      acctCount++;
    }
  }
  if (!accounts.exodus_0) {
    accounts.exodus_0 = { id: 'exodus_0', label: 'Exodus', index: 0, addresses: {} };
  }
  // Legacy identities stored only a flat asset -> raw address map. It is the
  // exodus_0 portfolio, so merge it into the exodus_0 account and keep the
  // flat `addresses` field as a mirror for older readers.
  const flat = normalizePeerAddressMap(parsed.addresses, PEER_MAX_ADDRESSES);
  const ex0 = accounts.exodus_0;
  let totalWithoutEx0 = countPeerAddresses(accounts) - Object.keys(ex0.addresses).length;
  for (const [asset, address] of Object.entries(flat)) {
    if (asset in ex0.addresses) continue;
    if (totalWithoutEx0 + Object.keys(ex0.addresses).length >= PEER_MAX_TOTAL_ADDRESSES) break;
    ex0.addresses[asset] = address;
  }
  ex0.addresses = orderedPeerAddresses(ex0.addresses);
  const orderedAccounts = orderedPeerAccounts(accounts);
  const addresses = orderedPeerAddresses(orderedAccounts.exodus_0.addresses);
  const createdMs = new Date(parsed.createdAt).getTime();
  const updatedMs = new Date(parsed.updatedAt).getTime();
  const createdAt = Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : base.createdAt;
  const updatedAt = Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : createdAt;
  const processedTransfers = [];
  const seen = new Set();
  if (Array.isArray(parsed.processedTransfers)) {
    for (const id of parsed.processedTransfers) {
      if (processedTransfers.length >= PEER_MAX_PROCESSED) break;
      if (typeof id !== 'string' || !TRANSFER_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      processedTransfers.push(id);
    }
  }
  const syncRaw = parsed.sync && typeof parsed.sync === 'object' && !Array.isArray(parsed.sync) ? parsed.sync : {};
  const publishedHash = typeof syncRaw.publishedHash === 'string' && /^[a-f0-9]{64}$/.test(syncRaw.publishedHash)
    ? syncRaw.publishedHash : '';
  const selfSha = typeof syncRaw.selfSha === 'string' ? syncRaw.selfSha.slice(0, 80) : '';
  const publishedAt = typeof syncRaw.publishedAt === 'string' && Number.isFinite(new Date(syncRaw.publishedAt).getTime())
    ? new Date(syncRaw.publishedAt).toISOString() : '';
  return {
    version: 1,
    peerId,
    name,
    addresses,
    accounts: orderedAccounts,
    createdAt,
    updatedAt,
    processedTransfers,
    sync: { publishedHash, selfSha, publishedAt }
  };
}

function writeJsonAtomic(file, obj) {
  let tmp = '';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    tmp = file + '.' + process.pid + '.' + randHex(4) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    if (tmp) { try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ } }
    throw err;
  }
}

function savePeerIdentity(identity) {
  peerIdentity = identity;
  try {
    writeJsonAtomic(IDENTITY_FILE, identity);
  } catch (err) {
    console.error('[Exodus Test] could not save peer identity:', errMsg(err));
  }
  return identity;
}

function loadPeerIdentity() {
  if (peerIdentity) return peerIdentity;
  let parsed = null;
  try { parsed = readJsonFile(IDENTITY_FILE); } catch (err) { parsed = null; }
  const normalized = normalizePeerIdentity(parsed);
  peerIdentity = normalized;
  try { writeJsonAtomic(IDENTITY_FILE, normalized); } catch (err) {
    console.error('[Exodus Test] could not write peer identity:', errMsg(err));
  }
  return peerIdentity;
}

function getPeerIdentity() {
  return peerIdentity || loadPeerIdentity();
}

// The private registry publishes each profile's raw receive addresses together
// with their one-way SHA-256 digests, grouped by native portfolio
// (`exodus_0`, `exodus_1`, ...). Only public receive addresses are ever
// uploaded; private keys, seeds and fusion profile data stay local.
function normalizePeerAddressForHash(address) {
  const s = String(address == null ? '' : address).trim();
  if (!s) return '';
  return addressCaseInsensitive(s) ? s.toLowerCase() : s;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function hashPeerAddress(address) {
  const norm = normalizePeerAddressForHash(address);
  if (!norm) return '';
  return sha256Hex('exodus-test:address:v1:' + norm);
}

function buildPeerAddressHashes(addresses) {
  const out = {};
  const src = addresses && typeof addresses === 'object' && !Array.isArray(addresses) ? addresses : {};
  for (const key of Object.keys(src).sort()) {
    const asset = normalizeAssetName(key);
    if (!asset || asset === 'cash_usd') continue;
    const hash = hashPeerAddress(src[key]);
    if (hash && /^[a-f0-9]{64}$/.test(hash)) out[asset] = hash;
  }
  return out;
}

// Nested per-account raw receive addresses for an identity / accounts object /
// nested addresses map. Only public addresses are included.
function buildPeerAddressesByAccount(source) {
  let accounts = null;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    if (source.accounts && typeof source.accounts === 'object' && !Array.isArray(source.accounts)) {
      accounts = source.accounts;
    } else if (Object.keys(source).some(k => WALLET_ACCOUNT_RE.test(k))) {
      accounts = source;
    }
  }
  const out = {};
  if (accounts) {
    let total = 0;
    for (const [rawAcct, rawData] of Object.entries(accounts)) {
      const acct = String(rawAcct || '');
      if (!WALLET_ACCOUNT_RE.test(acct) || Object.keys(out).length >= PEER_MAX_ACCOUNTS) continue;
      const rawAddresses = rawData && typeof rawData === 'object' && !Array.isArray(rawData) &&
        rawData.addresses && typeof rawData.addresses === 'object' && !Array.isArray(rawData.addresses)
        ? rawData.addresses
        : rawData;
      const allowed = Math.max(0, Math.min(PEER_MAX_ADDRESSES, PEER_MAX_TOTAL_ADDRESSES - total));
      const addresses = normalizePeerAddressMap(rawAddresses, allowed);
      const size = Object.keys(addresses).length;
      total += size;
      if (size) out[acct] = addresses;
    }
  }
  if (!Object.keys(out).length && source && typeof source === 'object' && !Array.isArray(source) &&
    source.addresses && typeof source.addresses === 'object' && !Array.isArray(source.addresses)) {
    const flat = normalizePeerAddressMap(source.addresses, PEER_MAX_ADDRESSES);
    if (Object.keys(flat).length) out.exodus_0 = flat;
  }
  return orderedPeerAccounts(out);
}

function buildPeerAddressHashesByAccount(addressesByAccount) {
  const out = {};
  const src = addressesByAccount && typeof addressesByAccount === 'object' && !Array.isArray(addressesByAccount)
    ? addressesByAccount
    : {};
  for (const acct of Object.keys(orderedPeerAccounts(src))) {
    const hashes = buildPeerAddressHashes(src[acct]);
    if (Object.keys(hashes).length) out[acct] = hashes;
  }
  return orderedPeerAccounts(out);
}

function identityHasAddresses(identity) {
  return Object.keys(buildPeerAddressesByAccount(identity)).length > 0;
}

function normalizePeerAddressHashes(raw, limit) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : PEER_MAX_ADDRESSES;
  let count = 0;
  for (const [rawKey, rawHash] of Object.entries(raw)) {
    if (count >= max) break;
    const key = normalizeAssetName(rawKey);
    if (!key || key === 'cash_usd') continue;
    if (typeof rawHash !== 'string' || !/^[a-f0-9]{64}$/.test(rawHash)) continue;
    if (!(key in out)) count++;
    out[key] = rawHash;
  }
  return orderedPeerAddresses(out);
}

function computeTransferToProof(rawToAddress, transfer) {
  const norm = normalizePeerAddressForHash(rawToAddress);
  if (!norm || !transfer) return '';
  return sha256Hex([
    'exodus-test:to-proof:v1',
    norm,
    transfer.id,
    transfer.toPeerId,
    transfer.assetName,
    String(roundAmount(Number(transfer.amount))),
    transfer.toAddressHash
  ].join('|'));
}

// The sender's own address is needed so the recipient's history can show the
// real From address (like a normal wallet transaction). It is sealed with
// AES-256-GCM using a key derived from the recipient's raw address + transfer
// fields, so registry/relay files only ever contain ciphertext; only the
// intended recipient (who already knows their own raw address) can open it.
function normalizeTransferSealed(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  return /^v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{8,400}$/.test(s) ? s : '';
}

function transferFromAddressKey(recipientRawAddress, transfer) {
  const norm = normalizePeerAddressForHash(recipientRawAddress);
  if (!norm || !transfer) return null;
  const parts = [
    'exodus-test:from-address:v1',
    norm,
    transfer.id,
    transfer.toPeerId,
    transfer.assetName,
    String(roundAmount(Number(transfer.amount))),
    transfer.toAddressHash
  ];
  // Bind the 2-second recipient delivery time into the key/AAD when present.
  // Transfers created before this field existed keep the original key/AAD.
  if (transfer.deliverAfter) parts.push(transfer.deliverAfter);
  return crypto.createHash('sha256').update(parts.join('|')).digest();
}

function transferFromAddressAad(transfer) {
  const parts = [
    'exodus-test:from-address-aad:v1',
    transfer.id,
    transfer.fromPeerId,
    transfer.toPeerId,
    transfer.assetName,
    String(roundAmount(Number(transfer.amount)))
  ];
  if (transfer.deliverAfter) parts.push(transfer.deliverAfter);
  return parts.join('|');
}

function sealTransferFromAddress(fromAddress, recipientRawAddress, transfer) {
  const raw = String(fromAddress || '').trim();
  if (!raw || raw.length > 240 || !/^[\x20-\x7e]+$/.test(raw)) return '';
  const key = transferFromAddressKey(recipientRawAddress, transfer);
  if (!key) return '';
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(transferFromAddressAad(transfer), 'utf8'));
    const enc = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return 'v1:' + iv.toString('base64url') + ':' + tag.toString('base64url') + ':' + enc.toString('base64url');
  } catch (err) {
    return '';
  }
}

function openTransferFromAddress(sealed, recipientRawAddress, transfer) {
  const norm = normalizeTransferSealed(sealed);
  if (!norm || !transfer) return '';
  try {
    const parts = norm.split(':');
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const enc = Buffer.from(parts[3], 'base64url');
    const key = transferFromAddressKey(recipientRawAddress, transfer);
    if (!key || iv.length !== 12 || tag.length !== 16) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(transferFromAddressAad(transfer), 'utf8'));
    decipher.setAuthTag(tag);
    const raw = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8').trim();
    if (!raw || raw.length > 240 || !/^[\x20-\x7e]+$/.test(raw)) return '';
    return raw;
  } catch (err) {
    return '';
  }
}

function identitySemanticHash(identity) {
  const record = publicPeerRecord(identity);
  const payload = JSON.stringify({
    version: 1,
    peerId: record.peerId,
    name: record.name,
    addresses: record.addresses,
    addressHashes: record.addressHashes
  });
  return sha256Hex(payload);
}

function orderedNestedPeerMap(nested) {
  const out = {};
  const src = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : {};
  for (const acct of Object.keys(orderedPeerAccounts(src))) {
    out[acct] = orderedPeerAddresses(src[acct]);
  }
  return out;
}

function isFlatPeerMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const values = Object.values(raw);
  return values.length > 0 && values.every(v => typeof v === 'string');
}

function normalizePeerAccountsMap(raw, valueNormalizer) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let accounts = 0;
  let total = 0;
  for (const [rawAcct, rawMap] of Object.entries(raw)) {
    const acct = String(rawAcct || '');
    if (!WALLET_ACCOUNT_RE.test(acct) || accounts >= PEER_MAX_ACCOUNTS) continue;
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue;
    const allowed = Math.max(0, Math.min(PEER_MAX_ADDRESSES, PEER_MAX_TOTAL_ADDRESSES - total));
    const norm = valueNormalizer(rawMap, allowed);
    const size = Object.keys(norm).length;
    if (!size) continue;
    out[acct] = norm;
    total += size;
    accounts++;
  }
  return orderedPeerAccounts(out);
}

function publicPeerRecord(identity) {
  const addresses = buildPeerAddressesByAccount(identity);
  return {
    version: 1,
    peerId: identity.peerId,
    name: identity.name,
    addresses,
    addressHashes: buildPeerAddressHashesByAccount(addresses),
    updatedAt: identity.updatedAt
  };
}

function normalizePeerRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== undefined && raw.version !== 1) return null;
  const peerId = typeof raw.peerId === 'string' ? raw.peerId.trim() : '';
  if (!PEER_ID_RE.test(peerId)) return null;
  const name = sanitizePeerName(raw.name, '');
  if (!name) return null;

  const addresses = {};
  if (raw.addresses && typeof raw.addresses === 'object' && !Array.isArray(raw.addresses)) {
    if (isFlatPeerMap(raw.addresses)) {
      const flat = normalizePeerAddressMap(raw.addresses);
      if (Object.keys(flat).length) addresses.exodus_0 = flat;
    } else {
      Object.assign(addresses, normalizePeerAccountsMap(raw.addresses, normalizePeerAddressMap));
    }
  }

  const addressHashes = {};
  if (raw.addressHashes && typeof raw.addressHashes === 'object' && !Array.isArray(raw.addressHashes)) {
    if (isFlatPeerMap(raw.addressHashes)) {
      // Legacy flat records only carried addressHashes; they belong to exodus_0.
      const flat = normalizePeerAddressHashes(raw.addressHashes);
      if (Object.keys(flat).length) addressHashes.exodus_0 = flat;
    } else {
      Object.assign(addressHashes, normalizePeerAccountsMap(raw.addressHashes, normalizePeerAddressHashes));
    }
  }

  // Every published raw address also has a local digest, so records created
  // without (or with partial) hashes still support address matching.
  let hashTotal = 0;
  for (const map of Object.values(addressHashes)) hashTotal += Object.keys(map).length;
  for (const acct of Object.keys(orderedPeerAccounts(addresses))) {
    const computed = buildPeerAddressHashes(addresses[acct]);
    for (const [asset, hash] of Object.entries(computed)) {
      if (addressHashes[acct] && addressHashes[acct][asset]) continue;
      if (hashTotal >= PEER_MAX_TOTAL_ADDRESSES) break;
      if (!addressHashes[acct]) addressHashes[acct] = {};
      addressHashes[acct][asset] = hash;
      hashTotal++;
    }
  }

  if (!Object.keys(addresses).length && !Object.keys(addressHashes).length) return null;
  const updatedMs = new Date(raw.updatedAt).getTime();
  const updatedAt = Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : new Date(0).toISOString();
  return {
    version: 1,
    peerId,
    name,
    addresses: orderedNestedPeerMap(addresses),
    addressHashes: orderedNestedPeerMap(addressHashes),
    updatedAt
  };
}

function markTransferProcessed(transferId) {
  const identity = getPeerIdentity();
  if (identity.processedTransfers.indexOf(transferId) !== -1) return false;
  identity.processedTransfers.push(transferId);
  if (identity.processedTransfers.length > PEER_MAX_PROCESSED) {
    identity.processedTransfers.splice(0, identity.processedTransfers.length - PEER_MAX_PROCESSED);
  }
  savePeerIdentity(identity);
  return true;
}

/* ---- Local same-PC relay ------------------------------------------------- */

function relayPaths() {
  return {
    dir: RELAY_DIR,
    peersDir: path.join(RELAY_DIR, 'peers'),
    inboxDir: path.join(RELAY_DIR, 'inbox')
  };
}

function ensureRelayDirs() {
  try {
    const p = relayPaths();
    fs.mkdirSync(p.peersDir, { recursive: true });
    fs.mkdirSync(p.inboxDir, { recursive: true });
    localRelay.available = true;
    localRelay.lastError = '';
    return true;
  } catch (err) {
    localRelay.available = false;
    localRelay.lastError = errMsg(err);
    return false;
  }
}

function writeLocalRelaySelf() {
  const identity = getPeerIdentity();
  if (!identityHasAddresses(identity)) return false;
  try {
    writeJsonAtomic(path.join(relayPaths().peersDir, identity.peerId + '.json'), publicPeerRecord(identity));
    localRelay.available = true;
    return true;
  } catch (err) {
    localRelay.lastError = errMsg(err);
    return false;
  }
}

function scanRelayPeers() {
  const out = {};
  const p = relayPaths();
  try {
    if (!fs.existsSync(p.peersDir)) {
      if (!ensureRelayDirs()) { relayPeers = {}; return; }
    }
    localRelay.available = true;
    const names = fs.readdirSync(p.peersDir);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const peerId = name.slice(0, -5);
      if (!PEER_ID_RE.test(peerId)) continue;
      const rec = normalizePeerRecord(readJsonFile(path.join(p.peersDir, name)));
      if (!rec || rec.peerId !== peerId) continue;
      out[peerId] = rec;
    }
  } catch (err) {
    localRelay.available = false;
    localRelay.lastError = errMsg(err);
  }
  relayPeers = out;
  localRelay.peers = out;
}

function scheduleRelayDelivery(atMs) {
  if (!Number.isFinite(atMs) || atMs <= 0) return;
  const delay = Math.max(25, atMs - Date.now() + 20);
  if (relayDeliverTimer) clearTimeout(relayDeliverTimer);
  relayDeliverTimer = setTimeout(function () {
    relayDeliverTimer = null;
    try { pollLocalRelay(); } catch (err) {
      console.error('[Exodus Test] local relay deferred delivery failed:', errMsg(err));
    }
  }, delay);
  try {
    if (relayDeliverTimer && typeof relayDeliverTimer.unref === 'function') relayDeliverTimer.unref();
  } catch (err) { /* ignore */ }
}

function processRelayInbox() {
  const identity = getPeerIdentity();
  const dir = path.join(relayPaths().inboxDir, identity.peerId);
  let names = [];
  try { names = fs.readdirSync(dir); } catch (err) { return 0; }
  let applied = 0;
  let nextDeliverAt = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const transferId = name.slice(0, -5);
    if (!TRANSFER_ID_RE.test(transferId)) continue;
    const file = path.join(dir, name);
    const raw = readJsonFile(file);
    let terminal = true;
    let deferredAt = 0;
    try {
      const result = applyIncomingPeerTransfer(raw, 'relay');
      if (result && result.status === 'applied') applied++;
      terminal = !result || result.terminal !== false;
      if (result && result.status === 'deferred' && Number.isFinite(result.deliverAfterMs)) {
        deferredAt = result.deliverAfterMs;
      }
    } catch (err) {
      console.error('[Exodus Test] local relay transfer failed:', errMsg(err));
      terminal = false;
    }
    if (terminal) {
      try { fs.unlinkSync(file); } catch (err) { /* already gone */ }
    } else if (deferredAt && (!nextDeliverAt || deferredAt < nextDeliverAt)) {
      nextDeliverAt = deferredAt;
    }
  }
  if (nextDeliverAt) scheduleRelayDelivery(nextDeliverAt);
  return applied;
}

function pollLocalRelay() {
  scanRelayPeers();
  localRelay.lastPollAt = Date.now();
  try { processRelayInbox(); } catch (err) {
    console.error('[Exodus Test] local relay inbox check failed:', errMsg(err));
  }
  broadcastNetwork();
}

/* ---- GitHub registry API ------------------------------------------------- */

function normalizeGithubRepo(value) {
  const s = String(value || '').trim();
  return PEER_REPO_RE.test(s) ? s : PEER_GITHUB_REPO_DEFAULT;
}

function getGithubConfig() {
  const enabled = String(process.env.EXODUS_TEST_GITHUB_SYNC || '') !== '0';
  const repo = normalizeGithubRepo(process.env.EXODUS_TEST_GITHUB_REPO || PEER_GITHUB_REPO_DEFAULT);
  let branch = String(process.env.EXODUS_TEST_GITHUB_BRANCH || PEER_GITHUB_BRANCH_DEFAULT).trim();
  if (!PEER_BRANCH_RE.test(branch) || branch.indexOf('..') !== -1) branch = PEER_GITHUB_BRANCH_DEFAULT;
  return { enabled, repo, branch };
}

function cleanGithubToken(value) {
  let s = String(value == null ? '' : value).trim();
  s = s.replace(/^Bearer\s+/i, '').replace(/^token\s+/i, '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  return s;
}

function githubTokenFilePath() {
  return path.join(STATE_DIR, 'github-token.txt');
}

function githubTokenFilePresent() {
  try { return fs.existsSync(githubTokenFilePath()); } catch (err) { return false; }
}

// Build-time embedded token: tools/patch-copy.js writes the encrypted envelope
// and key-share module into the shipped app copy only (both gitignored, never
// committed to the public repo). It lets every distributed build publish to
// the private registry without the user pasting a token, while an explicit env
// token or saved token still wins. The token is only ever decrypted in memory
// in the main process and is never sent to the renderer.
const EMBEDDED_TOKEN_INFO = 'exodus-test embedded registry token v1';
let embeddedTokenCache = { file: '', mtimeMs: -1, size: -1, token: '' };

function embeddedGithubTokenFilePath() {
  return path.join(__dirname, 'sim-embedded-token.dat');
}

function embeddedTokenDataKey() {
  try {
    if (!embeddedTokenKeyShards || embeddedTokenKeyShards.length < 2) return null;
    const parts = embeddedTokenKeyShards.map(s => Buffer.from(String(s || ''), 'base64'));
    const len = parts[0].length;
    if (len !== 32) return null;
    for (const part of parts) if (part.length !== len) return null;
    const key = Buffer.alloc(len);
    for (const part of parts) {
      for (let i = 0; i < len; i++) key[i] ^= part[i];
      part.fill(0);
    }
    return key;
  } catch (err) {
    return null;
  }
}

function readEmbeddedGithubToken() {
  let dataKey = null;
  let encKey = null;
  try {
    const file = embeddedGithubTokenFilePath();
    let st = null;
    try { st = fs.statSync(file); } catch (err) { st = null; }
    if (!st) {
      embeddedTokenCache = { file, mtimeMs: -1, size: -1, token: '' };
      return '';
    }
    if (embeddedTokenCache.file === file && embeddedTokenCache.mtimeMs === st.mtimeMs && embeddedTokenCache.size === st.size) {
      return embeddedTokenCache.token;
    }
    let token = '';
    const env = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (env && env.v === 1 && env.alg === 'aes-256-gcm' && env.kdf === 'hkdf-sha256') {
      dataKey = embeddedTokenDataKey();
      if (dataKey) {
        const salt = Buffer.from(String(env.salt || ''), 'base64');
        encKey = Buffer.from(crypto.hkdfSync('sha256', dataKey, salt, Buffer.from(EMBEDDED_TOKEN_INFO, 'utf8'), 32));
        const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, Buffer.from(String(env.iv || ''), 'base64'));
        decipher.setAuthTag(Buffer.from(String(env.tag || ''), 'base64'));
        const raw = Buffer.concat([
          decipher.update(Buffer.from(String(env.ct || ''), 'base64')),
          decipher.final()
        ]).toString('utf8');
        const line = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        const cleaned = cleanGithubToken(line);
        if (cleaned && !/\s/.test(cleaned) && cleaned.length >= 20 && cleaned.length <= 255 &&
            /^(github_pat_|ghp_)[A-Za-z0-9_]+$/.test(cleaned)) token = cleaned;
      }
    }
    embeddedTokenCache = { file, mtimeMs: st.mtimeMs, size: st.size, token };
    return token;
  } catch (err) {
    return '';
  } finally {
    if (dataKey) dataKey.fill(0);
    if (encKey) encKey.fill(0);
  }
}

function embeddedGithubTokenPresent() {
  return !!readEmbeddedGithubToken();
}

function envGithubTokenPresent() {
  const envToken = process.env.EXODUS_TEST_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  return !!(envToken && String(envToken).trim());
}

function readConfiguredGithubToken() {
  const envToken = process.env.EXODUS_TEST_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (envToken && String(envToken).trim()) {
    const token = cleanGithubToken(envToken);
    if (token) return { token, source: 'env' };
  }
  try {
    const raw = fs.readFileSync(githubTokenFilePath(), 'utf8');
    const line = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    const token = line ? cleanGithubToken(line) : '';
    if (token) return { token, source: 'token-file' };
  } catch (err) { /* no token file */ }
  const embedded = readEmbeddedGithubToken();
  if (embedded) return { token: embedded, source: 'embedded' };
  return null;
}

function gitCredentialFill() {
  // macOS shows a Command Line Developer Tools install prompt the first time
  // /usr/bin/git is spawned in a packaged app. Never call git there: the
  // token is saved in-app (Tools -> Exodus Test People) instead.
  if (process.platform === 'darwin') return Promise.resolve('');
  return new Promise(resolve => {
    let done = false;
    let child = null;
    let out = '';
    let timer = null;
    const finish = value => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { if (child && !child.killed) child.kill(); } catch (err) { /* ignore */ }
      resolve(value || '');
    };
    try {
      child = spawn('git', ['credential', 'fill'], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      resolve('');
      return;
    }
    timer = setTimeout(() => finish(''), 3500);
    child.on('error', () => finish(''));
    child.stderr.on('data', () => { /* discard */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      out += chunk;
      if (out.length > 8192) out = out.slice(0, 8192);
    });
    child.on('close', () => {
      if (done) return;
      const match = /^password=(.+)$/m.exec(out);
      finish(match ? cleanGithubToken(match[1]) : '');
    });
    try {
      if (child.stdin) {
        child.stdin.on('error', () => { /* git may exit before reading */ });
        child.stdin.write('protocol=https\nhost=github.com\n\n');
        child.stdin.end();
      }
    } catch (err) { /* handled by timeout / close */ }
  });
}

async function resolveGithubAuth() {
  const configured = readConfiguredGithubToken();
  if (configured) {
    ghAuthCache = { token: configured.token, source: configured.source, expiresAt: Date.now() + GH_AUTH_POSITIVE_MS };
    return { token: configured.token, source: configured.source };
  }
  if (Date.now() < ghAuthCache.expiresAt) {
    return { token: ghAuthCache.token, source: ghAuthCache.source };
  }
  if (process.platform === 'darwin') {
    ghAuthCache = { token: '', source: 'none', expiresAt: Date.now() + GH_AUTH_NEGATIVE_MS };
    return { token: '', source: 'none' };
  }
  const token = await gitCredentialFill();
  if (token) {
    ghAuthCache = { token, source: 'git-credential', expiresAt: Date.now() + GH_AUTH_POSITIVE_MS };
    return { token, source: 'git-credential' };
  }
  ghAuthCache = { token: '', source: 'none', expiresAt: Date.now() + GH_AUTH_NEGATIVE_MS };
  return { token: '', source: 'none' };
}

function githubAuthTokenSig(token) {
  return token ? sha256Hex('exodus-test-github-auth:' + token) : '';
}

function githubAuthVerified(auth) {
  if (!auth || !auth.token) return false;
  if (!ghAuthVerify.sig) return null;
  return ghAuthVerify.sig === githubAuthTokenSig(auth.token) ? !!ghAuthVerify.ok : null;
}

function currentAuthStatus() {
  const configured = readConfiguredGithubToken();
  if (configured) {
    return { authenticated: true, authSource: configured.source, authVerified: githubAuthVerified(configured) };
  }
  if (ghAuthCache.token && Date.now() < ghAuthCache.expiresAt) {
    return { authenticated: true, authSource: ghAuthCache.source, authVerified: githubAuthVerified(ghAuthCache) };
  }
  return { authenticated: false, authSource: 'none', authVerified: false };
}

function httpsJson(method, url, headers, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    let bodyText = null;
    if (bodyObj !== undefined && bodyObj !== null) bodyText = JSON.stringify(bodyObj);
    let req;
    try {
      req = https.request(url, {
        method: method || 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'accept-encoding': 'identity',
          'user-agent': 'ExodusTest/1.1-peer-registry',
          ...(bodyText !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bodyText) } : {}),
          ...(headers || {})
        }
      }, res => {
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > GH_MAX_RESPONSE) {
            try { res.destroy(new Error('GitHub API response too large')); } catch (err) { /* ignore */ }
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch (err) { /* not JSON */ }
          done(resolve, { status: res.statusCode, headers: res.headers, json, text });
        });
        res.on('error', err => done(reject, err));
      });
    } catch (err) {
      done(reject, err);
      return;
    }
    req.setTimeout(timeoutMs || 12000, () => {
      try { req.destroy(new Error('GitHub request timed out')); } catch (err) { /* ignore */ }
    });
    req.on('error', err => done(reject, err));
    if (bodyText !== null) req.write(bodyText);
    req.end();
  });
}

function describeGithubHttpError(res) {
  const status = res.status;
  const jsonMsg = res.json && typeof res.json.message === 'string' ? res.json.message : '';
  const msg = jsonMsg || String(res.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (status === 401) return 'GitHub rejected the saved credentials (401).';
  if (status === 403) {
    const remaining = res.headers && res.headers['x-ratelimit-remaining'];
    if (/rate limit/i.test(msg) || remaining === '0') {
      return 'GitHub API rate limit reached. Try again later or add a token.';
    }
    return 'GitHub denied access (403)' + (msg ? ': ' + msg : '. Check the token permissions.');
  }
  if (status === 404) return 'GitHub repository or branch not found (404).';
  if (status === 409 || status === 422) {
    return 'GitHub registry conflict (' + status + ')' + (msg ? ': ' + msg : '.');
  }
  return 'GitHub API error ' + status + (msg ? ': ' + msg : '');
}

function friendlyGithubError(err) {
  if (!err) return 'GitHub request failed';
  if (err.statusCode) return err.message || ('GitHub API error ' + err.statusCode);
  return errMsg(err) || 'GitHub request failed';
}

async function githubApi(method, apiPath, options) {
  const opts = options || {};
  const auth = opts.auth !== undefined ? opts.auth : await resolveGithubAuth();
  const token = auth && auth.token ? auth.token : '';
  const send = async mode => {
    const headers = { ...(opts.headers || {}) };
    if (token) {
      headers.authorization = mode === 'basic'
        ? 'Basic ' + Buffer.from('x-access-token:' + token, 'utf8').toString('base64')
        : 'Bearer ' + token;
    }
    return httpsJson(method, 'https://api.github.com' + apiPath, headers, opts.body, opts.timeoutMs || 12000);
  };
  let mode = token && token.indexOf(':') !== -1 ? 'basic' : 'bearer';
  let res = await send(mode);
  if (res.status === 401 && token && mode === 'bearer') {
    mode = 'basic';
    res = await send(mode);
  }
  if (res.status >= 200 && res.status < 300) return res;
  if (res.status === 401 && auth && auth.source === 'git-credential') ghAuthCache.expiresAt = 0;
  const err = new Error(describeGithubHttpError(res));
  err.statusCode = res.status;
  err.githubMessage = res.json && typeof res.json.message === 'string' ? res.json.message : '';
  throw err;
}

function githubContentsApi(repoPath) {
  const cfg = getGithubConfig();
  const encodedPath = String(repoPath).split('/').filter(Boolean).map(encodeURIComponent).join('/');
  return '/repos/' + cfg.repo + '/contents/' + encodedPath;
}

async function githubListDir(repoPath) {
  const cfg = getGithubConfig();
  const api = githubContentsApi(repoPath) + '?ref=' + encodeURIComponent(cfg.branch);
  try {
    const res = await githubApi('GET', api);
    if (!Array.isArray(res.json)) return [];
    return res.json
      .filter(it => it && it.type === 'file' && typeof it.name === 'string' && typeof it.sha === 'string')
      .map(it => ({ name: it.name, path: it.path, sha: it.sha, size: Number(it.size) || 0 }));
  } catch (err) {
    if (err.statusCode === 404) return [];
    throw err;
  }
}

async function githubGetFile(repoPath) {
  const cfg = getGithubConfig();
  const api = githubContentsApi(repoPath) + '?ref=' + encodeURIComponent(cfg.branch);
  try {
    const res = await githubApi('GET', api);
    const json = res.json;
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    let data = null;
    if (typeof json.content === 'string' && json.content) {
      try {
        data = JSON.parse(Buffer.from(json.content.replace(/\s+/g, ''), 'base64').toString('utf8'));
      } catch (err) { data = null; }
    }
    return { sha: typeof json.sha === 'string' ? json.sha : '', data };
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
}

async function githubPutFile(repoPath, obj, message, sha) {
  const cfg = getGithubConfig();
  const body = {
    message: String(message || 'Update Exodus Test peer registry'),
    content: Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8').toString('base64'),
    branch: cfg.branch
  };
  if (sha) body.sha = sha;
  const res = await githubApi('PUT', githubContentsApi(repoPath), { body });
  return res.json || {};
}

async function githubDeleteFile(repoPath, sha, message) {
  const cfg = getGithubConfig();
  try {
    await githubApi('DELETE', githubContentsApi(repoPath), {
      body: {
        message: String(message || 'Remove processed Exodus Test peer transfer'),
        sha,
        branch: cfg.branch
      }
    });
    return true;
  } catch (err) {
    if (err.statusCode === 404) return true;
    throw err;
  }
}

async function lookupRemoteFileSha(repoPath) {
  const parts = String(repoPath).split('/');
  const base = parts.pop();
  const dir = parts.join('/');
  try {
    const items = await githubListDir(dir);
    const hit = items.find(it => it.name === base);
    if (hit && hit.sha) return hit.sha;
  } catch (err) { /* try file lookup below */ }
  try {
    const file = await githubGetFile(repoPath);
    return file && file.sha ? file.sha : '';
  } catch (err) {
    return '';
  }
}

function loadNetworkCache() {
  const cfg = getGithubConfig();
  const raw = readJsonFile(NETWORK_CACHE_FILE);
  networkCache = {
    version: 1,
    repo: cfg.repo,
    branch: cfg.branch,
    githubPeers: {},
    remoteSelfSha: '',
    inboxSeen: {}
  };
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || raw.repo !== cfg.repo || raw.branch !== cfg.branch) {
    return;
  }
  if (raw.githubPeers && typeof raw.githubPeers === 'object' && !Array.isArray(raw.githubPeers)) {
    for (const [peerId, entry] of Object.entries(raw.githubPeers).slice(0, PEER_MAX_ADDRESSES)) {
      if (!PEER_ID_RE.test(peerId) || !entry || typeof entry !== 'object' || typeof entry.sha !== 'string' || !entry.sha) continue;
      if (entry.invalid === true) {
        networkCache.githubPeers[peerId] = { sha: entry.sha, invalid: true };
      } else {
        const rec = normalizePeerRecord(entry.data);
        if (rec && rec.peerId === peerId) networkCache.githubPeers[peerId] = { sha: entry.sha, data: rec };
      }
    }
  }
  if (typeof raw.remoteSelfSha === 'string') networkCache.remoteSelfSha = raw.remoteSelfSha;
  if (raw.inboxSeen && typeof raw.inboxSeen === 'object' && !Array.isArray(raw.inboxSeen)) {
    for (const [transferId, sha] of Object.entries(raw.inboxSeen).slice(-PEER_MAX_PROCESSED)) {
      if (TRANSFER_ID_RE.test(transferId) && typeof sha === 'string' && sha) networkCache.inboxSeen[transferId] = sha;
    }
  }
}

function saveNetworkCache() {
  if (!networkCache) return;
  try { writeJsonAtomic(NETWORK_CACHE_FILE, networkCache); } catch (err) {
    console.error('[Exodus Test] network cache write failed:', errMsg(err));
  }
}

function enqueueGithubTask(task) {
  const run = ghQueue.then(task, task);
  ghQueue = run.catch(() => { /* keep the queue alive */ });
  return run;
}

function queueGithubRefresh(force) {
  const cfg = getGithubConfig();
  if (!cfg.enabled) return Promise.resolve(false);
  if (githubRefreshQueued) return ghQueue;
  githubRefreshQueued = true;
  return enqueueGithubTask(async () => {
    githubRefreshQueued = false;
    try {
      return await doGithubRefresh();
    } catch (err) {
      networkSync.lastRefreshAt = Date.now();
      networkSync.lastRefreshOk = false;
      networkSync.lastRefreshError = friendlyGithubError(err);
      broadcastNetwork();
      return false;
    }
  });
}

function queueGithubPublish(force) {
  const cfg = getGithubConfig();
  if (!cfg.enabled) return Promise.resolve(false);
  if (force) githubPublishForce = true;
  if (githubPublishQueued) return ghQueue;
  githubPublishQueued = true;
  return enqueueGithubTask(async () => {
    githubPublishQueued = false;
    const useForce = githubPublishForce;
    githubPublishForce = false;
    try {
      return await doGithubPublish(useForce);
    } catch (err) {
      networkSync.publishing = false;
      networkSync.lastPublishAt = Date.now();
      networkSync.lastPublishOk = false;
      networkSync.lastPublishError = friendlyGithubError(err);
      broadcastNetwork();
      return false;
    }
  });
}

async function doGithubRefresh() {
  const cfg = getGithubConfig();
  if (!cfg.enabled) return false;
  networkSync.refreshing = true;
  broadcastNetwork();
  let ok = false;
  let errText = '';
  let nextInboxDeliverAt = 0;
  try {
    const identity = getPeerIdentity();
    const auth = await resolveGithubAuth();
    const authed = !!auth.token;
    const limits = authed ? { peer: 60, inbox: 30, cleanup: 20 } : { peer: 8, inbox: 5, cleanup: 0 };

    // 1) Peer records (including our own remote blob SHA).
    const peerList = await githubListDir('registry/peers');
    const newPeers = {};
    let ownSha = '';
    let peerDownloads = 0;
    for (const item of peerList) {
      if (!item.name.endsWith('.json')) continue;
      const peerId = item.name.slice(0, -5);
      if (!PEER_ID_RE.test(peerId)) continue;
      if (peerId === identity.peerId) { ownSha = item.sha; continue; }
      const cached = networkCache.githubPeers[peerId];
      if (cached && cached.sha === item.sha && (cached.invalid || cached.data)) {
        newPeers[peerId] = cached;
        continue;
      }
      if (peerDownloads >= limits.peer) continue;
      peerDownloads++;
      const file = await githubGetFile('registry/peers/' + item.name);
      const rec = normalizePeerRecord(file && file.data);
      if (rec && rec.peerId === peerId) newPeers[peerId] = { sha: item.sha, data: rec };
      else newPeers[peerId] = { sha: item.sha, invalid: true };
    }
    networkCache.githubPeers = newPeers;
    networkCache.remoteSelfSha = ownSha;
    saveNetworkCache();

    // 2) Our inbox: registry/transfers/<peerId>/.
    const inboxList = await githubListDir('registry/transfers/' + identity.peerId);
    let inboxDownloads = 0;
    const cleanupCandidates = [];
    for (const item of inboxList) {
      if (!item.name.endsWith('.json')) continue;
      const transferId = item.name.slice(0, -5);
      if (!TRANSFER_ID_RE.test(transferId)) continue;
      const pathInRepo = 'registry/transfers/' + identity.peerId + '/' + item.name;
      if (networkCache.inboxSeen[transferId] === item.sha) {
        cleanupCandidates.push({ pathInRepo, sha: item.sha });
        continue;
      }
      if (inboxDownloads >= limits.inbox) continue;
      inboxDownloads++;
      const file = await githubGetFile(pathInRepo);
      let terminal = false;
      let deferredAt = 0;
      try {
        const result = applyIncomingPeerTransfer(file ? file.data : null, 'github');
        terminal = !result || result.terminal !== false;
        if (result && result.status === 'deferred' && Number.isFinite(result.deliverAfterMs)) {
          deferredAt = result.deliverAfterMs;
        }
      } catch (errApply) {
        console.error('[Exodus Test] incoming GitHub transfer failed:', errMsg(errApply));
        terminal = false;
      }
      if (terminal) {
        networkCache.inboxSeen[transferId] = item.sha;
        cleanupCandidates.push({ pathInRepo, sha: item.sha });
      } else if (deferredAt && (!nextInboxDeliverAt || deferredAt < nextInboxDeliverAt)) {
        nextInboxDeliverAt = deferredAt;
      }
    }
    if (nextInboxDeliverAt) scheduleGithubDeliveryRefresh(nextInboxDeliverAt);
    const seenKeys = Object.keys(networkCache.inboxSeen);
    if (seenKeys.length > PEER_MAX_PROCESSED) {
      for (const key of seenKeys.slice(0, seenKeys.length - PEER_MAX_PROCESSED)) delete networkCache.inboxSeen[key];
    }
    saveNetworkCache();

    // 3) Best-effort remote cleanup of processed / terminal invalid transfers.
    if (authed && limits.cleanup > 0) {
      let budget = limits.cleanup;
      for (const item of cleanupCandidates) {
        if (budget <= 0) break;
        budget--;
        try {
          await githubDeleteFile(item.pathInRepo, item.sha, 'Remove processed Exodus Test peer transfer');
        } catch (errDel) { /* retried on a later refresh */ }
      }
    }
    ok = true;
  } catch (err) {
    errText = friendlyGithubError(err);
    console.error('[Exodus Test] GitHub refresh failed:', errText);
  } finally {
    networkSync.refreshing = false;
    networkSync.lastRefreshAt = Date.now();
    networkSync.lastRefreshOk = ok;
    networkSync.lastRefreshError = ok ? '' : errText;
    saveNetworkCache();
    broadcastNetwork();
  }
  return ok;
}

async function doGithubPublish(force) {
  const cfg = getGithubConfig();
  if (!cfg.enabled) return false;
  const identity = getPeerIdentity();
  if (!identityHasAddresses(identity)) {
    networkSync.lastPublishAt = Date.now();
    networkSync.lastPublishOk = false;
    networkSync.lastPublishError = 'No receive addresses extracted yet. Open Tools and refresh addresses.';
    broadcastNetwork();
    return false;
  }
  const hash = identitySemanticHash(identity);
  const remoteMissing = !networkCache.remoteSelfSha;
  if (!force && identity.sync.publishedHash === hash && !remoteMissing) return false;

  networkSync.publishing = true;
  broadcastNetwork();
  let ok = false;
  let errText = '';
  try {
    const auth = await resolveGithubAuth();
    if (!auth.token) {
      errText = 'GitHub write access not configured';
      return false;
    }
    const record = publicPeerRecord(identity);
    const pathInRepo = 'registry/peers/' + identity.peerId + '.json';
    const message = 'Update Exodus Test peer ' + identity.peerId;
    let saved = null;
    try {
      saved = await githubPutFile(pathInRepo, record, message, networkCache.remoteSelfSha || '');
    } catch (errPut) {
      if (errPut.statusCode === 409 || errPut.statusCode === 422) {
        const freshSha = await lookupRemoteFileSha(pathInRepo);
        saved = await githubPutFile(pathInRepo, record, message, freshSha);
      } else {
        throw errPut;
      }
    }
    const newSha = saved && saved.content && saved.content.sha
      ? String(saved.content.sha)
      : (saved && saved.sha ? String(saved.sha) : '');
    if (!newSha) throw new Error('GitHub did not return a file SHA.');
    identity.sync = { publishedHash: hash, selfSha: newSha, publishedAt: new Date().toISOString() };
    savePeerIdentity(identity);
    networkCache.remoteSelfSha = newSha;
    const ownRec = normalizePeerRecord(record);
    if (ownRec) networkCache.githubPeers[identity.peerId] = { sha: newSha, data: ownRec };
    saveNetworkCache();
    ok = true;
  } catch (err) {
    errText = friendlyGithubError(err);
    console.error('[Exodus Test] GitHub publish failed:', errText);
  } finally {
    networkSync.publishing = false;
    networkSync.lastPublishAt = Date.now();
    networkSync.lastPublishOk = ok;
    networkSync.lastPublishError = ok ? '' : (errText || 'GitHub publish failed');
    broadcastNetwork();
  }
  return ok;
}

// Verify the saved/env GitHub token against the API and check that it can
// write to the private registry repository. Never returns the token itself.
async function probeGithubAuth() {
  const cfg = getGithubConfig();
  const auth = await resolveGithubAuth();
  if (!auth.token) {
    return {
      ok: false,
      authenticated: false,
      canPush: false,
      authSource: auth.authSource || 'none',
      login: '',
      repo: cfg.repo,
      error: process.platform === 'darwin'
        ? 'No GitHub token saved on this Mac. Paste a fine-grained token with Contents read/write for ' + cfg.repo + '.'
        : 'No GitHub token saved on this PC. Paste a token or sign in with Git Credential Manager.'
    };
  }
  const tokenSig = githubAuthTokenSig(auth.token);
  let login = '';
  try {
    const user = await githubApi('GET', '/user', { auth });
    login = user.json && typeof user.json.login === 'string' ? user.json.login : '';
  } catch (err) {
    ghAuthVerify = { sig: tokenSig, ok: false, canPush: false, at: Date.now() };
    return {
      ok: false,
      authenticated: false,
      canPush: false,
      authSource: auth.source,
      login: '',
      repo: cfg.repo,
      error: friendlyGithubError(err)
    };
  }
  let canPush = false;
  let repoError = '';
  try {
    const repo = await githubApi('GET', '/repos/' + cfg.repo, { auth });
    const perms = repo.json && repo.json.permissions;
    canPush = !!(perms && (perms.push === true || perms.admin === true));
    if (!canPush) {
      repoError = 'The token can read ' + cfg.repo + ' but not write to it. Give it Contents: Read and write access.';
    }
  } catch (errRepo) {
    repoError = friendlyGithubError(errRepo);
  }
  const ok = !!(login && canPush);
  ghAuthVerify = { sig: tokenSig, ok, canPush, at: Date.now() };
  return {
    ok,
    authenticated: !!login,
    canPush,
    authSource: auth.source,
    login,
    repo: cfg.repo,
    error: ok ? '' : (repoError || ('Token could not write to ' + cfg.repo + '.'))
  };
}

/* ---- Peer transfers ------------------------------------------------------ */

function normalizeTransferHash(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(s) ? s : '';
}

function normalizeTransferNote(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

// Transfer files are public only to wallets that can read the private registry.
// They carry hashed addresses, a sealed sender address that only the recipient
// can open, and a proof-of-address that cannot be produced without the
// recipient's raw address. A reader of the registry cannot recover an address
// in plaintext or craft a valid transfer to someone they do not have an
// address for.
function normalizePeerTransfer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const fromPeerId = typeof raw.fromPeerId === 'string' ? raw.fromPeerId.trim() : '';
  const toPeerId = typeof raw.toPeerId === 'string' ? raw.toPeerId.trim() : '';
  if (!TRANSFER_ID_RE.test(id)) return null;
  if (!PEER_ID_RE.test(fromPeerId) || !PEER_ID_RE.test(toPeerId) || fromPeerId === toPeerId) return null;
  const fromAddressHash = normalizeTransferHash(raw.fromAddressHash);
  const fromAddressSealed = normalizeTransferSealed(raw.fromAddressSealed);
  const toAddressHash = normalizeTransferHash(raw.toAddressHash);
  const toAddressProof = normalizeTransferHash(raw.toAddressProof);
  if (!fromAddressHash || !fromAddressSealed || !toAddressHash || !toAddressProof) return null;
  const assetName = normalizeAssetName(raw.assetName);
  if (!assetName || assetName === 'cash_usd') return null;
  const amountRaw = Number(raw.amount);
  if (!Number.isFinite(amountRaw) || amountRaw <= 0 || amountRaw > 1e15) return null;
  const amount = roundAmount(amountRaw);
  if (!(amount > 0)) return null;
  const dateMsRaw = new Date(raw.date).getTime();
  const dateMs = Number.isFinite(dateMsRaw) ? dateMsRaw : Date.now();
  const date = new Date(dateMs).toISOString();
  let deliverAfter = '';
  if (raw.deliverAfter !== undefined && raw.deliverAfter !== null && raw.deliverAfter !== '') {
    const deliverAfterMs = new Date(raw.deliverAfter).getTime();
    if (!Number.isFinite(deliverAfterMs)) return null;
    const clampedMs = Math.min(Math.max(deliverAfterMs, dateMs), dateMs + 10 * 60e3);
    deliverAfter = new Date(clampedMs).toISOString();
  }
  const note = normalizeTransferNote(raw.note);
  return {
    version: 1,
    id,
    fromPeerId,
    fromAddressHash,
    fromAddressSealed,
    toPeerId,
    toAddressHash,
    toAddressProof,
    assetName,
    amount,
    note,
    date,
    ...(deliverAfter ? { deliverAfter } : {})
  };
}

function addressCaseInsensitive(address) {
  const s = String(address || '');
  return /^0x[0-9a-fA-F]{40}$/.test(s) || /^(bc1|ltc1|addr1|addr_test1|cosmos1)[a-z0-9]{6,}$/i.test(s);
}

function getMergedPeers() {
  const identity = getPeerIdentity();
  const map = {};
  const add = (peerId, record, fromRelay) => {
    if (!peerId || peerId === identity.peerId) return;
    const rec = normalizePeerRecord(record);
    if (!rec || rec.peerId !== peerId) return;
    const existing = map[peerId];
    if (!existing) {
      map[peerId] = {
        peerId: rec.peerId,
        name: rec.name,
        addresses: rec.addresses,
        addressHashes: rec.addressHashes,
        updatedAt: rec.updatedAt,
        channel: fromRelay ? 'relay' : 'github',
        relayReachable: !!fromRelay
      };
      return;
    }
    const existingMs = new Date(existing.updatedAt).getTime() || 0;
    const newMs = new Date(rec.updatedAt).getTime() || 0;
    const preferNew = fromRelay ? newMs >= existingMs : newMs > existingMs;
    if (preferNew) {
      existing.name = rec.name;
      existing.addresses = rec.addresses;
      existing.addressHashes = rec.addressHashes;
      existing.updatedAt = rec.updatedAt;
    }
    if (fromRelay) {
      existing.channel = 'relay';
      existing.relayReachable = true;
    }
  };
  const ghPeers = networkCache && networkCache.githubPeers ? networkCache.githubPeers : {};
  for (const [peerId, entry] of Object.entries(ghPeers)) {
    if (!entry || entry.invalid || !entry.data) continue;
    add(peerId, entry.data, false);
  }
  for (const [peerId, rec] of Object.entries(relayPeers || {})) add(peerId, rec, true);
  return Object.values(map)
    .map(p => ({
      peerId: p.peerId,
      name: p.name,
      addresses: orderedNestedPeerMap(p.addresses),
      addressHashes: orderedNestedPeerMap(p.addressHashes),
      updatedAt: p.updatedAt,
      channel: p.channel,
      relayReachable: p.relayReachable
    }))
    .sort((a, b) => {
      const c = a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
      return c !== 0 ? c : a.peerId.localeCompare(b.peerId);
    });
}

// Looks up a pasted address against all of our native portfolios and against
// every merged peer record (raw receive addresses and hashes). For our own
// address the matched native portfolio is returned so the simulation knows
// which account owns it.
function resolveRecipientAddress(rawAddress, preferredAsset) {
  const typed = String(rawAddress || '').trim();
  if (!typed) return null;
  const typedHash = hashPeerAddress(typed);
  if (!typedHash) return null;

  const identity = getPeerIdentity();
  const preferred = normalizeAssetName(preferredAsset);
  const accounts = identity.accounts && typeof identity.accounts === 'object' ? identity.accounts : {};
  for (const acct of Object.keys(orderedPeerAccounts(accounts))) {
    const data = accounts[acct];
    const addresses = data && data.addresses && typeof data.addresses === 'object' ? data.addresses : {};
    const matched = [];
    for (const [assetName, address] of Object.entries(addresses)) {
      if (hashPeerAddress(address) === typedHash) matched.push(assetName);
    }
    if (!matched.length) continue;
    matched.sort();
    if (preferred && matched.indexOf(preferred) === -1) continue;
    return {
      kind: 'own',
      walletAccount: acct,
      assetName: preferred || matched[0],
      matchedAssets: matched
    };
  }

  for (const peer of getMergedPeers()) {
    const matchedAssets = [];
    const seen = new Set();
    const acctMap = Object.assign({}, peer.addresses || {}, peer.addressHashes || {});
    for (const acct of Object.keys(orderedPeerAccounts(acctMap))) {
      const rawMap = peer.addresses && peer.addresses[acct] ? peer.addresses[acct] : {};
      const hashMap = peer.addressHashes && peer.addressHashes[acct] ? peer.addressHashes[acct] : {};
      const assets = new Set(Object.keys(rawMap).concat(Object.keys(hashMap)));
      for (const assetName of assets) {
        if (seen.has(assetName)) continue;
        const raw = rawMap[assetName];
        const hash = hashMap[assetName];
        const hit = (typeof raw === 'string' && hashPeerAddress(raw) === typedHash) ||
          (typeof hash === 'string' && hash === typedHash);
        if (hit) {
          seen.add(assetName);
          matchedAssets.push(assetName);
        }
      }
    }
    if (!matchedAssets.length) continue;
    matchedAssets.sort();
    if (preferred && matchedAssets.indexOf(preferred) === -1) continue;
    return {
      kind: 'peer',
      peer,
      assetName: preferred || matchedAssets[0],
      matchedAssets
    };
  }
  return null;
}

// Renderer-safe hint (no raw addresses, no hashes).
function resolveAddressHint(rawAddress, preferredAsset) {
  const match = resolveRecipientAddress(rawAddress, preferredAsset);
  if (!match) return null;
  if (match.kind === 'own') {
    return { kind: 'own', assetName: match.assetName, matchedAssets: match.matchedAssets };
  }
  return {
    kind: 'peer',
    assetName: match.assetName,
    matchedAssets: match.matchedAssets,
    peerId: match.peer.peerId,
    channel: match.peer.channel,
    relayReachable: !!match.peer.relayReachable
  };
}

function applyIncomingPeerTransfer(raw, channel) {
  const transfer = normalizePeerTransfer(raw);
  if (!transfer) return { status: 'invalid', terminal: true };
  const identity = getPeerIdentity();
  if (transfer.fromPeerId === identity.peerId || transfer.toPeerId !== identity.peerId) {
    return { status: 'invalid', terminal: true };
  }
  // A transfer is addressed to whichever native portfolio owns the matched
  // receive address. Records are grouped by portfolio, so the same asset can
  // have a different address in exodus_0, exodus_1, and so on.
  let walletAccount = '';
  let ownAddress = '';
  const ownAccounts = identity.accounts && typeof identity.accounts === 'object' ? identity.accounts : {};
  for (const acct of Object.keys(orderedPeerAccounts(ownAccounts))) {
    const addresses = ownAccounts[acct] && ownAccounts[acct].addresses ? ownAccounts[acct].addresses : {};
    const candidate = addresses[transfer.assetName];
    if (!candidate) continue;
    if (hashPeerAddress(candidate) !== transfer.toAddressHash) continue;
    walletAccount = acct;
    ownAddress = candidate;
    break;
  }
  if (!walletAccount || !ownAddress) return { status: 'invalid', terminal: true };
  const expectedProof = computeTransferToProof(ownAddress, transfer);
  if (!expectedProof || expectedProof !== transfer.toAddressProof) {
    return { status: 'invalid', terminal: true };
  }
  const fromAddress = openTransferFromAddress(transfer.fromAddressSealed, ownAddress, transfer);
  if (!fromAddress || hashPeerAddress(fromAddress) !== transfer.fromAddressHash) {
    return { status: 'invalid', terminal: true };
  }
  const deliverAfterMs = transfer.deliverAfter ? new Date(transfer.deliverAfter).getTime() : 0;
  if (Number.isFinite(deliverAfterMs) && deliverAfterMs > Date.now()) {
    // Keep the transfer waiting in the inbox until its 2-second delivery
    // delay has elapsed; the poll/timer will retry and apply it then.
    return { status: 'deferred', terminal: false, deliverAfterMs };
  }
  if (identity.processedTransfers.indexOf(transfer.id) !== -1) {
    return { status: 'duplicate', terminal: true };
  }
  const state = readState();
  if (state.transactions.some(t => t && t.peerTransferId === transfer.id)) {
    markTransferProcessed(transfer.id);
    return { status: 'duplicate', terminal: true };
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const note = transfer.note ? String(transfer.note).slice(0, 200) : '';
  // Peer transfers follow the same standard incoming flow as any other
  // incoming transfer: the balance is credited right away, but the
  // transaction stays Receiving... (pending) for ~60s before confirming.
  const ledger = ledgerFor(state, walletAccount);
  const tx = {
    id: 'tx_' + randHex(10),
    walletAccount,
    assetName: transfer.assetName,
    direction: 'in',
    kind: 'peer',
    amount: transfer.amount,
    appliedDelta: transfer.amount,
    date: transfer.date,
    txId: randomTxId(transfer.assetName),
    // The sender's real address (decrypted locally with our own raw address)
    // is the counterparty in history; our own receive address stays local.
    from: fromAddress,
    to: ownAddress,
    note,
    status: 'pending',
    confirmAt: new Date(nowMs + PENDING_RECEIVE_MS).toISOString(),
    peerId: transfer.fromPeerId,
    peerChannel: channel === 'relay' ? 'relay' : 'github',
    peerDelivery: 'delivered',
    peerTransferId: transfer.id,
    peerDeliveredAt: nowIso
  };
  state.transactions.push(tx);
  if (!ledger.holdings || typeof ledger.holdings !== 'object') ledger.holdings = {};
  ledger.holdings[transfer.assetName] = roundAmount((ledger.holdings[transfer.assetName] || 0) + transfer.amount);
  writeState(state);
  broadcast('sim:v2:state', { state });
  schedulePendingTimer();
  markTransferProcessed(transfer.id);
  broadcast('sim:v2:peer', {
    type: 'incoming',
    ok: true,
    transferId: transfer.id,
    txId: tx.id,
    walletAccount,
    peerId: transfer.fromPeerId,
    fromAddress,
    assetName: transfer.assetName,
    amount: transfer.amount,
    channel: tx.peerChannel
  });
  return { status: 'applied', terminal: true, tx };
}

function updateOutgoingPeerDelivery(txId, transfer, ok, error) {
  let state = null;
  let tx = null;
  try {
    state = readState();
    tx = state.transactions.find(t => t && t.id === txId);
    if (!tx) return;
    tx.peerDelivery = ok ? 'delivered' : 'failed';
    tx.peerChannel = 'github';
    if (ok) tx.peerDeliveredAt = new Date().toISOString();
    else delete tx.peerDeliveredAt;
    writeState(state);
    broadcast('sim:v2:state', { state });
  } catch (err) {
    console.error('[Exodus Test] could not update delivery status:', errMsg(err));
  }
  if (!tx) return;
  broadcast('sim:v2:peer', {
    type: ok ? 'delivery' : 'delivery-failed',
    ok: !!ok,
    txId,
    peerTransferId: transfer.id,
    peerId: transfer.toPeerId,
    peerAddress: tx.to || '',
    channel: 'github',
    error: ok ? '' : String(error || 'GitHub delivery failed'),
    tx,
    ...(state ? { state } : {})
  });
}

function queueGithubDelivery(txId, transfer) {
  return enqueueGithubTask(async () => {
    const cfg = getGithubConfig();
    if (!cfg.enabled) {
      updateOutgoingPeerDelivery(txId, transfer, false, 'GitHub sync is disabled');
      return false;
    }
    let ok = false;
    let error = '';
    try {
      const auth = await resolveGithubAuth();
      if (!auth.token) {
        error = 'GitHub write access not configured';
      } else {
        const pathInRepo = 'registry/transfers/' + transfer.toPeerId + '/' + transfer.id + '.json';
        const message = 'Exodus Test peer transfer ' + transfer.id;
        try {
          await githubPutFile(pathInRepo, transfer, message, '');
          ok = true;
        } catch (errPut) {
          if (errPut.statusCode === 409 || errPut.statusCode === 422) {
            const freshSha = await lookupRemoteFileSha(pathInRepo);
            if (freshSha) {
              await githubPutFile(pathInRepo, transfer, message, freshSha);
              ok = true;
            } else throw errPut;
          } else throw errPut;
        }
      }
    } catch (err) {
      error = friendlyGithubError(err);
    }
    updateOutgoingPeerDelivery(txId, transfer, ok, error);
    return ok;
  });
}

/* ---- Network snapshot + lifecycle --------------------------------------- */

function identityAddressStats(identity) {
  let portfolios = 0;
  let addresses = 0;
  const accounts = orderedPeerAccounts((identity && identity.accounts) || {});
  for (const id of Object.keys(accounts)) {
    const count = Object.keys((accounts[id] && accounts[id].addresses) || {}).length;
    if (count > 0) portfolios++;
    addresses += count;
  }
  return { portfolios, addresses };
}

function buildNetworkSnapshot() {
  const identity = getPeerIdentity();
  const cfg = getGithubConfig();
  const auth = currentAuthStatus();
  const stats = identityAddressStats(identity);
  const ownAccounts = {};
  const ownSrc = identity.accounts && typeof identity.accounts === 'object' ? identity.accounts : {};
  for (const acct of Object.keys(orderedPeerAccounts(ownSrc))) {
    const data = ownSrc[acct] || {};
    const idxRaw = Number(data.index);
    const index = Number.isFinite(idxRaw) && idxRaw >= 0 ? Math.floor(idxRaw) : (Number(acct.slice(7)) || 0);
    ownAccounts[acct] = {
      id: acct,
      label: sanitizePeerName(data.label, '') || defaultPeerAccountLabel(acct, index),
      index,
      addresses: orderedPeerAddresses(data.addresses || {})
    };
  }
  return {
    rev: networkRev,
    identity: {
      peerId: identity.peerId,
      name: identity.name,
      addresses: orderedPeerAddresses(identity.addresses),
      accounts: ownAccounts,
      createdAt: identity.createdAt,
      updatedAt: identity.updatedAt
    },
    peers: getMergedPeers(),
    sync: {
      enabled: cfg.enabled,
      repo: cfg.repo,
      branch: cfg.branch,
      authenticated: auth.authenticated,
      authSource: auth.authSource,
      authVerified: auth.authVerified,
      tokenFilePresent: githubTokenFilePresent(),
      envTokenPresent: envGithubTokenPresent(),
      embeddedTokenPresent: embeddedGithubTokenPresent(),
      addressCount: stats.addresses,
      portfolioCount: stats.portfolios,
      publishedHashMatches: !!(identity.sync && identity.sync.publishedHash &&
        identity.sync.publishedHash === identitySemanticHash(identity)),
      lastPublishedAt: (identity.sync && identity.sync.publishedAt) || '',
      refreshing: networkSync.refreshing,
      publishing: networkSync.publishing,
      lastRefreshAt: networkSync.lastRefreshAt,
      lastRefreshOk: networkSync.lastRefreshOk,
      lastRefreshError: networkSync.lastRefreshError,
      lastPublishAt: networkSync.lastPublishAt,
      lastPublishOk: networkSync.lastPublishOk,
      lastPublishError: networkSync.lastPublishError,
      selfShaPresent: !!(networkCache && networkCache.remoteSelfSha)
    },
    relay: {
      dir: RELAY_DIR,
      peerCount: Object.keys(relayPeers || {}).filter(id => id !== identity.peerId).length,
      available: !!localRelay.available,
      lastPollAt: localRelay.lastPollAt
    }
  };
}

function networkSnapshotSignature(net) {
  const copy = JSON.parse(JSON.stringify(net));
  delete copy.rev;
  if (copy.relay) delete copy.relay.lastPollAt;
  return JSON.stringify(copy);
}

function broadcastNetwork() {
  const net = buildNetworkSnapshot();
  const sig = networkSnapshotSignature(net);
  if (sig === networkLastSig) return false;
  networkLastSig = sig;
  networkRev++;
  net.rev = networkRev;
  broadcast('sim:v2:network', { network: net });
  return true;
}

function maybeAutoGithubRefresh() {
  const cfg = getGithubConfig();
  if (!cfg.enabled) return;
  if (networkSync.refreshing || githubRefreshQueued) return;
  const interval = currentAuthStatus().authenticated ? GH_REFRESH_AUTH_MS : GH_REFRESH_ANON_MS;
  if (Date.now() - networkSync.lastRefreshAt < interval) return;
  queueGithubRefresh(false).catch(() => { /* handled inside */ });
}

function scheduleGithubDeliveryRefresh(atMs) {
  if (!Number.isFinite(atMs) || atMs <= 0) return;
  const delay = Math.max(25, atMs - Date.now() + 25);
  if (githubDeliverTimer) clearTimeout(githubDeliverTimer);
  githubDeliverTimer = setTimeout(function () {
    githubDeliverTimer = null;
    if (!getGithubConfig().enabled) return;
    queueGithubRefresh(false).catch(() => { /* handled inside */ });
  }, delay);
  try {
    if (githubDeliverTimer && typeof githubDeliverTimer.unref === 'function') githubDeliverTimer.unref();
  } catch (err) { /* ignore */ }
}

function triggerGithubFocusRefresh() {
  const now = Date.now();
  if (now - lastGithubFocusTrigger < 4000) return;
  lastGithubFocusTrigger = now;
  try { pollLocalRelay(); } catch (err) { /* ignore */ }
  if (!getGithubConfig().enabled) return;
  queueGithubRefresh(false).catch(() => { /* handled inside */ });
}

function initPeerNetwork() {
  localRelay.dir = RELAY_DIR;
  if (relayDeliverTimer) { clearTimeout(relayDeliverTimer); relayDeliverTimer = null; }
  if (githubDeliverTimer) { clearTimeout(githubDeliverTimer); githubDeliverTimer = null; }
  loadPeerIdentity();
  loadNetworkCache();
  ensureRelayDirs();
  writeLocalRelaySelf();
  scanRelayPeers();
  localRelay.lastPollAt = Date.now();
  try { processRelayInbox(); } catch (err) {
    console.error('[Exodus Test] local relay inbox check failed:', errMsg(err));
  }
  broadcastNetwork();

  if (relayTimer) clearInterval(relayTimer);
  relayTimer = setInterval(() => {
    try { pollLocalRelay(); } catch (err) {
      console.error('[Exodus Test] local relay poll failed:', errMsg(err));
    }
  }, 1000);

  if (githubTimer) clearInterval(githubTimer);
  githubTimer = setInterval(() => { maybeAutoGithubRefresh(); }, 5000);

  if (getGithubConfig().enabled) {
    queueGithubRefresh(true).then(() => {
      const identity = getPeerIdentity();
      if (!identityHasAddresses(identity)) return null;
      const hash = identitySemanticHash(identity);
      if (identity.sync.publishedHash !== hash || !networkCache.remoteSelfSha) return queueGithubPublish(false);
      return null;
    }).catch(err => console.error('[Exodus Test] startup peer sync failed:', errMsg(err)));
  }
  console.log(`[Exodus Test] peer registry relay folder: ${RELAY_DIR}`);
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

/* ------------------------------------------------------------------------- */
/* Fiat exchange rates (USD -> local currencies for native Buy/Sell)          */
/* ------------------------------------------------------------------------- */

const FIAT_FX_URL = 'https://open.er-api.com/v6/latest/USD';
const FIAT_FX_REFRESH_MS = 6 * 60 * 60e3;
const FIAT_FX_CODES = [
  'AED', 'ARS', 'AUD', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY', 'COP', 'CZK', 'DKK',
  'EUR', 'GBP', 'GHS', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'JPY', 'KRW', 'MXN',
  'MYR', 'NGN', 'NOK', 'NZD', 'PHP', 'PKR', 'PLN', 'RSD', 'RUB', 'SAR', 'SEK',
  'SGD', 'THB', 'TRY', 'TWD', 'UAH', 'USD', 'UYU', 'VND', 'ZAR'
];
let lastFiatFx = null;
let fiatFxStatus = { ok: false, stale: true, lastError: '', lastAttemptAt: 0, lastSuccessAt: 0 };
let fiatFxInflight = null;
let fiatFxTimer = null;

function normalizeFiatFxRates(rates) {
  if (!rates || typeof rates !== 'object' || Array.isArray(rates)) return null;
  const out = {};
  let count = 0;
  for (const code of FIAT_FX_CODES) {
    if (code === 'USD') { out.USD = 1; count++; continue; }
    const v = Number(rates[code]);
    if (Number.isFinite(v) && v > 0 && v < 1e9) {
      out[code] = Math.round(v * 1e6) / 1e6;
      count++;
    }
  }
  // Require most currencies so a partial/broken response never replaces good rates.
  if (count < 30) return null;
  out.USD = 1;
  return out;
}

function normalizeFiatFxCache(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rates = normalizeFiatFxRates(raw.rates);
  if (!rates) return null;
  const fetchedAt = Number(raw.fetchedAt) > 0 ? Number(raw.fetchedAt) : Date.now();
  const updatedAt = Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : fetchedAt;
  return { base: 'USD', rates, updatedAt, fetchedAt, source: String(raw.source || 'open.er-api.com') };
}

function loadFiatFxCache() {
  try {
    const cached = normalizeFiatFxCache(readJsonFile(FIAT_FX_FILE));
    if (cached) {
      lastFiatFx = cached;
      fiatFxStatus = {
        ok: true,
        stale: Date.now() - cached.fetchedAt > FIAT_FX_REFRESH_MS,
        lastError: '',
        lastAttemptAt: cached.fetchedAt,
        lastSuccessAt: cached.fetchedAt
      };
    }
  } catch (err) { /* ignore */ }
}

function broadcastFiatFx() {
  broadcast('sim:v2:fx', { fx: lastFiatFx, status: fiatFxStatus });
}

function refreshFiatFx(force) {
  if (fiatFxInflight) return fiatFxInflight;
  const now = Date.now();
  if (!force && lastFiatFx && now - lastFiatFx.fetchedAt < FIAT_FX_REFRESH_MS) {
    return Promise.resolve(lastFiatFx);
  }
  fiatFxStatus = { ...fiatFxStatus, lastAttemptAt: now };
  fiatFxInflight = (async () => {
    try {
      const raw = await httpGetJson(FIAT_FX_URL, 12000);
      const rates = normalizeFiatFxRates(raw && raw.rates);
      if (!rates) throw new Error('Exchange-rate response had no usable rates');
      const nowMs = Date.now();
      const updateMs = Number(raw && raw.time_last_update_unix) * 1000;
      lastFiatFx = {
        base: 'USD',
        rates,
        updatedAt: Number.isFinite(updateMs) && updateMs > 0 ? updateMs : nowMs,
        fetchedAt: nowMs,
        source: 'open.er-api.com'
      };
      fiatFxStatus = { ok: true, stale: false, lastError: '', lastAttemptAt: nowMs, lastSuccessAt: nowMs };
      if (FIAT_FX_FILE) writeJsonFile(FIAT_FX_FILE, lastFiatFx);
      broadcastFiatFx();
    } catch (err) {
      fiatFxStatus = {
        ...fiatFxStatus,
        ok: !!lastFiatFx,
        stale: true,
        lastError: errMsg(err),
        lastAttemptAt: now
      };
      broadcastFiatFx();
      console.error('[Exodus Test] fiat FX refresh failed:', fiatFxStatus.lastError);
    } finally {
      fiatFxInflight = null;
    }
    return lastFiatFx;
  })();
  return fiatFxInflight;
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
  const walletAccount = normalizeWalletAccountName(tx.walletAccount);
  tx.walletAccount = walletAccount;
  if (tx.direction !== 'out') {
    // Incoming transfers are credited to the wallet immediately when added.
    // Top up legacy pending records that were created before immediate credit.
    const applied = txAppliedDelta(tx);
    const remaining = roundAmount(tx.amount - applied);
    if (remaining > 0) {
      const ledger = ledgerFor(state, walletAccount);
      const current = ledger.holdings[assetName] || 0;
      ledger.holdings[assetName] = Math.max(0, roundAmount(current + remaining));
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
      const walletAccount = normalizeWalletAccountName(tx.walletAccount);
      tx.walletAccount = walletAccount;
      const ledger = ledgerFor(state, walletAccount);
      const current = ledger.holdings[tx.assetName] || 0;
      ledger.holdings[tx.assetName] = Math.max(0, roundAmount(current + remaining));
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

/* ---- Same-wallet portfolio transfers (local, ~2s delivery delay) -------- */

let ownTransferTimer = null;

function deliverDueOwnTransfers() {
  let state;
  try { state = readState(); } catch (err) { return false; }
  if (!Array.isArray(state.ownTransfers) || !state.ownTransfers.length) return false;
  const nowMs = Date.now();
  const due = [];
  const rest = [];
  for (const ot of state.ownTransfers) {
    const dueAt = new Date(ot && ot.deliverAfter).getTime();
    if (!Number.isFinite(dueAt) || dueAt <= nowMs) due.push(ot);
    else rest.push(ot);
  }
  if (!due.length) return false;
  state.ownTransfers = rest;
  const delivered = [];
  for (const ot of due) {
    if (!ot || !ot.id) continue;
    // Only an incoming leg marks the delivery as done; the outgoing leg shares
    // the same ownTransferId for native counterpart detection.
    if (state.transactions.some(t => t && t.ownTransferId === ot.id && t.direction === 'in')) continue;
    const walletAccount = normalizeWalletAccountName(ot.toWalletAccount);
    const fromWalletAccount = normalizeWalletAccountName(ot.fromWalletAccount);
    const assetName = normalizeAssetName(ot.assetName);
    const amount = roundAmount(ot.amount);
    if (!assetName || !(amount > 0)) continue;
    const ledger = ledgerFor(state, walletAccount);
    const otDate = normalizeDate(ot.date);
    const fromAddress = typeof ot.fromAddress === 'string' && ot.fromAddress ? ot.fromAddress.slice(0, 160) : '';
    const toAddress = typeof ot.toAddress === 'string' && ot.toAddress ? ot.toAddress.slice(0, 160) : '';
    // Both legs of a same-wallet portfolio transfer must share one txId so
    // native Exodus can find the counterpart transaction in the other
    // portfolio account (see module 363 / getTxOppositeWalletAccount).
    let sharedTxId = typeof ot.txId === 'string' ? ot.txId.slice(0, 160) : '';
    if (!sharedTxId) {
      const outTx = state.transactions.find(t =>
        t &&
        t.direction === 'out' &&
        t.walletAccount === fromWalletAccount &&
        t.assetName === assetName &&
        roundAmount(t.amount) === amount &&
        normalizeDate(t.date) === otDate &&
        (!fromAddress || t.from === fromAddress) &&
        (!toAddress || t.to === toAddress)
      );
      if (outTx) {
        sharedTxId = outTx.txId || randomTxId(assetName);
        outTx.txId = sharedTxId;
        outTx.ownTransferId = ot.id;
      }
    }
    if (!sharedTxId) sharedTxId = randomTxId(assetName);
    const tx = {
      id: 'tx_' + randHex(10),
      walletAccount,
      assetName,
      direction: 'in',
      kind: 'own',
      amount,
      appliedDelta: amount,
      date: otDate,
      txId: sharedTxId,
      from: fromAddress || randomAddress(assetName),
      to: toAddress || randomAddress(assetName),
      note: typeof ot.note === 'string' ? ot.note.slice(0, 200) : '',
      status: 'pending',
      confirmAt: new Date(nowMs + PENDING_RECEIVE_MS).toISOString(),
      ownTransferId: ot.id
    };
    state.transactions.push(tx);
    if (!ledger.holdings || typeof ledger.holdings !== 'object') ledger.holdings = {};
    ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + amount);
    delivered.push({ ot, tx });
  }
  if (!rest.length) delete state.ownTransfers;
  writeState(state);
  broadcast('sim:v2:state', { state });
  const identity = getPeerIdentity();
  for (const { ot, tx } of delivered) {
    broadcast('sim:v2:peer', {
      type: 'incoming',
      ok: true,
      transferId: ot.id,
      txId: tx.id,
      walletAccount: tx.walletAccount,
      peerId: identity.peerId,
      fromAddress: tx.from,
      assetName: tx.assetName,
      amount: tx.amount,
      channel: 'local'
    });
  }
  if (delivered.length) schedulePendingTimer();
  return delivered.length > 0;
}

function scheduleOwnTransferTimer() {
  if (ownTransferTimer) {
    clearTimeout(ownTransferTimer);
    ownTransferTimer = null;
  }
  let state;
  try { state = readState(); } catch (err) { return; }
  if (!Array.isArray(state.ownTransfers) || !state.ownTransfers.length) return;
  const nowMs = Date.now();
  let earliest = Infinity;
  for (const ot of state.ownTransfers) {
    const dueMs = new Date(ot && ot.deliverAfter).getTime();
    if (Number.isFinite(dueMs) && dueMs < earliest) earliest = dueMs;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(30, earliest - nowMs + 40);
  ownTransferTimer = setTimeout(() => {
    ownTransferTimer = null;
    try {
      deliverDueOwnTransfers();
    } catch (err) {
      console.error('[Exodus Test] own portfolio transfer delivery failed:', errMsg(err));
    }
    scheduleOwnTransferTimer();
  }, Math.min(delay, 2147483640));
  try {
    if (ownTransferTimer && typeof ownTransferTimer.unref === 'function') ownTransferTimer.unref();
  } catch (err) { /* ignore */ }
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
    const walletAccount = normalizeWalletAccountName(sb.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    const tx = {
      id: 'tx_' + randHex(10),
      walletAccount,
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
    ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + units);
    executed.push({ assetName, units, usd, walletAccount });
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

function accrueStaking(ledger, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!ledger || typeof ledger !== 'object') return 0;
  if (!ledger.staking || typeof ledger.staking !== 'object' || Array.isArray(ledger.staking)) {
    ledger.staking = {};
    return 0;
  }
  let changed = 0;
  for (const pos of Object.values(ledger.staking)) {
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

/* ---- Pending unbonding (simulated) -------------------------------------- */

function unstakingListOf(ledger, assetName) {
  if (!ledger) return [];
  if (!ledger.unstaking || typeof ledger.unstaking !== 'object' || Array.isArray(ledger.unstaking)) ledger.unstaking = {};
  if (!Array.isArray(ledger.unstaking[assetName])) ledger.unstaking[assetName] = [];
  return ledger.unstaking[assetName];
}

// Credit matured automatic unbonding positions (claimUnstaked: "automatic").
// Manual positions stay in the list and become withdrawable once availableAt
// passes; the caller computes that status from the timestamp.
function releaseMaturedUnstakes(ledger, nowMs) {
  const result = { changed: false, released: [] };
  if (!ledger || !ledger.unstaking || typeof ledger.unstaking !== 'object' || Array.isArray(ledger.unstaking)) return result;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (const assetName of Object.keys(ledger.unstaking)) {
    const list = ledger.unstaking[assetName];
    if (!Array.isArray(list) || !list.length) {
      delete ledger.unstaking[assetName];
      result.changed = true;
      continue;
    }
    const keep = [];
    for (const p of list) {
      if (!p || !(Number(p.amount) > 0)) {
        result.changed = true;
        continue;
      }
      const at = new Date(p.availableAt).getTime();
      if (p.auto === true && Number.isFinite(at) && at <= now) {
        ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + Number(p.amount));
        result.released.push({ assetName, amount: Number(p.amount) });
        result.changed = true;
      } else {
        keep.push(p);
      }
    }
    if (keep.length) ledger.unstaking[assetName] = keep;
    else delete ledger.unstaking[assetName];
  }
  return result;
}

let unstakeTimer = null;

function releaseDueUnstakes() {
  let state;
  try { state = readState(); } catch (err) { return false; }
  const nowMs = Date.now();
  let changed = false;
  for (const { ledger } of allStateLedgers(state)) {
    if (releaseMaturedUnstakes(ledger, nowMs).changed) changed = true;
  }
  if (changed) {
    writeState(state);
    broadcast('sim:v2:state', { state });
  }
  return changed;
}

function scheduleUnstakingTimer() {
  if (unstakeTimer) {
    clearTimeout(unstakeTimer);
    unstakeTimer = null;
  }
  let state;
  try { state = readState(); } catch (err) { return; }
  const nowMs = Date.now();
  let earliest = Infinity;
  for (const { ledger } of allStateLedgers(state)) {
    const map = ledger.unstaking || {};
    for (const list of Object.values(map)) {
      if (!Array.isArray(list)) continue;
      for (const p of list) {
        if (!p || p.auto !== true) continue;
        const at = new Date(p.availableAt).getTime();
        if (Number.isFinite(at) && at < earliest) earliest = at;
      }
    }
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(30, earliest - nowMs + 40);
  unstakeTimer = setTimeout(() => {
    unstakeTimer = null;
    try {
      releaseDueUnstakes();
    } catch (err) {
      console.error('[Exodus Test] unstaking release failed:', errMsg(err));
    }
    scheduleUnstakingTimer();
  }, Math.min(delay, 2147483640));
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
  async addTx(payload) {
    const input = payload || {};
    const state = readState();
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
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
    const current = ledger.holdings[assetName] || 0;
    const isIncoming = direction === 'in';
    const nowMs = Date.now();
    const heldDelta = isIncoming ? amount : -Math.min(amount, current);
    const rawFrom = stripSimulatedLabel(String(input.from || '').trim());
    const rawTo = String(input.to || '').trim();

    // Native Send recipient matching happens locally against the private
    // registry records. A peer match means the sender had the recipient's raw
    // receive address in the Send field; the sender's own address is taken
    // from the active native portfolio.
    const identity = getPeerIdentity();
    const match = !isIncoming && rawTo ? resolveRecipientAddress(rawTo, assetName) : null;
    const peerMatch = match && match.kind === 'peer' ? match : null;
    const ownMatch = match && match.kind === 'own' ? match : null;
    const senderAccount = identity.accounts && identity.accounts[walletAccount] ? identity.accounts[walletAccount] : null;
    const ownAssetAddress = senderAccount && senderAccount.addresses && senderAccount.addresses[assetName]
      ? String(senderAccount.addresses[assetName])
      : ((walletAccount === 'exodus_0' && identity.addresses && identity.addresses[assetName]) ? String(identity.addresses[assetName]) : '');
    let from = (!rawFrom || isProviderFromLabel(rawFrom)) ? randomAddress(assetName) : rawFrom.slice(0, 160);
    if ((peerMatch || ownMatch) && ownAssetAddress) from = ownAssetAddress;
    let to = rawTo || randomAddress(assetName);

    let transfer = null;
    let peerFields = null;
    let deliveryMode = '';
    let deliveryError = '';
    if (peerMatch) {
      to = rawTo;
      const transferBase = {
        version: 1,
        id: 'tr_' + randHex(12),
        fromPeerId: identity.peerId,
        fromAddressHash: hashPeerAddress(from),
        toPeerId: peerMatch.peer.peerId,
        toAddressHash: hashPeerAddress(to),
        assetName,
        amount,
        note: normalizeTransferNote(
          /^simulated\s+send$/i.test(String(input.note || '').trim()) ? '' : input.note
        ),
        date: normalizeDate(input.date || nowMs),
        deliverAfter: new Date(nowMs + PEER_DELIVERY_DELAY_MS).toISOString()
      };
      const sealedFrom = sealTransferFromAddress(from, to, transferBase);
      if (sealedFrom) transferBase.fromAddressSealed = sealedFrom;
      transferBase.toAddressProof = computeTransferToProof(to, transferBase);
      transfer = normalizePeerTransfer(transferBase);
    }
    // Sending to a receive address owned by another portfolio of this same
    // wallet (exodus_0 <-> exodus_1, ...) is delivered locally with the same
    // ~2s delay and standard 60s Receiving... flow as a peer transfer. The
    // history counterparty is the sender portfolio's raw receive address.
    let ownDelivery = null;
    if (ownMatch) {
      to = rawTo;
      ownDelivery = {
        id: 'ot_' + randHex(12),
        txId: randomTxId(assetName),
        fromWalletAccount: walletAccount,
        toWalletAccount: ownMatch.walletAccount,
        fromAddress: from,
        toAddress: rawTo,
        assetName,
        amount,
        note: normalizeTransferNote(
          /^simulated\s+send$/i.test(String(input.note || '').trim()) ? '' : input.note
        ),
        date: normalizeDate(input.date || nowMs),
        deliverAfter: new Date(nowMs + PEER_DELIVERY_DELAY_MS).toISOString()
      };
    }

    if (transfer) {
      const peer = peerMatch.peer;
      let relayError = '';
      if (peer.relayReachable) {
        try {
          if (!ensureRelayDirs()) throw new Error(localRelay.lastError || 'Local relay folder is not available.');
          const inboxDir = path.join(relayPaths().inboxDir, transfer.toPeerId);
          writeJsonAtomic(path.join(inboxDir, transfer.id + '.json'), transfer);
          deliveryMode = 'relay';
        } catch (err) {
          relayError = errMsg(err);
        }
      }
      if (!deliveryMode) {
        if (getGithubConfig().enabled) deliveryMode = 'github';
        else {
          deliveryMode = 'failed';
          deliveryError = relayError || 'GitHub sync is disabled';
        }
      }
      const delivered = deliveryMode === 'relay';
      peerFields = {
        peerId: peer.peerId,
        peerChannel: delivered ? 'relay' : 'github',
        peerDelivery: delivered ? 'delivered' : (deliveryMode === 'github' ? 'pending' : 'failed'),
        peerTransferId: transfer.id,
        ...(delivered ? { peerDeliveredAt: new Date(nowMs).toISOString() } : {})
      };
    }

    const tx = cleanTxFields({
      id: 'tx_' + randHex(10),
      walletAccount,
      assetName,
      direction,
      amount,
      appliedDelta: roundAmount(heldDelta),
      date: normalizeDate(input.date || nowMs),
      txId: '',
      from,
      to,
      note: '',
      status: isIncoming ? 'pending' : 'simulated',
      ...(isIncoming ? { confirmAt: new Date(nowMs + PENDING_RECEIVE_MS).toISOString() } : {}),
      ...(peerFields || {})
    }, input, assetName);
    // Peer delivery metadata must not be overwritten by generic tx fields.
    if (peerFields) Object.assign(tx, peerFields);
    // Incoming transactions must carry a fresh random id as well.
    if (!tx.txId) tx.txId = randomTxId(assetName);
    // Same-wallet portfolio transfer: lock the outgoing leg's sender / target
    // addresses and share the queued incoming leg's txId so native Exodus
    // recognises both rows as an own-portfolio transfer (icon + name tooltip).
    if (ownDelivery) {
      tx.txId = ownDelivery.txId;
      tx.ownTransferId = ownDelivery.id;
      if (ownDelivery.fromAddress) tx.from = ownDelivery.fromAddress;
      if (ownDelivery.toAddress) tx.to = ownDelivery.toAddress;
    }
    state.transactions.push(tx);
    ledger.holdings[assetName] = Math.max(0, roundAmount(current + heldDelta));
    if (ownDelivery) {
      if (!Array.isArray(state.ownTransfers)) state.ownTransfers = [];
      state.ownTransfers.push(ownDelivery);
    }
    writeState(state);
    broadcast('sim:v2:state', { state });
    if (isIncoming) schedulePendingTimer();
    if (ownDelivery) scheduleOwnTransferTimer();

    if (transfer && peerFields) {
      if (deliveryMode === 'github') {
        queueGithubDelivery(tx.id, transfer).catch(err => {
          updateOutgoingPeerDelivery(tx.id, transfer, false, friendlyGithubError(err));
        });
      } else if (deliveryMode === 'failed') {
        broadcast('sim:v2:peer', {
          type: 'delivery-failed',
          ok: false,
          txId: tx.id,
          peerTransferId: transfer.id,
          peerId: peerFields.peerId,
          peerAddress: tx.to || '',
          channel: 'github',
          error: deliveryError || 'Peer delivery failed',
          tx,
          state
        });
      } else if (deliveryMode === 'relay') {
        broadcast('sim:v2:peer', {
          type: 'delivery',
          ok: true,
          txId: tx.id,
          peerTransferId: transfer.id,
          peerId: peerFields.peerId,
          peerAddress: tx.to || '',
          channel: 'relay',
          error: '',
          tx,
          state
        });
      }
    }

    const recipientStatus = isIncoming ? 'incoming'
      : (peerMatch ? 'peer' : (ownMatch ? 'own' : 'unknown'));
    const recipientDelivery = isIncoming ? 'incoming'
      : (peerMatch && peerFields ? peerFields.peerDelivery : (ownMatch ? 'own' : 'unknown'));
    return {
      ok: true,
      state,
      transaction: tx,
      recipient: {
        status: recipientStatus,
        address: rawTo,
        peerId: peerMatch ? peerMatch.peer.peerId : '',
        peerName: peerMatch ? String(peerMatch.peer.name || '') : '',
        channel: peerFields ? peerFields.peerChannel : (ownMatch ? 'own' : ''),
        delivery: recipientDelivery,
        error: deliveryError || ''
      },
      peer: peerMatch && peerFields ? {
        peerId: peerFields.peerId,
        name: String(peerMatch.peer.name || ''),
        channel: peerFields.peerChannel,
        delivery: peerFields.peerDelivery
      } : null
    };
  },

  // Add Money (USD -> coin): instantly credit the bought coin and log a
  // confirmed "Bought" transaction. Simulation only, no real purchase.
  buyAsset(payload) {
    const input = payload || {};
    const state = readState();
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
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
      walletAccount,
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
    ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + amount);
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
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName || assetName === 'cash_usd') return { ok: false, error: 'Select an asset.' };
    const usd = Math.round((Number(input.usd) || 0) * 100) / 100;
    if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: 'Enter a USD amount greater than zero.' };
    if (usd > 1e12) return { ok: false, error: 'That USD amount is too large.' };
    const units = Number(input.units);
    const amount = roundAmount(units);
    if (!Number.isFinite(units) || !(amount > 0)) return { ok: false, error: 'That coin amount is too small.' };
    if (units > 1e15) return { ok: false, error: 'That coin amount is too large.' };
    const available = ledger.holdings[assetName] || 0;
    if (amount > available + 1e-9) return { ok: false, error: 'Insufficient balance for this sale.' };
    const debit = roundAmount(Math.min(amount, available));
    if (!(debit > 0)) return { ok: false, error: 'Insufficient balance for this sale.' };
    const nowMs = Date.now();
    const iso = new Date(nowMs).toISOString();
    const tx = {
      id: 'tx_' + randHex(10),
      walletAccount,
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
    ledger.holdings[assetName] = Math.max(0, roundAmount(available - debit));
    ledger.holdings.cash_usd = roundAmount((ledger.holdings.cash_usd || 0) + usd);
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
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    const fromAsset = normalizeAssetName(input.fromAsset);
    const toAsset = normalizeAssetName(input.toAsset);
    if (!fromAsset || !toAsset) return { ok: false, error: 'Select both assets to swap.' };
    if (fromAsset === toAsset) return { ok: false, error: 'Choose two different assets to swap.' };
    const fromAmount = roundAmount(input.fromAmount);
    if (!Number.isFinite(fromAmount) || fromAmount <= 0) return { ok: false, error: 'Enter an amount greater than zero.' };
    if (fromAmount > 1e15) return { ok: false, error: 'That swap amount is too large.' };
    const available = ledger.holdings[fromAsset] || 0;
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
      walletAccount,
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
    ledger.holdings[fromAsset] = Math.max(0, roundAmount(available - fromAmount));
    ledger.holdings[toAsset] = roundAmount((ledger.holdings[toAsset] || 0) + toAmount);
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
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    const eventAcct = walletAccount !== 'exodus_0' ? { walletAccount } : {};
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select an asset to stake.' };
    const amount = roundAmount(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: 'Enter an amount greater than zero.' };
    if (amount > 1e15) return { ok: false, error: 'That staking amount is too large.' };
    const apyRaw = Number(input.apy);
    if (!Number.isFinite(apyRaw) || apyRaw <= 0 || apyRaw > 1000) return { ok: false, error: 'Staking is not available for this asset.' };
    const apy = roundAmount(apyRaw);
    const nowMs = Date.now();
    releaseMaturedUnstakes(ledger, nowMs);
    accrueStaking(ledger, nowMs);
    const available = ledger.holdings[assetName] || 0;
    if (amount > available + 1e-9) return { ok: false, error: 'Insufficient balance to stake that amount.' };
    ledger.holdings[assetName] = Math.max(0, roundAmount(available - amount));
    const existing = ledger.staking[assetName];
    const iso = new Date(nowMs).toISOString();
    if (existing && (Number(existing.staked) > 0 || Number(existing.rewards) > 0)) {
      existing.staked = roundAmount((Number(existing.staked) || 0) + amount);
      existing.apy = apy;
      if (!existing.since) existing.since = iso;
      existing.lastAccrual = iso;
      if (ledger.holdings[assetName] === 0) delete ledger.holdings[assetName];
    } else {
      ledger.staking[assetName] = { staked: amount, rewards: 0, apy, since: iso, lastAccrual: iso };
      if (ledger.holdings[assetName] === 0) delete ledger.holdings[assetName];
    }
    if (!Array.isArray(ledger.stakingEvents)) ledger.stakingEvents = [];
    ledger.stakingEvents.push({
      id: 'se_' + randHex(10),
      assetName,
      kind: 'stake',
      amount: roundAmount(amount),
      apy,
      date: iso,
      txId: randomTxId(assetName),
      address: randomAddress(assetName),
      ...eventAcct
    });
    if (ledger.stakingEvents.length > 5000) ledger.stakingEvents = ledger.stakingEvents.slice(-5000);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, position: ledger.staking[assetName] };
  },

  unstake(payload) {
    const input = payload || {};
    const state = readState();
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    const eventAcct = walletAccount !== 'exodus_0' ? { walletAccount } : {};
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select a staking position.' };
    const nowMs = Date.now();
    releaseMaturedUnstakes(ledger, nowMs);
    const pos = ledger.staking[assetName];
    if (!pos || !(Number(pos.staked) > 0)) return { ok: false, error: 'No staked balance for this asset.' };
    accrueStaking(ledger, nowMs);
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
    const unbondingRaw = Number(input.unbondingMs);
    const unbondingMs = Number.isFinite(unbondingRaw) && unbondingRaw > 0 ? Math.round(unbondingRaw) : 0;
    const autoRelease = input.autoRelease === true;
    const eventApy = roundAmount(Number(pos.apy) || 0);
    const eventIso = new Date(nowMs).toISOString();
    let credited = 0;
    let claimed = 0;
    let foldedRewards = 0;
    let pendingAmount = 0;
    let pendingAvailableAt = '';
    if (unbondingMs > 0) {
      pendingAmount = amount;
      if (remaining <= 0) {
        // Full unstake into unbonding. Auto-compounding assets (no claim
        // button: Solana, Aptos) fold accrued rewards into the pending
        // position; claimable-reward assets (Cosmos, Injective, Kava,
        // Polygon) leave rewards claimable separately.
        if (input.foldRewards === true && rewards > 0) {
          foldedRewards = rewards;
          pendingAmount = roundAmount(amount + rewards);
        }
        const keepRewards = roundAmount(Number(pos.rewards) - foldedRewards);
        pos.staked = 0;
        pos.rewards = keepRewards;
        pos.lastAccrual = eventIso;
        if (!(keepRewards > 0)) delete ledger.staking[assetName];
      } else {
        pos.staked = remaining;
        pos.lastAccrual = eventIso;
      }
      pendingAvailableAt = new Date(nowMs + unbondingMs).toISOString();
      unstakingListOf(ledger, assetName).push({
        id: 'up_' + randHex(10),
        amount: roundAmount(pendingAmount),
        apy: eventApy,
        since: eventIso,
        availableAt: pendingAvailableAt,
        auto: autoRelease
      });
    } else if (remaining <= 0) {
      // Immediate unstake (Cardano, Tezos): credit principal and auto-claim
      // any accrued rewards to the spendable balance.
      claimed = rewards;
      credited = roundAmount(amount + rewards);
      delete ledger.staking[assetName];
      ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + credited);
    } else {
      pos.staked = remaining;
      credited = amount;
      ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + credited);
    }
    if (!Array.isArray(ledger.stakingEvents)) ledger.stakingEvents = [];
    const unstakeEvent = {
      id: 'se_' + randHex(10),
      assetName,
      kind: 'unstake',
      amount: roundAmount(amount),
      apy: eventApy,
      date: eventIso,
      txId: randomTxId(assetName),
      address: randomAddress(assetName),
      ...eventAcct
    };
    if (claimed > 0) unstakeEvent.rewardsClaimed = roundAmount(claimed);
    ledger.stakingEvents.push(unstakeEvent);
    if (claimed > 0 || foldedRewards > 0) {
      ledger.stakingEvents.push({
        id: 'se_' + randHex(10),
        assetName,
        kind: 'reward',
        amount: roundAmount(claimed > 0 ? claimed : foldedRewards),
        apy: eventApy,
        date: eventIso,
        txId: randomTxId(assetName),
        address: randomAddress(assetName),
        ...eventAcct
      });
    }
    if (ledger.stakingEvents.length > 5000) ledger.stakingEvents = ledger.stakingEvents.slice(-5000);
    writeState(state);
    broadcast('sim:v2:state', { state });
    if (unbondingMs > 0) scheduleUnstakingTimer();
    return {
      ok: true, state, assetName, unstaked: amount, rewardsClaimed: claimed, credited,
      pending: pendingAmount, pendingAvailableAt, autoRelease: autoRelease && unbondingMs > 0
    };
  },

  claimRewards(payload) {
    const input = payload || {};
    const state = readState();
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select a staking position.' };
    const nowMs = Date.now();
    releaseMaturedUnstakes(ledger, nowMs);
    const pos = ledger.staking[assetName];
    if (!pos) return { ok: false, error: 'No staking rewards to claim yet.' };
    accrueStaking(ledger, nowMs);
    const amount = roundAmount(Number(pos.rewards) || 0);
    if (!(amount > 0)) return { ok: false, error: 'No staking rewards to claim yet.' };
    const apy = roundAmount(Number(pos.apy) || 0);
    pos.rewards = 0;
    pos.lastAccrual = new Date(nowMs).toISOString();
    if (!(Number(pos.staked) > 0)) delete ledger.staking[assetName];
    ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + amount);
    const tx = {
      id: 'tx_' + randHex(10),
      walletAccount,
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

  // Withdraw matured manually-claimed unstaked positions (Solana, Polygon,
  // Aptos: claimUnstaked: "manual"). Credits the spendable holding in one go.
  claimUnstaked(payload) {
    const input = payload || {};
    const state = readState();
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    const eventAcct = walletAccount !== 'exodus_0' ? { walletAccount } : {};
    const assetName = normalizeAssetName(input.assetName);
    if (!assetName) return { ok: false, error: 'Select a staking position.' };
    const nowMs = Date.now();
    releaseMaturedUnstakes(ledger, nowMs);
    const list = Array.isArray(ledger.unstaking && ledger.unstaking[assetName]) ? ledger.unstaking[assetName] : [];
    const ready = [];
    const keep = [];
    for (const p of list) {
      if (!p || !(Number(p.amount) > 0)) continue;
      const at = new Date(p.availableAt).getTime();
      if (Number.isFinite(at) && at <= nowMs) ready.push(p);
      else keep.push(p);
    }
    if (!ready.length) return { ok: false, error: 'No unstaked balance is ready to withdraw yet.' };
    let total = 0;
    let apy = 0;
    for (const p of ready) {
      total += Number(p.amount);
      if (!(apy > 0)) apy = Number(p.apy) || 0;
    }
    total = roundAmount(total);
    if (keep.length) ledger.unstaking[assetName] = keep;
    else if (ledger.unstaking) delete ledger.unstaking[assetName];
    ledger.holdings[assetName] = roundAmount((ledger.holdings[assetName] || 0) + total);
    const iso = new Date(nowMs).toISOString();
    const ev = {
      id: 'se_' + randHex(10),
      assetName,
      kind: 'withdraw',
      amount: total,
      apy: roundAmount(apy),
      date: iso,
      txId: randomTxId(assetName),
      address: randomAddress(assetName),
      ...eventAcct
    };
    if (!Array.isArray(ledger.stakingEvents)) ledger.stakingEvents = [];
    ledger.stakingEvents.push(ev);
    if (ledger.stakingEvents.length > 5000) ledger.stakingEvents = ledger.stakingEvents.slice(-5000);
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, assetName, withdrawn: total, txId: ev.txId };
  },

  updateTx(payload) {
    const input = payload || {};
    const state = readState();
    const tx = state.transactions.find(t => t.id === input.id);
    if (!tx) return { ok: false, error: 'Transaction not found.' };
    if (tx.kind === 'swap' || tx.kind === 'reward') {
      return { ok: false, error: 'Swap and staking reward transactions cannot be edited. Delete and recreate instead.' };
    }
    const walletAccount = normalizeWalletAccountName(tx.walletAccount);
    tx.walletAccount = walletAccount;
    const ledger = ledgerFor(state, walletAccount);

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
      const holdings = { ...ledger.holdings };
      holdings[oldAsset] = Math.max(0, roundAmount((holdings[oldAsset] || 0) - oldDelta));
      const available = holdings[newAsset] || 0;
      const newDelta = newDir === 'out' ? -Math.min(newAmount, available) : newAmount;
      holdings[newAsset] = Math.max(0, roundAmount(available + newDelta));
      ledger.holdings = holdings;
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

    const holdings = { ...ledger.holdings };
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
    ledger.holdings = holdings;
    writeState(state);
    broadcast('sim:v2:state', { state });
    return { ok: true, state, transaction: tx };
  },

  deleteTx(payload) {
    const state = readState();
    const id = payload && payload.id;
    const tx = state.transactions.find(t => t.id === id);
    if (!tx) return { ok: false, error: 'Transaction not found.' };
    const ledger = ledgerFor(state, normalizeWalletAccountName(tx.walletAccount));
    state.transactions = state.transactions.filter(t => t.id !== id);
    ledger.holdings[tx.assetName] = Math.max(0, roundAmount((ledger.holdings[tx.assetName] || 0) - txAppliedDelta(tx)));
    if (tx.kind === 'swap') {
      // Reverse the other leg too: return the swapped-from coins to the wallet.
      const fromAsset = normalizeAssetName(tx.swapFromAsset);
      const fromAmount = roundAmount(Number(tx.swapFromAmount));
      if (fromAsset && fromAsset !== tx.assetName && Number.isFinite(fromAmount) && fromAmount > 0) {
        ledger.holdings[fromAsset] = roundAmount((ledger.holdings[fromAsset] || 0) + fromAmount);
      }
    }
    if (tx.kind === 'sell') {
      // Deleting a simulated sale restores the sold crypto (above) and removes
      // the net USD that was credited to Cash.
      const fiat = Math.round((Number(tx.fiatAmount) || 0) * 100) / 100;
      if (fiat > 0) {
        ledger.holdings.cash_usd = Math.max(0, roundAmount((Number(ledger.holdings.cash_usd) || 0) - fiat));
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
    const walletAccount = normalizeWalletAccountName(payload && payload.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
    let count = 0;
    for (const [name, value] of Object.entries(input)) {
      const key = normalizeAssetName(name);
      if (!key) continue;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: `Invalid balance for ${key}.` };
      if (n > 1e15) return { ok: false, error: `Balance for ${key} is too large.` };
      ledger.holdings[key] = roundAmount(n);
      count++;
    }
    if (!count && !clearStaking) return { ok: false, error: 'No balances to update.' };
    if (clearStaking) {
      ledger.staking = {};
      ledger.unstaking = {};
      ledger.stakingEvents = [];
    }
    writeState(state);
    broadcast('sim:v2:state', { state });
    if (clearStaking) scheduleUnstakingTimer();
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
    if (raw.accounts !== undefined && raw.accounts !== null) {
      if (typeof raw.accounts !== 'object' || Array.isArray(raw.accounts)) {
        return { ok: false, error: 'Invalid simulation backup file.' };
      }
      const accountKeys = Object.keys(raw.accounts);
      if (accountKeys.length > 100) return { ok: false, error: 'Backup has too many portfolios.' };
      for (const acct of accountKeys) {
        if (!WALLET_ACCOUNT_RE.test(acct) || acct === 'exodus_0') {
          return { ok: false, error: 'Invalid simulation backup file.' };
        }
        const data = raw.accounts[acct];
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          return { ok: false, error: 'Invalid simulation backup file.' };
        }
        if (data.holdings !== undefined && data.holdings !== null) {
          if (typeof data.holdings !== 'object' || Array.isArray(data.holdings)) {
            return { ok: false, error: 'Invalid simulation backup file.' };
          }
          const entries = Object.entries(data.holdings);
          if (entries.length > 2000) return { ok: false, error: 'Backup has too many holdings entries.' };
          for (const [, value] of entries) {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > 1e15) return { ok: false, error: 'Backup contains an invalid holding amount.' };
          }
        }
        if (data.staking !== undefined && data.staking !== null) {
          if (typeof data.staking !== 'object' || Array.isArray(data.staking)) {
            return { ok: false, error: 'Invalid simulation backup file.' };
          }
          if (Object.keys(data.staking).length > 2000) return { ok: false, error: 'Backup has too many staking positions.' };
        }
        if (data.stakingEvents !== undefined && data.stakingEvents !== null && !Array.isArray(data.stakingEvents)) {
          return { ok: false, error: 'Invalid simulation backup file.' };
        }
        if (Array.isArray(data.stakingEvents) && data.stakingEvents.length > 5000) {
          return { ok: false, error: 'Backup has too many staking events.' };
        }
      }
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
    scheduleOwnTransferTimer();
    // Execute any imported scheduled buys that are already due, then arm the timer.
    try { executeDueScheduledBuys(); } catch (err) { /* ignore */ }
    scheduleScheduledBuysTimer();
    try { releaseDueUnstakes(); } catch (err) { /* ignore */ }
    scheduleUnstakingTimer();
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
    scheduleOwnTransferTimer();
    scheduleScheduledBuysTimer();
    scheduleUnstakingTimer();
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
    const ledgers = allStateLedgers(state);
    for (const t of state.transactions || []) {
      const tm = new Date(t.date).getTime();
      if (Number.isFinite(tm) && tm < createdMs) createdMs = tm;
    }
    for (const { ledger } of ledgers) {
      for (const ev of ledger.stakingEvents || []) {
        const tm = new Date(ev.date).getTime();
        if (Number.isFinite(tm) && tm < createdMs) createdMs = tm;
      }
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
    for (const { ledger } of ledgers) {
      Object.keys(ledger.holdings || {}).forEach(name => { if (name !== 'cash_usd' && ledger.holdings[name] > 0) consider(name); });
      Object.keys(ledger.staking || {}).forEach(name => { if (ledger.staking[name] && ledger.staking[name].staked > 0) consider(name); });
    }
    (state.transactions || []).forEach(t => { if (t && t.assetName) consider(t.assetName); if (t && t.kind === 'swap' && t.swapFromAsset) consider(t.swapFromAsset); });
    return ensureHistoryDepth(createdMs, rawTickers);
  },

  async generateHistory(payload) {
    const input = payload || {};
    const state = readState();
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    const ledger = ledgerFor(state, walletAccount);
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
    for (const [rawName, rawVal] of Object.entries(ledger.holdings || {})) {
      const name = normalizeAssetName(rawName);
      if (!name || name === 'cash_usd') continue;
      const v = roundAmount(rawVal);
      if (v > 0) targets[name] = roundAmount((targets[name] || 0) + v);
    }
    for (const [rawName, pos] of Object.entries(ledger.staking || {})) {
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
        if (normalizeWalletAccountName(t.walletAccount) !== walletAccount) continue;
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
      for (const ev of ledger.stakingEvents || []) {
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
    const rnd = mulberry32(stableHash('history:' + (walletAccount !== 'exodus_0' ? walletAccount + ':' : '') + createdMs + ':' + totalCount + ':' + active.join(',')));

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
          walletAccount,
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
          walletAccount,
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
          walletAccount,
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
    const isOwnTx = t => normalizeWalletAccountName(t && t.walletAccount) === walletAccount;
    const otherTxs = (state.transactions || []).filter(t => !isOwnTx(t));
    if (replace) {
      state.transactions = otherTxs.concat(events);
      ledger.stakingEvents = [];
    } else {
      state.transactions = otherTxs.concat(events);
    }
    state.transactions.sort((a, b) => new Date(a && a.date).getTime() - new Date(b && b.date).getTime());
    if (state.transactions.length > 5000) state.transactions = state.transactions.slice(-5000);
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
    const evs = [];
    if (Array.isArray(state.stakingEvents)) evs.push(...state.stakingEvents);
    if (state.accounts && typeof state.accounts === 'object' && !Array.isArray(state.accounts)) {
      for (const acct of Object.keys(state.accounts)) {
        const data = state.accounts[acct];
        if (data && Array.isArray(data.stakingEvents)) evs.push(...data.stakingEvents);
      }
    }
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
    const walletAccount = normalizeWalletAccountName(input.walletAccount);
    if (walletAccount !== 'exodus_0') ensureAccountState(state, walletAccount);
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
      walletAccount,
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

  /* ---- Peer registry (private hashed records) --------------------------- */

  network() {
    return { ok: true, network: buildNetworkSnapshot() };
  },

  async refreshNetwork() {
    try { pollLocalRelay(); } catch (err) { /* ignore */ }
    const cfg = getGithubConfig();
    if (cfg.enabled) {
      await queueGithubRefresh(true);
      const identity = getPeerIdentity();
      if (identityHasAddresses(identity)) {
        const hash = identitySemanticHash(identity);
        if (identity.sync.publishedHash !== hash || !networkCache.remoteSelfSha) {
          await queueGithubPublish(false);
        }
      }
    }
    return { ok: true, network: buildNetworkSnapshot() };
  },

  async testGithubAuth() {
    const auth = await probeGithubAuth();
    broadcastNetwork();
    return { ...auth, network: buildNetworkSnapshot() };
  },

  async saveGithubToken(payload) {
    const input = payload || {};
    const raw = input.token !== undefined ? input.token : input.value;
    const token = cleanGithubToken(raw);
    if (!token) return { ok: false, error: 'Paste a GitHub token first.', network: buildNetworkSnapshot() };
    if (/\s/.test(token) || token.length < 20 || token.length > 255) {
      return {
        ok: false,
        error: 'That does not look like a GitHub token. Paste a personal access token (starts with ghp_ or github_pat_).',
        network: buildNetworkSnapshot()
      };
    }
    try {
      const file = githubTokenFilePath();
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const tmp = file + '.' + process.pid + '.' + randHex(4) + '.tmp';
      fs.writeFileSync(tmp, token + '\n', { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch (errMode) { /* best effort on Windows */ }
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch (errMode2) { /* best effort on Windows */ }
    } catch (err) {
      return { ok: false, error: 'Could not save the token: ' + errMsg(err), network: buildNetworkSnapshot() };
    }
    ghAuthCache = { token: '', source: 'none', expiresAt: 0 };
    broadcastNetwork();
    const auth = await probeGithubAuth();
    let published = false;
    let publishError = '';
    if (auth.ok) {
      await queueGithubRefresh(true);
      published = await queueGithubPublish(true);
      if (!published) publishError = networkSync.lastPublishError || 'Publishing failed.';
    } else {
      publishError = auth.error || 'GitHub token could not be verified.';
    }
    const network = buildNetworkSnapshot();
    const notice = published
      ? 'GitHub token verified as @' + (auth.login || 'user') + ' and saved. Receive addresses published to ' + network.sync.repo + '.'
      : (auth.ok
        ? 'GitHub token saved, but publishing failed: ' + publishError
        : 'GitHub token saved, but it could not publish: ' + publishError);
    return { ok: true, saved: true, auth, published, publishError, notice, network };
  },

  async clearGithubToken() {
    try { fs.unlinkSync(githubTokenFilePath()); } catch (err) { /* already absent */ }
    ghAuthCache = { token: '', source: 'none', expiresAt: 0 };
    ghAuthVerify = { sig: '', ok: null, canPush: false, at: 0 };
    broadcastNetwork();
    return { ok: true, cleared: true, network: buildNetworkSnapshot() };
  },

  async publishNow() {
    try { pollLocalRelay(); } catch (err) { /* ignore */ }
    const cfg = getGithubConfig();
    if (!cfg.enabled) {
      return { ok: false, error: 'GitHub sync is disabled in this build.', network: buildNetworkSnapshot() };
    }
    const identity = getPeerIdentity();
    if (!identityHasAddresses(identity)) {
      networkSync.lastPublishAt = Date.now();
      networkSync.lastPublishOk = false;
      networkSync.lastPublishError = 'No receive addresses extracted yet. Open Tools and refresh addresses.';
      broadcastNetwork();
      return { ok: false, error: networkSync.lastPublishError, network: buildNetworkSnapshot() };
    }
    const auth = await probeGithubAuth();
    if (!auth.authenticated) {
      return { ok: false, error: auth.error || 'No GitHub token saved on this computer.', auth, network: buildNetworkSnapshot() };
    }
    if (!auth.canPush) {
      return { ok: false, error: auth.error || 'The saved GitHub token cannot write to this repository.', auth, network: buildNetworkSnapshot() };
    }
    await queueGithubRefresh(true);
    const published = await queueGithubPublish(true);
    const network = buildNetworkSnapshot();
    return {
      ok: published,
      published,
      error: published ? '' : (network.sync.lastPublishError || 'Publishing failed.'),
      auth,
      network
    };
  },

  resolveAddress(payload) {
    const input = payload || {};
    const raw = String(input.address !== undefined ? input.address : (input.to || '')).trim();
    if (!raw || raw.length > 240) return { ok: true, match: null };
    return { ok: true, match: resolveAddressHint(raw, input.assetName) };
  },

  updateIdentity(payload) {
    const input = payload || {};
    const identity = getPeerIdentity();
    let changed = false;

    if (input.name !== undefined) {
      const cleaned = String(input.name == null ? '' : input.name)
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned) return { ok: false, error: 'Enter a display name.' };
      if (cleaned.length > PEER_MAX_NAME) {
        return { ok: false, error: 'Display name must be ' + PEER_MAX_NAME + ' characters or fewer.' };
      }
      if (cleaned !== identity.name) {
        identity.name = cleaned;
        changed = true;
      }
    }

    if (input.accounts !== undefined) {
      if (!input.accounts || typeof input.accounts !== 'object' || Array.isArray(input.accounts)) {
        return { ok: false, error: 'Accounts map is invalid.' };
      }
      const rawKeys = Object.keys(input.accounts);
      if (rawKeys.length > PEER_MAX_ACCOUNTS) {
        return { ok: false, error: 'Too many portfolios in one update.' };
      }
      const incomingAccounts = {};
      let incomingTotal = 0;
      for (const rawId of rawKeys) {
        const id = String(rawId || '');
        if (!WALLET_ACCOUNT_RE.test(id)) continue;
        const rawAcct = input.accounts[rawId];
        if (!rawAcct || typeof rawAcct !== 'object' || Array.isArray(rawAcct)) {
          return { ok: false, error: 'Portfolio address map is invalid.' };
        }
        const rawAddresses = rawAcct.addresses !== undefined ? rawAcct.addresses : rawAcct;
        if (!rawAddresses || typeof rawAddresses !== 'object' || Array.isArray(rawAddresses)) {
          return { ok: false, error: 'Address map is invalid.' };
        }
        if (Object.keys(rawAddresses).length > PEER_MAX_ADDRESSES) {
          return { ok: false, error: 'Too many addresses in one update.' };
        }
        const acct = makePeerAccount(id, rawAcct);
        incomingTotal += Object.keys(acct.addresses).length;
        if (incomingTotal > PEER_MAX_TOTAL_ADDRESSES) {
          return { ok: false, error: 'Too many addresses in one update.' };
        }
        incomingAccounts[id] = acct;
      }
      if (!incomingAccounts.exodus_0) {
        incomingAccounts.exodus_0 = { id: 'exodus_0', label: 'Exodus', index: 0, addresses: {} };
      }
      const prevAccounts = identity.accounts && typeof identity.accounts === 'object' ? identity.accounts : {};
      const prevNormAccounts = {};
      for (const id of Object.keys(orderedPeerAccounts(prevAccounts))) {
        prevNormAccounts[id] = makePeerAccount(id, prevAccounts[id]);
      }
      if (!prevNormAccounts.exodus_0) {
        prevNormAccounts.exodus_0 = { id: 'exodus_0', label: 'Exodus', index: 0, addresses: {} };
      }
      // Per-account merge keeps previously known asset addresses when a
      // native provider returns a partial map, while portfolios removed from
      // the wallet disappear from the registry.
      const mergedAccounts = {};
      let mergedTotal = 0;
      for (const id of Object.keys(orderedPeerAccounts(incomingAccounts))) {
        const next = incomingAccounts[id];
        const prev = prevNormAccounts[id];
        const mergedAddresses = {};
        if (prev && prev.addresses) {
          for (const [asset, address] of Object.entries(prev.addresses)) mergedAddresses[asset] = address;
        }
        for (const [asset, address] of Object.entries(next.addresses)) mergedAddresses[asset] = address;
        const limited = {};
        const room = Math.min(PEER_MAX_ADDRESSES, Math.max(0, PEER_MAX_TOTAL_ADDRESSES - mergedTotal));
        for (const asset of Object.keys(mergedAddresses).sort()) {
          if (Object.keys(limited).length >= room) break;
          limited[asset] = mergedAddresses[asset];
          mergedTotal++;
        }
        mergedAccounts[id] = {
          id,
          label: next.label,
          index: next.index,
          addresses: orderedPeerAddresses(limited)
        };
      }
      const orderedNext = orderedPeerAccounts(mergedAccounts);
      if (JSON.stringify(orderedNext) !== JSON.stringify(orderedPeerAccounts(prevNormAccounts))) {
        changed = true;
        identity.accounts = orderedNext;
      }
      const mirror = orderedPeerAddresses((orderedNext.exodus_0 && orderedNext.exodus_0.addresses) || {});
      if (JSON.stringify(orderedPeerAddresses(identity.addresses)) !== JSON.stringify(mirror)) {
        changed = true;
      }
      identity.addresses = mirror;
    } else if (input.addresses !== undefined) {
      if (!input.addresses || typeof input.addresses !== 'object' || Array.isArray(input.addresses)) {
        return { ok: false, error: 'Address map is invalid.' };
      }
      if (Object.keys(input.addresses).length > PEER_MAX_ADDRESSES) {
        return { ok: false, error: 'Too many addresses in one update.' };
      }
      const incoming = normalizePeerAddressMap(input.addresses);
      const accounts = {};
      const prevAccounts = identity.accounts && typeof identity.accounts === 'object' ? identity.accounts : {};
      for (const id of Object.keys(orderedPeerAccounts(prevAccounts))) {
        accounts[id] = makePeerAccount(id, prevAccounts[id]);
      }
      if (!accounts.exodus_0) {
        accounts.exodus_0 = { id: 'exodus_0', label: 'Exodus', index: 0, addresses: {} };
      }
      for (const [assetName, address] of Object.entries(incoming)) {
        if (accounts.exodus_0.addresses[assetName] !== address) {
          accounts.exodus_0.addresses[assetName] = address;
          changed = true;
        }
      }
      accounts.exodus_0.addresses = orderedPeerAddresses(accounts.exodus_0.addresses);
      const orderedAccounts = orderedPeerAccounts(accounts);
      if (countPeerAddresses(orderedAccounts) > PEER_MAX_TOTAL_ADDRESSES) {
        return { ok: false, error: 'Too many addresses in one update.' };
      }
      identity.accounts = orderedAccounts;
      identity.addresses = orderedPeerAddresses(orderedAccounts.exodus_0.addresses);
    }

    if (changed) {
      identity.updatedAt = new Date().toISOString();
      savePeerIdentity(identity);
      // Same-PC relay stores only the same public hashed record as GitHub.
      try { ensureRelayDirs(); writeLocalRelaySelf(); } catch (err) { /* ignore */ }
      queueGithubPublish(false).catch(() => { /* handled in worker */ });
      broadcastNetwork();
    }
    return { ok: true, changed, network: buildNetworkSnapshot() };
  },

  market() {
    return { market: lastMarket, history: lastHistory, status: marketStatus };
  },

  fiatFx() {
    return { ok: true, fx: lastFiatFx, status: fiatFxStatus };
  },

  async refreshFiatFx() {
    const fx = await refreshFiatFx(true);
    return { ok: !!fx, fx, status: fiatFxStatus };
  }
};

/* ------------------------------------------------------------------------- */
/* Native profile (fusion) bridge                                             */
/* ------------------------------------------------------------------------- */

// Native Exodus stores a few wallet-wide flags (for example the "Portfolios"
// toggle) in the network process' fusion profile. The isolated copy does not
// start that process, so the UI's fusion RPCs are answered locally here and
// the profile is kept inside exodus-sim/. This only runs the same contract the
// network process exposes to the UI (profile get/merge/subscribe plus local
// sync channels); nothing leaves the PC.

const FUSION_RESPONSE_CHANNEL = 'electron-rpc-broadcast:response';
const FUSION_CALL_CHANNEL = 'electron-rpc-broadcast:fusion:call';
const FUSION_UI_FN_CHANNEL = 'electron-rpc-broadcast:_transform_function_support_ui:network:call';
const FUSION_LOCAL_FN_CHANNEL = 'electron-rpc-broadcast:_transform_function_support_network:ui:call';
const FUSION_UNDEF = { t: 'undef' };

let fusionProfile = {};
let fusionProfileLoaded = false;
let fusionUiSender = null;
const fusionSubscribers = [];
const fusionOutFunctions = new Map();
const fusionChannels = new Map();
const fusionPendingCalls = new Map();

function fusionIsPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  if (value instanceof Date) return false;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return false;
  if (value instanceof Uint8Array) return false;
  return true;
}

function fusionSerialize(value, allowFunctions) {
  if (typeof value === 'function') {
    if (!allowFunctions) return undefined;
    const id = 'simfn_' + crypto.randomUUID();
    fusionOutFunctions.set(id, value);
    return { t: 'function', v: id };
  }
  if (value === undefined) return undefined;
  if (value instanceof Date) return { t: 'date', v: value.toJSON() };
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return { t: 'buffer', v: value.toString('base64') };
  }
  if (value instanceof Uint8Array) return { t: 'uint8array', v: Buffer.from(value).toString('base64') };
  if (typeof value === 'bigint') return { t: 'bigint', v: value.toString() };
  if (Array.isArray(value)) {
    return { t: 'array', v: value.map(item => (item === undefined ? FUSION_UNDEF : fusionSerialize(item, allowFunctions))) };
  }
  if (fusionIsPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = fusionSerialize(value[key], allowFunctions);
    return { t: 'object', v: out };
  }
  return value;
}

function fusionDeserialize(value) {
  if (!fusionIsPlainObject(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 2 && keys.includes('t') && keys.includes('v')) {
    switch (value.t) {
      case 'undef': return undefined;
      case 'date': return new Date(value.v);
      case 'buffer': return Buffer.from(value.v, 'base64');
      case 'uint8array': {
        const buf = Buffer.from(value.v, 'base64');
        const out = new Uint8Array(buf.length);
        out.set(buf);
        return out;
      }
      case 'bigint': return BigInt(value.v);
      case 'array':
        if (!Array.isArray(value.v)) return [];
        return value.v.map(item => (item && item.t === 'undef' ? undefined : fusionDeserialize(item)));
      case 'object': {
        const out = {};
        const src = fusionIsPlainObject(value.v) ? value.v : {};
        for (const key of Object.keys(src)) out[key] = fusionDeserialize(src[key]);
        return out;
      }
      case 'function': {
        const fnId = String(value.v);
        return (...args) => fusionInvokeUiFunction(fnId, args);
      }
      default: break;
    }
  }
  return value;
}

function fusionClone(value) {
  return fusionDeserialize(fusionSerialize(value));
}

function fusionLoadProfile() {
  if (fusionProfileLoaded) return fusionProfile;
  fusionProfileLoaded = true;
  const parsed = FUSION_PROFILE_FILE ? readJsonFile(FUSION_PROFILE_FILE) : null;
  fusionProfile = fusionIsPlainObject(parsed) ? parsed : {};
  return fusionProfile;
}

function fusionSaveProfile() {
  if (!FUSION_PROFILE_FILE) return;
  try {
    writeJsonAtomic(FUSION_PROFILE_FILE, fusionProfile);
  } catch (err) {
    console.error('[Exodus Test] could not save native profile:', errMsg(err));
  }
}

function fusionDeepMerge(target, source) {
  if (!fusionIsPlainObject(source)) return target;
  for (const key of Object.keys(source)) {
    const next = source[key];
    if (next === undefined) continue;
    const prev = target[key];
    if (fusionIsPlainObject(next) && fusionIsPlainObject(prev)) {
      fusionDeepMerge(prev, next);
    } else if (fusionIsPlainObject(next)) {
      const fresh = {};
      fusionDeepMerge(fresh, next);
      target[key] = fresh;
    } else {
      target[key] = Array.isArray(next) ? fusionClone(next) : next;
    }
  }
  return target;
}

function fusionSendWs(sender, channel, payload) {
  if (!sender || sender.isDestroyed()) return;
  try {
    sender.send(channel, { channel, payload, origin: 'network' });
  } catch (err) { /* window closed */ }
}

function fusionSendRpcResponse(sender, token, error, result, allowFunctions) {
  let errObj = null;
  let serialized;
  if (error) {
    errObj = {
      name: (error && error.name) || 'Error',
      message: (error && error.message) || String(error),
      stack: String((error && error.stack) || '')
    };
  } else {
    serialized = fusionSerialize(result, allowFunctions !== false);
  }
  fusionSendWs(sender, FUSION_RESPONSE_CHANNEL, [token, errObj, error ? null : serialized]);
}

function fusionInvokeUiFunction(fnId, args) {
  return new Promise((resolve, reject) => {
    const sender = fusionUiSender;
    if (!sender || sender.isDestroyed()) {
      reject(new Error('Native UI is not available'));
      return;
    }
    const token = 'simcall_' + crypto.randomUUID();
    const timer = setTimeout(() => {
      if (!fusionPendingCalls.has(token)) return;
      fusionPendingCalls.delete(token);
      reject(new Error('Timed out waiting for native UI'));
    }, 15000);
    fusionPendingCalls.set(token, { resolve, reject, timer });
    fusionSendWs(sender, FUSION_UI_FN_CHANNEL, {
      func: fnId,
      args: fusionSerialize(Array.isArray(args) ? args : [args], true),
      token
    });
  });
}

function fusionHandleResponse(sender, payload) {
  if (!Array.isArray(payload)) return;
  const [token, error, result] = payload;
  const pending = fusionPendingCalls.get(token);
  if (!pending) return;
  fusionPendingCalls.delete(token);
  clearTimeout(pending.timer);
  if (error) {
    const err = new Error((error && error.message) || 'Native UI call failed');
    if (error && error.name) err.name = error.name;
    pending.reject(err);
  } else {
    pending.resolve(fusionDeserialize(result));
  }
}

function fusionNotifySubscribers() {
  if (!fusionSubscribers.length) return;
  const snapshot = fusionClone(fusionLoadProfile());
  for (const notify of fusionSubscribers.slice()) {
    try {
      Promise.resolve(notify(snapshot)).catch(err => {
        console.error('[Exodus Test] native profile subscriber failed:', errMsg(err));
      });
    } catch (err) {
      console.error('[Exodus Test] native profile subscriber failed:', errMsg(err));
    }
  }
}

function fusionOpenChannel(conf) {
  const name = String((conf && (conf.channelName || conf.type)) || ('channel_' + fusionChannels.size));
  let state = fusionChannels.get(name);
  if (!state) {
    state = { name, latest: 0, processed: 0, processOne: null, pending: Promise.resolve() };
    fusionChannels.set(name, state);
  }
  if (conf && typeof conf.processOne === 'function') state.processOne = conf.processOne;
  return {
    push: entry => {
      state.latest += 1;
      const sequence = state.latest;
      state.pending = state.pending.then(async () => {
        try {
          if (state.processOne) await state.processOne(entry, sequence);
        } catch (err) {
          console.error('[Exodus Test] native channel ' + name + ' failed:', errMsg(err));
        } finally {
          state.processed = sequence;
        }
      });
      return undefined;
    },
    awaitProcessed: () => state.pending.then(() => undefined)
  };
}

async function fusionInvokeMethod(func, args) {
  switch (func) {
    case 'getProfile':
      return fusionClone(fusionLoadProfile());
    case 'mergeProfile': {
      const patch = args[0];
      if (!fusionIsPlainObject(patch)) throw new Error('mergeProfile expects an object');
      fusionDeepMerge(fusionLoadProfile(), patch);
      fusionSaveProfile();
      setImmediate(() => fusionNotifySubscribers());
      return undefined;
    }
    case 'subscribe': {
      if (typeof args[0] === 'function') fusionSubscribers.push(args[0]);
      return undefined;
    }
    case 'channel':
      return fusionOpenChannel(fusionIsPlainObject(args[0]) ? args[0] : {});
    case 'recordLogin':
    case 'logout':
    case 'clearStorage':
      return undefined;
    default:
      throw new Error('Unsupported native profile method: ' + func);
  }
}

function fusionHandleCall(sender, payload) {
  const { func, args, token } = payload || {};
  let decoded = [];
  try {
    const raw = fusionDeserialize(args);
    decoded = Array.isArray(raw) ? raw : (raw === undefined ? [] : [raw]);
  } catch (err) {
    fusionSendRpcResponse(sender, token, err, null);
    return;
  }
  Promise.resolve()
    .then(() => fusionInvokeMethod(String(func || ''), decoded))
    .then(
      result => fusionSendRpcResponse(sender, token, null, result, true),
      err => fusionSendRpcResponse(sender, token, err, null, true)
    );
}

function fusionHandleLocalFnCall(sender, payload) {
  const { func, args, token } = payload || {};
  const fn = fusionOutFunctions.get(String(func || ''));
  if (typeof fn !== 'function') {
    fusionSendRpcResponse(sender, token, new Error('Unknown native callback: ' + func), null, false);
    return;
  }
  let decoded = [];
  try {
    const raw = fusionDeserialize(args);
    decoded = Array.isArray(raw) ? raw : (raw === undefined ? [] : [raw]);
  } catch (err) {
    fusionSendRpcResponse(sender, token, err, null, false);
    return;
  }
  Promise.resolve()
    .then(() => fn(...decoded))
    .then(
      result => fusionSendRpcResponse(sender, token, null, result, false),
      err => fusionSendRpcResponse(sender, token, err, null, false)
    );
}

function fusionOnTargetSend(event, message) {
  if (!message || typeof message !== 'object' || message.target !== 'network') return;
  const sender = event && event.sender;
  const channel = message.channel;
  if (channel === 'network-ui-handshake') {
    if (message.payload === 'reach') {
      if (sender) fusionUiSender = sender;
      fusionSendWs(sender, 'network-ui-handshake', 'grasp');
    }
    return;
  }
  if (channel === FUSION_CALL_CHANNEL) {
    if (sender) fusionUiSender = sender;
    fusionHandleCall(sender, message.payload);
    return;
  }
  if (channel === FUSION_LOCAL_FN_CHANNEL) {
    if (sender) fusionUiSender = sender;
    fusionHandleLocalFnCall(sender, message.payload);
    return;
  }
  if (channel === FUSION_RESPONSE_CHANNEL) {
    fusionHandleResponse(sender, message.payload);
    return;
  }
  if (typeof channel === 'string' && channel.startsWith('electron-rpc-broadcast:')) {
    console.warn('[Exodus Test] unhandled native RPC channel:', channel);
  }
}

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

function initUpdater() {
  try {
    if (!updaterFactory) throw updaterLoadError || new Error('sim-updater module unavailable');
    simUpdater = updaterFactory({
      getStateDir: () => STATE_DIR,
      getDataDir: () => app.getPath('userData'),
      broadcast
    });
    simUpdater.start();
  } catch (err) {
    console.error('[Exodus Test] updater init failed:', err && err.message ? err.message : err);
    simUpdater = null;
  }
}

function init() {
  STATE_DIR = path.join(app.getPath('userData'), 'exodus-sim');
  STATE_FILE = path.join(STATE_DIR, 'simulation.json');
  MARKET_CACHE_FILE = path.join(STATE_DIR, 'market-cache.json');
  FIAT_FX_FILE = path.join(STATE_DIR, 'fiat-fx.json');
  HISTORY_CACHE_FILE = path.join(STATE_DIR, 'history-cache.json');
  IDENTITY_FILE = path.join(STATE_DIR, 'identity.json');
  NETWORK_CACHE_FILE = path.join(STATE_DIR, 'network-cache.json');
  FUSION_PROFILE_FILE = path.join(STATE_DIR, 'fusion-profile.json');
  const relayOverride = String(process.env.EXODUS_TEST_RELAY_DIR || '').trim();
  RELAY_DIR = relayOverride
    ? path.resolve(relayOverride)
    : path.join(app.getPath('appData'), 'ExodusTest', 'relay');

  if (!assertIsolated()) return;

  fs.mkdirSync(STATE_DIR, { recursive: true });
  ipcMain.on('ipc:target:send', fusionOnTargetSend);
  initPeerNetwork();
  initUpdater();
  const loadedState = readState();
  if (creditLegacyPendingIncoming(loadedState)) writeState(loadedState);
  // Confirm any pending incoming transfers and execute any scheduled buys
  // that matured while the app was closed, then keep timers armed for the rest.
  confirmDueTransactions();
  schedulePendingTimer();
  try { deliverDueOwnTransfers(); } catch (err) { /* ignore */ }
  scheduleOwnTransferTimer();
  try { executeDueScheduledBuys(); } catch (err) { /* ignore */ }
  scheduleScheduledBuysTimer();
  // Release any automatic unbonding positions that matured while closed,
  // then keep the timer armed for future maturities.
  try { releaseDueUnstakes(); } catch (err) { /* ignore */ }
  scheduleUnstakingTimer();

  // Seed memory from disk caches before the first window asks for data.
  loadMarketCache();
  loadFiatFxCache();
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
    for (const { ledger } of allStateLedgers(bootState)) {
      for (const ev of ledger.stakingEvents || []) {
        const tm = new Date(ev.date).getTime();
        if (Number.isFinite(tm) && tm < earliest) earliest = tm;
        addName(ev.assetName);
      }
      for (const [name, v] of Object.entries(ledger.holdings || {})) { if (v > 0) addName(name); }
      for (const [name, pos] of Object.entries(ledger.staking || {})) { if (pos && pos.staked > 0) addName(name); }
    }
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
    refreshFiatFx(false);
    refreshHistory(false);
    return {
      state: readState(),
      market: lastMarket,
      history: lastHistory,
      status: marketStatus,
      fx: lastFiatFx,
      fxStatus: fiatFxStatus,
      network: buildNetworkSnapshot(),
      update: simUpdater ? simUpdater.getPublicStatus() : null
    };
  });

  ipcMain.handle('sim:v2:action', async (event, name, payload) => {
    const url = event && event.sender ? event.sender.getURL() : '';
    if (url && !url.startsWith('file:')) throw new Error('Simulation IPC is restricted to the local app.');
    if (name === 'getUpdateStatus') {
      return { ok: true, update: simUpdater ? simUpdater.getPublicStatus() : null };
    }
    if (name === 'checkForUpdates') {
      if (!simUpdater) return { ok: false, error: 'Updater unavailable' };
      const update = await simUpdater.checkForUpdates('renderer');
      return { ok: true, update };
    }
    const fn = actions[name];
    if (typeof fn !== 'function') return { ok: false, error: 'Unknown simulation action: ' + name };
    try {
      return await fn(payload);
    } catch (err) {
      console.error('[Exodus Test] action ' + name + ' failed:', err);
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  });

  // Immediate refresh when the app regains focus.
  app.on('browser-window-focus', () => {
    refreshMarket(false);
    refreshFiatFx(false);
    triggerGithubFocusRefresh();
    try { if (simUpdater) simUpdater.onFocus(); } catch (_) {}
  });

  // First fetch + continuous live polling.
  refreshMarket(true);
  refreshFiatFx(false);
  fiatFxTimer = setInterval(() => refreshFiatFx(false), 30 * 60e3);
  refreshHistory(false);
  marketTimer = setInterval(() => refreshMarket(false), 8000);
  historyTimer = setInterval(() => refreshHistory(false), 12 * 60e3);

  console.log(`[Exodus Test] simulation data: ${STATE_FILE}`);
  console.log('[Exodus Test] live prices: CoinGecko + CoinPaprika + Binance for all 155 tickers.');
  console.log('[Exodus Test] charts: Binance klines with instant synthetic coverage for every ticker.');
  console.log('[Exodus Test] renderer network requests are blocked; no real transactions are possible.');
}

app.on('will-quit', () => {
  try { if (simUpdater) simUpdater.stop(); } catch (_) {}
  if (marketTimer) clearInterval(marketTimer);
  if (fiatFxTimer) clearInterval(fiatFxTimer);
  if (historyTimer) clearInterval(historyTimer);
  if (pendingTimer) clearTimeout(pendingTimer);
  if (ownTransferTimer) clearTimeout(ownTransferTimer);
  if (scheduledBuyTimer) clearTimeout(scheduledBuyTimer);
  if (unstakeTimer) clearTimeout(unstakeTimer);
  if (historySaveTimer) clearTimeout(historySaveTimer);
  if (relayTimer) clearInterval(relayTimer);
  if (relayDeliverTimer) clearTimeout(relayDeliverTimer);
  if (githubTimer) clearInterval(githubTimer);
  if (githubDeliverTimer) clearTimeout(githubDeliverTimer);
});

if (app.isReady()) {
  init();
} else {
  app.once('ready', init);
}
