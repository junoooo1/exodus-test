'use strict';

/*
 * Exodus Test - renderer simulation bridge.
 *
 * Loaded only by the isolated Exodus Test copy. It connects the native Exodus
 * UI to the simulation state and live market data owned by the main process
 * (see sim-main.js). Nothing here talks to the network directly, and no real
 * transaction can ever be created or broadcast.
 */
(function () {
  if (window.__exodusTestSimLoaded) return;
  window.__exodusTestSimLoaded = true;

  var ipc = window.exodusPreload && window.exodusPreload.ipcRenderer;
  if (!ipc) {
    console.warn('[Exodus Test] preload IPC is unavailable; simulation layer disabled.');
    return;
  }

  /* ----------------------------------------------------------------------- */
  /* Small helpers                                                           */
  /* ----------------------------------------------------------------------- */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function num(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback);
  }

  function h(tag, props) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k === 'style') node.setAttribute('style', v);
        else if (k === 'dataset') Object.keys(v).forEach(function (dk) { node.dataset[dk] = v[dk]; });
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'disabled' || k === 'readOnly' || k === 'checked' || k === 'selected' || k === 'hidden' ||
                 k === 'value' || k === 'type' || k === 'placeholder' || k === 'min' || k === 'max' || k === 'step' ||
                 k === 'spellcheck' || k === 'autocomplete' || k === 'tabIndex') {
          try { node[k] = v; } catch (e) { node.setAttribute(k, String(v)); }
        } else {
          node.setAttribute(k, String(v));
        }
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) {
        child.forEach(function (c) {
          if (c === null || c === undefined || c === false) return;
          node.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
        });
      } else {
        node.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
      }
    }
    return node;
  }

  function amountToString(n) {
    var v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    var s = v.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    return s || '0';
  }

  function parseAmount(v) {
    var s = String(v === null || v === undefined ? '' : v).trim().replace(/,/g, '');
    if (!s) return NaN;
    var n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  }

  function fmtUsd(v, forceDigits) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '$0.00';
    var abs = Math.abs(n);
    var digits = typeof forceDigits === 'number' ? forceDigits : (abs > 0 && abs < 0.01 ? 4 : 2);
    return (n < 0 ? '-$' : '$') + abs.toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  }

  function shortId(id) {
    var s = String(id || '');
    if (s.length <= 18) return s;
    return s.slice(0, 10) + '\u2026' + s.slice(-6);
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function toLocalInput(date) {
    var d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fromLocalInput(v) {
    if (!v) return new Date().toISOString();
    var d = new Date(v);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }

  function dateParts(iso) {
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { date: String(iso || '').slice(0, 10), time: '' };
    try {
      return {
        date: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        time: d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
      };
    } catch (e) {
      return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) };
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Random realistic chain ids / addresses (mirrors sim-main.js)             */
  /* ----------------------------------------------------------------------- */

  var HEX = '0123456789abcdef';
  var B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  var B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

  function randFrom(alphabet, length) {
    var bytes = new Uint8Array(length);
    window.crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
  }
  function randHex(bytes) {
    var b = new Uint8Array(bytes);
    window.crypto.getRandomValues(b);
    var out = '';
    for (var i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
    return out;
  }
  function chainKind(assetName) {
    var n = String(assetName || '').toLowerCase();
    if (n === 'bitcoin') return 'bitcoin';
    if (n === 'litecoin') return 'litecoin';
    if (n === 'dogecoin') return 'dogecoin';
    if (n === 'solana') return 'solana';
    if (n === 'ripple') return 'ripple';
    if (n === 'cardano') return 'cardano';
    if (n === 'cosmos') return 'cosmos';
    if (n === 'polkadot') return 'polkadot';
    if (n === 'tronmainnet') return 'tron';
    if (n.indexOf('evm') === 0 || n === 'ethereum' || n === 'basemainnet' || n === 'optimism' ||
        n === 'avalanchec' || n === 'bsc' || n === 'matic' || n === 'polygon' ||
        n === 'tetherusd' || n === 'usdcoin' || n.indexOf('usdc_') === 0 || n.indexOf('usdt_') === 0 ||
        n.indexOf('usdcoin_') === 0 || n.indexOf('tetherusd_') === 0) return 'evm';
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
      case 'evm': return '0x' + randHex(20);
      case 'bitcoin': return 'bc1q' + randFrom(B32, 38);
      case 'litecoin': return 'ltc1q' + randFrom(B32, 38);
      case 'dogecoin': return 'D' + randFrom(B58, 33);
      case 'solana': return randFrom(B58, 44);
      case 'ripple': return 'r' + randFrom(B58, 33);
      case 'cardano': return 'addr1q' + randFrom('abcdefghijklmnopqrstuvwxyz0123456789', 52);
      case 'cosmos': return 'cosmos1' + randFrom(B32, 38);
      case 'polkadot': return '1' + randFrom(B58, 46);
      case 'tron': return 'T' + randFrom(B58, 33);
      default: return randHex(32);
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Asset metadata                                                          */
  /* ----------------------------------------------------------------------- */

  var RAW_ASSETS = [
    { name: 'bitcoin', label: 'Bitcoin', ticker: 'BTC' },
    { name: 'ethereum', label: 'Ethereum (Mainnet)', ticker: 'ETH' },
    { name: 'basemainnet', label: 'Ethereum (Base)', ticker: 'ETH' },
    { name: 'solana', label: 'Solana', ticker: 'SOL' },
    { name: 'litecoin', label: 'Litecoin', ticker: 'LTC' },
    { name: 'dogecoin', label: 'Dogecoin', ticker: 'DOGE' },
    { name: 'tetherusd', label: 'Tether USD', ticker: 'USDT' },
    { name: 'usdc_avalanchec_185c8bd7', label: 'USD Coin (Avalanche)', ticker: 'USDC' },
    { name: 'ripple', label: 'XRP', ticker: 'XRP' },
    { name: 'avalanchec', label: 'Avalanche', ticker: 'AVAX' },
    { name: 'bsc', label: 'BNB', ticker: 'BNB' },
    { name: 'cardano', label: 'Cardano', ticker: 'ADA' },
    { name: 'cosmos', label: 'Cosmos', ticker: 'ATOM' },
    { name: 'polkadot', label: 'Polkadot', ticker: 'DOT' },
    { name: 'matic', label: 'Polygon (POL)', ticker: 'POL' },
    { name: 'polygon', label: 'Polygon (MATIC)', ticker: 'MATIC' },
    { name: 'tronmainnet', label: 'Tron', ticker: 'TRX' }
  ];
  var RAW_BY_NAME = {};
  RAW_ASSETS.forEach(function (a) { RAW_BY_NAME[a.name] = a; });

  // Raw Exodus assets that make up the combined ETH balance (and fee balance).
  var ETH_KEYS = ['ethereum', 'basemainnet', 'aurora', 'ethereumarbnova', 'ethereumarbone', 'evm0xe708', 'optimism'];

  /* ----------------------------------------------------------------------- */
  /* Simulation runtime                                                      */
  /* ----------------------------------------------------------------------- */

  var SIM = {
    ready: false,
    applying: false,
    state: null,
    market: null,
    history: null,
    status: null,
    lastSig: { prices: null, holdings: null, tx: null, history: null, enabled: null, catalog: null },
    catalog: { sig: null },
    balTouched: {},
    txNotify: { initialized: false, bootedAt: 0, pending: {}, confirmed: {}, scheduled: false },
    add: {
      open: false,
      editingId: null,
      dirty: { txid: false, from: false, to: false },
      usdMode: false,
      tab: 'transactions',
      balanceDraft: {},
      balanceDirty: {},
      balanceSearch: '',
      balanceOnlyHeld: false,
      balanceSort: 'held',
      selectedBalanceAsset: null,
      txSearch: '',
      txFilter: 'all',
      assetMenuOpen: false
    },
    addEls: null,
    nativeSendPending: false,
    fees: {
      installed: false,
      liveReady: false,
      H: null,
      wr: null,
      base: null,
      mult: {},
      timer: null,
      lastDispatch: 0
    },
    chart: { wrapEl: null, labelEl: null, assetKey: '', userCollapsed: false, lastAutoClick: 0 },
    reconcileTimer: null,
    reconcileScheduled: false,
    domDebounce: null,
    lastFocusRefresh: 0
  };

  function getAssets() {
    try { return (window.selectors.assets.all(window.store.getState()) || {}); } catch (e) { return {}; }
  }

  function getAvailableAssets() {
    try {
      if (window.selectors.availableAssets && typeof window.selectors.availableAssets.all === 'function') {
        return window.selectors.availableAssets.all(window.store.getState()) || {};
      }
    } catch (e) { /* ignore */ }
    return getAssets();
  }

  function assetCombinedNames(a) {
    if (!a) return [];
    var raw = a.combinedAssetNames || a.combinedAssets || [];
    var out = [];
    if (Array.isArray(raw)) {
      for (var i = 0; i < raw.length; i++) {
        var x = raw[i];
        var n = typeof x === 'string' ? x : (x && (x.name || x.assetName));
        if (n) {
          n = String(n).toLowerCase();
          if (out.indexOf(n) === -1) out.push(n);
        }
      }
    }
    return out;
  }

  function isCombinedAsset(a) {
    if (!a) return false;
    if (a.assetType === 'MULTI_NETWORK_ASSET' || a.isCombined === true) return true;
    return assetCombinedNames(a).length > 0;
  }

  function findCombinedAssetByKey(key) {
    var k = String(key || '').trim().toLowerCase();
    if (!k) return null;
    var assets = getAssets();
    if (assets[k] && isCombinedAsset(assets[k])) return assets[k];
    var keys = Object.keys(assets);
    for (var i = 0; i < keys.length; i++) {
      var a = assets[keys[i]];
      if (!isCombinedAsset(a)) continue;
      if (assetCombinedNames(a).indexOf(k) !== -1) return a;
    }
    return null;
  }

  function combinedCandidateNames(combined) {
    var out = [];
    var raw = assetCombinedNames(combined);
    var assets = getAssets();
    for (var i = 0; i < raw.length; i++) {
      var name = raw[i];
      if (assets[name] || RAW_BY_NAME[name]) out.push(name);
    }
    return out;
  }

  function preferredCombinedNetwork(combined, preferredKey) {
    var names = combinedCandidateNames(combined);
    if (!names.length) return null;
    var av = getAvailableAssets();
    var pref = String(preferredKey || '').trim().toLowerCase();
    var best = names[0];
    var bestQty = holdingOf(best);
    for (var i = 1; i < names.length; i++) {
      var name = names[i];
      var qty = holdingOf(name);
      var better = false;
      if (Math.abs(qty - bestQty) > 1e-12) better = qty > bestQty;
      else if (name === pref && best !== pref) better = true;
      else if (best !== pref) {
        var aAv = !!av[name];
        var bAv = !!av[best];
        if (aAv !== bAv) better = aAv;
      }
      if (better) { best = name; bestQty = qty; }
    }
    return best;
  }

  function networkLabelForAsset(a) {
    var displayName = String(a.displayName || a.name || '');
    var net = String(a.displayNetworkName || '').trim();
    if (net) return net.toLowerCase() === displayName.toLowerCase() ? 'Mainnet' : net;
    var nt = String(a.displayNetworkTicker || '').trim();
    if (nt) return nt;
    return String(a.displayTicker || a.ticker || a.name || '');
  }

  function refreshAssetCatalog(rebuildUi) {
    var assets = getAssets();
    var keys = Object.keys(assets);
    if (keys.length < 30) return false;
    var entries = [];
    for (var i = 0; i < keys.length; i++) {
      var a = assets[keys[i]];
      if (!a || !a.name) continue;
      if (isCombinedAsset(a)) continue;
      entries.push(a);
    }
    if (entries.length < 30) return false;
    var counts = {};
    for (var c = 0; c < entries.length; c++) {
      var baseName = String(entries[c].displayName || entries[c].name);
      counts[baseName] = (counts[baseName] || 0) + 1;
    }
    var list = entries.map(function (a) {
      var base = String(a.displayName || a.name);
      var label = counts[base] > 1 ? base + ' (' + networkLabelForAsset(a) + ')' : base;
      var ticker = String(a.displayTicker || a.ticker || '');
      return { name: a.name, label: label, ticker: ticker };
    });
    list.sort(function (a, b) {
      var c = a.label.localeCompare(b.label, 'en', { sensitivity: 'base' });
      if (c !== 0) return c;
      c = a.ticker.localeCompare(b.ticker, 'en', { sensitivity: 'base' });
      if (c !== 0) return c;
      return a.name.localeCompare(b.name);
    });
    var sig = list.map(function (a) { return a.name + '\u0001' + a.label + '\u0001' + a.ticker; }).join('\u0002');
    if (sig === SIM.catalog.sig) return false;
    RAW_ASSETS = list;
    RAW_BY_NAME = {};
    list.forEach(function (a) { RAW_BY_NAME[a.name] = a; });
    SIM.catalog.sig = sig;
    if (rebuildUi !== false && SIM.addEls) rebuildCatalogUi();
    else if (SIM.add.open) renderAddDynamic();
    return true;
  }

  function rebuildCatalogUi() {
    var els = SIM.addEls;
    if (!els) return;
    var prevAsset = els.assetSel ? els.assetSel.value : '';
    if (els.assetSel) {
      while (els.assetSel.firstChild) els.assetSel.removeChild(els.assetSel.firstChild);
      buildAssetSelect(els.assetSel);
      var keep = prevAsset;
      if (!RAW_BY_NAME[keep]) {
        var active = findActiveAssetName();
        keep = RAW_BY_NAME[active] ? active : (RAW_ASSETS[0] ? RAW_ASSETS[0].name : '');
      }
      if (keep) els.assetSel.value = keep;
    }
    if (SIM.state) {
      renderTxList();
      syncBalanceInputs(false);
    }
    updateAddUsd();
  }

  function marketEntryForTicker(ticker) {
    if (!SIM.market || !SIM.market.prices) return null;
    var p = SIM.market.prices;
    var t = String(ticker || '').trim().toUpperCase();
    if (!t) return null;
    if (p[t] && num(p[t].price) > 0) return p[t];
    var aliases = {
      MATIC: 'POL', POL: 'MATIC',
      BTCT: 'BTC', BTCR: 'BTC', RBTC: 'BTC', TESTADA: 'ADA',
      'USDT.E': 'USDT', FUSDT: 'USDT', MSOL: 'SOL', STSOL: 'SOL', STMATIC: 'POL'
    };
    var al = aliases[t];
    if (al && p[al] && num(p[al].price) > 0) return p[al];
    if (t === 'USDT' && p.USDC && num(p.USDC.price) > 0) return p.USDC;
    return null;
  }

  function priceForTicker(ticker) {
    var entry = marketEntryForTicker(ticker);
    return entry ? num(entry.price) : null;
  }

  function tickerForRawAsset(name) {
    var meta = RAW_BY_NAME[name];
    if (meta) return meta.ticker;
    var a = getAssets()[name];
    return a ? String(a.displayTicker || a.ticker || '') : '';
  }

  function priceForRawAsset(name) {
    return priceForTicker(tickerForRawAsset(name));
  }

  function priceForAsset(name) {
    var a = getAssets()[name];
    if (!a) return priceForTicker(tickerForRawAsset(name));
    return priceForTicker(a.displayTicker || a.ticker || '');
  }

  function holdingOf(name) {
    return SIM.state && SIM.state.holdings ? num(SIM.state.holdings[name], 0) : 0;
  }

  function ethHeld() {
    var total = 0;
    for (var i = 0; i < ETH_KEYS.length; i++) total += holdingOf(ETH_KEYS[i]);
    return total;
  }

  function portfolioTotalUsd() {
    if (!SIM.state || !SIM.state.holdings) return 0;
    var total = 0;
    Object.keys(SIM.state.holdings).forEach(function (name) {
      var qty = num(SIM.state.holdings[name], 0);
      if (qty <= 0) return;
      var p = priceForAsset(name);
      if (p !== null) total += qty * p;
    });
    return total;
  }

  /* ----------------------------------------------------------------------- */
  /* Native store injection                                                  */
  /* ----------------------------------------------------------------------- */

  function seriesToMap(series) {
    var m = new Map();
    if (!Array.isArray(series)) return m;
    for (var i = 0; i < series.length; i++) {
      var point = series[i];
      if (!Array.isArray(point) || point.length < 2) continue;
      var t = Number(point[0]);
      var p = Number(point[1]);
      if (Number.isFinite(t) && Number.isFinite(p) && p > 0) m.set(t, p);
    }
    return m;
  }

  function dispatchRates(s) {
    if (!SIM.market || !SIM.market.prices) return false;
    var assets;
    try { assets = window.selectors.assets.all(s) || {}; } catch (e) { return false; }
    var prices = SIM.market.prices;
    var ratesUSD = {};
    Object.keys(assets).forEach(function (name) {
      var a = assets[name];
      if (!a) return;
      var entry = marketEntryForTicker(a.displayTicker || '') || marketEntryForTicker(a.ticker || '');
      if (!entry) return;
      var p = num(entry.price);
      if (!(p > 0)) return;
      ratesUSD[a.ticker] = {
        price: p,
        priceUSD: p,
        ticker: a.ticker,
        change24: num(entry.change24, 0),
        invalid: false
      };
    });
    Object.keys(prices).forEach(function (ticker) {
      var entry = prices[ticker];
      if (!entry) return;
      var p = num(entry.price);
      if (!(p > 0)) return;
      var key = String(ticker).toUpperCase();
      if (!ratesUSD[key]) {
        ratesUSD[key] = {
          price: p,
          priceUSD: p,
          ticker: key,
          change24: num(entry.change24, 0),
          invalid: false
        };
      }
    });
    if (!Object.keys(ratesUSD).length) return false;
    window.store.dispatch({ type: 'EVENT_RATES_RATES', payload: { USD: ratesUSD } });
    return true;
  }

  var BALANCE_FIELDS = [
    'total', 'balance', 'spendable', 'spendableBalance', 'unconfirmedSent', 'unconfirmedReceived',
    'unspendable', 'walletReserve', 'networkReserve', 'staking', 'staked', 'stakeable',
    'unstaking', 'unstaked', 'rewards', 'frozen'
  ];

  function mirrorBalanceNames() {
    var names = {};
    Object.keys(SIM.balTouched || {}).forEach(function (n) { names[n] = true; });
    if (SIM.state && SIM.state.holdings) {
      Object.keys(SIM.state.holdings).forEach(function (n) { names[n] = true; });
    }
    return names;
  }

  // Real Exodus' optimistic balance selector adds pending incoming transfers
  // on top of the optimistic balance for base EVM network assets. Incoming
  // simulated transfers are credited to holdings immediately and stay pending
  // (Receiving...) for ~60s, so subtract those pending amounts from the
  // optimistic balance here; native then adds them back once, keeping the
  // displayed wallet balance equal to the credited holding instead of doubling.
  function pendingNativeEvmBonusByAsset(assets) {
    var out = {};
    var txs = SIM.state && Array.isArray(SIM.state.transactions) ? SIM.state.transactions : [];
    if (!txs.length) return out;
    var fam = null;
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      fam = wr && wr(37);
    } catch (e) { fam = null; }
    for (var i = 0; i < txs.length; i++) {
      var t = txs[i];
      if (!t || t.status !== 'pending' || t.direction === 'out') continue;
      var amount = num(t.amount, 0);
      if (!(amount > 0)) continue;
      var a = assets[t.assetName];
      if (!a || !a.baseAsset) continue;
      var isEvm = false;
      if (fam && typeof fam.isFamily === 'function' && fam.ASSET_FAMILY) {
        isEvm = !!fam.isFamily({ asset: a, family: fam.ASSET_FAMILY.EVM });
      } else {
        var family = (a.api && a.api.features && a.api.features.family) ||
          (a.baseAsset.api && a.baseAsset.api.features && a.baseAsset.api.features.family);
        isEvm = family === 'evm';
      }
      if (!isEvm) continue;
      var isToken = fam && typeof fam.isFamilyToken === 'function' && fam.ASSET_FAMILY
        ? !!fam.isFamilyToken({ asset: a, family: fam.ASSET_FAMILY.EVM })
        : (a.name !== a.baseAsset.name);
      if (isToken) continue;
      out[t.assetName] = (out[t.assetName] || 0) + amount;
    }
    return out;
  }

  function dispatchBalances(s) {
    if (!SIM.state || !SIM.state.holdings) return false;
    var s0 = s.balances && s.balances.exodus_0;
    if (!s0 || !s0.data) return false;
    var assets;
    try { assets = window.selectors.assets.all(s) || {}; } catch (e) { return false; }
    var balData = Object.assign({}, s0.data);
    var opt0 = s.optimisticBalances && s.optimisticBalances.exodus_0;
    var optData = Object.assign({}, opt0 && opt0.data ? opt0.data : {});
    var changed = false;
    var names = mirrorBalanceNames();
    var pendingBonus = pendingNativeEvmBonusByAsset(assets);

    Object.keys(names).forEach(function (name) {
      var qty = num(SIM.state.holdings[name], 0);
      var a = assets[name];
      if (!a || !a.currency) return;
      var unit = a.currency;
      var amt;
      try {
        amt = unit.parse(amountToString(qty) + ' ' + unit.defaultUnit.unitName);
      } catch (e) {
        try { amt = unit.defaultUnit(qty); } catch (e2) { return; }
      }
      var zero = unit.ZERO;
      var b = Object.assign({}, balData[name] || {});
      for (var i = 0; i < BALANCE_FIELDS.length; i++) {
        var f = BALANCE_FIELDS[i];
        if (f in b) b[f] = zero;
      }
      ['total', 'balance', 'spendable', 'spendableBalance'].forEach(function (f) { b[f] = amt; });
      balData[name] = b;
      var optAmt = amt;
      var bonus = num(pendingBonus[name], 0);
      if (bonus > 0) {
        var optQty = Math.max(0, qty - bonus);
        try {
          optAmt = unit.parse(amountToString(optQty) + ' ' + unit.defaultUnit.unitName);
        } catch (e3) {
          try { optAmt = unit.defaultUnit(optQty); } catch (e4) { optAmt = amt; }
        }
      }
      optData[name] = { balance: optAmt };
      SIM.balTouched[name] = true;
      changed = true;
    });
    if (!changed) return false;

    window.store.dispatch({ type: 'EVENT_BALANCES_BALANCES', payload: { balances: { exodus_0: balData } } });
    window.store.dispatch({ type: 'EVENT_BALANCES_HASBALANCE', payload: true });
    window.store.dispatch({ type: 'EVENT_OPTIMISTICBALANCES_OPTIMISTICBALANCES', payload: { balances: { exodus_0: optData } } });
    return true;
  }

  function dispatchFiat(s) {
    if (!SIM.state || !SIM.state.holdings || !SIM.market || !SIM.market.prices) return false;
    var b0 = s.balances && s.balances.exodus_0 && s.balances.exodus_0.data;
    var C = b0 && b0.bitcoin && b0.bitcoin.total && b0.bitcoin.total.constructor;
    if (!C || typeof C.create !== 'function') return false;
    var usdUT;
    try { usdUT = window.selectors.locale.currencyUnitType(s); } catch (e) { return false; }
    if (!usdUT || !usdUT.defaultUnit) return false;
    var usd;
    try { usd = function (v) { return C.create(Math.max(0, v), usdUT.defaultUnit); }; } catch (e) { return false; }

    var assets = getAssets();
    var fb = {
      totals: {},
      byWalletAccount: { exodus_0: {} },
      byAssetSource: { exodus_0: {} },
      byBaseAssetSource: { exodus_0: {} },
      byAsset: {}
    };
    var total = 0;
    Object.keys(SIM.state.holdings).forEach(function (name) {
      var qty = num(SIM.state.holdings[name], 0);
      if (qty <= 0) return;
      var p = priceForAsset(name);
      if (p === null) return;
      var val = qty * p;
      total += val;
      try {
        fb.byAsset[name] = { balance: usd(val) };
        fb.byAssetSource.exodus_0[name] = { balance: usd(val) };
        var base = (assets[name] && assets[name].baseAssetName) || name;
        var prev = fb.byBaseAssetSource.exodus_0[base]
          ? fb.byBaseAssetSource.exodus_0[base].balance.toDefaultNumber() : 0;
        fb.byBaseAssetSource.exodus_0[base] = { balance: usd(prev + val) };
      } catch (e) { /* skip malformed asset */ }
    });
    fb.totals = { balance: usd(total) };
    fb.byWalletAccount.exodus_0 = { balance: usd(total) };

    window.store.dispatch({ type: 'EVENT_FIATBALANCES_FIATBALANCES', payload: { balances: fb } });
    window.store.dispatch({ type: 'EVENT_FIATBALANCES_OPTIMISTICFIATBALANCES', payload: { balances: fb } });
    return true;
  }

  function historySymbolForAsset(a) {
    if (!SIM.history || !SIM.history.bySymbol) return null;
    var maps = SIM.history.bySymbol;
    var dt = String(a && (a.displayTicker || '') || '').trim().toUpperCase();
    var nt = String(a && (a.ticker || '') || '').trim().toUpperCase();
    if (dt && maps[dt]) return dt;
    if (nt && maps[nt]) return nt;
    var aliases = {
      MATIC: 'POL', POL: 'MATIC',
      BTCT: 'BTC', BTCR: 'BTC', RBTC: 'BTC', TESTADA: 'ADA',
      'USDT.E': 'USDT', FUSDT: 'USDT', MSOL: 'SOL', STSOL: 'SOL', STMATIC: 'POL'
    };
    var al = aliases[dt] || aliases[nt];
    return al && maps[al] ? al : null;
  }

  function dispatchHistory(s) {
    if (!SIM.history || !SIM.history.bySymbol) return false;
    var bySym = SIM.history.bySymbol;
    var maps = {};
    Object.keys(bySym).forEach(function (sym) {
      var hh = bySym[sym];
      if (!hh) return;
      maps[String(sym).toUpperCase()] = {
        minutely: seriesToMap(hh.minutely),
        hourly: seriesToMap(hh.hourly),
        daily: seriesToMap(hh.daily)
      };
    });
    var assets = getAssets();
    var hr = {}, dy = {}, mn = {};
    var count = 0;
    Object.keys(assets).forEach(function (name) {
      var a = assets[name];
      if (!a) return;
      var sym = historySymbolForAsset(a);
      if (!sym || !maps[sym]) return;
      hr[name] = maps[sym].hourly;
      dy[name] = maps[sym].daily;
      mn[name] = maps[sym].minutely;
      count++;
    });
    if (!count) return false;
    window.store.dispatch({
      type: 'EVENT_MARKETHISTORY_MARKETHISTORY',
      payload: { data: { USD: { hourly: hr, daily: dy, minutely: mn } } }
    });
    return true;
  }

  function dispatchTxLog(s) {
    if (!SIM.state || !Array.isArray(SIM.state.transactions)) return false;
    var tx0 = s.txLog && s.txLog.exodus_0;
    if (!tx0 || !tx0.data) return false;
    var existing = tx0.data;
    var proto = existing.bitcoin || existing[Object.keys(existing)[0]];
    if (!proto || typeof proto.constructor.fromArray !== 'function') return false;
    var TxSet = proto.constructor;
    var assets = getAssets();
    var byAsset = {};

    SIM.state.transactions.forEach(function (t) {
      if (!t) return;
      var a = assets[t.assetName];
      if (!a || !a.currency) return;
      var curJson;
      try { curJson = a.currency.toJSON(); } catch (e) { return; }
      var unit = a.currency.defaultUnit.unitName;
      var date = new Date(t.date);
      var iso = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
      var isOut = t.direction === 'out';
      var isPending = t.status === 'pending';
      var amt = amountToString(t.amount);
      var json = {
        version: 1,
        txId: String(t.txId || ''),
        date: iso,
        confirmations: isPending ? 0 : 12,
        coinName: t.assetName,
        coinAmount: (isOut ? '-' : '') + amt + ' ' + unit,
        currencies: {}
      };
      json.currencies[t.assetName] = curJson;
      if (isOut) json.to = String(t.to || '');
      else json.from = [String(t.from || '')];
      if (!byAsset[t.assetName]) byAsset[t.assetName] = [];
      byAsset[t.assetName].push(json);
    });

    var data = {};
    Object.keys(existing).forEach(function (name) {
      data[name] = TxSet.fromArray(byAsset[name] || []);
    });
    Object.keys(byAsset).forEach(function (name) {
      if (!(name in data)) {
        try { data[name] = TxSet.fromArray(byAsset[name]); } catch (e) { /* ignore */ }
      }
    });

    window.store.dispatch({ type: 'EVENT_TXLOG_TXLOGS', payload: { value: { exodus_0: data } } });
    return true;
  }

  function enabledSignature(s) {
    try {
      var data = s && s.enabledAssets && s.enabledAssets.data;
      if (!data) return '';
      return Object.keys(data).filter(function (k) { return !!data[k]; }).sort().join(',');
    } catch (e) { return ''; }
  }

  function applyAll(force) {
    if (!SIM.ready || SIM.applying) return;
    if (!window.store || typeof window.store.getState !== 'function') return;
    var s = window.store.getState();
    if (!s) return;
    SIM.applying = true;
    try {
      var prices = SIM.market && SIM.market.prices ? SIM.market.prices : null;
      var pricesSig = null;
      if (prices) {
        var bits = [];
        Object.keys(prices).sort().forEach(function (k) { bits.push(k + ':' + prices[k].price + ':' + prices[k].change24); });
        pricesSig = bits.join('|');
      }
      var holdingsSig = SIM.state && SIM.state.holdings ? JSON.stringify(SIM.state.holdings) : null;
      var txSig = SIM.state && Array.isArray(SIM.state.transactions)
        ? JSON.stringify(SIM.state.transactions.map(function (t) {
          return [
            t.id, t.assetName, t.direction, t.amount, t.date, t.txId, t.from, t.to,
            t.status || '', t.confirmAt || '', t.confirmedAt || '',
            Number.isFinite(Number(t.appliedDelta)) ? Number(t.appliedDelta) : ''
          ];
        }))
        : null;
      var histSig = SIM.history && SIM.history.bySymbol ? String(SIM.history.fetchedAt || 0) + ':' + Object.keys(SIM.history.bySymbol).length : null;

      var needRates = force || (pricesSig !== null && pricesSig !== SIM.lastSig.prices);
      var needBalances = force || (holdingsSig !== null && holdingsSig !== SIM.lastSig.holdings);
      var needHistory = force || (histSig !== null && histSig !== SIM.lastSig.history);
      var needTx = force || (txSig !== null && txSig !== SIM.lastSig.tx);

      // 1) rates
      if (prices && needRates && SIM.state) {
        var fresh = window.store.getState();
        if (dispatchRates(fresh)) SIM.lastSig.prices = pricesSig;
      }
      // 2) balances (+ optimistic balances)
      if (SIM.state && needBalances) {
        if (dispatchBalances(window.store.getState())) SIM.lastSig.holdings = holdingsSig;
      }
      // 3) fiat values (always refreshed with latest prices / balances)
      if (SIM.state && SIM.market && SIM.market.prices) {
        dispatchFiat(window.store.getState());
      }
      // 4) market history Maps
      if (needHistory && SIM.history) {
        if (dispatchHistory(window.store.getState())) SIM.lastSig.history = histSig;
      }
      // 5) native transaction log
      if (SIM.state && needTx) {
        if (dispatchTxLog(window.store.getState())) SIM.lastSig.tx = txSig;
      }
    } catch (err) {
      console.warn('[Exodus Test] applyAll failed:', err && err.message ? err.message : err);
    } finally {
      SIM.applying = false;
    }
    if (force) {
      try { SIM.lastSig.enabled = enabledSignature(window.store.getState()); } catch (e) { /* ignore */ }
    }
    try { processIncomingNotifications(); } catch (e2) { /* ignore */ }
    runDomWork();
  }

  /* ----------------------------------------------------------------------- */
  /* Native DOM decoration                                                   */
  /* ----------------------------------------------------------------------- */

  // Native horizontal tabs show coin balances only. Make sure no injected USD
  // values remain in the tab bar.
  function removeInjectedTabFiat() {
    var stale = $$('.xt-tab-fiat');
    for (var i = 0; i < stale.length; i++) {
      if (stale[i].parentNode) stale[i].parentNode.removeChild(stale[i]);
    }
    var marked = $$('.has-xt-tab-fiat');
    for (var j = 0; j < marked.length; j++) marked[j].classList.remove('has-xt-tab-fiat');
  }

  function updateEthClass() {
    var funded = ethHeld() > 1e-12;
    if (document.documentElement) document.documentElement.classList.toggle('sim-eth-funded', funded);
    if (document.body) document.body.classList.toggle('sim-eth-funded', funded);
  }

  function hideOfflineNotice() {
    var banners = $$('.notification-banner');
    for (var i = 0; i < banners.length; i++) {
      var b = banners[i];
      if (/not connected to the internet/i.test(b.textContent || '') && b.getAttribute('data-xt-hidden') !== '1') {
        b.setAttribute('data-xt-hidden', '1');
      }
    }
  }

  function activeAssetKey() {
    try {
      var cur = document.querySelector('.wallet-navigation-item--current');
      if (cur && cur.id) return cur.id;
    } catch (e) { /* ignore */ }
    try { return localStorage.getItem('exodus:wallet:active-coin') || location.href; } catch (e2) { return location.href; }
  }

  function findChartLabel(wrap) {
    var labels = $$('.Label_l8ro1m2, .labelStyle_lhuplk4', wrap);
    for (var i = 0; i < labels.length; i++) {
      if (/price chart/i.test(labels[i].textContent || '')) return labels[i];
    }
    var divs = $$('div', wrap);
    for (var j = 0; j < divs.length; j++) {
      if (divs[j].children.length <= 2 && /^\s*price chart\s*$/i.test(divs[j].textContent || '')) return divs[j];
    }
    return null;
  }

  function chartIsExpanded(wrap) {
    var col = wrap.querySelector('[class*="collapse_"]');
    if (!col) return false;
    if (col.classList.contains('collapse_ceuh2pv')) return true;
    var r = col.getBoundingClientRect();
    return r.height > 30;
  }

  function updateChartAutoExpand() {
    var wrap = document.getElementById('wallet-asset-chart');
    if (!wrap) {
      SIM.chart.wrapEl = null;
      SIM.chart.labelEl = null;
      SIM.chart.userCollapsed = false;
      return;
    }
    var label = findChartLabel(wrap);
    if (!label) return;
    var key = activeAssetKey();
    if (SIM.chart.wrapEl !== wrap || SIM.chart.labelEl !== label || SIM.chart.assetKey !== key) {
      SIM.chart.wrapEl = wrap;
      SIM.chart.labelEl = label;
      SIM.chart.assetKey = key;
      SIM.chart.userCollapsed = false;
      SIM.chart.lastAutoClick = 0;
    }
    if (chartIsExpanded(wrap) || SIM.chart.userCollapsed) return;
    var now = Date.now();
    if (now - SIM.chart.lastAutoClick < 650) return;
    SIM.chart.lastAutoClick = now;
    try { label.click(); } catch (e) { /* ignore */ }
  }

  function runDomWork() {
    removeInjectedTabFiat();
    updateEthClass();
    hideOfflineNotice();
    updateChartAutoExpand();
  }

  function scheduleDomWork() {
    if (SIM.domDebounce) return;
    SIM.domDebounce = setTimeout(function () {
      SIM.domDebounce = null;
      runDomWork();
    }, 90);
  }

  /* ----------------------------------------------------------------------- */
  /* State drift reconciliation                                              */
  /* ----------------------------------------------------------------------- */

  function scheduleReconcile() {
    if (SIM.reconcileScheduled || SIM.applying || !SIM.ready) return;
    SIM.reconcileScheduled = true;
    setTimeout(function () {
      SIM.reconcileScheduled = false;
      reconcile();
    }, 220);
  }

  function toDefaultNumber(unit) {
    try {
      if (!unit) return NaN;
      if (typeof unit.toDefaultNumber === 'function') return Number(unit.toDefaultNumber());
      return Number(unit);
    } catch (e) { return NaN; }
  }

  function reconcile() {
    if (!SIM.ready || !SIM.state || SIM.applying) return;
    var need = false;
    try {
      var s = window.store.getState();
      var assets = window.selectors.assets.all(s) || {};
      var assetNames = Object.keys(assets);

      refreshAssetCatalog(true);

      if (enabledSignature(s) !== SIM.lastSig.enabled) need = true;

      // Rates must mirror live prices for every native asset ticker.
      if (SIM.market && SIM.market.prices) {
        var r = s.rates && s.rates.data && s.rates.data.USD;
        if (!r) need = true;
        else {
          for (var i = 0; i < assetNames.length; i++) {
            var a = assets[assetNames[i]];
            if (!a) continue;
            var entry = marketEntryForTicker(a.displayTicker || '') || marketEntryForTicker(a.ticker || '');
            if (!entry) continue;
            var wantPrice = num(entry.price);
            if (!(wantPrice > 0)) continue;
            var gotRate = r[a.ticker];
            if (!gotRate || !(num(gotRate.priceUSD) > 0)) { need = true; break; }
            if (Math.abs(num(gotRate.priceUSD) - wantPrice) > Math.max(1e-12, wantPrice * 1e-9)) { need = true; break; }
            var wantChange = num(entry.change24, 0);
            if (Math.abs(num(gotRate.change24, 0) - wantChange) > Math.max(1e-6, Math.abs(wantChange) * 1e-6)) { need = true; break; }
          }
        }
      }

      // Market history Maps must be populated for every asset.
      if (!need) {
        var hm = s.marketHistory && s.marketHistory.data && s.marketHistory.data.USD;
        var seriesSize = function (m) {
          if (!m) return 0;
          if (typeof m.size === 'number') return m.size;
          return Object.keys(m).length;
        };
        if (!hm || !hm.hourly || !hm.daily || !hm.minutely) need = true;
        else {
          for (var hi = 0; hi < assetNames.length; hi++) {
            var ha = assets[assetNames[hi]];
            var hsym = historySymbolForAsset(ha);
            if (!hsym ||
                seriesSize(hm.hourly[assetNames[hi]]) < 1 ||
                seriesSize(hm.daily[assetNames[hi]]) < 1 ||
                seriesSize(hm.minutely[assetNames[hi]]) < 1) {
              need = true;
              break;
            }
          }
        }
      }

      // Balances + optimistic balances must mirror simulated holdings and
      // clear any previously-touched holdings that were removed.
      if (!need) {
        var b = s.balances && s.balances.exodus_0 && s.balances.exodus_0.data;
        var ob = s.optimisticBalances && s.optimisticBalances.exodus_0 && s.optimisticBalances.exodus_0.data;
        if (!b || !ob) need = true;
        else {
          var names = Object.keys(mirrorBalanceNames());
          for (var j = 0; j < names.length; j++) {
            var name = names[j];
            if (!assets[name] || !assets[name].currency) continue;
            var want = num(SIM.state.holdings[name], 0);
            var bentry = b[name];
            var got = bentry && bentry.total ? toDefaultNumber(bentry.total) : NaN;
            if (!Number.isFinite(got) || Math.abs(got - want) > Math.max(1e-8, Math.abs(want) * 1e-8)) { need = true; break; }
            var oe = ob[name];
            var ogot = oe && oe.balance ? toDefaultNumber(oe.balance) : NaN;
            if (!Number.isFinite(ogot) || Math.abs(ogot - want) > Math.max(1e-8, Math.abs(want) * 1e-8)) { need = true; break; }
          }
        }
      }

      // Fiat totals must match live portfolio value.
      if (!need && SIM.market && SIM.market.prices) {
        var fb = s.fiatBalances && s.fiatBalances.optimisticData;
        var expected = portfolioTotalUsd();
        if (expected > 0) {
          var gotFiat = fb && fb.totals && fb.totals.balance ? toDefaultNumber(fb.totals.balance) : NaN;
          if (!Number.isFinite(gotFiat) || Math.abs(gotFiat - expected) > Math.max(0.02, expected * 1e-5)) need = true;
        }
      }
    } catch (err) {
      need = true;
    }

    if (need) {
      applyAll(true);
    } else {
      try { processIncomingNotifications(); } catch (e2) { /* ignore */ }
      runDomWork();
      if (SIM.add.open) refreshAddConversion();
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Toast                                                                   */
  /* ----------------------------------------------------------------------- */

  var toastEl = null;
  var toastTimer = null;
  function toast(message, isError) {
    // Success/info pop-up messages are intentionally disabled; only errors show.
    if (!isError) return;
    if (!document.body) return;
    if (!toastEl) {
      toastEl = h('div', { class: 'xt-toast', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = String(message || '');
    toastEl.classList.toggle('xt-toast--error', !!isError);
    toastEl.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (toastEl) toastEl.classList.remove('is-visible');
    }, 3400);
  }

  /* ----------------------------------------------------------------------- */
  /* Incoming transaction notifications (native toasts + fallback)           */
  /* ----------------------------------------------------------------------- */

  function formatNotificationAmount(assetName, amount) {
    var assets = getAssets();
    var a = assets[assetName];
    var ticker = a && a.displayTicker ? String(a.displayTicker) : tickerForRawAsset(assetName);
    var text = amountToString(amount);
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      var m = wr && wr(95);
      var unit = a && a.currency;
      if (m && typeof m.formatAssetAmountWithUnit === 'function' && unit) {
        var nu = null;
        try {
          var unitName = unit.defaultUnit && unit.defaultUnit.unitName ? unit.defaultUnit.unitName : ticker;
          if (typeof unit.parse === 'function') nu = unit.parse(text + ' ' + unitName);
        } catch (e) { nu = null; }
        if (!nu) {
          try {
            if (typeof unit.defaultUnit === 'function') nu = unit.defaultUnit(Number(amount));
          } catch (e2) { nu = null; }
        }
        if (nu) {
          var out = m.formatAssetAmountWithUnit({ amount: nu, assets: assets });
          if (out) return String(out);
        }
      }
    } catch (e3) { /* ignore formatter errors */ }
    return text + (ticker ? ' ' + ticker : '');
  }

  function showSideNotification(title, amountText, ticker) {
    if (!document.body) return;
    var host = document.getElementById('xt-side-toasts');
    if (!host) {
      host = h('div', { id: 'xt-side-toasts', class: 'xt-side-toasts' });
      document.body.appendChild(host);
    }
    var badgeText = String(ticker || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 3) || '?';
    var el = h('div', { class: 'xt-side-toast', role: 'status' },
      h('div', { class: 'xt-side-toast__icon' }, badgeText),
      h('div', { class: 'xt-side-toast__body' },
        h('div', { class: 'xt-side-toast__title' }, String(title || '')),
        h('div', { class: 'xt-side-toast__amount' }, String(amountText || ''))
      )
    );
    host.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('is-visible'); });
    setTimeout(function () {
      el.classList.remove('is-visible');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 260);
    }, 4000);
  }

  function notifyIncoming(title, tx) {
    if (!tx) return;
    var assetName = tx.assetName;
    var amountText = formatNotificationAmount(assetName, tx.amount);
    var asset = getAssets()[assetName];
    var ticker = nativeSentTicker(assetName);
    var shown = false;
    if (asset) {
      try {
        var nu = globalThis.notificationUtil;
        if (!nu) {
          var wrn = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
          if (wrn) {
            var nm = wrn(1219);
            nu = (nm && (nm.notificationService || nm.default)) || nm;
            if (nu) globalThis.notificationUtil = nu;
          }
        }
        if (nu && typeof nu.add === 'function') {
          nu.add({
            type: 'tx',
            data: {
              title: String(title || 'Receiving...'),
              asset: asset,
              amount: amountText,
              walletAccount: 'exodus_0'
            }
          });
          shown = true;
        }
      } catch (e) {
        shown = false;
      }
    }
    if (!shown) showSideNotification(title, amountText, ticker);
  }

  function processIncomingNotifications() {
    // Incoming/confirmed transaction pop-ups ("Receiving...", "Confirmed" and
    // the side toasts/sounds) are intentionally disabled in this build.
    return;
  }

  /* ----------------------------------------------------------------------- */
  /* IPC actions                                                             */
  /* ----------------------------------------------------------------------- */

  function simAction(name, payload) {
    return ipc.invoke('sim:v2:action', name, payload).then(function (res) {
      if (res && res.state) {
        SIM.state = res.state;
        applyAll(false);
        if (SIM.add.open) renderAddDynamic();
      }
      return res;
    }, function (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    });
  }

  function requestPriceRefresh() {
    var now = Date.now();
    if (now - SIM.lastFocusRefresh < 2500) return;
    SIM.lastFocusRefresh = now;
    ipc.invoke('sim:v2:action', 'refresh', null).catch(function () { /* ignore */ });
  }

  /* ----------------------------------------------------------------------- */
  /* Add Transaction dialog (Insert key)                                     */
  /* ----------------------------------------------------------------------- */

  function makeMarkSvg() {
    var wrap = document.createElement('div');
    wrap.innerHTML = '<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<defs><linearGradient id="xt-mark-grad" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#9aa4ff"/><stop offset="1" stop-color="#5a7dff"/></linearGradient></defs>' +
      '<path d="M16 1.8 28.2 8.8v14.4L16 30.2 3.8 23.2V8.8L16 1.8Z" fill="none" stroke="url(#xt-mark-grad)" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<path d="M16 6.3 23.8 10.8v4.3h-6.1v-2.6L16 11.4l-1.7 1.1v9L16 22.6l1.7-1.1v-2.6h6.1v4.3L16 27.7 8.2 23.2V10.8L16 6.3Z" fill="url(#xt-mark-grad)"/>' +
      '</svg>';
    return wrap.firstChild;
  }

  function assetOptionLabel(a) {
    return a.label + ' (' + a.ticker + ')';
  }

  function buildAssetSelect(selectEl) {
    RAW_ASSETS.forEach(function (a) {
      selectEl.appendChild(h('option', { value: a.name }, assetOptionLabel(a)));
    });
  }

  function ensureAddModal() {
    if (SIM.addEls) return SIM.addEls;
    if (!document.body) return null;

    var overlay = h('div', { class: 'xt-overlay', id: 'xt-overlay', hidden: true });
    var title = h('h2', { class: 'xt-title', id: 'xt-title' }, 'Add Transaction \u2014 Exodus');
    var subtitle = h('p', { class: 'xt-subtitle' }, 'Simulation only \u2022 saved to the isolated Exodus Test profile');
    var closeBtn = h('button', { type: 'button', class: 'xt-close', id: 'xt-close', 'aria-label': 'Close', title: 'Close (Esc)' }, '\u00d7');
    var header = h('div', { class: 'xt-header' },
      h('div', { class: 'xt-mark' }, makeMarkSvg()),
      h('div', { style: 'flex:1 1 auto;min-width:0' }, title, subtitle),
      closeBtn
    );

    var assetSel = h('select', { class: 'xt-select', id: 'xt-asset' });
    buildAssetSelect(assetSel);
    var dirSel = h('select', { class: 'xt-select', id: 'xt-direction' },
      h('option', { value: 'in' }, 'Incoming (Received)'),
      h('option', { value: 'out' }, 'Outgoing (Sent)')
    );
    var amountInput = h('input', { class: 'xt-input', id: 'xt-amount', type: 'number', min: '0', step: 'any', placeholder: '0.00', autocomplete: 'off' });
    var usdInput = h('input', { class: 'xt-input', id: 'xt-usd', type: 'text', inputMode: 'decimal', autocomplete: 'off', spellcheck: false, placeholder: '$0.00', title: 'Type a USD amount to convert into crypto' });
    var dateInput = h('input', { class: 'xt-input', id: 'xt-date', type: 'datetime-local' });
    var txidInput = h('input', { class: 'xt-input', id: 'xt-txid', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Auto-generated random transaction ID' });
    var regenBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--regen', id: 'xt-regen', title: 'Generate a new random transaction ID' }, 'Regenerate');
    var fromInput = h('input', { class: 'xt-input', id: 'xt-from', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Auto-generated if empty' });
    var toInput = h('input', { class: 'xt-input', id: 'xt-to', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Auto-generated if empty' });
    var priceHint = h('p', { class: 'xt-hint', id: 'xt-price-hint' }, '');
    var errorBox = h('p', { class: 'xt-error', id: 'xt-error', hidden: true });
    var formHeading = h('h3', { class: 'xt-section-title', id: 'xt-form-heading' }, 'New Transaction');
    var saveBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--primary', id: 'xt-save' }, 'Save Transaction');
    var cancelBtn = h('button', { type: 'button', class: 'xt-btn', id: 'xt-cancel' }, 'Cancel');
    var resetBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--ghost', id: 'xt-reset', title: 'Wipe all simulated balances and transactions' }, 'Reset Demo');

    var formSection = h('section', { class: 'xt-section' },
      formHeading,
      h('div', { class: 'xt-grid' },
        h('label', { class: 'xt-field' }, 'Asset', assetSel),
        h('label', { class: 'xt-field' }, 'Type', dirSel),
        h('label', { class: 'xt-field' }, 'Amount', amountInput),
        h('label', { class: 'xt-field' }, 'USD Value', usdInput),
        h('label', { class: 'xt-field' }, 'Date', dateInput),
        h('div', { class: 'xt-field' },
          h('div', { class: 'xt-field-label-row' },
            h('span', null, 'Transaction ID'),
            h('span', { style: 'opacity:.55;font-weight:400;letter-spacing:0;text-transform:none' }, 'random')
          ),
          h('div', { class: 'xt-txid-row' }, txidInput, regenBtn)
        ),
        h('label', { class: 'xt-field xt-field--wide' }, 'From', fromInput),
        h('label', { class: 'xt-field xt-field--wide' }, 'To', toInput)
      ),
      priceHint,
      errorBox,
      h('div', { class: 'xt-actions' }, saveBtn, cancelBtn, h('span', { class: 'xt-spacer' }), resetBtn)
    );

    var balancesGrid = h('div', { class: 'xt-balances', id: 'xt-balances' });
    var balanceInputs = {};
    RAW_ASSETS.forEach(function (a) {
      var inp = h('input', { class: 'xt-input', id: 'xt-bal-' + a.name, type: 'number', min: '0', step: 'any', autocomplete: 'off', placeholder: '0' });
      balanceInputs[a.name] = inp;
      balancesGrid.appendChild(h('label', { class: 'xt-balance-field', title: a.label + ' (' + a.ticker + ')' },
        a.label + ' (' + a.ticker + ')', inp));
    });
    var balanceMsg = h('p', { class: 'xt-hint', id: 'xt-balance-msg', style: 'min-height:16px;margin:8px 0 0' }, '');
    var applyBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--primary', id: 'xt-apply-balances' }, 'Apply Balances');
    var balancesPanel = h('div', { class: 'xt-balances-panel' },
      h('section', { class: 'xt-section' },
        h('h3', { class: 'xt-section-title' }, h('span', null, 'Balances'), h('span', { class: 'xt-count' }, 'editable')),
        h('p', { class: 'xt-hint', style: 'margin:0 0 10px' }, 'Edit any simulated holding. Totals, balances, fiat values and charts update immediately.'),
        balancesGrid,
        h('div', { class: 'xt-balances-actions' }, applyBtn),
        balanceMsg
      )
    );

    var txCount = h('span', { class: 'xt-count', id: 'xt-txcount' }, '0');
    var txList = h('div', { class: 'xt-txlist', id: 'xt-txlist' });
    var txSection = h('section', { class: 'xt-section xt-section--wide' },
      h('h3', { class: 'xt-section-title' }, h('span', null, 'Simulated Transactions'), txCount),
      txList
    );

    var body = h('div', { class: 'xt-body' }, formSection, balancesPanel, txSection);
    var dialog = h('div', { class: 'xt-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'xt-title' }, header, body);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    SIM.addEls = {
      overlay: overlay, dialog: dialog, title: title, subtitle: subtitle, closeBtn: closeBtn,
      assetSel: assetSel, dirSel: dirSel, amountInput: amountInput, usdInput: usdInput, dateInput: dateInput,
      txidInput: txidInput, regenBtn: regenBtn, fromInput: fromInput, toInput: toInput,
      priceHint: priceHint, errorBox: errorBox, formHeading: formHeading,
      saveBtn: saveBtn, cancelBtn: cancelBtn, resetBtn: resetBtn,
      balancesGrid: balancesGrid, balanceInputs: balanceInputs, applyBtn: applyBtn, balanceMsg: balanceMsg,
      txCount: txCount, txList: txList, body: body
    };

    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) closeAddModal();
    });
    ['keydown', 'keyup', 'keypress'].forEach(function (evt) {
      overlay.addEventListener(evt, function (e) { e.stopPropagation(); });
    });
    closeBtn.addEventListener('click', function () { closeAddModal(); });
    cancelBtn.addEventListener('click', function () {
      if (SIM.add.editingId) resetAddForm();
      else closeAddModal();
    });
    assetSel.addEventListener('change', function () {
      if (!SIM.add.editingId) {
        if (!SIM.add.dirty.txid) SIM.addEls.txidInput.value = randomTxId(assetSel.value);
        if (!SIM.add.dirty.from) SIM.addEls.fromInput.value = randomAddress(assetSel.value);
        if (!SIM.add.dirty.to) SIM.addEls.toInput.value = randomAddress(assetSel.value);
      }
      refreshAddConversion(true);
    });
    amountInput.addEventListener('input', function () {
      SIM.add.usdMode = false;
      updateAddUsd();
    });
    usdInput.addEventListener('input', function () {
      SIM.add.usdMode = true;
      updateAddFromUsd();
    });
    usdInput.addEventListener('focus', function () {
      setTimeout(function () {
        if (SIM.addEls && SIM.addEls.usdInput) {
          try { SIM.addEls.usdInput.select(); } catch (e) { /* ignore */ }
        }
      }, 0);
    });
    txidInput.addEventListener('input', function () { SIM.add.dirty.txid = true; });
    regenBtn.addEventListener('click', function () {
      SIM.add.dirty.txid = false;
      SIM.addEls.txidInput.value = randomTxId(assetSel.value);
    });
    fromInput.addEventListener('input', function () { SIM.add.dirty.from = true; });
    toInput.addEventListener('input', function () { SIM.add.dirty.to = true; });
    saveBtn.addEventListener('click', saveAddForm);
    resetBtn.addEventListener('click', resetDemo);
    applyBtn.addEventListener('click', applyBalancesFromInputs);

    return SIM.addEls;
  }

  function assetFromCoinKey(coin, fromTab) {
    if (!coin) return null;
    var k = String(coin).trim().toLowerCase();
    if (!k) return null;
    var assets = getAssets();
    var combinedAliases = {
      _combined_eth_ethereum: 'aurora',
      _combined_usdt_tetherusd: 'tetherusd',
      _combined_usdc_usdc: 'usdc_avalanchec_185c8bd7',
      _combined_ada_cardano: 'cardano',
      _combined_avax_avalanche: 'avalanchec',
      _combined_bnb_bnb: 'bsc'
    };
    var combinedKey = combinedAliases[k] || k;
    var combined = findCombinedAssetByKey(combinedKey);
    if (fromTab && combined) {
      var preferred = preferredCombinedNetwork(combined, combinedKey);
      if (preferred) return preferred;
    }
    if (RAW_BY_NAME[k] || (assets[k] && !isCombinedAsset(assets[k]))) return k;
    if (combined) {
      var preferred2 = preferredCombinedNetwork(combined, combinedKey);
      if (preferred2) return preferred2;
    }
    if (assets[k] && isCombinedAsset(assets[k])) return preferredCombinedNetwork(assets[k], k);
    return null;
  }

  function findActiveAssetName() {
    // Prefer the asset currently displayed in the wallet tab bar.
    var currentTab = document.querySelector('.wallet-navigation-item--current');
    if (currentTab && currentTab.id && currentTab.id.indexOf('horizontal_nav_') === 0) {
      var mapped = assetFromCoinKey(currentTab.id.slice('horizontal_nav_'.length), true);
      if (mapped) return mapped;
    }

    var cur = document.querySelector('.wallet-navigation-item--current .displayUnit');
    if (cur) {
      var m = /\s([A-Za-z0-9_]+)\s*$/.exec(cur.textContent || '');
      if (m) {
        var ticker = m[1].toUpperCase();
        var assets = getAssets();
        var candidates = RAW_ASSETS.filter(function (a) {
          return a.ticker === ticker || (assets[a.name] && String(assets[a.name].displayTicker || '').toUpperCase() === ticker);
        });
        candidates.sort(function (a, b) {
          var d = holdingOf(b.name) - holdingOf(a.name);
          if (d !== 0) return d;
          return RAW_ASSETS.indexOf(a) - RAW_ASSETS.indexOf(b);
        });
        if (candidates.length) return candidates[0].name;
      }
    }

    var coin = null;
    try { coin = localStorage.getItem('exodus:wallet:active-coin'); } catch (e) { coin = null; }
    var byCoin = assetFromCoinKey(coin, false);
    if (byCoin) return byCoin;
    return 'bitcoin';
  }

  function setFormError(message) {
    var e = SIM.addEls && SIM.addEls.errorBox;
    if (!e) return;
    if (message) {
      e.textContent = String(message);
      e.hidden = false;
    } else {
      e.textContent = '';
      e.hidden = true;
    }
  }

  function setBalanceMessage(message, isError) {
    var e = SIM.addEls && SIM.addEls.balanceMsg;
    if (!e) return;
    e.textContent = String(message || '');
    e.style.color = isError ? '#ffb3b3' : 'rgba(164,240,200,0.85)';
  }

  function parseUsdAmount(v) {
    var s = String(v === null || v === undefined ? '' : v).replace(/[^\d.]/g, '');
    if (!s) return NaN;
    var n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  }

  function sanitizeUsdInput(raw) {
    var s = String(raw === null || raw === undefined ? '' : raw).replace(/[^\d.]/g, '');
    var dot = s.indexOf('.');
    if (dot !== -1) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '');
    if (s.length > 16) s = s.slice(0, 16);
    return s;
  }

  // Convert USD -> crypto with 8 decimals (more only when the result would
  // otherwise round down to zero).
  function preciseAmountToString(n) {
    var v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    var s = v.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    if (!s || Number(s) === 0) {
      s = v.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
    }
    return s || '0';
  }

  function setAddConversionHint(assetName, price, usdValue, cryptoText) {
    var els = SIM.addEls;
    if (!els) return;
    if (price === null) {
      els.priceHint.textContent = 'Loading live price\u2026';
      return;
    }
    var meta = RAW_BY_NAME[assetName];
    var ticker = meta ? meta.ticker : tickerForRawAsset(assetName);
    var text = 'Live CoinGecko price: ' + fmtUsd(price, price < 0.01 ? 4 : 2) + ' per ' + ticker +
      ' \u2022 simulated balance: ' + amountToString(holdingOf(assetName)) + ' ' + ticker;
    if (Number.isFinite(usdValue) && usdValue > 0 && cryptoText && Number(cryptoText) > 0) {
      text += ' \u2022 ' + fmtUsd(usdValue) + ' = ' + cryptoText + ' ' + ticker;
    }
    els.priceHint.textContent = text;
  }

  // Crypto amount changed (typing in Amount, edit, reset): refresh USD value.
  function updateAddUsd() {
    var els = SIM.addEls;
    if (!els) return;
    var assetName = els.assetSel.value;
    var price = priceForRawAsset(assetName);
    var amt = parseAmount(els.amountInput.value);
    var valid = Number.isFinite(amt) && amt > 0 && price !== null;
    var usdValue = valid ? amt * price : NaN;
    if (document.activeElement !== els.usdInput) {
      els.usdInput.value = price === null ? '\u2014' : (valid ? fmtUsd(usdValue) : '');
    }
    setAddConversionHint(assetName, price, usdValue, valid ? amountToString(amt) : '');
  }

  // USD money counter: typing dollars converts into the exact crypto amount.
  function updateAddFromUsd() {
    var els = SIM.addEls;
    if (!els) return;
    var assetName = els.assetSel.value;
    var price = priceForRawAsset(assetName);
    var clean = sanitizeUsdInput(els.usdInput.value);
    if (els.usdInput.value !== clean) els.usdInput.value = clean;
    var usdValue = parseUsdAmount(clean);
    if (price === null) {
      setAddConversionHint(assetName, price, NaN, '');
      return;
    }
    if (!Number.isFinite(usdValue) || usdValue <= 0) {
      els.amountInput.value = '';
      setAddConversionHint(assetName, price, NaN, '');
      return;
    }
    var cryptoText = preciseAmountToString(usdValue / price);
    els.amountInput.value = cryptoText;
    setAddConversionHint(assetName, price, usdValue, cryptoText);
  }

  // Keep the conversion in sync with live price updates / asset changes while
  // preserving whichever side (USD or crypto) the user is editing.
  function refreshAddConversion(force) {
    var els = SIM.addEls;
    if (!els) return;
    var usdText = String(els.usdInput.value || '').trim();
    if (SIM.add.usdMode && (force || document.activeElement === els.usdInput || usdText !== '')) {
      updateAddFromUsd();
    } else {
      updateAddUsd();
    }
  }

  function renderTxList() {
    var els = SIM.addEls;
    if (!els) return;
    var list = els.txList;
    while (list.firstChild) list.removeChild(list.firstChild);
    var txs = SIM.state && Array.isArray(SIM.state.transactions) ? SIM.state.transactions.slice() : [];
    els.txCount.textContent = String(txs.length) + (txs.length === 1 ? ' transaction' : ' transactions');
    if (!txs.length) {
      list.appendChild(h('div', { class: 'xt-empty' }, 'No simulated transactions yet. Add one above.'));
      return;
    }
    txs.sort(function (a, b) {
      var ta = new Date(a.date).getTime();
      var tb = new Date(b.date).getTime();
      if (!Number.isFinite(ta)) ta = 0;
      if (!Number.isFinite(tb)) tb = 0;
      if (tb !== ta) return tb - ta;
      return String(b.id).localeCompare(String(a.id));
    });
    txs.forEach(function (tx) {
      var meta = RAW_BY_NAME[tx.assetName];
      var ticker = tickerForRawAsset(tx.assetName);
      var isOut = tx.direction === 'out';
      var isPending = !isOut && tx.status === 'pending';
      var parts = dateParts(tx.date);
      var price = priceForRawAsset(tx.assetName);
      var usdText = price !== null ? fmtUsd(num(tx.amount) * price) : '\u2014';
      var badgeClass = isPending ? 'xt-badge xt-badge--pending' : ('xt-badge ' + (isOut ? 'xt-badge--out' : 'xt-badge--in'));
      var badgeText = isPending ? 'Receiving...' : (isOut ? 'Sent' : 'Received');
      var row = h('div', {
        class: 'xt-txrow' + (isPending ? ' is-pending' : '') + (SIM.add.editingId === tx.id ? ' is-editing' : ''),
        'data-tx-id': tx.id
      },
        h('div', { class: 'xt-cell xt-cell--date', title: new Date(tx.date).toLocaleString() },
          h('div', null, parts.date),
          parts.time ? h('div', { class: 'xt-cell-sub' }, parts.time) : null
        ),
        h('div', { class: 'xt-cell' },
          h('span', { class: badgeClass }, badgeText)
        ),
        h('div', { class: 'xt-cell', title: (meta ? meta.label : tx.assetName) + ' (' + ticker + ')' }, meta ? meta.label : tx.assetName),
        h('div', { class: 'xt-cell xt-cell--amount', title: amountToString(tx.amount) + ' ' + ticker },
          (isOut ? '\u2212' : '+') + amountToString(tx.amount) + ' ' + ticker
        ),
        h('div', { class: 'xt-cell xt-cell--usd', title: 'Current live value' }, usdText),
        h('div', { class: 'xt-cell xt-cell--txid', title: tx.txId || '' }, shortId(tx.txId)),
        h('div', { class: 'xt-cell xt-cell--actions' },
          h('button', { type: 'button', class: 'xt-btn xt-btn--sm', title: 'Edit transaction', onclick: function () { startEditTx(tx.id); } }, 'Edit'),
          h('button', { type: 'button', class: 'xt-btn xt-btn--sm xt-btn--danger', title: 'Delete transaction', onclick: function () { deleteTx(tx.id); } }, 'Delete')
        )
      );
      list.appendChild(row);
    });
  }

  function syncBalanceInputs(force) {
    var els = SIM.addEls;
    if (!els) return;
    var active = document.activeElement;
    RAW_ASSETS.forEach(function (a) {
      var inp = els.balanceInputs[a.name];
      if (!inp) return;
      if (!force && active === inp) return;
      var val = amountToString(holdingOf(a.name));
      if (inp.value !== val) inp.value = val;
    });
  }

  function renderAddDynamic() {
    if (!SIM.addEls || !SIM.add.open) return;
    renderTxList();
    syncBalanceInputs(false);
    updateAddUsd();
  }

  function resetAddForm(showBalanceMsg) {
    var els = ensureAddModal();
    if (!els) return;
    SIM.add.editingId = null;
    SIM.add.dirty = { txid: false, from: false, to: false };
    SIM.add.usdMode = false;
    els.title.textContent = 'Add Transaction \u2014 Exodus';
    els.subtitle.textContent = 'Simulation only \u2022 saved to the isolated Exodus Test profile';
    els.formHeading.textContent = 'New Transaction';
    els.saveBtn.textContent = 'Save Transaction';
    els.cancelBtn.textContent = 'Cancel';
    var assetName = findActiveAssetName();
    if (!RAW_BY_NAME[assetName]) assetName = 'bitcoin';
    els.assetSel.value = assetName;
    els.dirSel.value = 'in';
    els.amountInput.value = '';
    els.usdInput.value = '';
    els.dateInput.value = toLocalInput(new Date());
    els.txidInput.value = randomTxId(assetName);
    els.fromInput.value = randomAddress(assetName);
    els.toInput.value = randomAddress(assetName);
    setFormError('');
    if (!showBalanceMsg) setBalanceMessage('', false);
    if (SIM.state) {
      renderTxList();
      syncBalanceInputs(true);
    }
    updateAddUsd();
    if (els.txList) {
      var editing = els.txList.querySelector('.is-editing');
      if (editing) editing.classList.remove('is-editing');
    }
  }

  function openAddModal() {
    var els = ensureAddModal();
    if (!els) return;
    refreshAssetCatalog(true);
    try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) { /* ignore */ }
    SIM.add.open = true;
    SIM.add.editingId = null;
    els.overlay.hidden = false;
    resetAddForm(true);
    setTimeout(function () {
      if (SIM.add.open && SIM.addEls) {
        try { SIM.addEls.amountInput.focus(); } catch (e) { /* ignore */ }
      }
    }, 30);
  }

  function closeAddModal() {
    var els = SIM.addEls;
    if (!els) return;
    SIM.add.open = false;
    SIM.add.editingId = null;
    els.overlay.hidden = true;
  }

  function startEditTx(id) {
    if (!SIM.state) return;
    var tx = null;
    for (var i = 0; i < SIM.state.transactions.length; i++) {
      if (SIM.state.transactions[i].id === id) { tx = SIM.state.transactions[i]; break; }
    }
    if (!tx) return;
    var els = ensureAddModal();
    SIM.add.editingId = tx.id;
    SIM.add.dirty = { txid: true, from: true, to: true };
    SIM.add.usdMode = false;
    els.title.textContent = 'Edit Transaction \u2014 Exodus';
    els.subtitle.textContent = 'Editing a simulated transaction \u2022 changes update balances immediately';
    els.formHeading.textContent = 'Edit Transaction';
    els.saveBtn.textContent = 'Save Changes';
    els.cancelBtn.textContent = 'Cancel Edit';
    els.assetSel.value = RAW_BY_NAME[tx.assetName] ? tx.assetName : 'bitcoin';
    if (els.assetSel.value !== tx.assetName) {
      var opt = h('option', { value: tx.assetName }, tx.assetName);
      els.assetSel.appendChild(opt);
      els.assetSel.value = tx.assetName;
    }
    els.dirSel.value = tx.direction === 'out' ? 'out' : 'in';
    els.amountInput.value = amountToString(tx.amount);
    els.dateInput.value = toLocalInput(new Date(tx.date));
    els.txidInput.value = tx.txId || '';
    els.fromInput.value = tx.from || '';
    els.toInput.value = tx.to || '';
    setFormError('');
    setBalanceMessage('', false);
    renderTxList();
    updateAddUsd();
    try { els.body.scrollTop = 0; } catch (e) { /* ignore */ }
    try { els.amountInput.focus(); els.amountInput.select(); } catch (e2) { /* ignore */ }
  }

  function saveAddForm() {
    var els = SIM.addEls;
    if (!els || !SIM.state) return;
    var editingId = SIM.add.editingId;
    var assetName = els.assetSel.value;
    var direction = els.dirSel.value === 'out' ? 'out' : 'in';
    var amount = parseAmount(els.amountInput.value);
    if (!RAW_BY_NAME[assetName] && !getAssets()[assetName]) {
      setFormError('Choose an asset.');
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      setFormError('Enter an amount greater than zero.');
      try { els.amountInput.focus(); } catch (e) { /* ignore */ }
      return;
    }
    if (editingId) {
      var orig = null;
      SIM.state.transactions.forEach(function (t) { if (t.id === editingId) orig = t; });
      if (orig && orig.assetName === assetName && orig.direction === direction) {
        // If nothing about the balance-affecting fields changed, no balance check needed.
      } else if (direction === 'out' && amount > holdingOf(assetName) + 1e-9) {
        // main process performs the authoritative check; show its message if it fails
      }
    } else if (direction === 'out' && amount > holdingOf(assetName) + 1e-9) {
      setFormError('Insufficient simulated balance: available ' + amountToString(holdingOf(assetName)) + ' ' + tickerForRawAsset(assetName) + '.');
      return;
    }
    var payload = {
      assetName: assetName,
      direction: direction,
      amount: amount,
      date: fromLocalInput(els.dateInput.value),
      txId: els.txidInput.value.trim(),
      from: els.fromInput.value.trim(),
      to: els.toInput.value.trim()
    };
    if (editingId) payload.id = editingId;

    setFormError('');
    els.saveBtn.disabled = true;
    simAction(editingId ? 'updateTx' : 'addTx', payload).then(function (res) {
      els.saveBtn.disabled = false;
      if (!res || !res.ok) {
        setFormError((res && res.error) || 'Could not save the transaction.');
        return;
      }
      var tx = res.transaction || {};
      if (!editingId) {
        var txDirection = tx.direction || payload.direction;
        if (txDirection === 'out') playSimSound('send');
      }
      toast((editingId ? 'Transaction updated' : 'Transaction added') + ' \u2022 ' + shortId(tx.txId || payload.txId));
      resetAddForm(false);
      if (SIM.add.open) {
        try { els.amountInput.focus(); } catch (e) { /* ignore */ }
      }
    });
  }

  function deleteTx(id) {
    simAction('deleteTx', { id: id }).then(function (res) {
      if (!res || !res.ok) {
        toast((res && res.error) || 'Could not delete the transaction.', true);
        return;
      }
      if (SIM.add.editingId === id) resetAddForm(false);
      toast('Transaction deleted');
    });
  }

  function applyBalancesFromInputs() {
    var els = SIM.addEls;
    if (!els || !SIM.state) return;
    var balances = {};
    for (var i = 0; i < RAW_ASSETS.length; i++) {
      var a = RAW_ASSETS[i];
      var inp = els.balanceInputs[a.name];
      var raw = inp ? inp.value.trim() : '0';
      var val = raw === '' ? 0 : parseAmount(raw);
      if (!Number.isFinite(val) || val < 0) {
        setBalanceMessage('Invalid balance for ' + a.label + ' (' + a.ticker + '). Use a number >= 0.', true);
        if (inp) { try { inp.focus(); inp.select(); } catch (e) { /* ignore */ } }
        return;
      }
      balances[a.name] = val;
    }
    els.applyBtn.disabled = true;
    setBalanceMessage('Saving\u2026', false);
    simAction('setBalances', { balances: balances }).then(function (res) {
      els.applyBtn.disabled = false;
      if (!res || !res.ok) {
        setBalanceMessage((res && res.error) || 'Could not update balances.', true);
        return;
      }
      setBalanceMessage('Balances saved. Totals, tabs and fiat values updated.', false);
      syncBalanceInputs(true);
      toast('Simulated balances updated');
    });
  }

  function resetDemo() {
    var els = ensureAddModal();
    if (!els) return;
    els.resetBtn.disabled = true;
    simAction('reset', {}).then(function (res) {
      els.resetBtn.disabled = false;
      if (!res || !res.ok) {
        toast((res && res.error) || 'Reset failed.', true);
        return;
      }
      SIM.add.editingId = null;
      resetAddForm(true);
    });
  }

  /* ----------------------------------------------------------------------- */
  /* Simulated native Send + Exodus sounds                                   */
  /* ----------------------------------------------------------------------- */

  function playSimSound(kind) {
    var enabled = true;
    var volume = 1;
    try {
      var cfg = window.store && window.store.getState ? window.store.getState().config : null;
      var json = cfg && typeof cfg.toJSON === 'function' ? cfg.toJSON() : null;
      var all = json && json.sounds && json.sounds.all;
      if (all) {
        if (typeof all.enabled === 'boolean') enabled = all.enabled;
        if (typeof all.volume === 'number' && Number.isFinite(all.volume)) {
          volume = Math.max(0, Math.min(1, all.volume));
        }
      }
    } catch (e) { /* use defaults */ }
    if (!enabled || volume <= 0) return;
    try {
      var audio = new window.Audio('media/audio/' + (kind === 'receive' ? 'receive.wav' : 'send.wav'));
      audio.volume = volume;
      var played = audio.play();
      if (played && typeof played.catch === 'function') played.catch(function () {});
    } catch (e) { /* ignore audio errors */ }
  }

  function parseNativeCryptoAmount(text) {
    var s = String(text || '').replace(/\u00a0/g, ' ').replace(/,/g, '').trim();
    var m = /^([0-9]+(?:\.[0-9]+)?)/.exec(s);
    return m ? Number(m[1]) : NaN;
  }

  function normalizeNetworkText(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function matchCombinedNetworkLabel(label, candidates) {
    var norm = normalizeNetworkText;
    var L = norm(label).replace(/\s+network$/, '').trim();
    if (!L) return null;
    var assets = getAssets();
    var groups = { displayNetworkName: [], name: [], ticker: [], displayName: [] };
    candidates.forEach(function (name) {
      var a = assets[name] || {};
      var dn = norm(a.displayNetworkName);
      if (dn && (dn === L || dn.replace(/\s+network$/, '') === L)) groups.displayNetworkName.push(name);
      if (norm(name) === L) groups.name.push(name);
      var tk = norm(a.displayTicker || a.ticker || (RAW_BY_NAME[name] && RAW_BY_NAME[name].ticker) || '');
      if (tk && tk === L) groups.ticker.push(name);
      var disp = norm(a.displayName);
      if (disp && disp === L) groups.displayName.push(name);
    });
    var order = ['displayNetworkName', 'name', 'ticker', 'displayName'];
    for (var i = 0; i < order.length; i++) {
      var g = groups[order[i]];
      if (g.length === 1) return g[0];
    }
    return null;
  }

  function sendModalNetworkAsset(wrap, activeAsset) {
    var combined = findCombinedAssetByKey(activeAsset);
    var candidates = combined ? combinedCandidateNames(combined) : null;
    var assets = getAssets();
    var dd = wrap ? (wrap.querySelector('.new-send-modal__main .wallet-networks-dropdown') ||
      wrap.querySelector('.wallet-networks-dropdown')) : null;
    if (dd) {
      var nameEl = dd.querySelector('.Name_nhx9fcz');
      var label = normalizeNetworkText(nameEl ? nameEl.textContent : dd.textContent);
      var img = dd.querySelector('img[alt^="icon-"]');
      var altName = img ? String(img.getAttribute('alt') || '').replace(/^icon-/, '').toLowerCase() : '';
      if (/total\b.*balance/.test(label)) altName = '';
      if (altName && (assets[altName] || RAW_BY_NAME[altName]) && !isCombinedAsset(assets[altName])) {
        if (!candidates || candidates.indexOf(altName) !== -1) return altName;
        if (!combined) return altName;
      }
      if (candidates && label) {
        var byLabel = matchCombinedNetworkLabel(label, candidates);
        if (byLabel) return byLabel;
      }
    }
    if (combined) {
      var preferred = preferredCombinedNetwork(combined, activeAsset);
      if (preferred) return preferred;
    }
    return activeAsset;
  }

  function readNativeSendConfirm(wrap) {
    if (!wrap) return null;
    var assetName = sendModalNetworkAsset(wrap, findActiveAssetName());
    var amount = NaN;
    var cryptoEl = wrap.querySelector('#crypto-amount');
    if (cryptoEl) amount = parseNativeCryptoAmount(cryptoEl.innerText || cryptoEl.textContent || '');
    if (!Number.isFinite(amount) || amount <= 0) {
      var amountInput = wrap.querySelector('#splitted-input-asset') || document.getElementById('splitted-input-asset');
      amount = parseAmount(amountInput ? amountInput.value : '');
    }
    var address = '';
    var addressInput = wrap.querySelector('.new-send-modal__address-field input') ||
      wrap.querySelector('input[placeholder^="Send to "]');
    if (addressInput) address = String(addressInput.value || '').trim();
    if (!address) {
      var addressLink = wrap.querySelector('.confirm-tx .address-link');
      if (addressLink) address = String(addressLink.textContent || '').trim();
    }
    var note = '';
    var noteInput = wrap.querySelector('input[placeholder="Personal note"]');
    if (noteInput) note = String(noteInput.value || '').trim();
    return { assetName: assetName, amount: amount, address: address, note: note };
  }

  function nativeSentTicker(assetName) {
    try {
      var a = getAssets()[assetName];
      if (a && a.displayTicker) return a.displayTicker;
    } catch (e) { /* ignore */ }
    return tickerForRawAsset(assetName);
  }

  function formatNativeSentAmount(amount) {
    // Same formatter the native send flow uses (module 95 -> formatAmount).
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      if (wr && wr(95) && typeof wr(95).default === 'function') {
        var s = wr(95).default({ amount: Number(amount) });
        if (s) return s;
      }
    } catch (e) { /* fall through */ }
    return amountToString(amount);
  }

  // Show the native Exodus "Sent!" success dialog. The real send flow opens
  // this through the native concurrent modal service (module 20), which
  // renders the checkmark illustration, title, message and OK button into
  // #exmo-container. Reuse that exact component so the isolated simulation
  // shows the identical dialog.
  function showNativeSentDialog(amount, assetName) {
    var ticker = nativeSentTicker(assetName);
    var text = 'You sent ' + formatNativeSentAmount(amount) + (ticker ? ' ' + ticker : '') + '.';
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      if (wr && typeof wr(20).default === 'function') {
        wr(20).default({ type: 'success', title: 'Sent!', text: text });
        return true;
      }
    } catch (e) {
      console.warn('[Exodus Test] native Sent! dialog failed:', e && e.message ? e.message : e);
    }
    toast(text);
    return false;
  }

  function closeNativeSendModal(wrap) {
    var root = wrap || document.querySelector('.new-send-modal__wrapper');
    if (!root) return;
    var close = root.querySelector('#exmo-close');
    if (close) {
      close.click();
      return;
    }
    try {
      window.dispatchEvent(new window.CustomEvent('exmo-close', { detail: { success: false } }));
    } catch (e) { /* ignore */ }
  }

  function nativeSendConfirmClick(e) {
    var target = e.target;
    if (!target || !target.closest) return false;
    var btn = target.closest('#confirm-tx-button');
    if (!btn) return false;
    var wrap = btn.closest('.new-send-modal__wrapper');
    if (!wrap || !wrap.querySelector('.confirm-tx')) return false;

    // This is the native Send confirmation. Stop it before Exodus tries to
    // sign/broadcast, then record the same transaction in the simulation.
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    if (SIM.nativeSendPending) return true;

    var data = readNativeSendConfirm(wrap);
    if (!data || !Number.isFinite(data.amount) || data.amount <= 0) {
      toast('Enter an amount greater than zero.', true);
      return true;
    }
    if (!data.assetName) {
      toast('Could not determine which asset is being sent.', true);
      return true;
    }
    SIM.nativeSendPending = true;
    var payload = {
      assetName: data.assetName,
      direction: 'out',
      amount: data.amount,
      date: new Date().toISOString(),
      note: data.note || 'Simulated send'
    };
    if (data.address) payload.to = data.address;
    simAction('addTx', payload).then(function (res) {
      SIM.nativeSendPending = false;
      if (!res || !res.ok) {
        toast((res && res.error) || 'Could not simulate the send.', true);
        return;
      }
      playSimSound('send');
      closeNativeSendModal(wrap);
      // Show the native Sent! success dialog (replaces the old toast).
      showNativeSentDialog(data.amount, data.assetName);
    });
    return true;
  }

  /* ----------------------------------------------------------------------- */
  /* Native network fee bridge + live fee updates                            */
  /* ----------------------------------------------------------------------- */

  // The native `fees.getFees` service awaits internal storage atoms that never
  // settle in this isolated build (their `.get()` hangs), which leaves the
  // native Send modal stuck with `fetchFeesRequestId !== null` and its Send
  // button permanently disabled. This bridge replaces only
  // `H.fees.getFees` with the same fee calculation using the native public
  // APIs that do resolve (blockchainMetadata + addressProvider + asset.api),
  // and adds fallbacks so every supported network yields a usable fee.

  // Chains whose native fee estimator ignores feeData, so the live multiplier
  // has to be applied to the result instead.
  var FEE_POST_SCALE = { cardano: true, sui: true, ton: true };

  function withTimeout(promise, ms, fallback) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        resolve(fallback);
      }, ms);
      Promise.resolve(promise).then(function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      });
    });
  }

  // Scale a feeData field while preserving its native type. The Redux
  // feeData slice stores normalized NumberUnit instances; replacing those
  // with plain strings breaks native selectors (and trips the error screen).
  function scaleFeeValue(original, mult, minV, maxV) {
    if (original === undefined || original === null) return original;
    if (isUnitLike(original)) {
      try {
        if (typeof original.mul !== 'function') return original;
        var scaled = original.mul(mult);
        if (!isUnitLike(scaled)) return original;
        try {
          if (isUnitLike(minV) && typeof scaled.lt === 'function' && scaled.lt(minV)) scaled = minV;
          if (isUnitLike(maxV) && typeof scaled.gt === 'function' && scaled.gt(maxV)) scaled = maxV;
        } catch (e) { /* ignore clamp errors */ }
        if (feeUnitNumber(original) > 0 && !(feeUnitNumber(scaled) > 0)) return original;
        return scaled;
      } catch (e2) { return original; }
    }
    if (typeof original === 'number' && Number.isFinite(original)) {
      var v = original * mult;
      if (typeof minV === 'number' && Number.isFinite(minV) && v < minV) v = minV;
      if (typeof maxV === 'number' && Number.isFinite(maxV) && v > maxV) v = maxV;
      if (Number.isInteger(original) && Math.abs(original) >= 1) v = Math.round(v);
      else v = Number(v.toPrecision(10));
      return v;
    }
    if (typeof original === 'string') {
      var trimmed = original.trim();
      if (/^-?[0-9]+$/.test(trimmed)) {
        var iv = Number(trimmed);
        if (Number.isFinite(iv)) {
          var sv = iv * mult;
          if (typeof minV === 'string' && /^-?[0-9]+$/.test(minV.trim()) && sv < Number(minV)) sv = Number(minV);
          if (typeof maxV === 'string' && /^-?[0-9]+$/.test(maxV.trim()) && sv > Number(maxV)) sv = Number(maxV);
          return String(Math.round(sv));
        }
      }
    }
    return original;
  }

  function buildLiveFeeEntry(raw, mult) {
    if (!raw || typeof raw !== 'object') return raw;
    var out = Object.assign({}, raw);
    var minV = raw.min;
    var maxV = raw.max;
    var has = function (k) { return raw[k] !== undefined && raw[k] !== null; };
    if (has('gasPrice')) out.gasPrice = scaleFeeValue(raw.gasPrice, mult, minV, maxV);
    if (has('baseFeePerGas')) out.baseFeePerGas = scaleFeeValue(raw.baseFeePerGas, mult, minV, maxV);
    if (has('tipGasPrice')) out.tipGasPrice = scaleFeeValue(raw.tipGasPrice, mult, null, null);
    if (has('feePerKB')) {
      out.feePerKB = scaleFeeValue(raw.feePerKB, mult, null, null);
      ['fastestFee', 'halfHourFee', 'hourFee', 'nextBlockMinimumFee'].forEach(function (k) {
        if (has(k)) out[k] = scaleFeeValue(raw[k], mult, null, null);
      });
    }
    if (has('fee')) out.fee = scaleFeeValue(raw.fee, mult, null, null);
    if (has('transferFee')) out.transferFee = scaleFeeValue(raw.transferFee, mult, null, null);
    if (has('partialFee')) out.partialFee = scaleFeeValue(raw.partialFee, mult, null, null);
    if (has('bandwidthPrice')) out.bandwidthPrice = scaleFeeValue(raw.bandwidthPrice, mult, null, null);
    if (has('energyPrice')) out.energyPrice = scaleFeeValue(raw.energyPrice, mult, null, null);
    return out;
  }

  function feeStateHasUnits(feeData) {
    var names = Object.keys(feeData);
    for (var i = 0; i < names.length; i++) {
      var entry = feeData[names[i]];
      if (!entry || typeof entry !== 'object') continue;
      var keys = Object.keys(entry);
      for (var j = 0; j < keys.length; j++) {
        if (isUnitLike(entry[keys[j]])) return true;
      }
    }
    return false;
  }

  function liveFeeTick() {
    if (!SIM.ready || !SIM.fees.wr || !SIM.fees.liveReady) return;
    var st;
    try { st = window.store.getState(); } catch (e) { return; }
    if (!st || !st.feeData || typeof st.feeData !== 'object') return;
    // Wait until the native fee monitors have populated normalized feeData.
    if (!feeStateHasUnits(st.feeData)) return;
    if (!SIM.fees.base) SIM.fees.base = {};
    var base = SIM.fees.base;
    Object.keys(st.feeData).forEach(function (name) {
      if (!(name in base)) {
        var entry = st.feeData[name];
        if (!entry || typeof entry !== 'object') return;
        // Shallow copy keeps NumberUnit instances intact.
        base[name] = Object.assign({}, entry);
        if (!(name in SIM.fees.mult)) SIM.fees.mult[name] = 1;
      }
    });
    var out = {};
    Object.keys(base).forEach(function (name) {
      var m = num(SIM.fees.mult[name], 1);
      // Mean-reverting random walk so fees visibly rise and fall over time
      // while staying near the real network baseline.
      var shock = (Math.random() - 0.5) * 0.075;
      m = m * (1 + shock) + (1 - m) * 0.06;
      if (m < 0.6) m = 0.6 + Math.random() * 0.04;
      if (m > 1.65) m = 1.65 - Math.random() * 0.04;
      m = Math.round(m * 1e4) / 1e4;
      SIM.fees.mult[name] = m;
      out[name] = buildLiveFeeEntry(base[name], m);
    });
    SIM.fees.lastDispatch = Date.now();
    try {
      window.store.dispatch({ type: 'EVENT_FEEDATA_FEEDATA', payload: out });
    } catch (e) { /* ignore */ }
  }

  function startLiveFeeTimer() {
    if (SIM.fees.timer) return;
    SIM.fees.liveReady = true;
    SIM.fees.timer = setInterval(liveFeeTick, 3200);
    // First movement shortly after startup/hydration so fees are visibly live.
    setTimeout(function () { if (SIM.ready) liveFeeTick(); }, 1800);
  }

  function feeUnitNumber(unit) {
    if (!unit) return NaN;
    try { if (typeof unit.toDefaultNumber === 'function') return Number(unit.toDefaultNumber()); } catch (e) { /* ignore */ }
    try { if (typeof unit.toNumber === 'function') return Number(unit.toNumber()); } catch (e2) { /* ignore */ }
    var n = Number(unit);
    return Number.isFinite(n) ? n : NaN;
  }

  function isUnitLike(v) {
    if (!v || typeof v !== 'object') return false;
    try { if (SIM.fees.wr && SIM.fees.wr(23).isNumberUnit(v)) return true; } catch (e) { /* ignore */ }
    return typeof v.toDefaultString === 'function' && typeof v.toDefaultNumber === 'function';
  }

  function scaleFeeUnit(unit, mult) {
    if (!unit || !Number.isFinite(mult) || Math.abs(mult - 1) < 1e-6) return unit;
    try {
      if (typeof unit.mul === 'function') {
        var scaled = unit.mul(mult);
        if (isUnitLike(scaled)) return scaled;
      }
    } catch (e) { /* ignore */ }
    return unit;
  }

  function pickFeeDataFallback(asset, base, feeAsset, fd) {
    var currency = (feeAsset && feeAsset.currency) || (base && base.currency) || (asset && asset.currency);
    try {
      if (fd && fd.fee && isUnitLike(fd.fee) && feeUnitNumber(fd.fee) > 0) return fd.fee;
      if (fd) {
        var gas = fd.gasPrice || fd.baseFeePerGas;
        if (gas && isUnitLike(gas) && feeUnitNumber(gas) > 0 && typeof gas.mul === 'function') {
          var tip = fd.tipGasPrice && isUnitLike(fd.tipGasPrice) && feeUnitNumber(fd.tipGasPrice) > 0 ? fd.tipGasPrice : null;
          var withTip;
          if (tip && typeof gas.add === 'function') withTip = gas.add(tip);
          if (withTip && isUnitLike(withTip)) return withTip.mul(21000);
          return gas.mul(21000);
        }
        if (fd.partialFee && isUnitLike(fd.partialFee) && feeUnitNumber(fd.partialFee) > 0) return fd.partialFee;
        if (fd.feePerKB && isUnitLike(fd.feePerKB) && feeUnitNumber(fd.feePerKB) > 0 && typeof fd.feePerKB.mul === 'function') {
          return fd.feePerKB.mul(0.25);
        }
      }
      if (currency && typeof currency.parse === 'function' && currency.defaultUnit) {
        return currency.parse('0.0001 ' + currency.defaultUnit.unitName);
      }
    } catch (e) { /* ignore */ }
    try { return currency ? currency.ZERO : null; } catch (e2) { return null; }
  }

  async function bridgeGetFees(params) {
    var cfg = SIM.fees;
    var wr = cfg.wr;
    var H = cfg.H;
    if (!H) throw new Error('Native fee bridge is not ready');
    var input = Object.assign({}, params || {});
    var assetName = input.assetName;
    var walletAccount = input.walletAccount || 'exodus_0';
    var asset = await withTimeout(H.assets.getAsset(assetName), 2500, null);
    if (!asset) throw new Error('Unknown asset: ' + String(assetName));
    var base = asset.baseAsset || asset;
    var feeAsset = asset.feeAsset || base;
    var st = window.store.getState();
    var fd = null;
    try { fd = wr(220).default(st)(base.name); } catch (e) { fd = null; }
    if (!fd) {
      try { fd = wr(5458).createPerAssetFeeData(base); } catch (e2) { fd = null; }
    }
    var mult = num(cfg.mult[base.name], 1);
    var postScale = !fd || !!FEE_POST_SCALE[base.name];

    if (!fd || !base.api || typeof base.api.getFee !== 'function') {
      var fbFees = { fee: pickFeeDataFallback(asset, base, feeAsset, fd) };
      if (postScale && fbFees.fee) fbFees.fee = scaleFeeUnit(fbFees.fee, mult);
      return fbFees;
    }

    var wa = null;
    try {
      var waFn = window.selectors.walletAccounts.get(st);
      wa = typeof waFn === 'function' ? waFn(walletAccount) : (waFn && waFn[walletAccount]);
    } catch (e) { /* ignore */ }

    var from = input.fromAddress;
    if (!from) {
      from = await withTimeout((async function () {
        var names = [asset.name, base.name];
        for (var i = 0; i < names.length; i++) {
          try {
            var r = await H.addressProvider.getReceiveAddress({ assetName: names[i], walletAccount: wa, useCache: true });
            if (r) return r.toString ? r.toString() : String(r);
          } catch (e) { /* try next */ }
        }
        return undefined;
      })(), 1600, undefined);
    }

    var to;
    if (input.toAddress) {
      try {
        if (base.address && typeof base.address.validate === 'function' && base.address.validate(input.toAddress)) {
          to = input.toAddress;
        }
      } catch (e) { /* invalid destination */ }
      if (to === undefined) {
        try {
          if (feeAsset.address && typeof feeAsset.address.validate === 'function' && feeAsset.address.validate(input.toAddress)) {
            to = input.toAddress;
          }
        } catch (e2) { /* ignore */ }
      }
    }

    var accountState;
    var txSet;
    try { accountState = await withTimeout(H.blockchainMetadata.getAccountState({ walletAccount: walletAccount, assetName: base.name }), 1600, undefined); } catch (e3) { /* ignore */ }
    try { txSet = await withTimeout(H.blockchainMetadata.getTxLog({ walletAccount: walletAccount, assetName: asset.name }), 1600, undefined); } catch (e4) { /* ignore */ }
    if (!txSet && base.name !== asset.name) {
      try { txSet = await withTimeout(H.blockchainMetadata.getTxLog({ walletAccount: walletAccount, assetName: base.name }), 1200, undefined); } catch (e5) { /* ignore */ }
    }

    var raw;
    try {
      raw = await withTimeout(Promise.resolve().then(function () {
        return base.api.getFee(Object.assign({}, input, {
          address: to,
          fromAddress: from,
          toAddress: to,
          asset: asset,
          accountState: accountState,
          txSet: txSet,
          feeData: fd
        }));
      }), 4500, undefined);
    } catch (e6) { raw = undefined; }

    var fees = null;
    if (isUnitLike(raw)) {
      fees = { fee: raw };
    } else if (raw && typeof raw === 'object') {
      fees = Object.assign({}, raw);
      if (fees.extraFee) {
        fees.extraFeeData = { extraFee: fees.extraFee };
        delete fees.extraFee;
      }
    }
    if (!fees) fees = {};
    if (!isUnitLike(fees.fee)) fees.fee = null;

    // Ripple's native sync estimator assumes an on-chain account state the
    // simulation does not mirror (it returns an account reserve of 0.2 XRP).
    // Use the live normalized feeData fee instead (300 drops = 0.0003 XRP).
    if (base.name === 'ripple' && fd && isUnitLike(fd.fee) && feeUnitNumber(fd.fee) > 0) {
      fees.fee = fd.fee;
    }

    if (!fees.fee || !(feeUnitNumber(fees.fee) > 0)) {
      fees.fee = pickFeeDataFallback(asset, base, feeAsset, fd);
    }
    if (postScale && fees.fee) fees.fee = scaleFeeUnit(fees.fee, mult);
    if (!fees.fee) fees.fee = pickFeeDataFallback(asset, base, feeAsset, fd);
    return fees;
  }

  function installNativeFeeBridge() {
    if (SIM.fees.installed) return true;
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      if (!wr) return false;
      var H = wr(25) && wr(25).default;
      if (!H || !H.fees || typeof H.fees.getFees !== 'function') return false;
      SIM.fees.wr = wr;
      SIM.fees.H = H;
      var bridge = function simGetFees(params) { return bridgeGetFees(params); };
      bridge.__exodusTestBridge = true;
      try { H.fees.getFees = bridge; } catch (e) { /* try defineProperty below */ }
      if (H.fees.getFees !== bridge) {
        try {
          Object.defineProperty(H.fees, 'getFees', { value: bridge, configurable: true, writable: true, enumerable: true });
        } catch (e2) { /* ignore */ }
      }
      SIM.fees.installed = H.fees.getFees === bridge || H.fees.getFees.__exodusTestBridge === true;
      if (SIM.fees.installed) {
        console.log('[Exodus Test] native network fee bridge installed.');
      } else {
        console.warn('[Exodus Test] native fees.getFees is not writable; send modal may stay disabled.');
      }
      return SIM.fees.installed;
    } catch (e) {
      // The IoC target is not initialized yet; caller retries.
      return false;
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Event interception                                                      */
  /* ----------------------------------------------------------------------- */

  document.addEventListener('click', function (e) {
    nativeSendConfirmClick(e);
  }, true);

  // Remember when the user deliberately collapses the native Price Chart.
  document.addEventListener('pointerdown', function (e) {
    var wrap = document.getElementById('wallet-asset-chart');
    if (!wrap || !e.target || !e.target.closest) return;
    var label = findChartLabel(wrap);
    if (!label) return;
    if (label === e.target || label.contains(e.target)) {
      SIM.chart.userCollapsed = chartIsExpanded(wrap);
    }
  }, true);

  function isTypingTarget(t) {
    if (!t || !t.tagName) return false;
    var tag = t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (t.isContentEditable) return true;
    return false;
  }

  window.addEventListener('keydown', function (e) {
    if (e.key === 'Insert' && !isTypingTarget(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      if (!SIM.add.open) openAddModal();
      return;
    }
    if (e.key === 'Escape') {
      if (SIM.add.open) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        if (SIM.add.editingId) resetAddForm();
        else closeAddModal();
      }
    }
  }, true);

  window.addEventListener('focus', requestPriceRefresh);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) requestPriceRefresh();
  });

  window.addEventListener('exodus-test:refresh', function () { requestPriceRefresh(); });

  /* ----------------------------------------------------------------------- */
  /* Boot                                                                    */
  /* ----------------------------------------------------------------------- */

  function installStoreSubscription() {
    if (SIM.storeSubscribed) return;
    SIM.storeSubscribed = true;
    try {
      window.store.subscribe(function () {
        if (SIM.applying) return;
        scheduleReconcile();
      });
    } catch (e) { /* ignore */ }
  }

  function startDomWatchers() {
    if (SIM.domObserver || !document.body) return;
    try {
      SIM.domObserver = new MutationObserver(function () { scheduleDomWork(); });
      SIM.domObserver.observe(document.body, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
    setInterval(function () {
      if (SIM.ready) runDomWork();
    }, 700);
    setInterval(function () {
      if (SIM.ready) reconcile();
    }, 2500);
    setInterval(function () {
      if (!SIM.ready) return;
      if (!SIM.fees.installed) installNativeFeeBridge();
      if (SIM.fees.installed && !SIM.fees.timer) startLiveFeeTimer();
    }, 300);
  }

  function attachIpcListeners() {
    ipc.on('sim:v2:state', function (_event, payload) {
      if (!payload || !payload.state) return;
      SIM.state = payload.state;
      if (SIM.ready) {
        applyAll(false);
        if (SIM.add.open) renderAddDynamic();
      }
    });
    ipc.on('sim:v2:market', function (_event, payload) {
      if (!payload) return;
      if (payload.market) SIM.market = payload.market;
      if (payload.status) SIM.status = payload.status;
      if (SIM.ready) {
        applyAll(false);
        if (SIM.add.open) renderAddDynamic();
      }
    });
    ipc.on('sim:v2:market-status', function (_event, payload) {
      if (!payload) return;
      if (payload.market) SIM.market = payload.market;
      if (payload.status) SIM.status = payload.status;
      if (SIM.ready) {
        applyAll(false);
        if (SIM.add.open) renderAddDynamic();
      }
    });
    ipc.on('sim:v2:history', function (_event, payload) {
      if (!payload || !payload.history) return;
      SIM.history = payload.history;
      if (SIM.ready) applyAll(false);
    });
  }

  var bootPromise = null;
  var hydratePromise = null;

  // Obtain the native Redux store/selectors as soon as the native webpack
  // bundle has run. The isolated copy exposes its webpack require function
  // (see tools/patch-copy.js) so hydration no longer waits for the lazy
  // globalThis globals module.
  function ensureNativeGlobals() {
    try {
      if (!window.store || !window.selectors) {
        var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
        if (wr) {
          if (!window.flux) {
            try { globalThis.flux = wr(8); } catch (e) { /* ignore */ }
          }
          if (!window.store && window.flux && window.flux.store) globalThis.store = window.flux.store;
          if (!window.selectors) {
            try {
              var sel = wr(4);
              globalThis.selectors = (sel && sel.default) || sel;
            } catch (e2) { /* ignore */ }
          }
          if (!globalThis.Exodus) {
            try { globalThis.Exodus = wr(207); } catch (e3) { /* ignore */ }
          }
          if (!globalThis.notificationUtil) {
            try {
              var nm = wr(1219);
              globalThis.notificationUtil = (nm && (nm.notificationService || nm.default)) || nm;
            } catch (e4) { /* ignore */ }
          }
        }
      }
      return !!(window.store && typeof window.store.getState === 'function' &&
        typeof window.store.dispatch === 'function' && window.selectors &&
        window.selectors.assets && typeof window.selectors.assets.all === 'function');
    } catch (e) {
      return false;
    }
  }

  function getBootPromise() {
    if (!bootPromise) bootPromise = bootstrap();
    return bootPromise;
  }

  async function hydrateNative() {
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async function () {
      try {
        for (var i = 0; i < 600 && !ensureNativeGlobals(); i++) await sleep(10);
        if (!ensureNativeGlobals()) {
          console.warn('[Exodus Test] native store/selectors did not become available.');
          return false;
        }
        // Replace the hanging native fee service as early as the IoC target allows.
        installNativeFeeBridge();
        var booted = await getBootPromise();
        if (!booted) {
          console.warn('[Exodus Test] could not load simulation state from main process.');
          return false;
        }
        if (SIM.ready) {
          applyAll(true);
          return true;
        }
        SIM.ready = true;
        installStoreSubscription();
        if (installNativeFeeBridge()) startLiveFeeTimer();
        refreshAssetCatalog(true);
        applyAll(true);
        // The chart may mount a tick or two after the initial history dispatch.
        setTimeout(runDomWork, 60);
        setTimeout(runDomWork, 300);
        setTimeout(runDomWork, 900);
        setTimeout(runDomWork, 1600);
        // Begin incoming transaction notifications after the first native render.
        setTimeout(function () {
          if (!SIM.ready) return;
          try { processIncomingNotifications(); } catch (e) { /* ignore */ }
        }, 850);
        // Native wallet bootstrap/unlock runs right after first render; reconcile
        // shortly after so nothing it resets can leave a zero-balance window.
        setTimeout(function () { if (SIM.ready) reconcile(); }, 350);
        setTimeout(function () { if (SIM.ready) reconcile(); }, 1000);
        setTimeout(function () { if (SIM.ready) reconcile(); }, 2200);
        ipc.invoke('sim:v2:action', 'refresh', null).catch(function () { /* ignore */ });
        console.log('[Exodus Test] simulation layer hydrated before native render.');
        return true;
      } catch (err) {
        console.warn('[Exodus Test] hydrate failed:', err && err.message ? err.message : err);
        return false;
      }
    })();
    return hydratePromise;
  }

  // Called by the patched native renderApp() right before ReactDOM.render so
  // saved holdings/transactions and cached live prices are in the store for the
  // very first paint.
  window.__exodusTestHydrate = hydrateNative;

  async function bootstrap() {
    for (var attempt = 0; attempt < 40; attempt++) {
      try {
        var res = await ipc.invoke('sim:v2:bootstrap');
        if (res && res.state) {
          SIM.state = res.state;
          SIM.market = res.market || null;
          SIM.history = res.history || null;
          SIM.status = res.status || null;
          return true;
        }
      } catch (err) {
        if (attempt === 0 || attempt === 10) {
          console.warn('[Exodus Test] bootstrap retry:', err && err.message ? err.message : err);
        }
      }
      await sleep(250);
    }
    return false;
  }

  async function init() {
    var staleFlow = document.getElementById('xt-flow-overlay');
    if (staleFlow && staleFlow.parentNode) staleFlow.parentNode.removeChild(staleFlow);
    ensureAddModal();
    startDomWatchers();
    setInterval(function () {
      if (SIM.ready && SIM.add.open) refreshAddConversion();
    }, 1200);
    // The patched native renderApp() calls window.__exodusTestHydrate right
    // before ReactDOM.render. Do not require native modules earlier than that:
    // renderApp first loads the native config/ioc prerequisites.
    if (!SIM.ready) {
      setTimeout(function () { if (!SIM.ready) hydrateNative(); }, 4000);
    }
  }

  // Start loading simulation state and listening for main-process broadcasts
  // immediately, before the native bundle finishes evaluating.
  attachIpcListeners();
  getBootPromise();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { init(); });
  } else {
    init();
  }
})();
