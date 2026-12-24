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

  // Formats a USD value for the editable USD Value input. No "$" sign (the
  // field renders its own prefix): 2 decimals, 4 for sub-cent values, commas.
  function formatUsdValueLabel(v, forceDigits) {
    var n = Number(v);
    if (!Number.isFinite(n) || n < 0) n = 0;
    var abs = Math.abs(n);
    var digits = typeof forceDigits === 'number' ? forceDigits : (abs > 0 && abs < 0.01 ? 4 : 2);
    var fixed = abs.toFixed(digits);
    var parts = fixed.split('.');
    var intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (n < 0 ? '-' : '') + intPart + (parts[1] ? '.' + parts[1] : '');
  }

  // Keeps only a non-negative decimal while the user types in the USD input.
  function sanitizeUsdInput(raw) {
    var s = String(raw === null || raw === undefined ? '' : raw).replace(/[^0-9.]/g, '');
    var dot = s.indexOf('.');
    if (dot !== -1) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '');
    s = s.replace(/^0+(?=\d)/, '');
    if (s.charAt(0) === '.') s = '0' + s;
    if (dot !== -1 || s.indexOf('.') !== -1) {
      var p = s.indexOf('.');
      if (p !== -1 && s.length - p - 1 > 8) s = s.slice(0, p + 9);
    }
    if (s.length > 18) s = s.slice(0, 18);
    return s;
  }

  // Keeps only a non-negative dollar amount with at most two decimals for the
  // Add Money card.
  function sanitizeBuyUsdInput(raw) {
    var s = sanitizeUsdInput(raw);
    var p = s.indexOf('.');
    if (p !== -1 && s.length - p - 1 > 2) s = s.slice(0, p + 3);
    return s;
  }

  // Converts a USD value into crypto units with extra precision (up to 12
  // decimals) so typing USD into the form converts at the live price exactly.
  function preciseAmountToString(n) {
    var v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    var s = v.toFixed(12);
    if (!(Number(s) > 0)) {
      s = v.toPrecision(6);
      if (/e/i.test(s)) s = v.toFixed(18);
    }
    s = String(s).replace(/0+$/, '').replace(/\.$/, '');
    return s && s !== '0' ? s : amountToString(v);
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

  // Simulated staking APYs (%) for stakeable coins (raw asset name -> APY).
  // Reference rates only: staking here is local play-money math, not a
  // validator or a yield promise. Assets missing here are not offered.
  var STAKE_APY = {
    ethereum: 3.2, solana: 7.4, cardano: 2.8, cosmos: 14.5, polkadot: 12.8,
    matic: 4.2, polygon: 4.2, avalanchec: 5.6, bsc: 3.1, bnbmainnet: 3.1,
    tronmainnet: 4.3, algorand: 4.9, aptos: 6.8, sui: 2.4, tezos: 5.2,
    ton: 3.8, hedera: 6.5, filecoin: 4.0, osmosis: 9.5, injective: 11.2,
    kava: 12.6, internetcomputer: 9.8
  };
  var STAKE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

  function stakeAssetsList() {
    return RAW_ASSETS.filter(function (a) { return STAKE_APY[a.name] > 0; });
  }

  // Raw Exodus assets that make up the combined ETH balance (and fee balance).
  var ETH_KEYS = ['ethereum', 'basemainnet', 'aurora', 'ethereumarbnova', 'ethereumarbone', 'evm0xe708', 'optimism'];

  /* ----------------------------------------------------------------------- */
  /* Cash (USD) pseudo-asset + coin accent helpers                           */
  /* ----------------------------------------------------------------------- */

  // Cash is a synthetic holding stored in state.holdings.cash_usd. It is not a
  // native Exodus asset and never appears in the transaction asset picker; it
  // is priced at exactly $1.00 and is counted in portfolio + native fiat totals.
  var CASH_NAME = 'cash_usd';
  var CASH_ASSET = {
    name: CASH_NAME,
    label: 'Cash (USD)',
    ticker: 'USD',
    primaryColor: '#2EBD85',
    gradientColors: ['#46D9A1', '#1C9A66']
  };
  var QUICK_TARGET_AUTO = '__active__';
  var LAST_QUICK_TX_KEY = 'exodusTest.lastQuickTx.v1';
  var NOTIFY_SETTINGS_KEY = 'exodusTest.notifySettings.v1';
  var PRICE_OVERRIDE_KEY = 'exodusTest.priceOverrides.v1';
  var MAX_SCHEDULE_DELAY_MS = 30 * 24 * 60 * 60 * 1000;
  var KEYBIND_DEFAULTS = {
    toggleStudio: 'Insert', addCash: 'Ctrl+Shift+KeyA',
    quickReceive: 'Ctrl+Shift+KeyR', quickSend: '', confirmPending: 'Ctrl+Shift+KeyD',
    openBalances: '', openOverview: ''
  };

  // MacBook keyboards have no Insert key, so macOS also accepts Cmd+K for
  // opening / closing Simulation Studio when toggleStudio is left at Insert.
  function isMacPlatform() {
    try {
      if (SIM && SIM.platform) return SIM.platform === 'darwin';
      var nav = typeof navigator !== 'undefined' ? navigator : null;
      if (!nav) return false;
      var p = nav.platform || (nav.userAgentData && nav.userAgentData.platform) || '';
      if (/mac/i.test(p)) return true;
      var ua = nav.userAgent || '';
      return /Macintosh|Mac OS X/i.test(ua) && !/iPhone|iPad|iPod/i.test(ua);
    } catch (e) { return false; }
  }
  var MAC_TOGGLE_FALLBACK = isMacPlatform();
  var KEYBIND_CASH_AMOUNT_KEY = 'exodusTest.quickAddAmount.v1';
  var KEYBIND_TARGET_KEY = 'exodusTest.quickAddTarget.v1';
  // Preset chips for convenience; the editor accepts any USD amount now.
  var KEYBIND_CASH_AMOUNTS = [10, 25, 50, 100, 250, 500, 1000, 5000, 10000];
  var KEYBIND_CASH_DEFAULT = 100;

  function validHex6(v) {
    return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim());
  }

  function hexToRgb(hex) {
    if (!validHex6(hex)) return { r: 122, g: 99, b: 255 };
    var s = hex.trim().slice(1);
    return { r: parseInt(s.slice(0, 2), 16), g: parseInt(s.slice(2, 4), 16), b: parseInt(s.slice(4, 6), 16) };
  }

  function hexToRgba(hex, alpha) {
    var c = hexToRgb(hex);
    return 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + alpha + ')';
  }

  function mixHex(hex, targetHex, t) {
    var a = hexToRgb(hex);
    var b = hexToRgb(targetHex);
    var mix = function (x, y) { return Math.round(x + (y - x) * t).toString(16).padStart(2, '0'); };
    return '#' + mix(a.r, b.r) + mix(a.g, b.g) + mix(a.b, b.b);
  }

  function hexLuminance(hex) {
    var c = hexToRgb(hex);
    var lin = function (v) {
      var s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  }

  var FALLBACK_ACCENTS = {
    bitcoin: ['#FFC82D', '#FE9D39'],
    ethereum: ['#8890D7', '#6870B5'],
    solana: ['#14F195', '#9BFFD7'],
    dogecoin: ['#AAA27B', '#978129'],
    ripple: ['#11AAE2', '#016197'],
    cardano: ['#5B8BFF', '#285DDB'],
    litecoin: ['#D6D6D6', '#8A8A8A'],
    polkadot: ['#F461AF', '#E6007A'],
    avalanchec: ['#FE7C7D', '#E84142'],
    bsc: ['#FFB700', '#D8AC29'],
    tetherusd: ['#53AE94', '#2E9175'],
    tronmainnet: ['#FF5C5C', '#D93636'],
    cosmos: ['#7B8BFF', '#4B5BD6'],
    matic: ['#9B6BFF', '#7B4DE0'],
    polygon: ['#9B6BFF', '#7B4DE0']
  };
  var FALLBACK_ACCENT_PAIRS = [
    ['#5B9DFF', '#2F6FE0'], ['#9C8CFF', '#6E5AE8'], ['#3FD0C9', '#1E9E98'],
    ['#FF9D6C', '#E0713C'], ['#E585D8', '#B558A9'], ['#6FCF97', '#3A9E68'],
    ['#F2C15C', '#CE9A2E'], ['#7FB2FF', '#4C82D9']
  ];

  function fallbackAccentPair(name) {
    if (FALLBACK_ACCENTS[name]) return FALLBACK_ACCENTS[name];
    var h = 0;
    var s = String(name || '');
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return FALLBACK_ACCENT_PAIRS[h % FALLBACK_ACCENT_PAIRS.length];
  }

  // Native Exodus assets expose primaryColor + gradientColors; use those so
  // every coin keeps its real brand colour. Falls back gracefully pre-catalog.
  function assetAccent(name) {
    if (name === CASH_NAME) {
      var cg = CASH_ASSET.gradientColors;
      return {
        primary: CASH_ASSET.primaryColor, g0: cg[0], g1: cg[1],
        soft: hexToRgba(CASH_ASSET.primaryColor, 0.14),
        line: hexToRgba(CASH_ASSET.primaryColor, 0.45),
        text: mixHex(CASH_ASSET.primaryColor, '#ffffff', 0.28),
        ink: '#04130c'
      };
    }
    var a = null;
    try { a = getAssets()[name] || null; } catch (e) { a = null; }
    var primary = a && validHex6(a.primaryColor) ? a.primaryColor.trim() : '';
    var grad = a && Array.isArray(a.gradientColors) ? a.gradientColors.filter(validHex6) : [];
    var fallback = fallbackAccentPair(name);
    var g0 = grad[0] || primary || fallback[0];
    var g1 = grad[1] || primary || fallback[1];
    if (!primary) primary = grad[0] || fallback[0];
    var avgLum = (hexLuminance(g0) + hexLuminance(g1)) / 2;
    return {
      primary: primary, g0: g0, g1: g1,
      soft: hexToRgba(primary, 0.14),
      line: hexToRgba(primary, 0.45),
      text: hexLuminance(primary) > 0.45 ? primary : mixHex(primary, '#ffffff', 0.32),
      ink: avgLum > 0.36 ? '#0b0d11' : '#ffffff'
    };
  }

  // Real Exodus coin logos. The native UI bundle maps every asset name to its
  // bundled SVG (webpack module 6813); we read that same map so the panel uses
  // the exact native Bitcoin / Ethereum / etc. artwork. Falls back to scanning
  // the rendered native DOM, then to the coloured-initial badge.
  var COIN_ICON_MAP = null;
  function coinIconMap() {
    if (COIN_ICON_MAP) return COIN_ICON_MAP;
    var map = {};
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      if (wr) {
        var m = wr(6813);
        var d = (m && m.default) || m;
        if (d && typeof d === 'object') {
          Object.keys(d).forEach(function (k) {
            if (typeof d[k] === 'string' && d[k]) map[String(k).toLowerCase()] = d[k];
          });
        }
      }
    } catch (e) { /* ignore */ }
    try {
      $$('img[alt^="icon-"]').forEach(function (img) {
        var n = String(img.getAttribute('alt') || '').replace(/^icon-/, '').toLowerCase();
        var src = img.getAttribute('src') || '';
        if (n && src && !map[n]) map[n] = src;
      });
    } catch (e2) { /* ignore */ }
    if (Object.keys(map).length) COIN_ICON_MAP = map;
    return map;
  }

  function coinIconSrc(name) {
    if (!name || name === CASH_NAME) return '';
    var map = coinIconMap();
    var key = String(name);
    var low = key.toLowerCase();
    if (map[low]) return map[low];
    try {
      var assets = getAssets();
      var a = assets[key] || assets[low];
      if (a) {
        var base = String(a.baseAssetName || (a.baseAsset && a.baseAsset.name) || '').toLowerCase();
        if (base && map[base]) return map[base];
        var tk = String(a.displayTicker || a.ticker || '').toLowerCase();
        if (tk && map[tk]) return map[tk];
      }
    } catch (e) { /* ignore */ }
    if (map[low.replace(/-/g, '')]) return map[low.replace(/-/g, '')];
    return '';
  }

  function paintCoinBadge(el, name) {
    if (!el) return;
    var acc = assetAccent(name);
    el.style.setProperty('--coin', acc.g0);
    el.style.setProperty('--coin-2', acc.g1);
    el.style.setProperty('--coin-ink', acc.ink);
    var title = assetDisplayName(name) + (assetTicker(name) ? ' (' + assetTicker(name) + ')' : '');
    el.setAttribute('title', title);
    var src = coinIconSrc(name);
    if (src) {
      var img = el.querySelector('img.xt-coin-img');
      if (!img) {
        el.textContent = '';
        img = document.createElement('img');
        img.className = 'xt-coin-img';
        img.alt = '';
        img.setAttribute('draggable', 'false');
        img.setAttribute('aria-hidden', 'true');
        el.appendChild(img);
      }
      if (img.getAttribute('src') !== src) img.setAttribute('src', src);
      el.classList.add('has-coin-icon');
      return;
    }
    var oldImg = el.querySelector('img.xt-coin-img');
    if (oldImg && oldImg.parentNode) oldImg.parentNode.removeChild(oldImg);
    el.classList.remove('has-coin-icon');
    var ticker = assetTicker(name) || assetDisplayName(name) || '?';
    el.textContent = name === CASH_NAME ? '$' : (ticker.slice(0, 1).toUpperCase() || '?');
  }

  function coinBadge(name, cls) {
    var el = h('span', { class: 'xt-coin-badge' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true' });
    paintCoinBadge(el, name);
    return el;
  }

  // Returns an <img> rendered with the native asset logo, or null when the
  // asset has no bundled icon (caller can fall back to coinBadge).
  function coinIconImg(name, cls) {
    var src = coinIconSrc(name);
    if (!src) return null;
    return h('img', { class: 'xt-coin-img' + (cls ? ' ' + cls : ''), src: src, alt: '', draggable: 'false', 'aria-hidden': 'true' });
  }

  // Push the selected asset's native colours onto the overlay as CSS vars so
  // form controls (Save button, focus rings, picker, price strip) adopt the
  // coin's own colour, like the real Exodus asset page.
  function applyCoinTheme(name) {
    var els = SIM.addEls;
    if (!els || !els.overlay) return;
    var acc = assetAccent(name || 'bitcoin');
    var st = els.overlay.style;
    st.setProperty('--xt-coin', acc.primary);
    st.setProperty('--xt-coin-g0', acc.g0);
    st.setProperty('--xt-coin-g1', acc.g1);
    st.setProperty('--xt-coin-soft', acc.soft);
    st.setProperty('--xt-coin-line', acc.line);
    st.setProperty('--xt-coin-text', acc.text);
    st.setProperty('--xt-coin-ink', acc.ink);
  }

  /* ----------------------------------------------------------------------- */
  /* Keybinds (persisted per profile in localStorage)                        */
  /* ----------------------------------------------------------------------- */

  var KEYBIND_STORAGE = 'exodusTest.keybinds.v1';
  var KEYBIND_DEFS = [
    { id: 'toggleStudio', label: 'Open / close Studio', desc: 'Show or hide the panel', fallback: 'Insert', clearable: false },
    { id: 'addCash', label: 'Quick-add money', desc: 'Adds the USD value below to the active coin (or the pinned target)', fallback: 'Ctrl+Shift+KeyA', clearable: true },
    { id: 'quickReceive', label: 'Quick Receive', desc: 'Start a 60s Receiving\u2026 transfer from the form or last amount', fallback: 'Ctrl+Shift+KeyR', clearable: true },
    { id: 'quickSend', label: 'Quick Send', desc: 'Send the form or last amount out of the balance', fallback: '', clearable: true },
    { id: 'confirmPending', label: 'Confirm pending transfers', desc: 'Skip the 60s wait for every Receiving\u2026 transfer', fallback: 'Ctrl+Shift+KeyD', clearable: true },
    { id: 'openBalances', label: 'Open Balances tab', desc: 'Jump to cash + balances', fallback: '', clearable: true },
    { id: 'openOverview', label: 'Open Overview tab', desc: 'Jump to portfolio overview', fallback: '', clearable: true }
  ];
  var KB_MODS = ['Ctrl', 'Alt', 'Shift', 'Meta'];
  // Any single key or combo can be recorded (Esc still cancels recording and
  // bare keys stay blocked while typing in an input so they keep their normal
  // text-editing role there).
  var KB_CODE_RE = /^(Key[A-Z]|Digit[0-9]|Numpad[0-9]|Numpad(Add|Subtract|Multiply|Divide|Decimal|Enter)|F([1-9]|1[0-9]|2[0-4])|Insert|Delete|Home|End|PageUp|PageDown|Space|Pause|ScrollLock|PrintScreen|Tab|Enter|Backspace|CapsLock|Arrow(Up|Down|Left|Right)|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Minus|Equal|Backquote)$/;

  function parseBinding(str) {
    if (typeof str !== 'string') return null;
    var raw = str.trim();
    if (!raw) return null;
    var parts = raw.split('+').map(function (p) { return p.trim(); }).filter(Boolean);
    if (parts.length < 1) return null;
    var code = parts.pop();
    if (!KB_CODE_RE.test(code)) return null;
    var mods = [];
    for (var i = 0; i < parts.length; i++) {
      var match = null;
      for (var m = 0; m < KB_MODS.length; m++) {
        if (KB_MODS[m].toLowerCase() === parts[i].toLowerCase()) { match = KB_MODS[m]; break; }
      }
      if (!match || mods.indexOf(match) !== -1) return null;
      mods.push(match);
    }
    mods = KB_MODS.filter(function (m) { return mods.indexOf(m) !== -1; });
    return { mods: mods, code: code, str: mods.concat([code]).join('+') };
  }

  function codeLabel(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return 'Num ' + code.slice(6);
    var map = {
      ArrowUp: '\u2191', ArrowDown: '\u2193', ArrowLeft: '\u2190', ArrowRight: '\u2192',
      Space: 'Space', PageUp: 'PgUp', PageDown: 'PgDn', ScrollLock: 'ScrLk',
      PrintScreen: 'PrtSc', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
      Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Minus: '-', Equal: '=',
      Backquote: '`', Tab: 'Tab', Enter: 'Enter', Backspace: 'Backspace', CapsLock: 'Caps',
      NumpadAdd: 'Num +', NumpadSubtract: 'Num -', NumpadMultiply: 'Num *', NumpadDivide: 'Num /',
      NumpadDecimal: 'Num .', NumpadEnter: 'Num Enter'
    };
    return map[code] || code;
  }

  function bindingParts(str) {
    var p = parseBinding(str);
    if (!p) return [];
    return p.mods.concat([codeLabel(p.code)]);
  }

  function bindingText(str) {
    var parts = bindingParts(str);
    return parts.length ? parts.join(' + ') : 'Not set';
  }

  function copyKeybinds(obj) {
    var out = {};
    KEYBIND_DEFS.forEach(function (def) { out[def.id] = (obj && obj[def.id]) || ''; });
    return out;
  }

  function loadKeybinds() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(KEYBIND_STORAGE) || 'null'); } catch (e) { saved = null; }
    var out = {};
    KEYBIND_DEFS.forEach(function (def) {
      var has = saved && typeof saved === 'object' && Object.prototype.hasOwnProperty.call(saved, def.id);
      if (!has) { out[def.id] = def.fallback; return; }
      var v = saved[def.id];
      if (typeof v !== 'string' || !v.trim()) {
        out[def.id] = def.id === 'toggleStudio' ? def.fallback : '';
        return;
      }
      var p = parseBinding(v);
      if (!p) { out[def.id] = def.fallback; return; }
      out[def.id] = p.str;
    });
    return out;
  }

  function normalizeQuickAddAmount(value, fallback) {
    var n = Number(value);
    if (!Number.isFinite(n) || !(n > 0)) return fallback;
    n = Math.min(n, 1e12);
    n = Math.round(n * 100) / 100;
    return n > 0 ? n : fallback;
  }

  function loadCashAddAmount() {
    var v = NaN;
    try { v = Number(localStorage.getItem(KEYBIND_CASH_AMOUNT_KEY)); } catch (e) { v = NaN; }
    return normalizeQuickAddAmount(v, KEYBIND_CASH_DEFAULT);
  }

  function saveCashAddAmount(value) {
    var n = normalizeQuickAddAmount(value, normalizeQuickAddAmount(SIM.keybinds && SIM.keybinds.cashAmount, KEYBIND_CASH_DEFAULT));
    SIM.keybinds.cashAmount = n;
    try { localStorage.setItem(KEYBIND_CASH_AMOUNT_KEY, String(n)); } catch (e) { /* ignore */ }
    return n;
  }

  // Commits the editable quick-add USD amount from the Keybinds card.
  function commitKbCashAmount(input, quiet) {
    var cur = normalizeQuickAddAmount(SIM.keybinds.cashAmount, KEYBIND_CASH_DEFAULT);
    var raw = String(input && input.value !== undefined && input.value !== null ? input.value : '').replace(/,/g, '').trim();
    var n = Number(raw);
    if (!raw || !Number.isFinite(n) || !(n > 0) || n > 1e12) {
      if (input) input.value = String(cur);
      if (!quiet) setKeybindMessage('Enter a quick-add amount greater than $0 (up to $1,000,000,000,000).', true);
      return false;
    }
    n = Math.max(0.01, Math.round(n * 100) / 100);
    saveCashAddAmount(n);
    if (input) input.value = String(n);
    if (!quiet) {
      var mode = quickAddTargetMode();
      var target = quickAddTargetName();
      setKeybindMessage('Quick-add value set to +' + fmtUsd(n) + ' per press' +
        (mode === QUICK_TARGET_AUTO ? ' (following the active coin: ' + quickAddTargetFullLabel(target) + ').' : ' of ' + quickAddTargetFullLabel(target) + '.'), false);
    }
    renderKeybindHints();
    return true;
  }

  // Compact label for the narrow hex-key hint in the Cash strip (+$10k, +$250).
  function cashAmountShort(amt) {
    var n = Number(amt);
    if (!Number.isFinite(n) || n <= 0) return '$0';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'b';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'm';
    if (n >= 1000) return '$' + (n / 1000).toFixed(2).replace(/\.?0+$/, '') + 'k';
    return '$' + (Math.round(n * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  // Quick-add target: follows the active coin by default ("unless you change
  // it"), or is pinned to Cash (USD) / any crypto asset from the picker.
  function loadQuickAddTarget() {
    var v = '';
    try { v = String(localStorage.getItem(KEYBIND_TARGET_KEY) || '').trim(); } catch (e) { v = ''; }
    if (v === QUICK_TARGET_AUTO) return QUICK_TARGET_AUTO;
    return /^[A-Za-z0-9_]+$/.test(v) ? v : QUICK_TARGET_AUTO;
  }

  function saveQuickAddTarget(name) {
    var target = (name === QUICK_TARGET_AUTO || (typeof name === 'string' && name === CASH_NAME) || isKnownQuickAddTarget(name))
      ? name : QUICK_TARGET_AUTO;
    SIM.keybinds.cashTarget = target;
    try { localStorage.setItem(KEYBIND_TARGET_KEY, target); } catch (e) { /* ignore */ }
    return target;
  }

  function isKnownQuickAddTarget(name) {
    if (name === CASH_NAME) return true;
    if (!name) return false;
    if (RAW_BY_NAME[name]) return true;
    var assets = getAssets();
    return !!(assets && assets[name]);
  }

  // Resolves the stored target mode: QUICK_TARGET_AUTO or a pinned asset name.
  function quickAddTargetMode() {
    var t = SIM.keybinds.cashTarget || QUICK_TARGET_AUTO;
    if (t === QUICK_TARGET_AUTO) return QUICK_TARGET_AUTO;
    if (isKnownQuickAddTarget(t)) return t;
    return QUICK_TARGET_AUTO;
  }

  // Resolves whichever coin is active right now (form selection while the
  // Studio is open, otherwise the coin page open in Exodus).
  function quickAddAutoResolvedName() {
    var active = null;
    if (SIM.add && SIM.add.open && SIM.addEls && SIM.addEls.assetSel && SIM.addEls.assetSel.value) {
      active = SIM.addEls.assetSel.value;
    }
    if (!active) active = findActiveAssetName();
    if (active && RAW_BY_NAME[active]) return active;
    return 'bitcoin';
  }

  // Resolved target for the next quick-add. In auto mode it follows whichever
  // coin the user is currently in; a pinned target overrides that until the
  // user picks "Active coin (auto)" again.
  function quickAddTargetName() {
    var mode = quickAddTargetMode();
    if (mode !== QUICK_TARGET_AUTO) return mode;
    return quickAddAutoResolvedName();
  }

  function quickAddTargetList() {
    return [CASH_ASSET].concat(RAW_ASSETS);
  }

  function quickAddTargetFullLabel(name) {
    var label = assetDisplayName(name) || String(name || '');
    var ticker = assetTicker(name);
    if (!ticker || label.toUpperCase().indexOf(ticker.toUpperCase()) !== -1) return label;
    return label + ' (' + ticker + ')';
  }

  // Converts the selected USD value into units of `target` using the live
  // price. Cash (USD) is 1:1; crypto keeps 8 decimal places.
  function quickAddUnitsFor(target, usdAmount) {
    var amt = num(usdAmount, 0);
    if (!(amt > 0)) return { ok: false, error: 'Set a quick-add value greater than zero.' };
    if (target === CASH_NAME) return { ok: true, units: Math.round(amt * 100) / 100, price: 1, amt: amt };
    var price = priceForRawAsset(target);
    if (price === null || !(price > 0)) {
      return { ok: false, error: 'No live price for ' + assetDisplayName(target) + ' yet. Try again in a moment.' };
    }
    var rawUnits = amt / price;
    var units = Number(rawUnits.toFixed(8));
    if (!(units > 0)) units = Number(rawUnits.toPrecision(4));
    if (!(units > 0) || !Number.isFinite(units) || units > 1e15) {
      return { ok: false, error: 'That value is too large for ' + assetDisplayName(target) + '.' };
    }
    return { ok: true, units: units, price: price, amt: amt };
  }

  function roundBalanceAmount(name, v) {
    var n = num(v, 0);
    if (name === CASH_NAME) return Math.round(n * 100) / 100;
    var r = Number(n.toFixed(8));
    if (!(r > 0) && n > 0) r = Number(n.toPrecision(6));
    return r;
  }

  function bindingFromEvent(e) {
    var code = e.code || '';
    if (!code) return { error: 'That key isn\u2019t supported. Try a letter, number, F-key, arrow or punctuation key.' };
    if (/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(code)) return { modifierOnly: true };
    if (!KB_CODE_RE.test(code)) return { error: 'That key can\u2019t be used. Try a letter, number, F-key, arrow, symbol or numpad key.' };
    var mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    return { str: mods.concat([code]).join('+') };
  }

  function eventMatchesBinding(e, str) {
    var b = parseBinding(str);
    if (!b) return false;
    var evMods = [];
    if (e.ctrlKey) evMods.push('Ctrl');
    if (e.altKey) evMods.push('Alt');
    if (e.shiftKey) evMods.push('Shift');
    if (e.metaKey) evMods.push('Meta');
    if (evMods.join('+') !== b.mods.join('+')) return false;
    return e.code === b.code;
  }

  /* ----------------------------------------------------------------------- */
  /* Simulation runtime                                                      */
  /* ----------------------------------------------------------------------- */

  var SIM = {
    ready: false,
    applying: false,
    state: null,
    market: null,
    history: null,
    update: null,
    status: null,
    lastSig: { prices: null, holdings: null, tx: null, history: null, enabled: null, catalog: null, orders: null, fiatOrders: null, depth: null, accountIds: null },
    catalog: { sig: null },
    balTouched: {},
    txNotify: { initialized: false, bootedAt: 0, pending: {}, confirmed: {}, scheduled: false },
    notify: loadNotifySettings(),
    pill: { el: null, refs: null, sig: '', flashUntil: 0, flashAmt: '', flashCount: 0 },
    priceOverrides: loadPriceOverrides(),
    quick: { last: loadLastQuickTx(), flash: null, flashTimer: null, busy: false, statusTimer: null },
    buyBusy: false,
    swapBusy: false,
    stakeBusy: false,
    age: { busy: false, draftDate: '' },
    depthPending: false,
    depthPendingSig: null,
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
      txLimit: 200,
      assetMenuOpen: false,
      kbTargetMenuOpen: false,
      pendingQuick: null
    },
    addEls: null,
    keybinds: {
      recording: null,
      effective: loadKeybinds(),
      pending: null,
      dirty: false,
      cashAmount: loadCashAddAmount(),
      cashTarget: loadQuickAddTarget(),
      message: { text: '', error: false }
    },
    cash: { applying: false },
    network: null,
    identityExtract: { running: false, attempts: 0, done: false, lastAt: 0, timer: null, best: 0, stablePasses: 0, nativeSig: null },
    peerCard: { assetSig: '', selectedAsset: '', selectedAccount: '', acctSig: '', nameDirty: false, busy: false, msgTimer: null, selSig: '' },
    peerNotice: { lastKey: '', lastAt: 0 },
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
    nativeView: {
      el: null, inner: null, slot: null, view: null, visible: false,
      preferred: null, route: '', markers: {}, installed: false,
      observer: null, observedContent: null, syncTimer: null,
      navBusy: false, internalClick: false, navAt: 0, recoverAt: 0
    },
    nativeSwap: {
      installed: false, wr: null, H: null, store: null, j: null, redux: null,
      atoms: null, S: null, bridge: null, busy: false, publishing: false,
      unsub: null, lastPublish: 0, lastRefresh: 0, routeActive: false
    },
    nativeFiat: {
      ready: false, installed: false, wr: null, flux: null, store: null, S: null,
      nav: null, H: null, FiatOrder: null, FiatOrderSet: null, bridge: null,
      assets: null, assetsInfo: null, assetsSig: '', assetsPublishedSig: '',
      pendingOrders: {}, doneOrders: {}, completing: {}, createLock: null,
      publishing: false, ordersSig: null, lastPublish: 0, rpcPatched: false,
      popup: {
        accMs: 0, accumAt: 0, shown: false, active: false, sawOnramp: false,
        openedAt: 0, returnTo: '', closeEl: null, modalEl: null, modalParts: null,
        modalVisible: false, modalData: null
      }
    },
    nativeStaking: {
      autoCompound: null,
      caps: {},
      invalidate: false,
      lastWarnAt: 0
    },
    reconcileTimer: null,
    reconcileScheduled: false,
    domDebounce: null,
    lastFocusRefresh: 0
  };

  SIM.keybinds.pending = copyKeybinds(SIM.keybinds.effective);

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
    if (els.assetMenu && !els.assetMenu.hidden) renderAssetMenu();
    updateAssetPickerDisplay();
    if (els.balancesGrid) renderBalancesGrid();
    if (SIM.state) {
      renderTxList();
      syncBalanceInputs(false);
      updateChrome();
      renderOverview();
      renderTools();
    }
    refreshAddConversion(true);
    updateAddUsd();
  }

  /* ----------------------------------------------------------------------- */
  /* Simulation-only price overrides (localStorage, renderer side)           */
  /* ----------------------------------------------------------------------- */

  function normalizeOverrideTicker(t) {
    return String(t || '').trim().toUpperCase();
  }

  function loadPriceOverrides() {
    var out = {};
    try {
      var raw = JSON.parse(localStorage.getItem(PRICE_OVERRIDE_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach(function (k) {
          var sym = normalizeOverrideTicker(k);
          var o = raw[k];
          var price = Number(o && o.price);
          var chg = Number(o && o.change24);
          if (!/^[A-Z0-9._-]{1,20}$/.test(sym)) return;
          if (!Number.isFinite(price) || price <= 0 || price > 1e15) return;
          if (!Number.isFinite(chg) || Math.abs(chg) > 1e8) chg = 0;
          out[sym] = { price: price, change24: chg };
        });
      }
    } catch (e) { out = {}; }
    return out;
  }

  function savePriceOverrides() {
    try { localStorage.setItem(PRICE_OVERRIDE_KEY, JSON.stringify(SIM.priceOverrides || {})); } catch (e) { /* ignore */ }
  }

  function overrideForTicker(ticker) {
    var t = normalizeOverrideTicker(ticker);
    if (!t || !SIM.priceOverrides) return null;
    var o = SIM.priceOverrides[t];
    if (!o) return null;
    var price = Number(o.price);
    if (!Number.isFinite(price) || !(price > 0)) return null;
    return { price: price, change24: Number.isFinite(Number(o.change24)) ? Number(o.change24) : 0 };
  }

  function setPriceOverride(ticker, price, change24) {
    var t = normalizeOverrideTicker(ticker);
    var p = Number(price);
    var c = Number(change24);
    if (!t) return null;
    if (!Number.isFinite(p) || !(p > 0) || p > 1e15) return null;
    if (!Number.isFinite(c) || Math.abs(c) > 1e8) c = 0;
    SIM.priceOverrides[t] = { price: p, change24: c };
    savePriceOverrides();
    return SIM.priceOverrides[t];
  }

  function clearPriceOverride(ticker) {
    var t = normalizeOverrideTicker(ticker);
    if (!t || !SIM.priceOverrides || !SIM.priceOverrides[t]) return false;
    delete SIM.priceOverrides[t];
    savePriceOverrides();
    return true;
  }

  function rawMarketLookup(ticker) {
    if (!SIM.market || !SIM.market.prices) return null;
    var p = SIM.market.prices;
    var t = normalizeOverrideTicker(ticker);
    if (!t) return null;
    if (p[t] && num(p[t].price) > 0) return { entry: p[t], sym: t };
    var aliases = {
      MATIC: 'POL', POL: 'MATIC',
      BTCT: 'BTC', BTCR: 'BTC', RBTC: 'BTC', TESTADA: 'ADA',
      'USDT.E': 'USDT', FUSDT: 'USDT', MSOL: 'SOL', STSOL: 'SOL', STMATIC: 'POL'
    };
    var al = aliases[t];
    if (al && p[al] && num(p[al].price) > 0) return { entry: p[al], sym: al };
    if (t === 'USDT' && p.USDC && num(p.USDC.price) > 0) return { entry: p.USDC, sym: 'USDC' };
    return null;
  }

  // Effective market entry: live data with any simulation price override
  // layered on top (so totals, fiat values, native rates and charts agree).
  function marketEntryForTicker(ticker) {
    var t = normalizeOverrideTicker(ticker);
    if (!t) return null;
    var lookup = rawMarketLookup(t);
    var ov = overrideForTicker(t) || (lookup && overrideForTicker(lookup.sym));
    if (ov) return { price: ov.price, change24: ov.change24, custom: true };
    return lookup ? lookup.entry : null;
  }

  function refreshPriceOverrides() {
    applyAll(true);
    if (SIM.add.open) refreshPanelPrices();
    runDomWork();
  }

  function notifySettingsLoaded() {
    var out = { sound: true, toast: true };
    try {
      var raw = JSON.parse(localStorage.getItem(NOTIFY_SETTINGS_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        if (typeof raw.sound === 'boolean') out.sound = raw.sound;
        if (typeof raw.toast === 'boolean') out.toast = raw.toast;
      }
    } catch (e) { /* defaults */ }
    return out;
  }
  function loadNotifySettings() { return notifySettingsLoaded(); }
  function saveNotifySettings() {
    try { localStorage.setItem(NOTIFY_SETTINGS_KEY, JSON.stringify(SIM.notify || {})); } catch (e) { /* ignore */ }
  }

  function loadLastQuickTx() {
    try {
      var o = JSON.parse(localStorage.getItem(LAST_QUICK_TX_KEY) || 'null');
      if (o && typeof o.assetName === 'string' && o.assetName && Number(o.amount) > 0 && Number.isFinite(Number(o.amount))) {
        return { assetName: o.assetName, amount: Number(o.amount), direction: o.direction === 'out' ? 'out' : 'in' };
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function priceForTicker(ticker) {
    var entry = marketEntryForTicker(ticker);
    return entry ? num(entry.price) : null;
  }

  function tickerForRawAsset(name) {
    if (name === CASH_NAME) return 'USD';
    var meta = RAW_BY_NAME[name];
    if (meta) return meta.ticker;
    var a = getAssets()[name];
    return a ? String(a.displayTicker || a.ticker || '') : '';
  }

  function priceForRawAsset(name) {
    if (name === CASH_NAME) return 1;
    return priceForTicker(tickerForRawAsset(name));
  }

  function priceForAsset(name) {
    if (name === CASH_NAME) return 1;
    var a = getAssets()[name];
    if (!a) return priceForTicker(tickerForRawAsset(name));
    return priceForTicker(a.displayTicker || a.ticker || '');
  }

  /* ---- Native portfolio (wallet account) helpers ------------------------- */

  // Native Exodus portfolios are called wallet accounts (exodus_0, exodus_1,
  // ...). exodus_0 keeps the original top-level simulation fields; extra
  // portfolios keep their own ledger in state.accounts[exodus_N].
  var WALLET_ACCOUNT_RE = /^exodus_(0|[1-9][0-9]{0,5})$/;

  function normalizeWalletAccountName(value) {
    var s = String(value == null ? '' : value).trim();
    return WALLET_ACCOUNT_RE.test(s) ? s : 'exodus_0';
  }

  function walletAccountIdOf(value) {
    if (value == null) return 'exodus_0';
    if (typeof value === 'string') return normalizeWalletAccountName(value);
    if (typeof value === 'object') {
      try {
        var str = String(value);
        if (WALLET_ACCOUNT_RE.test(str)) return str;
      } catch (e) { /* ignore */ }
      if (typeof value.id === 'string') return normalizeWalletAccountName(value.id);
      if (typeof value.name === 'string') return normalizeWalletAccountName(value.name);
      if (typeof value.walletAccount === 'string') return normalizeWalletAccountName(value.walletAccount);
      if (value.walletAccount && typeof value.walletAccount === 'object') return walletAccountIdOf(value.walletAccount);
    }
    return normalizeWalletAccountName(value);
  }

  function sortWalletAccountIds(ids) {
    return (ids || []).slice().sort(function (a, b) {
      var ia = Number(String(a).slice(7)) || 0;
      var ib = Number(String(b).slice(7)) || 0;
      return ia - ib || String(a).localeCompare(String(b));
    });
  }

  function currentStoreState() {
    try {
      return window.store && typeof window.store.getState === 'function' ? window.store.getState() : null;
    } catch (e) { return null; }
  }

  function activeWalletAccountId(s) {
    try {
      if (!s) s = currentStoreState();
      var wsel = window.selectors && window.selectors.walletAccounts;
      if (wsel && typeof wsel.active === 'function') {
        var got = wsel.active(s);
        if (got != null) return walletAccountIdOf(got);
      }
      if (s && s.walletAccounts && s.walletAccounts.configuredActiveWalletAccount) {
        return normalizeWalletAccountName(s.walletAccounts.configuredActiveWalletAccount);
      }
    } catch (e) { /* ignore */ }
    return 'exodus_0';
  }

  function nativeWalletAccountIds(s) {
    var ids = [];
    var seen = {};
    var add = function (v) {
      if (v == null) return;
      var candidate = '';
      if (typeof v === 'string') candidate = v.trim();
      else {
        try { candidate = String(v); } catch (e) { candidate = ''; }
        if (!WALLET_ACCOUNT_RE.test(candidate) && v && typeof v.id === 'string') candidate = v.id;
      }
      if (!WALLET_ACCOUNT_RE.test(candidate) || seen[candidate]) return;
      seen[candidate] = true;
      ids.push(candidate);
    };
    try {
      if (!s) s = currentStoreState();
      var wsel = window.selectors && window.selectors.walletAccounts;
      if (wsel && typeof wsel.all === 'function') {
        var all = wsel.all(s);
        if (all && typeof all.forEach === 'function') all.forEach(add);
      }
    } catch (e) { /* ignore */ }
    try {
      if (!s) s = currentStoreState();
      var data = s && s.walletAccounts && s.walletAccounts.data;
      if (data && typeof data === 'object') Object.keys(data).forEach(add);
    } catch (e2) { /* ignore */ }
    if (!ids.length) ids.push('exodus_0');
    return sortWalletAccountIds(ids);
  }

  function allWalletAccountIds(s) {
    var seen = {};
    var ids = [];
    var add = function (v) {
      if (v == null) return;
      var id = walletAccountIdOf(v);
      if (!WALLET_ACCOUNT_RE.test(id) || seen[id]) return;
      seen[id] = true;
      ids.push(id);
    };
    nativeWalletAccountIds(s).forEach(add);
    try {
      if (!s) s = currentStoreState();
      if (s && s.accounts && typeof s.accounts === 'object') Object.keys(s.accounts).forEach(add);
    } catch (e) { /* ignore */ }
    if (SIM.state && typeof SIM.state === 'object') {
      if (SIM.state.accounts && typeof SIM.state.accounts === 'object') Object.keys(SIM.state.accounts).forEach(add);
      (SIM.state.transactions || []).forEach(function (t) { if (t) add(t.walletAccount); });
      (SIM.state.scheduledBuys || []).forEach(function (b) { if (b) add(b.walletAccount); });
      if (SIM.state.accounts && typeof SIM.state.accounts === 'object') {
        Object.keys(SIM.state.accounts).forEach(function (k) {
          var a = SIM.state.accounts[k];
          if (a && Array.isArray(a.stakingEvents)) a.stakingEvents.forEach(function (ev) { add((ev && ev.walletAccount) || k); });
        });
      }
    }
    if (!ids.length) ids.push('exodus_0');
    return sortWalletAccountIds(ids);
  }

  function accountLedger(state, acct) {
    var id = normalizeWalletAccountName(acct);
    var st = state || SIM.state;
    if (!st) return { holdings: {}, staking: {}, unstaking: {}, stakingEvents: [] };
    if (id === 'exodus_0') {
      return {
        holdings: st.holdings && typeof st.holdings === 'object' ? st.holdings : {},
        staking: st.staking && typeof st.staking === 'object' ? st.staking : {},
        unstaking: st.unstaking && typeof st.unstaking === 'object' && !Array.isArray(st.unstaking) ? st.unstaking : {},
        stakingEvents: Array.isArray(st.stakingEvents) ? st.stakingEvents : []
      };
    }
    var extra = st.accounts && typeof st.accounts === 'object' && !Array.isArray(st.accounts) ? st.accounts[id] : null;
    return {
      holdings: extra && extra.holdings && typeof extra.holdings === 'object' ? extra.holdings : {},
      staking: extra && extra.staking && typeof extra.staking === 'object' ? extra.staking : {},
      unstaking: extra && extra.unstaking && typeof extra.unstaking === 'object' && !Array.isArray(extra.unstaking) ? extra.unstaking : {},
      stakingEvents: extra && Array.isArray(extra.stakingEvents) ? extra.stakingEvents : []
    };
  }

  function simLedgerFor(acct) {
    if (!SIM.state) return { holdings: {}, staking: {}, unstaking: {}, stakingEvents: [] };
    return accountLedger(SIM.state, acct);
  }

  function resolveAccountArg(acct) {
    return acct === undefined || acct === null ? activeWalletAccountId() : walletAccountIdOf(acct);
  }

  function holdingOf(name, acct) {
    var l = simLedgerFor(resolveAccountArg(acct));
    return num(l.holdings[name], 0);
  }

  function ethHeld(acct) {
    var total = 0;
    for (var i = 0; i < ETH_KEYS.length; i++) total += holdingOf(ETH_KEYS[i], acct);
    return total;
  }

  /* ---- Staking helpers (simulated) --------------------------------------- */

  function stakeApyFor(name) {
    var v = STAKE_APY[name];
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  function stakingPositions(acct) {
    var out = [];
    var staking = simLedgerFor(resolveAccountArg(acct)).staking;
    if (!staking || typeof staking !== 'object') return out;
    Object.keys(staking).forEach(function (name) {
      var pos = staking[name];
      if (!pos || !(num(pos.staked, 0) > 0)) return;
      out.push({ assetName: name, staked: num(pos.staked, 0), rewards: num(pos.rewards, 0), apy: num(pos.apy, 0), since: pos.since, lastAccrual: pos.lastAccrual });
    });
    return out;
  }

  // Live rewards = persisted rewards + continuous accrual since lastAccrual.
  function liveRewardsFor(pos, nowMs) {
    if (!pos) return 0;
    var base = Math.max(0, num(pos.rewards, 0));
    var staked = Math.max(0, num(pos.staked, 0));
    var apy = Math.max(0, num(pos.apy, 0));
    if (!(staked > 0) || !(apy > 0)) return base;
    var last = new Date(pos.lastAccrual).getTime();
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!Number.isFinite(last) || now <= last) return base;
    return base + staked * (apy / 100) * ((now - last) / STAKE_YEAR_MS);
  }

  function stakedUnitsOf(name, acct) {
    var pos = simLedgerFor(resolveAccountArg(acct)).staking[name];
    return pos ? num(pos.staked, 0) : 0;
  }

  function accruedRewardsOf(name, acct) {
    var pos = simLedgerFor(resolveAccountArg(acct)).staking[name];
    return pos ? liveRewardsFor(pos, Date.now()) : 0;
  }

  // Pending unbonding positions for an asset. Positions whose availableAt has
  // passed are withdrawable (manual claim) or already credited by sim-main
  // for automatic-claim chains.
  function pendingUnstakesOf(name, acct) {
    var ledger = simLedgerFor(resolveAccountArg(acct));
    var map = ledger.unstaking;
    var list = map && Array.isArray(map[name]) ? map[name] : [];
    return list;
  }

  function pendingUnstakeTotals(name, acct, nowMs) {
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    var deactivating = 0;
    var withdrawable = 0;
    pendingUnstakesOf(name, acct).forEach(function (p) {
      var amt = Math.max(0, num(p && p.amount, 0));
      if (!(amt > 0)) return;
      var at = new Date(p && p.availableAt).getTime();
      if (Number.isFinite(at) && at <= now) withdrawable += amt;
      else deactivating += amt;
    });
    return { deactivating: deactivating, withdrawable: withdrawable, total: deactivating + withdrawable };
  }

  // Everything the portfolio counts for an asset: spendable + staked + pending
  // unbonding + unclaimed rewards.
  function totalUnitsOf(name, acct) {
    var id = resolveAccountArg(acct);
    return holdingOf(name, id) + stakedUnitsOf(name, id) + pendingUnstakeTotals(name, id).total + accruedRewardsOf(name, id);
  }

  function stakingPositionCount(acct) {
    return stakingPositions(acct).length;
  }

  function portfolioAssetNames(acct) {
    var out = [];
    var seen = {};
    var l = simLedgerFor(resolveAccountArg(acct));
    var h = l.holdings || {};
    var s = l.staking || {};
    Object.keys(h).forEach(function (n) { if (num(h[n], 0) > 0 && !seen[n]) { seen[n] = true; out.push(n); } });
    Object.keys(s).forEach(function (n) { if (s[n] && (num(s[n].staked, 0) > 0 || num(s[n].rewards, 0) > 0) && !seen[n]) { seen[n] = true; out.push(n); } });
    Object.keys(l.unstaking || {}).forEach(function (n) {
      if (!seen[n] && pendingUnstakeTotals(n, id).total > 0) { seen[n] = true; out.push(n); }
    });
    return out;
  }

  function portfolioTotalUsd(acct) {
    var id = resolveAccountArg(acct);
    var total = 0;
    portfolioAssetNames(id).forEach(function (name) {
      var qty = totalUnitsOf(name, id);
      if (qty <= 0) return;
      var p = priceForAsset(name);
      if (p !== null) total += qty * p;
    });
    return total;
  }

  function portfolioTotalUsdAll() {
    var total = 0;
    nativeWalletAccountIds(currentStoreState()).forEach(function (id) {
      total += portfolioTotalUsd(id);
    });
    return total;
  }

  /* ---- Native Staking bridge (simulated) --------------------------------- */
  //
  // The stock Exodus Staking UI (/earnRewards) renders whatever the asset's
  // native `asset.api.staking` methods return. Wrap those five methods so the
  // real native dashboard, asset pages, forms, confirm dialogs and history
  // read/write the local simulation ledger instead of the network-backed
  // implementation. `getCapabilities` stays untouched so every asset keeps
  // its stock capability flags, targets, fee asset and operation shapes.

  var NATIVE_STAKE_NAMES = ['aptos', 'cardano', 'cosmos', 'injective', 'kava', 'polygon', 'solana', 'tezos'];
  var NATIVE_STAKE_MIN = {
    solana: 1.003, cardano: 5, cosmos: 0.01, aptos: 11,
    injective: 0.01, kava: 0.01, polygon: 1, tezos: 1
  };
  var NATIVE_STAKE_MIN_UNSTAKE = { aptos: 10 };
  var NATIVE_AUTO_COMPOUND_KEY = 'exodus:sim-staking:auto-compound';

  function nativeStakeRound8(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) return 0;
    return Math.round(v * 1e8) / 1e8;
  }

  function nativeStakeMin(name) {
    var v = NATIVE_STAKE_MIN[name];
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  function nativeStakeUnit(asset, value) {
    var a = asset;
    if (!a || !a.currency) return null;
    var cur = a.currency;
    var n = Number(value);
    if (!Number.isFinite(n) || n < 0) n = 0;
    try {
      var parsed = cur.parse(amountToString(n) + ' ' + cur.defaultUnit.unitName);
      if (parsed) return parsed;
    } catch (e) { /* ignore */ }
    try { return cur.defaultUnit(n); } catch (e2) {
      try { return cur.ZERO; } catch (e3) { return null; }
    }
  }

  function nativeStakeFeeAsset(asset) {
    return asset && asset.feeAsset ? asset.feeAsset : asset;
  }

  function nativeStakeFeeZero(asset) {
    var fa = nativeStakeFeeAsset(asset);
    try {
      if (fa && fa.currency && fa.currency.ZERO) return fa.currency.ZERO;
    } catch (e) { /* ignore */ }
    try { return nativeStakeUnit(fa, 0); } catch (e2) { return null; }
  }

  function nativeStakeUnitToNumber(asset, u) {
    if (u === null || u === undefined) return NaN;
    if (typeof u === 'number') return Number.isFinite(u) ? u : NaN;
    if (typeof u === 'string') return parseAmount(u);
    try {
      if (typeof u.toDefaultNumber === 'function') {
        var n = Number(u.toDefaultNumber());
        if (Number.isFinite(n)) return n;
      }
    } catch (e) { /* ignore */ }
    try {
      if (typeof u.toDefaultString === 'function') {
        var s = parseAmount(String(u.toDefaultString({ unit: false })));
        if (Number.isFinite(s)) return s;
      }
    } catch (e2) { /* ignore */ }
    try {
      if (typeof u.toString === 'function') {
        var t = parseAmount(String(u.toString({ unit: false })));
        if (Number.isFinite(t)) return t;
      }
    } catch (e3) { /* ignore */ }
    return NaN;
  }

  function nativeAutoCompoundMap() {
    try {
      var raw = JSON.parse(localStorage.getItem(NATIVE_AUTO_COMPOUND_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (e) { return {}; }
  }

  function nativeAutoCompoundActive(acct, assetName) {
    var m = nativeAutoCompoundMap();
    return m[walletAccountIdOf(acct) + ':' + simAssetKey(assetName)] === true;
  }

  function setNativeAutoCompound(acct, assetName, enabled) {
    var m = nativeAutoCompoundMap();
    var k = walletAccountIdOf(acct) + ':' + simAssetKey(assetName);
    if (enabled) m[k] = true;
    else delete m[k];
    try { localStorage.setItem(NATIVE_AUTO_COMPOUND_KEY, JSON.stringify(m)); } catch (e) { /* ignore */ }
  }

  function nativeStakeCaps(asset) {
    try {
      var st = SIM.nativeStaking;
      if (!st.caps) st.caps = {};
      var name = simAssetKey(asset && asset.name);
      if (!name) return null;
      if (st.caps[name]) return st.caps[name];
      var api = asset && asset.api && asset.api.staking;
      if (!api || typeof api.getCapabilities !== 'function') return null;
      var caps = api.getCapabilities({ asset: asset });
      if (caps && typeof caps === 'object') {
        st.caps[name] = caps;
        return caps;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function nativeStakeClaimedRewards(name, acct) {
    var total = 0;
    try {
      var ledger = simLedgerFor(acct);
      (ledger.stakingEvents || []).forEach(function (ev) {
        if (!ev || ev.kind !== 'reward') return;
        if (simAssetKey(ev.assetName) !== name) return;
        total += num(ev.amount, 0);
      });
    } catch (e) { /* ignore */ }
    try {
      ((SIM.state && SIM.state.transactions) || []).forEach(function (t) {
        if (!t || t.kind !== 'reward') return;
        if (simAssetKey(t.assetName) !== name) return;
        if (normalizeWalletAccountName(t.walletAccount) !== acct) return;
        total += num(t.amount, 0);
      });
    } catch (e2) { /* ignore */ }
    return total;
  }

  function nativeStakeStateFor(asset, params) {
    var name = simAssetKey(asset && asset.name);
    var acct = walletAccountIdOf(params && params.walletAccount);
    var caps = nativeStakeCaps(asset);
    if (!asset || !asset.currency) return null;
    var now = Date.now();
    var staked = nativeStakeRound8(Math.max(0, stakedUnitsOf(name, acct)));
    var live = nativeStakeRound8(Math.max(0, accruedRewardsOf(name, acct)));
    var pending = pendingUnstakeTotals(name, acct, now);
    var pendingDeactivating = nativeStakeRound8(Math.max(0, pending.deactivating));
    var pendingWithdrawable = nativeStakeRound8(Math.max(0, pending.withdrawable));
    // Rewards-only entries (claimable-reward assets whose stake was fully
    // unstaked) keep the stock overview reachable so Claim Reward still works.
    var hasPos = staked > 0 || pendingDeactivating > 0 || pendingWithdrawable > 0 || live > 0;
    var earned = nativeStakeRound8(Math.max(0, live) + Math.max(0, nativeStakeClaimedRewards(name, acct)));
    var target = null;
    try {
      if (caps && caps.target) target = caps.target.default || caps.target;
    } catch (eT) { /* ignore */ }
    var positions = [];
    try {
      if (staked > 0) {
        var active = { id: name + '-active', status: 'active', amount: nativeStakeUnit(asset, staked) };
        if (target) active.target = target;
        positions.push(active);
      }
      pendingUnstakesOf(name, acct).forEach(function (p) {
        var amt = nativeStakeRound8(num(p && p.amount, 0));
        if (!(amt > 0)) return;
        var at = new Date(p && p.availableAt).getTime();
        var matured = Number.isFinite(at) && at <= now;
        var entry = {
          id: String((p && p.id) || ('up-' + positions.length)),
          status: matured ? 'withdrawable' : 'deactivating',
          amount: nativeStakeUnit(asset, amt)
        };
        if (target) entry.target = target;
        if (Number.isFinite(at) && !matured) entry.availableAt = at;
        positions.push(entry);
      });
    } catch (eP) { /* ignore */ }
    var state = {
      loaded: true,
      isStaking: staked > 0,
      hasPosition: hasPos,
      totals: {
        staking: nativeStakeUnit(asset, 0),
        staked: nativeStakeUnit(asset, staked),
        unstaking: nativeStakeUnit(asset, pendingDeactivating),
        unstaked: nativeStakeUnit(asset, pendingWithdrawable),
        rewards: nativeStakeUnit(asset, live)
      },
      earned: nativeStakeUnit(asset, earned),
      positions: positions
    };
    if (target) state.target = target;
    if (staked > 0) {
      try {
        var pos = (simLedgerFor(acct).staking || {})[name] || {};
        var last = new Date(pos.lastAccrual || pos.since || now).getTime();
        if (!Number.isFinite(last)) last = now;
        var interval = caps && caps.rewards ? Number(caps.rewards.approxIntervalMs) : 0;
        if (!Number.isFinite(interval) || !(interval > 0)) interval = 24 * 60 * 60 * 1000;
        var next = last + interval;
        if (next <= now) next = last + (Math.floor((now - last) / interval) + 1) * interval;
        state.nextRewardAt = next;
      } catch (eN) { /* ignore */ }
    }
    if (caps && caps.operations && caps.operations.setAutoCompound) {
      state.autoCompound = { enabled: true, active: nativeAutoCompoundActive(acct, name) };
    }
    return state;
  }

  function nativeStakeLimitsFor(asset, params) {
    if (!asset || !asset.currency) return null;
    var name = simAssetKey(asset.name);
    var acct = walletAccountIdOf(params && params.walletAccount);
    var op = String((params && params.operation) || '');
    var feeZero = nativeStakeFeeZero(asset);
    if (op === 'stake') {
      var holding = nativeStakeRound8(Math.max(0, holdingOf(name, acct)));
      return {
        min: nativeStakeUnit(asset, nativeStakeMin(name)),
        max: nativeStakeUnit(asset, holding),
        reserve: nativeStakeUnit(asset, 0),
        estimatedFee: feeZero
      };
    }
    if (op === 'unstake') {
      var staked = nativeStakeRound8(Math.max(0, stakedUnitsOf(name, acct)));
      var lim = { max: nativeStakeUnit(asset, staked), estimatedFee: feeZero };
      var minUn = NATIVE_STAKE_MIN_UNSTAKE[name];
      if (minUn > 0) lim.min = nativeStakeUnit(asset, minUn);
      return lim;
    }
    if (op === 'claimRewards') {
      var rewards = nativeStakeRound8(Math.max(0, accruedRewardsOf(name, acct)));
      return { max: nativeStakeUnit(asset, rewards), estimatedFee: feeZero };
    }
    if (op === 'claimUnstaked') {
      var pending = pendingUnstakeTotals(name, acct);
      return { max: nativeStakeUnit(asset, nativeStakeRound8(Math.max(0, pending.withdrawable))), estimatedFee: feeZero };
    }
    if (op === 'setAutoCompound') {
      return { max: nativeStakeUnit(asset, 0), estimatedFee: feeZero };
    }
    return null;
  }

  function nativeStakeCheck(asset, params) {
    var name = simAssetKey(asset && asset.name);
    var acct = walletAccountIdOf(params && params.walletAccount);
    var operation = String((params && params.operation) || 'stake');
    var caps = nativeStakeCaps(asset);
    var ops = caps && caps.operations ? caps.operations : {};
    var out = {
      check: { ok: false, reasonCode: 'OPERATION_UNSUPPORTED' },
      operation: operation, caps: caps, acct: acct, name: name,
      amount: 0, full: false, enabled: false
    };
    if (!caps || !asset || !asset.currency) return out;
    var p = params || {};

    if (operation === 'stake') {
      if (!ops.stake) return out;
      var holding = nativeStakeRound8(Math.max(0, holdingOf(name, acct)));
      var minStake = nativeStakeMin(name);
      var whole = ops.stake.amount === 'wholeBalance';
      var amount = 0;
      if (p.isMax === true || whole) {
        amount = holding;
      } else if (p.amount !== undefined && p.amount !== null && p.amount !== '') {
        amount = nativeStakeUnitToNumber(asset, p.amount);
        if (!Number.isFinite(amount) || amount < 0) amount = 0;
        amount = nativeStakeRound8(amount);
        if (amount > holding + 1e-12) {
          out.check = {
            ok: false,
            reasonCode: 'INSUFFICIENT_BALANCE',
            shortfall: nativeStakeUnit(asset, Math.max(0, nativeStakeRound8(amount - holding))),
            shortfallAssetName: name
          };
          return out;
        }
      }
      if (!(amount > 0) || amount < minStake - 1e-12) {
        out.check = { ok: false, reasonCode: 'BELOW_MINIMUM' };
        return out;
      }
      out.amount = nativeStakeRound8(amount);
      out.full = out.amount >= holding - 1e-12;
      out.check = { ok: true };
      return out;
    }

    if (operation === 'unstake') {
      if (!ops.unstake) return out;
      var staked = nativeStakeRound8(Math.max(0, stakedUnitsOf(name, acct)));
      if (!(staked > 0)) {
        out.check = { ok: false, reasonCode: 'NOTHING_TO_UNSTAKE' };
        return out;
      }
      var unMode = ops.unstake.amount;
      var minUn = NATIVE_STAKE_MIN_UNSTAKE[name] || 0;
      var minStake2 = nativeStakeMin(name);
      var unAmount = staked;
      var unFull = true;
      if (unMode === 'none' || unMode === 'wholeBalance' || p.isMax === true) {
        unFull = true;
        unAmount = staked;
      } else if (p.amount !== undefined && p.amount !== null && p.amount !== '') {
        var req = nativeStakeUnitToNumber(asset, p.amount);
        if (!Number.isFinite(req) || req < 0) req = 0;
        req = nativeStakeRound8(req);
        if (req > staked + 1e-12) {
          out.check = { ok: false, reasonCode: 'UNSTAKE_EXCEEDS_STAKED' };
          return out;
        }
        if (req >= staked - 1e-12) {
          unFull = true;
          unAmount = staked;
        } else {
          if (minUn > 0 && req < minUn - 1e-12) {
            out.check = { ok: false, reasonCode: 'UNSTAKE_BELOW_MINIMUM' };
            return out;
          }
          if (!(req > 0)) {
            out.check = { ok: false, reasonCode: minUn > 0 ? 'UNSTAKE_BELOW_MINIMUM' : 'NOTHING_TO_UNSTAKE' };
            return out;
          }
          var remaining = nativeStakeRound8(staked - req);
          if (remaining > 0 && remaining < minStake2 - 1e-12) {
            out.check = { ok: false, reasonCode: 'REMAINING_STAKE_BELOW_MINIMUM' };
            return out;
          }
          unFull = false;
          unAmount = req;
        }
      } else {
        // Amount-optional operations treat an empty intent as the full stake.
        unFull = true;
        unAmount = staked;
      }
      out.amount = unFull ? staked : unAmount;
      out.full = unFull;
      out.check = { ok: true };
      return out;
    }

    if (operation === 'claimRewards') {
      if (!ops.claimRewards) return out;
      if (nativeAutoCompoundActive(acct, name)) {
        out.check = { ok: false, reasonCode: 'OPERATION_UNSUPPORTED' };
        return out;
      }
      var rewards = nativeStakeRound8(Math.max(0, accruedRewardsOf(name, acct)));
      if (!(rewards > 0)) {
        out.check = { ok: false, reasonCode: 'NOTHING_TO_CLAIM' };
        return out;
      }
      out.amount = rewards;
      out.full = true;
      out.check = { ok: true };
      return out;
    }

    if (operation === 'claimUnstaked') {
      if (!ops.claimUnstaked) return out;
      var ready = pendingUnstakeTotals(name, acct);
      if (!(ready.withdrawable > 0)) {
        out.check = { ok: false, reasonCode: 'NOTHING_TO_CLAIM' };
        return out;
      }
      out.amount = nativeStakeRound8(Math.max(0, ready.withdrawable));
      out.full = true;
      out.check = { ok: true };
      return out;
    }

    if (operation === 'setAutoCompound') {
      if (!ops.setAutoCompound) return out;
      var cur = nativeAutoCompoundActive(acct, name);
      out.enabled = p.enabled === undefined ? !cur : p.enabled === true;
      out.full = true;
      out.check = { ok: true };
      return out;
    }

    return out;
  }

  function nativeStakeRejectError(reasonCode, extra) {
    var err = new Error('Staking operation rejected: ' + String(reasonCode || ''));
    err.name = 'StakingRejectionError';
    err.reasonCode = reasonCode;
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) { err[k] = extra[k]; });
    }
    return err;
  }

  function nativeStakeSubmitError(message) {
    var err = new Error(String(message || 'Staking operation failed.'));
    err.name = 'StakingSubmitError';
    err.txIds = [];
    return err;
  }

  function nativeStakeLatestEventTxId(acct, assetName, kind) {
    try {
      var ledger = simLedgerFor(acct);
      var evs = ledger.stakingEvents || [];
      for (var i = evs.length - 1; i >= 0; i--) {
        var ev = evs[i];
        if (!ev) continue;
        if (ev.kind !== kind) continue;
        if (simAssetKey(ev.assetName) !== assetName) continue;
        if (ev.txId) return String(ev.txId);
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  async function nativeStakePrepare(asset, params) {
    var r = nativeStakeCheck(asset, params);
    if (!r.check.ok) {
      var extra = {};
      if (r.check.shortfall) extra.shortfall = r.check.shortfall;
      if (r.check.shortfallAssetName) extra.shortfallAssetName = r.check.shortfallAssetName;
      throw nativeStakeRejectError(r.check.reasonCode, extra);
    }
    var plan = {
      operation: r.operation,
      amount: nativeStakeUnit(asset, r.operation === 'setAutoCompound' ? 0 : r.amount),
      fee: nativeStakeFeeZero(asset),
      txs: [{}],
      expiresAt: Date.now() + 5 * 60 * 1000,
      walletAccount: r.acct,
      feeAssetName: (r.caps && r.caps.feeAssetName) || (asset.feeAsset && asset.feeAsset.name) || asset.name
    };
    if (r.operation === 'setAutoCompound') plan.enabled = r.enabled === true;
    try {
      Object.defineProperty(plan, '__xtSimStake', {
        value: { operation: r.operation, amount: r.amount, full: r.full === true, enabled: r.enabled === true },
        enumerable: false, configurable: true, writable: true
      });
    } catch (e) { /* ignore */ }
    return plan;
  }

  async function nativeStakeSubmit(asset, params) {
    var p = params || {};
    var plan = p.plan;
    if (!plan || typeof plan !== 'object') throw nativeStakeSubmitError('Missing staking plan.');
    if (plan.expiresAt && Date.now() > plan.expiresAt) throw nativeStakeRejectError('PLAN_EXPIRED');
    var name = simAssetKey(asset && asset.name);
    var acct = walletAccountIdOf(plan.walletAccount || p.walletAccount);
    var meta = plan.__xtSimStake;
    var op = String((meta && meta.operation) || plan.operation || '');
    if (typeof p.onProgress === 'function') {
      try { p.onProgress({ index: 0, total: 1 }); } catch (eP) { /* ignore */ }
    }
    var txIds = [];
    if (op === 'setAutoCompound') {
      var enabled = meta ? meta.enabled === true : plan.enabled === true;
      setNativeAutoCompound(acct, name, enabled);
      txIds = ['simauto-' + Date.now().toString(36)];
    } else if (op === 'stake' || op === 'unstake' || op === 'claimRewards' || op === 'claimUnstaked') {
      var amount = meta ? num(meta.amount, 0) : nativeStakeUnitToNumber(asset, plan.amount);
      var full = meta ? meta.full === true : false;
      var caps = nativeStakeCaps(asset);
      var res = null;
      var txId = '';
      if (op === 'stake') {
        res = await simAction('stake', {
          assetName: name, amount: nativeStakeRound8(amount),
          apy: stakeApyFor(name), walletAccount: acct
        });
        if (res && res.ok) txId = nativeStakeLatestEventTxId(acct, name, 'stake');
      } else if (op === 'unstake') {
        var payload = { assetName: name, walletAccount: acct };
        if (!full) payload.amount = nativeStakeRound8(amount);
        // Unbonding chains move the stake into a pending position (deactivating,
        // then withdrawable or automatically credited). Instant chains
        // (unbonding.kind === "none") credit the spendable balance right away.
        if (caps && caps.unbonding && caps.unbonding.kind !== 'none') {
          var duration = Number(caps.unbonding.approxDurationMs);
          payload.unbondingMs = Number.isFinite(duration) && duration > 0 ? duration : 0;
          payload.autoRelease = caps.claimUnstaked === 'automatic';
          payload.foldRewards = !!(caps.rewards && caps.rewards.distribution === 'autoCompound');
        }
        res = await simAction('unstake', payload);
        if (res && res.ok) txId = nativeStakeLatestEventTxId(acct, name, 'unstake');
      } else if (op === 'claimUnstaked') {
        res = await simAction('claimUnstaked', { assetName: name, walletAccount: acct });
        if (res && res.ok) txId = String(res.txId || nativeStakeLatestEventTxId(acct, name, 'withdraw') || '');
      } else {
        res = await simAction('claimRewards', { assetName: name, walletAccount: acct });
        if (res && res.ok) txId = String((res.transaction && res.transaction.txId) || '');
      }
      if (!res || !res.ok) throw nativeStakeSubmitError((res && res.error) || 'Unable to complete the staking operation.');
      if (txId) txIds = [txId];
    } else {
      throw nativeStakeRejectError('OPERATION_UNSUPPORTED');
    }
    try { if (typeof p.onProgress === 'function') p.onProgress({ index: 1, total: 1 }); } catch (eP2) { /* ignore */ }
    try { forceNativeStakingRefresh(); } catch (eR) { /* ignore */ }
    return { txIds: txIds };
  }

  function makeNativeStakingWrappers(asset) {
    return {
      getStakingState: function (params) {
        try { return nativeStakeStateFor(asset, params || {}); } catch (e) {
          console.warn('[Exodus Test] staking state failed:', e && e.message ? e.message : e);
          return null;
        }
      },
      getLimits: function (params) {
        try { return nativeStakeLimitsFor(asset, params || {}); } catch (e) { return null; }
      },
      canPerform: function (params) {
        try { return nativeStakeCheck(asset, params || {}).check; } catch (e) {
          return { ok: false, reasonCode: 'NOT_LOADED' };
        }
      },
      prepare: function (params) {
        return nativeStakePrepare(asset, params || {});
      },
      submit: function (params) {
        return nativeStakeSubmit(asset, params || {});
      }
    };
  }

  function installNativeStakingWrappers() {
    var assets;
    try { assets = getAssets(); } catch (e) { return false; }
    if (!assets) return false;
    var changed = false;
    for (var i = 0; i < NATIVE_STAKE_NAMES.length; i++) {
      var name = NATIVE_STAKE_NAMES[i];
      var asset = assets[name];
      var api = asset && asset.api && asset.api.staking;
      if (!api || typeof api.getStakingState !== 'function' || typeof api.getLimits !== 'function' ||
          typeof api.canPerform !== 'function' || typeof api.prepare !== 'function' ||
          typeof api.submit !== 'function') continue;
      if (api.__xtSimNativeStaking === true &&
          api.getStakingState.__xtSimStaking === true &&
          api.getLimits.__xtSimStaking === true &&
          api.canPerform.__xtSimStaking === true &&
          api.prepare.__xtSimStaking === true &&
          api.submit.__xtSimStaking === true) continue;
      var w = makeNativeStakingWrappers(asset);
      var ok = true;
      Object.keys(w).forEach(function (k) {
        var fn = w[k];
        try { fn.__xtSimStaking = true; } catch (eM) { /* ignore */ }
        try { api[k] = fn; } catch (e1) { /* ignore */ }
        if (api[k] !== fn) {
          try { Object.defineProperty(api, k, { value: fn, configurable: true, writable: true, enumerable: true }); } catch (e2) { /* ignore */ }
        }
        if (api[k] !== fn) ok = false;
      });
      if (ok) {
        try { api.__xtSimNativeStaking = true; } catch (e3) { /* ignore */ }
        changed = true;
      }
    }
    if (changed) {
      try {
        SIM.nativeStaking.caps = {};
        SIM.nativeStaking.invalidate = true;
      } catch (e4) { /* ignore */ }
    }
    return changed;
  }

  function nativeStakingMetaReady(s) {
    try {
      var st = s || currentStoreState();
      if (!st) return false;
      var enabled = st.enabledAssets && st.enabledAssets.data;
      if (!enabled || typeof enabled !== 'object') return false;
      for (var i = 0; i < NATIVE_STAKE_NAMES.length; i++) {
        if (enabled[NATIVE_STAKE_NAMES[i]] !== true) return false;
      }
      var apy = st.apyRates && st.apyRates.data;
      if (!apy || typeof apy !== 'object') return false;
      for (var j = 0; j < NATIVE_STAKE_NAMES.length; j++) {
        var n = NATIVE_STAKE_NAMES[j];
        if (Math.abs(num(apy[n], -1) - stakeApyFor(n)) > 1e-9) return false;
      }
      return true;
    } catch (e) { return false; }
  }

  function nativeStakingDispatchMeta(s) {
    var changed = false;
    try {
      var st = s || currentStoreState();
      if (!st || !window.store) return false;
      var enabled = st.enabledAssets && st.enabledAssets.data;
      var needsEnabled = !(enabled && typeof enabled === 'object');
      if (!needsEnabled) {
        for (var i = 0; i < NATIVE_STAKE_NAMES.length; i++) {
          if (enabled[NATIVE_STAKE_NAMES[i]] !== true) { needsEnabled = true; break; }
        }
      }
      if (needsEnabled) {
        var nextEnabled = {};
        if (enabled && typeof enabled === 'object') {
          Object.keys(enabled).forEach(function (k) {
            if (k === 'enabled' && enabled[k] && typeof enabled[k] === 'object') return;
            if (enabled[k]) nextEnabled[k] = true;
          });
          if (enabled.enabled && typeof enabled.enabled === 'object') {
            Object.keys(enabled.enabled).forEach(function (k) {
              if (enabled.enabled[k]) nextEnabled[k] = true;
            });
          }
        }
        for (var e = 0; e < NATIVE_STAKE_NAMES.length; e++) nextEnabled[NATIVE_STAKE_NAMES[e]] = true;
        try {
          window.store.dispatch({ type: 'EVENT_ENABLEDASSETS_ENABLEDASSETS', payload: nextEnabled });
          changed = true;
        } catch (e1) { /* ignore */ }
      }
      var apy = st.apyRates && st.apyRates.data;
      var needsApy = !(apy && typeof apy === 'object');
      if (!needsApy) {
        for (var j = 0; j < NATIVE_STAKE_NAMES.length; j++) {
          var n = NATIVE_STAKE_NAMES[j];
          if (!Number.isFinite(Number(apy[n])) || Math.abs(Number(apy[n]) - stakeApyFor(n)) > 1e-9) {
            needsApy = true;
            break;
          }
        }
      }
      if (needsApy) {
        var nextApy = {};
        if (apy && typeof apy === 'object') {
          Object.keys(apy).forEach(function (k) {
            var v = Number(apy[k]);
            if (Number.isFinite(v)) nextApy[k] = v;
          });
        }
        for (var a = 0; a < NATIVE_STAKE_NAMES.length; a++) {
          nextApy[NATIVE_STAKE_NAMES[a]] = stakeApyFor(NATIVE_STAKE_NAMES[a]);
        }
        try {
          window.store.dispatch({ type: 'EVENT_APYRATES_APYRATES', payload: nextApy });
          changed = true;
        } catch (e2) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
    return changed;
  }

  function forceNativeStakingRefresh() {
    if (!window.store || typeof window.store.getState !== 'function') return;
    try { installNativeStakingWrappers(); } catch (e0) { /* ignore */ }
    var was = SIM.applying;
    SIM.applying = true;
    try {
      var s = window.store.getState();
      nativeStakingDispatchMeta(s);
      dispatchTxLog(window.store.getState());
    } catch (e1) { /* ignore */ }
    finally { if (!was) SIM.applying = false; }
  }

  function accountHasStake(acct) {
    try {
      var id = walletAccountIdOf(acct);
      var ledger = simLedgerFor(id);
      var staking = ledger.staking || {};
      if (Object.keys(staking).some(function (n) {
        var p = staking[n];
        return p && (num(p.staked, 0) > 0 || num(p.rewards, 0) > 0);
      })) return true;
      var unstaking = ledger.unstaking || {};
      return Object.keys(unstaking).some(function (n) { return pendingUnstakeTotals(n, id).total > 0; });
    } catch (e) { return false; }
  }

  // Pending maturity flips deactivating -> withdrawable based on wall-clock
  // time; track a signature so the periodic tick refreshes the mirrored
  // native balance fields (stakingState itself recomputes when txLog refreshes).
  function pendingUnstakeStatusSig(acct) {
    try {
      var id = walletAccountIdOf(acct);
      return NATIVE_STAKE_NAMES.map(function (n) {
        var t = pendingUnstakeTotals(n, id);
        return n + ':' + nativeStakeRound8(t.deactivating) + ':' + nativeStakeRound8(t.withdrawable);
      }).join('|');
    } catch (e) { return ''; }
  }

  function nativeStakingRouteActive() {
    try {
      if (document.querySelector('.x-rewards, [class*="x-rewards"]')) return true;
    } catch (e) { /* ignore */ }
    try {
      var href = String(location.href || '') + ' ' + String(location.hash || '');
      return /earnRewards/i.test(href);
    } catch (e2) { return false; }
  }

  function nativeStakingTick() {
    if (!SIM.ready || !SIM.state || !window.store) return;
    try {
      if (installNativeStakingWrappers()) SIM.nativeStaking.invalidate = true;
    } catch (e0) { /* ignore */ }
    var s;
    try { s = window.store.getState(); } catch (e1) { return; }
    if (!s) return;
    if (SIM.nativeStaking.invalidate || !nativeStakingMetaReady(s)) {
      applyAll(false);
      return;
    }
    if (SIM.applying) return;
    try {
      var acct = activeWalletAccountId(s);
      if (!accountHasStake(acct)) return;
      if (!nativeStakingRouteActive()) return;
    } catch (e2) { return; }
    SIM.applying = true;
    try {
      var s2 = window.store.getState();
      var changed = nativeStakingDispatchMeta(s2);
      var pSig = pendingUnstakeStatusSig(acct);
      if (pSig !== SIM.nativeStaking.pendingSig) {
        SIM.nativeStaking.pendingSig = pSig;
        dispatchBalances(window.store.getState());
      }
      dispatchTxLog(window.store.getState());
      if (changed) SIM.lastSig.enabled = enabledSignature(window.store.getState());
    } catch (e3) { /* ignore */ }
    finally { SIM.applying = false; }
  }

  /* ---- Display currency helpers ------------------------------------------ */

  // Native fiat views (portfolio total, wallet values, asset prices, history
  // charts, Buy/Sell quotes) render in the currency selected under Settings ->
  // Personalize -> Set Currency. Simulation data is USD-denominated, so rates,
  // fiat balances and market history have to be published in that display
  // currency using the live USD -> local FX table.
  function displayCurrencyUnitType(s) {
    try {
      var ut = window.selectors.locale.currencyUnitType(s);
      if (ut && ut.defaultUnit && ut.defaultUnit.unitName) return ut;
    } catch (e) { /* ignore */ }
    return null;
  }

  function displayCurrencyCode(s) {
    var ut = displayCurrencyUnitType(s);
    if (ut && ut.defaultUnit && ut.defaultUnit.unitName) {
      return String(ut.defaultUnit.unitName).toUpperCase();
    }
    try {
      var cur = window.selectors.locale.currency(s);
      var code = cur && (cur.code || cur.name || cur);
      if (code) return String(code).toUpperCase();
    } catch (e) { /* ignore */ }
    return 'USD';
  }

  function fxForCurrency(code) {
    var c = String(code || 'USD').toUpperCase();
    if (c === 'USD') return 1;
    var v = Number(FIAT_FX[c]);
    return Number.isFinite(v) && v > 0 ? v : 1;
  }

  function moneyUnitCode(x) {
    try {
      if (!x) return '';
      var ut = x.unitType;
      if (ut) {
        if (ut.defaultUnit && ut.defaultUnit.unitName) return String(ut.defaultUnit.unitName).toUpperCase();
        if (ut.unitName) return String(ut.unitName).toUpperCase();
        var str = String(ut);
        if (str && str !== '[object Object]') return str.toUpperCase();
      }
      if (x.defaultUnit && x.defaultUnit.unitName) return String(x.defaultUnit.unitName).toUpperCase();
      if (x.unitName) return String(x.unitName).toUpperCase();
    } catch (e) { /* ignore */ }
    return '';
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
      var key = String(ticker).toUpperCase();
      var entry = marketEntryForTicker(key);
      if (!entry) return;
      var p = num(entry.price);
      if (!(p > 0)) return;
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
    Object.keys(SIM.priceOverrides || {}).forEach(function (key) {
      var ov = overrideForTicker(key);
      if (!ov || ratesUSD[key]) return;
      ratesUSD[key] = {
        price: ov.price,
        priceUSD: ov.price,
        ticker: key,
        change24: num(ov.change24, 0),
        invalid: false
      };
    });
    if (!Object.keys(ratesUSD).length) return false;
    // Publish a full rates map for every supported fiat code so native
    // selectors (pricesByAssetName, fiatRates, tickerPricesSelector) have a
    // local-currency price for whichever display currency is selected.
    var payload = {};
    FIAT_CODES.forEach(function (code) {
      var fx = fxForCurrency(code);
      var map = {};
      Object.keys(ratesUSD).forEach(function (ticker) {
        var r = ratesUSD[ticker];
        map[ticker] = {
          price: r.priceUSD * fx,
          priceUSD: r.priceUSD,
          ticker: r.ticker,
          change24: r.change24,
          invalid: false
        };
      });
      payload[code] = map;
    });
    window.store.dispatch({ type: 'EVENT_RATES_RATES', payload: payload });
    return true;
  }

  var BALANCE_FIELDS = [
    'total', 'balance', 'spendable', 'spendableBalance', 'unconfirmedSent', 'unconfirmedReceived',
    'unspendable', 'walletReserve', 'networkReserve', 'staking', 'staked', 'stakeable',
    'unstaking', 'unstaked', 'rewards', 'frozen'
  ];

  function mirrorBalanceNames(acct) {
    var id = resolveAccountArg(acct);
    var names = {};
    var touched = SIM.balTouched && SIM.balTouched[id];
    if (touched && typeof touched === 'object') Object.keys(touched).forEach(function (n) { names[n] = true; });
    var ledger = simLedgerFor(id);
    var holdings = ledger.holdings;
    if (holdings) Object.keys(holdings).forEach(function (n) { names[n] = true; });
    var staking = ledger.staking || {};
    Object.keys(staking).forEach(function (n) {
      var p = staking[n];
      if (p && (num(p.staked, 0) > 0 || num(p.rewards, 0) > 0)) names[n] = true;
    });
    Object.keys(ledger.unstaking || {}).forEach(function (n) { names[n] = true; });
    return names;
  }

  // Real Exodus' optimistic balance selector adds pending incoming transfers
  // on top of the optimistic balance for base EVM network assets. Incoming
  // simulated transfers are credited to holdings immediately and stay pending
  // (Receiving...) for ~60s, so subtract those pending amounts from the
  // optimistic balance here; native then adds them back once, keeping the
  // displayed wallet balance equal to the credited holding instead of doubling.
  function pendingNativeEvmBonusByAsset(assets, acct) {
    var out = {};
    var target = resolveAccountArg(acct);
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
      if (normalizeWalletAccountName(t.walletAccount) !== target) continue;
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
    if (!SIM.state) return false;
    var ids = nativeWalletAccountIds(s);
    var assets;
    try { assets = window.selectors.assets.all(s) || {}; } catch (e) { return false; }
    var balances = {};
    var optimistic = {};
    var changed = false;
    var needInitial = false;

    ids.forEach(function (id) {
      var prevEntry = s.balances && s.balances[id];
      var prevOptEntry = s.optimisticBalances && s.optimisticBalances[id];
      if (!prevEntry || !prevEntry.data || !prevEntry.loaded || !prevOptEntry || !prevOptEntry.data) needInitial = true;
      var prev = prevEntry && prevEntry.data ? prevEntry.data : {};
      var prevOpt = prevOptEntry && prevOptEntry.data ? prevOptEntry.data : {};
      var balData = {};
      Object.keys(prev).forEach(function (k) { balData[k] = prev[k]; });
      var optData = {};
      Object.keys(prevOpt).forEach(function (k) { optData[k] = prevOpt[k]; });

      var ledger = accountLedger(SIM.state, id);
      var names = mirrorBalanceNames(id);
      var pendingBonus = pendingNativeEvmBonusByAsset(assets, id);
      Object.keys(names).forEach(function (name) {
        var qty = num(ledger.holdings[name], 0);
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
        // getStakeable backs the native AVAILABLE BALANCE and the fee-asset
        // balance check on every /earnRewards form (e.g. ETH for Polygon),
        // so every simulated holding exposes its spendable amount as stakeable.
        b.stakeable = amt;
        if (NATIVE_STAKE_NAMES.indexOf(name) !== -1) {
          // Native Staking screens read `balances.<account>.data[name]` fields
          // through selectors like getStakeable (the AVAILABLE BALANCE shown on
          // /earnRewards pages). Mirror the simulated staking ledger into those
          // native balance fields so the stock UI sees spendable and staked
          // coins instead of the empty native account state.
          var stkPos = ledger.staking && ledger.staking[name];
          var stkQty = stkPos ? Math.max(0, num(stkPos.staked, 0)) : 0;
          var stkRewards = stkPos ? Math.max(0, liveRewardsFor(stkPos, Date.now())) : 0;
          var stkPending = pendingUnstakeTotals(name, id);
          var unitFromQty = function (v) {
            try { return unit.parse(amountToString(v) + ' ' + unit.defaultUnit.unitName); } catch (eU) { return zero; }
          };
          b.stakeable = amt;
          b.staking = zero;
          b.staked = unitFromQty(stkQty);
          b.unstaking = unitFromQty(stkPending.deactivating);
          b.unstaked = unitFromQty(stkPending.withdrawable);
          b.rewards = unitFromQty(stkRewards);
        }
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
        if (!SIM.balTouched[id]) SIM.balTouched[id] = {};
        SIM.balTouched[id][name] = true;
        changed = true;
      });
      balances[id] = balData;
      optimistic[id] = optData;
    });
    if (!changed && !needInitial) return false;

    window.store.dispatch({ type: 'EVENT_BALANCES_BALANCES', payload: { balances: balances } });
    window.store.dispatch({ type: 'EVENT_BALANCES_HASBALANCE', payload: true });
    window.store.dispatch({ type: 'EVENT_OPTIMISTICBALANCES_OPTIMISTICBALANCES', payload: { balances: optimistic } });
    return true;
  }

  function dispatchFiat(s) {
    if (!SIM.state || !SIM.market || !SIM.market.prices) return false;
    var b0 = s.balances && s.balances.exodus_0 && s.balances.exodus_0.data;
    var C = b0 && b0.bitcoin && b0.bitcoin.total && b0.bitcoin.total.constructor;
    if (!C || typeof C.create !== 'function') return false;
    var dispUT = displayCurrencyUnitType(s);
    if (!dispUT || !dispUT.defaultUnit) return false;
    var dispCode = displayCurrencyCode(s);
    var dispFx = fxForCurrency(dispCode);
    var dispUnit = dispUT.defaultUnit;
    // Native fiatBalances values are NumberUnits in the selected display
    // currency. Simulation values are USD, so convert by dispFx before wrapping.
    var money;
    try { money = function (v) { return C.create(Math.max(0, v * dispFx), dispUnit); }; } catch (e) { return false; }

    var ids = nativeWalletAccountIds(s);
    var assets = getAssets();
    var fb = {
      totals: {},
      byWalletAccount: {},
      byAssetSource: {},
      byBaseAssetSource: {},
      byAsset: {}
    };
    var grandTotal = 0;
    var assetTotals = {};
    ids.forEach(function (id) {
      fb.byWalletAccount[id] = {};
      fb.byAssetSource[id] = {};
      fb.byBaseAssetSource[id] = {};
      var total = 0;
      var baseTotals = {};
      portfolioAssetNames(id).forEach(function (name) {
        var qty = totalUnitsOf(name, id);
        if (qty <= 0) return;
        var p = priceForAsset(name);
        if (p === null) return;
        var val = qty * p;
        total += val;
        assetTotals[name] = (assetTotals[name] || 0) + val;
        try {
          fb.byAssetSource[id][name] = { balance: money(val) };
          var base = (assets[name] && assets[name].baseAssetName) || name;
          baseTotals[base] = (baseTotals[base] || 0) + val;
          fb.byBaseAssetSource[id][base] = { balance: money(baseTotals[base]) };
        } catch (e) { /* skip malformed asset */ }
      });
      grandTotal += total;
      fb.byWalletAccount[id] = { balance: money(total) };
    });
    Object.keys(assetTotals).forEach(function (name) {
      try { fb.byAsset[name] = { balance: money(assetTotals[name]) }; } catch (e) { /* skip */ }
    });
    fb.totals = { balance: money(grandTotal) };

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

  // Scales a market-history series Map by a simulation price override so
  // charts and the native portfolio sparkline match the custom price.
  function scaleSeriesMap(map, factor) {
    if (!map || !factor || Math.abs(factor - 1) <= 1e-12) return map;
    var out = new Map();
    map.forEach(function (v, k) { out.set(k, v * factor); });
    return out;
  }

  function historyFactorForAsset(a) {
    var dt = String(a && (a.displayTicker || '') || '').trim().toUpperCase();
    var nt = String(a && (a.ticker || '') || '').trim().toUpperCase();
    var ov = overrideForTicker(dt) || overrideForTicker(nt);
    if (!ov) return null;
    var lookup = rawMarketLookup(dt) || rawMarketLookup(nt);
    var raw = lookup ? num(lookup.entry.price) : 0;
    if (!(raw > 0)) return null;
    var f = ov.price / raw;
    return Number.isFinite(f) && f > 0 && Math.abs(f - 1) > 1e-12 ? f : null;
  }

  function overrideHistorySig() {
    var o = SIM.priceOverrides || {};
    return Object.keys(o).sort().map(function (k) {
      return k + '=' + o[k].price + ':' + o[k].change24;
    }).join(',');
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
    var dispCode = displayCurrencyCode(s);
    var dispFx = fxForCurrency(dispCode);
    var hr = {}, dy = {}, mn = {};
    var dhr = {}, ddy = {}, dmn = {};
    var count = 0;
    Object.keys(assets).forEach(function (name) {
      var a = assets[name];
      if (!a) return;
      var sym = historySymbolForAsset(a);
      if (!sym || !maps[sym]) return;
      var series = maps[sym];
      var f = historyFactorForAsset(a);
      if (f) {
        series = {
          minutely: scaleSeriesMap(series.minutely, f),
          hourly: scaleSeriesMap(series.hourly, f),
          daily: scaleSeriesMap(series.daily, f)
        };
      }
      hr[name] = series.hourly;
      dy[name] = series.daily;
      mn[name] = series.minutely;
      if (Math.abs(dispFx - 1) > 1e-12) {
        dhr[name] = scaleSeriesMap(series.hourly, dispFx);
        ddy[name] = scaleSeriesMap(series.daily, dispFx);
        dmn[name] = scaleSeriesMap(series.minutely, dispFx);
      } else {
        dhr[name] = series.hourly;
        ddy[name] = series.daily;
        dmn[name] = series.minutely;
      }
      count++;
    });
    if (!count) return false;
    // Native marketHistory selects state.marketHistory.data[displayCurrency],
    // so publish USD plus the selected display currency scaled by its FX rate.
    var data = { USD: { hourly: hr, daily: dy, minutely: mn } };
    if (dispCode && dispCode !== 'USD') {
      data[dispCode] = { hourly: dhr, daily: ddy, minutely: dmn };
    }
    window.store.dispatch({
      type: 'EVENT_MARKETHISTORY_MARKETHISTORY',
      payload: { data: data }
    });
    return true;
  }

  function simAssetKey(name) {
    return String(name == null ? '' : name).trim().toLowerCase();
  }

  // Stable synthetic txId for the outgoing leg of a simulated swap. The
  // matching received leg reuses the transaction's own txId, and the native
  // Order row links both via fromTxId / toTxId.
  function simSwapOutTxId(t) {
    return 'simswap-' + String((t && (t.id || t.txId)) || '') + '-from';
  }

  // Base-unit integer string (e.g. "1000000" uatom) used by the native
  // staking classifiers as their amount argument.
  function stakingBaseUnits(asset, amount) {
    try {
      if (asset && asset.currency && asset.currency.defaultUnit) {
        var u = asset.currency.defaultUnit(amountToString(amount));
        if (u && typeof u.toBaseString === 'function') return u.toBaseString();
      }
    } catch (e) { /* ignore */ }
    return '0';
  }

  // Native tx.data payload for a stake / unstake / reward row so the built-in
  // History filter keeps it and the native staking classifier labels it
  // (Staked, Unstaked, Received Rewards, ...). Chains without a native
  // classifier get generic staking markers so the rows still appear.
  var POLYGON_STAKING_MANAGER_ADDR = '0x5e3ef299fddf15eaa0432e6e66473ace8c13d908';

  function stakingDataFor(asset, kind, amount) {
    var name = simAssetKey(asset && asset.name);
    var hasClassifier = !!(asset && asset.api && asset.api.staking &&
      typeof asset.api.staking.classifyTx === 'function');
    if (hasClassifier) {
      var base = stakingBaseUnits(asset, amount);
      var dec = amountToString(amount);
      if (name === 'cosmos' || name === 'injective' || name === 'kava') {
        if (kind === 'stake') return { delegate: base };
        if (kind === 'unstake') return { undelegate: base };
        if (kind === 'withdraw') return { undelegate: base };
        return { reward: base, receive: true };
      }
      if (name === 'cardano') {
        if (kind === 'stake') return { type: 'staking', delegate: true };
        if (kind === 'unstake') return { type: 'unstaking', delegate: null };
        if (kind === 'withdraw') return { type: 'withdraw' };
        return { reward: base };
      }
      if (name === 'tezos') {
        if (kind === 'stake') return { delegation: 'delegate' };
        if (kind === 'unstake') return { delegation: 'undelegate' };
        return { reward: true };
      }
      if (name === 'ethereum' || name === 'polygon') {
        // EVM staking classifiers decode these as default-unit decimal strings.
        if (kind === 'stake') return { delegate: dec };
        if (kind === 'unstake') return { undelegate: dec };
        if (kind === 'withdraw') return { claimUndelegate: dec };
        // `reward: true` is the generic staking marker the native History
        // dust filter checks; without it tiny Polygon reward rows (below
        // $0.01) are hidden before the Polygon classifier ever runs.
        if (name === 'polygon') return { methodId: '0xc7b8981c', reward: true };
        return { reward: true };
      }
      if (name === 'solana') {
        if (kind === 'stake') return { staking: { method: 'delegate', stake: base } };
        if (kind === 'unstake') return { staking: { method: 'undelegate', stake: base } };
        if (kind === 'withdraw') {
          // The Solana classifier derives withdraw amounts from the native
          // balance change (to - from) plus fee.
          return {
            staking: { method: 'withdraw', stake: base },
            walletChanges: [{ type: 'balance', mint: null, from: '0', to: base }]
          };
        }
        return { staking: { method: 'claimRewards', stake: base }, reward: true };
      }
      if (name === 'aptos') {
        if (kind === 'stake') return { txType: 'addStake' };
        if (kind === 'unstake') return { txType: 'unlock' };
        if (kind === 'withdraw') return { txType: 'withdraw' };
        return { reward: true };
      }
    }
    if (kind === 'stake') return { type: 'stake', delegate: true };
    if (kind === 'unstake') return { type: 'unstake', undelegate: true };
    if (kind === 'withdraw') return { type: 'withdraw', withdraw: true };
    return { type: 'reward', reward: true };
  }

  // Native NumberUnit JSON ({t:'numberunit', v:{v:'0.25 BTC', u:{...}}}) for
  // Order.fromAmount / toAmount. Prefers the app's own serializer when the
  // renderer exposes it, with a structural fallback built from the asset's
  // currency units.
  function serializeUnitJson(asset, amount) {
    if (!asset || !asset.currency || !asset.currency.defaultUnit) return null;
    var text = amountToString(amount);
    try {
      var wr = window.__exodusWebpackRequire;
      if (typeof wr === 'function') {
        var mod = wr(416);
        if (mod && typeof mod.serialize === 'function') {
          var out = mod.serialize(asset.currency.defaultUnit(text));
          if (out && out.t === 'numberunit' && out.v && out.v.u) return out;
        }
      }
    } catch (e) { /* fall through */ }
    try {
      var unit = asset.currency.defaultUnit(text);
      var units = asset.currency.units || {};
      var u = {};
      Object.keys(units).forEach(function (k) {
        var d = units[k];
        if (typeof d === 'object' && d && typeof d.decimals === 'number') d = d.decimals;
        if (typeof d === 'number' && Number.isFinite(d)) u[k] = d;
      });
      var unitName = (unit && unit.unitName) || String(asset.ticker || '');
      if (!Object.keys(u).length) u[unitName] = 8;
      return { t: 'numberunit', v: { v: text + ' ' + unitName, u: u } };
    } catch (e2) { return null; }
  }

  function dispatchTxLog(s) {
    if (!SIM.state || !Array.isArray(SIM.state.transactions)) return false;
    var tx0 = s.txLog && s.txLog.exodus_0;
    if (!tx0 || !tx0.data) return false;
    var existing0 = tx0.data;
    var proto = existing0.bitcoin || existing0[Object.keys(existing0)[0]];
    if (!proto || typeof proto.constructor.fromArray !== 'function') return false;
    var TxSet = proto.constructor;
    var assets = getAssets();
    var ids = allWalletAccountIds(s);
    var baseNames = Object.keys(existing0);
    var value = {};

    function unitNameOf(a) {
      try { return a.currency.defaultUnit.unitName || String(a.ticker || ''); } catch (e) { return String(a.ticker || ''); }
    }
    function currencyJsonOf(a) {
      try { return a.currency.toJSON(); } catch (e) { return null; }
    }
    function isoOf(value) {
      var d = new Date(value);
      return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
    }

    ids.forEach(function (id) {
      var byAsset = {};
      var pushTx = function (assetName, a, txId, iso, amount, isOut, data) {
        var curJson = currencyJsonOf(a);
        if (!curJson) return null;
        var json = {
          version: 1,
          txId: String(txId || ''),
          date: iso,
          confirmations: 12,
          coinName: assetName,
          coinAmount: (isOut ? '-' : '') + amountToString(amount) + ' ' + unitNameOf(a),
          currencies: {}
        };
        json.currencies[assetName] = curJson;
        if (data) json.data = data;
        if (!byAsset[assetName]) byAsset[assetName] = [];
        byAsset[assetName].push(json);
        return json;
      };

      SIM.state.transactions.forEach(function (t) {
        if (!t) return;
        if (normalizeWalletAccountName(t.walletAccount) !== id) return;
        var date = new Date(t.date);
        var iso = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();

        if (t.kind === 'swap') {
          var fromName = simAssetKey(t.swapFromAsset);
          var toName = simAssetKey(t.assetName);
          var fa = assets[fromName], ta = assets[toName];
          var fromAmt = Number(t.swapFromAmount);
          var toAmt = Number(t.amount);
          if (!fa || !ta || fromName === toName || !(fromAmt > 0) || !(toAmt > 0)) return;
          var outJson = pushTx(fromName, fa, simSwapOutTxId(t), iso, fromAmt, true);
          if (outJson) outJson.to = String(t.to || '');
          var inJson = pushTx(toName, ta, String(t.txId || ''), iso, toAmt, false);
          if (inJson) inJson.from = [String(t.from || '')];
          return;
        }

        var a = assets[t.assetName];
        if (!a || !a.currency) return;
        var isOut = t.direction === 'out';
        var isPending = t.status === 'pending';
        var data = t.kind === 'reward' ? stakingDataFor(a, 'reward', Number(t.amount)) : null;
        var json = pushTx(t.assetName, a, t.txId, iso, Number(t.amount), isOut, data);
        if (!json) return;
        json.confirmations = isPending ? 0 : 12;
        if (isOut) json.to = String(t.to || '');
        else if (t.kind === 'reward' && simAssetKey(t.assetName) === 'polygon') json.from = [POLYGON_STAKING_MANAGER_ADDR];
        else json.from = [String(t.from || '')];
      });

      // Stake / unstake / withdraw / staking reward activity logged by
      // sim-main, rendered as native-looking staking transactions in Exodus
      // History.
      var stakingEvents = accountLedger(SIM.state, id).stakingEvents || [];
      stakingEvents.forEach(function (ev) {
        if (!ev) return;
        var name = simAssetKey(ev.assetName);
        var a = assets[name];
        if (!a || !a.currency) return;
        var amt = Number(ev.amount);
        if (!(amt > 0)) return;
        var kind = ev.kind === 'stake' ? 'stake' : (ev.kind === 'unstake' ? 'unstake' : (ev.kind === 'reward' ? 'reward' : (ev.kind === 'withdraw' ? 'withdraw' : '')));
        if (!kind) return;
        var txId = String(ev.txId || ('simstake-' + String(ev.id || '')));
        var iso = isoOf(ev.date);
        var isOut = kind === 'stake';
        var json = pushTx(name, a, txId, iso, amt, isOut, stakingDataFor(a, kind, amt));
        if (!json) return;
        var addr = String(ev.address || 'Staking');
        if (isOut) json.to = addr;
        else if (name === 'polygon' && kind === 'reward') json.from = [POLYGON_STAKING_MANAGER_ADDR];
        else json.from = [addr];
      });

      var existingAcct = s.txLog && s.txLog[id] && s.txLog[id].data ? s.txLog[id].data : {};
      var names = {};
      Object.keys(existingAcct).forEach(function (n) { names[n] = true; });
      baseNames.forEach(function (n) { names[n] = true; });
      Object.keys(byAsset).forEach(function (n) { names[n] = true; });
      var data = {};
      Object.keys(names).forEach(function (name) {
        try {
          data[name] = TxSet.fromArray(byAsset[name] || []);
        } catch (e) {
          if (existingAcct[name]) data[name] = existingAcct[name];
        }
      });
      value[id] = data;
    });

    window.store.dispatch({ type: 'EVENT_TXLOG_TXLOGS', payload: { value: value } });
    return true;
  }

  // Native Order records for simulated swaps, dispatched through the same
  // EVENT_ORDERS_ORDERS event the app's own exchange sync uses. History
  // attaches these to both swap legs and renders "Swapped" rows.
  function buildSimOrders(s) {
    var orders = [];
    if (!SIM.state || !Array.isArray(SIM.state.transactions)) return orders;
    var assets = getAssets();
    SIM.state.transactions.forEach(function (t) {
      if (!t || t.kind !== 'swap') return;
      var acct = normalizeWalletAccountName(t.walletAccount);
      var fromName = simAssetKey(t.swapFromAsset);
      var toName = simAssetKey(t.assetName);
      var fa = assets[fromName], ta = assets[toName];
      var fromAmt = Number(t.swapFromAmount);
      var toAmt = Number(t.amount);
      if (!fa || !ta || fromName === toName || !(fromAmt > 0) || !(toAmt > 0)) return;
      var fromUnit = serializeUnitJson(fa, fromAmt);
      var toUnit = serializeUnitJson(ta, toAmt);
      if (!fromUnit || !toUnit) return;
      orders.push({
        orderId: 'sim-swap-' + String(t.id || t.txId || ''),
        appName: 'exodus',
        status: 'complete-verified',
        fromTxId: simSwapOutTxId(t),
        toTxId: String(t.txId || ''),
        date: isoDateOf(t.date),
        fromAsset: fromName,
        toAsset: toName,
        fromAmount: fromUnit,
        toAmount: toUnit,
        fromWalletAccount: acct,
        toWalletAccount: acct,
        svc: 'ss',
        displaySvc: 'exodus',
        synced: true
      });
    });
    return orders;
  }

  function isoDateOf(value) {
    var d = new Date(value);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }

  function ordersSignature(orders) {
    return orders.map(function (o) {
      return [o.orderId, o.fromAsset, o.toAsset, o.fromTxId, o.toTxId, o.date,
        o.fromAmount && o.fromAmount.v ? o.fromAmount.v.v : '',
        o.toAmount && o.toAmount.v ? o.toAmount.v.v : '',
        o.fromWalletAccount, o.toWalletAccount].join('|');
    }).join('\n');
  }

  function nativeOrderIds(s) {
    try {
      var data = s && s.orders && s.orders.data;
      if (!data) return [];
      var items = [];
      if (typeof Array.from === 'function' && typeof data[Symbol.iterator] === 'function') items = Array.from(data);
      else if (typeof data.forEach === 'function') data.forEach(function (o) { items.push(o); });
      var ids = [];
      items.forEach(function (o) { if (o && o.orderId) ids.push(String(o.orderId)); });
      return ids.sort();
    } catch (e) { return []; }
  }

  function dispatchOrders(s) {
    var orders = buildSimOrders(s);
    var sig = ordersSignature(orders);
    var want = [];
    orders.forEach(function (o) { want.push(String(o.orderId)); });
    want.sort();
    var have = nativeOrderIds(s);
    var synced = want.length === have.length;
    if (synced) {
      for (var i = 0; i < want.length; i++) {
        if (want[i] !== have[i]) { synced = false; break; }
      }
    }
    if (sig === SIM.lastSig.orders && synced) return true;
    window.store.dispatch({ type: 'EVENT_ORDERS_ORDERS', payload: orders });
    SIM.lastSig.orders = sig;
    return true;
  }

  function enabledSignature(s) {
    try {
      var data = s && s.enabledAssets && s.enabledAssets.data;
      if (!data) return '';
      return Object.keys(data).filter(function (k) { return !!data[k]; }).sort().join(',');
    } catch (e) { return ''; }
  }

  // Ask the main process to extend daily price history back to the wallet
  // creation date / oldest transaction whenever that range changes, so the
  // native Portfolio chart can price an old wallet end to end.
  function maybeEnsureHistoryDepth() {
    if (!SIM.state) return;
    var st = SIM.state;
    var tickers = {};
    var names = [];
    function addName(n) {
      if (!n || n === CASH_NAME) return;
      if (names.indexOf(n) !== -1) return;
      names.push(n);
      var tick = tickerForRawAsset(n) || assetTicker(n) || '';
      if (!tick) tick = String(n).split('_')[0].toUpperCase();
      if (tick) tickers[n] = tick;
    }
    var accountIds = allWalletAccountIds(currentStoreState());
    accountIds.forEach(function (id) {
      var ledger = accountLedger(st, id);
      Object.keys(ledger.holdings || {}).forEach(function (n) { if (num(ledger.holdings[n], 0) > 0) addName(n); });
      Object.keys(ledger.staking || {}).forEach(function (n) { if (ledger.staking[n] && num(ledger.staking[n].staked, 0) > 0) addName(n); });
      (ledger.stakingEvents || []).forEach(function (ev) { if (ev && ev.assetName) addName(ev.assetName); });
    });
    (st.transactions || []).forEach(function (t) {
      if (!t) return;
      if (t.assetName) addName(t.assetName);
      if (t.kind === 'swap' && t.swapFromAsset) addName(t.swapFromAsset);
    });
    if (!names.length) return;
    var earliest = new Date(st.walletCreatedAt || st.createdAt || Date.now()).getTime();
    if (!Number.isFinite(earliest)) earliest = Date.now();
    (st.transactions || []).forEach(function (t) { var ms = new Date(t.date).getTime(); if (Number.isFinite(ms) && ms < earliest) earliest = ms; });
    accountIds.forEach(function (id) {
      (accountLedger(st, id).stakingEvents || []).forEach(function (ev) {
        var ms = new Date(ev && ev.date).getTime();
        if (Number.isFinite(ms) && ms < earliest) earliest = ms;
      });
    });
    var tickList = names.map(function (n) { return tickers[n] || n; }).sort();
    var sig = String(earliest) + '|' + tickList.join(',');
    if (sig === SIM.lastSig.depth) return;
    if (SIM.depthPending) { SIM.depthPendingSig = sig; return; }
    SIM.lastSig.depth = sig;
    SIM.depthPending = true;
    ipc.invoke('sim:v2:action', 'ensureHistoryDepth', {
      createdAt: new Date(earliest).toISOString(),
      tickers: tickList,
      assetTickers: tickers
    }).catch(function () { /* ignore depth errors */ }).then(function () {
      var nextSig = SIM.depthPendingSig;
      SIM.depthPendingSig = null;
      SIM.depthPending = false;
      if (nextSig && nextSig !== SIM.lastSig.depth) maybeEnsureHistoryDepth();
    });
  }

  function applyAll(force) {
    if (!SIM.ready || SIM.applying) return;
    if (!window.store || typeof window.store.getState !== 'function') return;
    var s = window.store.getState();
    if (!s) return;
    SIM.applying = true;
    try {
      var stakingWrapNew = false;
      try { stakingWrapNew = installNativeStakingWrappers(); } catch (eStkWrap) { /* ignore */ }
      try { nativeStakingDispatchMeta(s); } catch (eStkMeta) { /* ignore */ }
      var dispCode = displayCurrencyCode(s);
      var dispFx = fxForCurrency(dispCode);
      var currencySig = 'cur:' + dispCode + ':' + dispFx;
      var prices = SIM.market && SIM.market.prices ? SIM.market.prices : null;
      var pricesSig = null;
      if (prices) {
        var bits = [];
        Object.keys(prices).sort().forEach(function (k) { bits.push(k + ':' + prices[k].price + ':' + prices[k].change24); });
        var ovs = SIM.priceOverrides || {};
        Object.keys(ovs).sort().forEach(function (k) { bits.push('ov:' + k + ':' + ovs[k].price + ':' + ovs[k].change24); });
        pricesSig = bits.join('|') + '|' + currencySig;
      }
      var accountIds = SIM.state ? allWalletAccountIds(s) : [];
      var holdingsSig = null;
      if (SIM.state) {
        holdingsSig = accountIds.map(function (id) {
          var l = accountLedger(SIM.state, id);
          return id + '=' + JSON.stringify(l.holdings) + '|' + JSON.stringify(l.staking) + '|' + JSON.stringify(l.unstaking || {});
        }).join('\n');
      }
      var txSig = null;
      if (SIM.state && Array.isArray(SIM.state.transactions)) {
        var evBits = [];
        accountIds.forEach(function (id) {
          (accountLedger(SIM.state, id).stakingEvents || []).forEach(function (ev) {
            if (!ev) return;
            evBits.push([id, ev.id || '', ev.kind || '', ev.assetName || '', ev.amount || '', ev.date || '', ev.txId || '', ev.address || ''].join('|'));
          });
        });
        txSig = JSON.stringify(SIM.state.transactions.map(function (t) {
          return [
            normalizeWalletAccountName(t.walletAccount),
            t.id, t.assetName, t.direction, t.kind || '', t.amount, t.date, t.txId, t.from, t.to,
            t.status || '', t.confirmAt || '', t.confirmedAt || '',
            Number.isFinite(Number(t.appliedDelta)) ? Number(t.appliedDelta) : '',
            t.source || '', t.provider || '', t.orderId || '', t.fiatAmount || '',
            t.peerChannel || '', t.peerDelivery || '', t.peerTransferId || ''
          ];
        })) + '\n' + evBits.join(';');
      }
      var histSig = SIM.history && SIM.history.bySymbol
        ? String(SIM.history.fetchedAt || 0) + ':' + Object.keys(SIM.history.bySymbol).length + '|ov:' + overrideHistorySig() + '|' + currencySig
        : null;

      var needRates = force || (pricesSig !== null && pricesSig !== SIM.lastSig.prices);
      var needBalances = force || (holdingsSig !== null && holdingsSig !== SIM.lastSig.holdings);
      var needHistory = force || (histSig !== null && histSig !== SIM.lastSig.history);
      var needTx = force || (txSig !== null && txSig !== SIM.lastSig.tx) ||
        stakingWrapNew || SIM.nativeStaking.invalidate === true;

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
        if (dispatchTxLog(window.store.getState())) {
          SIM.lastSig.tx = txSig;
          SIM.nativeStaking.invalidate = false;
        }
      }
      // 6) native swap orders (History "Swapped" rows)
      if (SIM.state) {
        dispatchOrders(window.store.getState());
      }
      // 7) native Buy and Sell (fiat on-ramp) state + History rows
      if (SIM.state) {
        try { nativeFiatPublish(false); } catch (eFiatPub) { /* ignore */ }
      }
    } catch (err) {
      console.warn('[Exodus Test] applyAll failed:', err && err.message ? err.message : err);
    } finally {
      SIM.applying = false;
    }
    try { SIM.lastSig.enabled = enabledSignature(window.store.getState()); } catch (e) { /* ignore */ }
    if (SIM.state) {
      try {
        var acctKey = nativeWalletAccountIds(currentStoreState()).join(',');
        if (SIM.lastSig.accountIds !== acctKey) {
          SIM.lastSig.accountIds = acctKey;
          ensureIdentityExtraction();
        }
      } catch (eAcc) { /* ignore */ }
    }
    try { maybeEnsureHistoryDepth(); } catch (eDepth) { /* ignore */ }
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
    updateReceivingPill();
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
      var curCode = displayCurrencyCode(s);
      var curFx = fxForCurrency(curCode);

      refreshAssetCatalog(true);

      try {
        if (installNativeStakingWrappers()) need = true;
      } catch (eStkRec) { /* ignore */ }
      if (SIM.nativeStaking.invalidate) need = true;
      if (!need && !nativeStakingMetaReady(s)) need = true;
      if (enabledSignature(s) !== SIM.lastSig.enabled) need = true;
      if (nativeWalletAccountIds(s).join(',') !== (SIM.lastSig.accountIds || '')) need = true;

      // Rates must mirror live prices for every native asset ticker in the
      // selected display currency (local price = USD price * FX).
      if (SIM.market && SIM.market.prices) {
        var r = s.rates && s.rates.data && s.rates.data[curCode];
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
            var wantLocal = wantPrice * curFx;
            if (Math.abs(num(gotRate.price) - wantLocal) > Math.max(1e-12, Math.abs(wantLocal) * 1e-9)) { need = true; break; }
            var wantChange = num(entry.change24, 0);
            if (Math.abs(num(gotRate.change24, 0) - wantChange) > Math.max(1e-6, Math.abs(wantChange) * 1e-6)) { need = true; break; }
          }
        }
      }

      // Market history Maps must be populated for every asset in the display
      // currency and scaled by the current FX rate.
      if (!need) {
        var hm = s.marketHistory && s.marketHistory.data && s.marketHistory.data[curCode];
        var seriesSize = function (m) {
          if (!m) return 0;
          if (typeof m.size === 'number') return m.size;
          return Object.keys(m).length;
        };
        var firstSeriesValue = function (m) {
          if (!m) return null;
          if (typeof m.values === 'function') {
            var it = m.values().next();
            return it && !it.done ? Number(it.value) : null;
          }
          var ks = Object.keys(m);
          return ks.length ? Number(m[ks[0]]) : null;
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
          if (!need && curCode !== 'USD' && Math.abs(curFx - 1) > 1e-12) {
            var usdHm = s.marketHistory && s.marketHistory.data && s.marketHistory.data.USD;
            for (var fxhi = 0; fxhi < assetNames.length; fxhi++) {
              var fxa = assets[assetNames[fxhi]];
              if (!fxa || !historySymbolForAsset(fxa)) continue;
              var usdVal = firstSeriesValue(usdHm && usdHm.hourly && usdHm.hourly[assetNames[fxhi]]);
              var locVal = firstSeriesValue(hm.hourly[assetNames[fxhi]]);
              if (usdVal > 0 && locVal !== null && Number.isFinite(locVal)) {
                if (Math.abs(locVal - usdVal * curFx) > Math.max(1e-9, usdVal * curFx * 1e-6)) need = true;
                break;
              }
            }
          }
        }
      }

      // Balances + optimistic balances must mirror simulated holdings for
      // every native portfolio and clear any previously-touched holdings that
      // were removed.
      if (!need) {
        var ids = nativeWalletAccountIds(s);
        for (var ai = 0; ai < ids.length && !need; ai++) {
          var acctId = ids[ai];
          var balEntry = s.balances && s.balances[acctId];
          var optEntry = s.optimisticBalances && s.optimisticBalances[acctId];
          var b = balEntry && balEntry.data;
          var ob = optEntry && optEntry.data;
          if (!b || !ob || !balEntry.loaded) { need = true; break; }
          var ledger = accountLedger(SIM.state, acctId);
          var pendingBonus = pendingNativeEvmBonusByAsset(assets, acctId);
          var names = Object.keys(mirrorBalanceNames(acctId));
          for (var j = 0; j < names.length; j++) {
            var name = names[j];
            if (!assets[name] || !assets[name].currency) continue;
            var want = num(ledger.holdings[name], 0);
            var bentry = b[name];
            var got = bentry && bentry.total ? toDefaultNumber(bentry.total) : NaN;
            if (!Number.isFinite(got) || Math.abs(got - want) > Math.max(1e-8, Math.abs(want) * 1e-8)) { need = true; break; }
            var wantOpt = Math.max(0, want - num(pendingBonus[name], 0));
            var oe = ob[name];
            var ogot = oe && oe.balance ? toDefaultNumber(oe.balance) : NaN;
            if (!Number.isFinite(ogot) || Math.abs(ogot - wantOpt) > Math.max(1e-8, Math.abs(wantOpt) * 1e-8)) { need = true; break; }
          }
        }
      }

      // Native txLog must be loaded for every native portfolio and contain the
      // simulated transactions assigned to that portfolio.
      if (!need) {
        var tids = nativeWalletAccountIds(s);
        for (var ti = 0; ti < tids.length && !need; ti++) {
          var tid = tids[ti];
          var tl = s.txLog && s.txLog[tid];
          if (!tl || !tl.loaded || !tl.data) { need = true; break; }
          var tlData = tl.data;
          var txs = SIM.state.transactions || [];
          for (var txi = 0; txi < txs.length; txi++) {
            var rtx = txs[txi];
            if (!rtx || normalizeWalletAccountName(rtx.walletAccount) !== tid) continue;
            if (!tlData[rtx.assetName]) { need = true; break; }
            if (rtx.kind === 'swap') {
              var fromKey = simAssetKey(rtx.swapFromAsset);
              if (!tlData[fromKey]) { need = true; break; }
            }
          }
          if (need) break;
          var evs = accountLedger(SIM.state, tid).stakingEvents || [];
          for (var ei = 0; ei < evs.length; ei++) {
            var ev = evs[ei];
            if (ev && ev.assetName && !tlData[simAssetKey(ev.assetName)]) { need = true; break; }
          }
        }
      }

      // Fiat totals must match live portfolio value for every portfolio and
      // across all portfolios, in the selected display currency and unit.
      if (!need && SIM.market && SIM.market.prices) {
        var fb = s.fiatBalances && s.fiatBalances.optimisticData;
        if (!fb) need = true;
        else {
          var fids = nativeWalletAccountIds(s);
          for (var fi = 0; fi < fids.length; fi++) {
            var fid = fids[fi];
            var fentry = fb.byWalletAccount && fb.byWalletAccount[fid];
            if (!fentry || !fentry.balance) { need = true; break; }
            if (moneyUnitCode(fentry.balance) !== curCode) { need = true; break; }
            var wantAcc = portfolioTotalUsd(fid) * curFx;
            var gotAcc = toDefaultNumber(fentry.balance);
            if (!Number.isFinite(gotAcc) || Math.abs(gotAcc - wantAcc) > Math.max(0.02, wantAcc * 1e-5)) { need = true; break; }
          }
          if (!need) {
            var expected = portfolioTotalUsdAll() * curFx;
            var gotTot = fb.totals && fb.totals.balance;
            var gotFiat = gotTot ? toDefaultNumber(gotTot) : NaN;
            if (moneyUnitCode(gotTot) !== curCode) need = true;
            else if (!Number.isFinite(gotFiat) || Math.abs(gotFiat - expected) > Math.max(0.02, expected * 1e-5)) need = true;
          }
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
      if (SIM.add.open) refreshPanelPrices();
    }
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

  function showSideNotification(title, amountText, ticker, assetName) {
    if (!document.body) return;
    var host = document.getElementById('xt-side-toasts');
    if (!host) {
      host = h('div', { id: 'xt-side-toasts', class: 'xt-side-toasts' });
      document.body.appendChild(host);
    }
    var badgeText = String(ticker || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 3) || '?';
    var iconSrc = assetName ? coinIconSrc(assetName) : '';
    var el = h('div', { class: 'xt-side-toast', role: 'status' },
      h('div', { class: 'xt-side-toast__icon' + (iconSrc ? ' has-coin-icon' : '') },
        iconSrc
          ? h('img', { class: 'xt-side-toast__logo', src: iconSrc, alt: '', draggable: 'false', 'aria-hidden': 'true' })
          : badgeText),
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
              walletAccount: normalizeWalletAccountName(tx.walletAccount)
            }
          });
          shown = true;
        }
      } catch (e) {
        shown = false;
      }
    }
    if (!shown) showSideNotification(title, amountText, ticker, assetName);
  }

  /* ----------------------------------------------------------------------- */
  /* Exodus Test People (private hashed registry + local relay)              */
  /* ----------------------------------------------------------------------- */

  function peerInitials(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'XT';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
  }

  function peerTimeLabel(ms) {
    var d = new Date(Number(ms) || 0);
    if (!Number.isFinite(d.getTime())) return '';
    try {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) {
      return d.toISOString().slice(11, 19);
    }
  }

  function copyWithFallback(text, done) {
    var ok = function () { if (done) done(true); };
    var fail = function () { if (legacyCopyText(text)) ok(); else if (done) done(false); };
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(ok, fail);
      } else fail();
    } catch (e) { fail(); }
  }

  function handleAutoUpdateStatus(update, prevState) {
    if (!update) return;
    var st = String(update.state || '');
    var ver = String(update.latestVersion || update.version || '');
    // One-time notice after an automatic update relaunched the app.
    if (update.justUpdated && !SIM._justUpdatedShown) {
      SIM._justUpdatedShown = true;
      var shownVer = String(update.justUpdatedVersion || update.version || '');
      showPeerNotice('Exodus Test updated', 'Version ' + shownVer + ' is installed. Your portfolio data was kept.', false);
    }
    var key = st + '|' + ver + '|' + String(update.downloadedBytes || 0);
    if (SIM._updateNoticeKey === key) return;
    // Only announce meaningful transitions (automatic, no buttons).
    if (st === 'downloading' && prevState !== 'downloading') {
      SIM._updateNoticeKey = key;
      showPeerNotice('Exodus Test update', 'Downloading version ' + ver + ' automatically. Your portfolio data stays safe.', false);
      return;
    }
    if (st === 'ready' && prevState !== 'ready') {
      SIM._updateNoticeKey = key;
      showPeerNotice('Exodus Test update', 'Version ' + ver + ' downloaded. Restarting automatically to finish updating...', false);
      return;
    }
    if (st === 'applying' && prevState !== 'applying') {
      SIM._updateNoticeKey = key;
      showPeerNotice('Exodus Test update', 'Installing version ' + ver + ' now. Exodus Test will reopen automatically.', false);
      return;
    }
    if (st === 'error' && prevState !== 'error' && update.error) {
      SIM._updateNoticeKey = key;
      showPeerNotice('Exodus Test update', 'Automatic update failed: ' + String(update.error), true);
      return;
    }
  }

  function showPeerNotice(title, text, isError) {
    if (!document.body) return;
    var host = document.getElementById('xt-side-toasts');
    if (!host) {
      host = h('div', { id: 'xt-side-toasts', class: 'xt-side-toasts' });
      document.body.appendChild(host);
    }
    var el = h('div', { class: 'xt-side-toast xt-side-toast--notice' + (isError ? ' is-error' : ' is-ok'), role: 'status' },
      h('div', { class: 'xt-side-toast__icon xt-side-toast__icon--notice' }, isError ? '!' : '\u2713'),
      h('div', { class: 'xt-side-toast__body' },
        h('div', { class: 'xt-side-toast__title' }, String(title || '')),
        h('div', { class: 'xt-side-toast__amount' }, String(text || ''))
      )
    );
    host.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('is-visible'); });
    setTimeout(function () {
      el.classList.remove('is-visible');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 260);
    }, isError ? 6500 : 4200);
  }

  function applyNetwork(net) {
    if (!net || typeof net !== 'object') return;
    SIM.network = net;
    try {
      if (SIM.add && SIM.add.open) renderPeerCard();
    } catch (e) { /* ignore peer card render errors */ }
  }

  function setPeerCardMessage(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.peerMsg) return;
    if (SIM.peerCard.msgTimer) {
      clearTimeout(SIM.peerCard.msgTimer);
      SIM.peerCard.msgTimer = null;
    }
    if (!message) {
      els.peerMsg.hidden = true;
      els.peerMsg.textContent = '';
      els.peerMsg.classList.remove('is-error', 'is-ok');
      return;
    }
    els.peerMsg.hidden = false;
    els.peerMsg.textContent = String(message);
    els.peerMsg.classList.toggle('is-error', !!isError);
    els.peerMsg.classList.toggle('is-ok', !isError);
    SIM.peerCard.msgTimer = setTimeout(function () {
      SIM.peerCard.msgTimer = null;
      try { setPeerCardMessage('', false); } catch (e) { /* ignore */ }
    }, isError ? 10000 : 5000);
  }

  function peerIdentityAddressAccounts(identity) {
    var out = {};
    if (!identity || typeof identity !== 'object') return out;
    var accounts = identity.accounts && typeof identity.accounts === 'object' && !Array.isArray(identity.accounts)
      ? identity.accounts : null;
    if (accounts) {
      Object.keys(accounts).forEach(function (id) {
        if (!WALLET_ACCOUNT_RE.test(id)) return;
        var data = accounts[id] && typeof accounts[id] === 'object' ? accounts[id] : {};
        var addrs = data.addresses && typeof data.addresses === 'object' && !Array.isArray(data.addresses)
          ? data.addresses : {};
        out[id] = {
          label: data.label || '',
          index: Number.isFinite(Number(data.index)) ? Number(data.index) : (Number(id.slice(7)) || 0),
          addresses: addrs
        };
      });
    }
    if (!Object.keys(out).length && identity.addresses && typeof identity.addresses === 'object' && !Array.isArray(identity.addresses)) {
      out.exodus_0 = { label: 'Exodus', index: 0, addresses: identity.addresses };
    }
    return out;
  }

  function renderPeerOwnAddress() {
    var els = SIM.addEls;
    if (!els || !els.peerOwnAssetSel || !els.peerOwnAddress) return;
    var net = SIM.network;
    var accounts = peerIdentityAddressAccounts(net && net.identity);
    var acctIds = sortWalletAccountIds(Object.keys(accounts));
    if (!SIM.peerCard.selectedAccount || acctIds.indexOf(SIM.peerCard.selectedAccount) === -1) {
      var activeId = activeWalletAccountId();
      SIM.peerCard.selectedAccount = acctIds.indexOf(activeId) !== -1 ? activeId : (acctIds[0] || 'exodus_0');
    }
    if (els.peerOwnAccountSel) {
      var acctSig = acctIds.map(function (id) {
        return id + ':' + (accounts[id].label || '') + ':' + Object.keys(accounts[id].addresses || {}).length;
      }).join('|');
      if (acctSig !== SIM.peerCard.acctSig) {
        SIM.peerCard.acctSig = acctSig;
        clearNode(els.peerOwnAccountSel);
        if (!acctIds.length) {
          els.peerOwnAccountSel.appendChild(h('option', { value: '' }, 'No portfolios'));
        } else {
          acctIds.forEach(function (id) {
            var label = accounts[id].label || ('Portfolio ' + (Number(id.slice(7)) || 0));
            els.peerOwnAccountSel.appendChild(h('option', { value: id }, label + ' (' + id + ')'));
          });
        }
      }
      els.peerOwnAccountSel.value = SIM.peerCard.selectedAccount;
      els.peerOwnAccountSel.disabled = !acctIds.length;
    }
    var acctData = accounts[SIM.peerCard.selectedAccount] || { addresses: {} };
    var addrs = acctData.addresses || {};
    var names = Object.keys(addrs).sort();
    var sig = SIM.peerCard.selectedAccount + '|' + names.join('|');
    if (sig !== SIM.peerCard.selSig) {
      SIM.peerCard.selSig = sig;
      clearNode(els.peerOwnAssetSel);
      if (!names.length) {
        els.peerOwnAssetSel.appendChild(h('option', { value: '' }, 'No addresses extracted yet'));
      } else {
        names.forEach(function (n) {
          var tick = (assetTicker(n) || n || '').toUpperCase();
          els.peerOwnAssetSel.appendChild(h('option', { value: n }, assetDisplayName(n) + ' (' + tick + ')'));
        });
      }
      if (!SIM.peerCard.selectedAsset || names.indexOf(SIM.peerCard.selectedAsset) === -1) {
        SIM.peerCard.selectedAsset = names[0] || '';
      }
      els.peerOwnAssetSel.value = SIM.peerCard.selectedAsset;
    }
    var sel = SIM.peerCard.selectedAsset;
    var addr = sel && addrs[sel] ? String(addrs[sel]) : '';
    els.peerOwnAddress.textContent = addr || 'Waiting for native wallet addresses\u2026';
    els.peerOwnAddress.classList.toggle('is-empty', !addr);
    els.peerOwnAddress.title = addr || '';
    els.peerOwnAssetSel.disabled = !names.length;
    if (els.peerOwnCopyBtn) els.peerOwnCopyBtn.disabled = !addr;
  }

  function savePeerName() {
    var els = SIM.addEls;
    if (!els || !els.peerNameInput || SIM.peerCard.busy) return;
    var name = String(els.peerNameInput.value || '').replace(/\s+/g, ' ').trim();
    if (!name) {
      setPeerCardMessage('Enter a display name.', true);
      return;
    }
    if (name.length > 48) {
      setPeerCardMessage('Display name must be 48 characters or fewer.', true);
      return;
    }
    SIM.peerCard.busy = true;
    if (els.peerNameSaveBtn) els.peerNameSaveBtn.disabled = true;
    simAction('updateIdentity', { name: name }).then(function (res) {
      SIM.peerCard.busy = false;
      if (els.peerNameSaveBtn) els.peerNameSaveBtn.disabled = false;
      if (res && res.network) applyNetwork(res.network);
      if (!res || !res.ok) {
        setPeerCardMessage((res && res.error) || 'Could not save the display name.', true);
        return;
      }
      SIM.peerCard.nameDirty = false;
      if (els.peerNameInput && res.network && res.network.identity) {
        els.peerNameInput.value = res.network.identity.name;
      }
      renderPeerCard();
      setPeerCardMessage(res.changed ? 'Display name saved. Your record updates in the private registry.' : 'Display name is unchanged.', false);
    });
  }

  function refreshPeerNetwork() {
    var els = SIM.addEls;
    if (!els || SIM.peerCard.busy) return;
    try { ensureIdentityExtraction(); } catch (eExtract) { /* ignore */ }
    SIM.peerCard.busy = true;
    var btn = els.peerRefreshBtn;
    if (btn) { btn.disabled = true; btn.textContent = 'Refreshing\u2026'; }
    setPeerCardMessage('Refreshing registry and local relay\u2026', false);
    simAction('refreshNetwork', {}).then(function (res) {
      SIM.peerCard.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Refresh Now'; }
      if (res && res.network) applyNetwork(res.network);
      if (!res || !res.ok) {
        setPeerCardMessage((res && res.error) || 'Could not refresh the registry.', true);
        return;
      }
      var sync = res.network && res.network.sync ? res.network.sync : {};
      if (sync.enabled && sync.lastRefreshError) setPeerCardMessage('Registry refresh: ' + sync.lastRefreshError, true);
      else if (sync.enabled && sync.lastPublishError) setPeerCardMessage('Registry publish: ' + sync.lastPublishError, true);
      else setPeerCardMessage('Registry refreshed.', false);
      renderPeerCard();
    });
  }

  function savePeerToken() {
    var els = SIM.addEls;
    if (!els || !els.peerTokenInput || SIM.peerCard.busy) return;
    var token = String(els.peerTokenInput.value || '').trim();
    if (!token) {
      setPeerCardMessage('Paste a GitHub token first.', true);
      return;
    }
    SIM.peerCard.busy = true;
    if (els.peerTokenSaveBtn) { els.peerTokenSaveBtn.disabled = true; els.peerTokenSaveBtn.textContent = 'Saving\u2026'; }
    setPeerCardMessage('Checking the token with GitHub\u2026', false);
    simAction('saveGithubToken', { token: token }).then(function (res) {
      SIM.peerCard.busy = false;
      if (els.peerTokenSaveBtn) { els.peerTokenSaveBtn.disabled = false; els.peerTokenSaveBtn.textContent = 'Save Token'; }
      if (els.peerTokenInput) els.peerTokenInput.value = '';
      if (res && res.network) applyNetwork(res.network);
      var allOk = !!(res && res.ok && res.published);
      var msg = (res && (res.notice || res.error)) || 'Could not save the token.';
      if (res && res.ok && res.auth && !res.auth.ok && res.auth.error) msg = 'Token saved, but GitHub rejected it: ' + res.auth.error;
      setPeerCardMessage(msg, !allOk);
      renderPeerCard();
    });
  }

  function testPeerToken() {
    var els = SIM.addEls;
    if (!els || !els.peerTokenTestBtn || SIM.peerCard.busy) return;
    SIM.peerCard.busy = true;
    els.peerTokenTestBtn.disabled = true;
    els.peerTokenTestBtn.textContent = 'Testing\u2026';
    setPeerCardMessage('Testing the GitHub token\u2026', false);
    simAction('testGithubAuth', {}).then(function (res) {
      SIM.peerCard.busy = false;
      els.peerTokenTestBtn.disabled = false;
      els.peerTokenTestBtn.textContent = 'Test';
      if (res && res.network) applyNetwork(res.network);
      if (res && res.ok) {
        setPeerCardMessage('GitHub token works: @' + (res.login || 'user') + ' can write to ' + (res.repo || 'the registry') + '.', false);
      } else {
        setPeerCardMessage((res && res.error) || 'GitHub token check failed.', true);
      }
      renderPeerCard();
    });
  }

  function clearPeerToken() {
    var els = SIM.addEls;
    if (!els || !els.peerTokenClearBtn || SIM.peerCard.busy) return;
    SIM.peerCard.busy = true;
    els.peerTokenClearBtn.disabled = true;
    simAction('clearGithubToken', {}).then(function (res) {
      SIM.peerCard.busy = false;
      els.peerTokenClearBtn.disabled = false;
      if (els.peerTokenInput) els.peerTokenInput.value = '';
      if (res && res.network) applyNetwork(res.network);
      setPeerCardMessage(res && res.ok ? 'Saved GitHub token removed from this computer.' : 'Could not remove the saved token.', !(res && res.ok));
      renderPeerCard();
    });
  }

  function publishPeerNetwork() {
    var els = SIM.addEls;
    if (!els || SIM.peerCard.busy) return;
    try { ensureIdentityExtraction(); } catch (eExtract) { /* ignore */ }
    SIM.peerCard.busy = true;
    if (els.peerPublishBtn) { els.peerPublishBtn.disabled = true; els.peerPublishBtn.textContent = 'Publishing\u2026'; }
    if (els.peerRefreshBtn) els.peerRefreshBtn.disabled = true;
    setPeerCardMessage('Publishing all receive addresses to the private registry\u2026', false);
    simAction('publishNow', {}).then(function (res) {
      SIM.peerCard.busy = false;
      if (els.peerPublishBtn) { els.peerPublishBtn.disabled = false; els.peerPublishBtn.textContent = 'Publish Now'; }
      if (els.peerRefreshBtn) els.peerRefreshBtn.disabled = false;
      if (res && res.network) applyNetwork(res.network);
      if (res && res.ok && res.published) {
        var sync = (res.network && res.network.sync) || {};
        setPeerCardMessage('Published ' + (Number(sync.addressCount) || 0) + ' receive addresses from this computer to ' + (sync.repo || 'the private registry') + '.', false);
      } else {
        setPeerCardMessage((res && res.error) || 'Publishing failed.', true);
      }
      renderPeerCard();
    });
  }

  function renderPeerCard() {
    var els = SIM.addEls;
    if (!els || !els.peerCard) return;
    var net = SIM.network || {};
    var identity = net.identity && typeof net.identity === 'object' ? net.identity : null;
    var sync = net.sync && typeof net.sync === 'object' ? net.sync : {};
    var relay = net.relay && typeof net.relay === 'object' ? net.relay : {};

    if (els.peerNameInput) {
      if (!identity) {
        els.peerNameInput.value = '';
        els.peerNameInput.disabled = true;
      } else {
        els.peerNameInput.disabled = false;
        els.peerNameInput.maxLength = 48;
        if (!SIM.peerCard.nameDirty && document.activeElement !== els.peerNameInput) {
          els.peerNameInput.value = identity.name || '';
        }
      }
    }
    if (els.peerNameSaveBtn) els.peerNameSaveBtn.disabled = !identity || SIM.peerCard.busy;
    if (els.peerTokenSaveBtn) els.peerTokenSaveBtn.disabled = !!SIM.peerCard.busy;
    if (els.peerTokenTestBtn) els.peerTokenTestBtn.disabled = !!SIM.peerCard.busy || !sync.enabled;
    if (els.peerTokenClearBtn) els.peerTokenClearBtn.disabled = !!SIM.peerCard.busy || !sync.tokenFilePresent;
    if (els.peerPublishBtn) els.peerPublishBtn.disabled = !!SIM.peerCard.busy || !sync.enabled || !identity;
    if (els.peerOwnAvatar) els.peerOwnAvatar.textContent = peerInitials(identity ? identity.name : '');
    if (els.peerIdText) els.peerIdText.textContent = identity ? identity.peerId : '\u2014';
    if (els.peerIdCopyBtn) els.peerIdCopyBtn.disabled = !identity;
    renderPeerOwnAddress();

    if (els.peerSyncPills) {
      clearNode(els.peerSyncPills);
      var pill = function (text, tone) {
        return h('span', { class: 'xt-peer-pill' + (tone ? ' is-' + tone : '') }, text);
      };
      if (!sync.enabled) els.peerSyncPills.appendChild(pill('GitHub off', 'off'));
      else if (sync.authenticated && sync.authVerified === true) els.peerSyncPills.appendChild(pill('GitHub connected', 'ok'));
      else if (sync.authenticated && sync.authVerified === false) els.peerSyncPills.appendChild(pill('GitHub token rejected', 'warn'));
      else if (sync.authenticated) els.peerSyncPills.appendChild(pill('GitHub token saved', 'info'));
      else els.peerSyncPills.appendChild(pill('GitHub not connected', 'warn'));
      if (sync.refreshing) els.peerSyncPills.appendChild(pill('Refreshing\u2026', 'info'));
      if (sync.publishing) els.peerSyncPills.appendChild(pill('Publishing\u2026', 'info'));
      els.peerSyncPills.appendChild(pill(relay.available ? 'Local relay ready' : 'Local relay unavailable', relay.available ? 'ok' : 'off'));
    }

    if (els.peerSync) {
      clearNode(els.peerSync);
      var line = function (text, cls) {
        els.peerSync.appendChild(h('div', { class: 'xt-peer-sync-line' + (cls ? ' ' + cls : '') }, text));
      };
      if (!sync.enabled) {
        line('Private GitHub sync is off. Same-computer relay still delivers between profiles on this computer.', 'is-warn');
      } else {
        var repo = sync.repo || 'junoooo1/exodus-test-registry';
        var authSrc = sync.authSource === 'token-file' ? 'saved token on this computer'
          : sync.authSource === 'env' ? 'environment token'
          : sync.authSource === 'embedded' ? 'built-in app token'
          : sync.authSource === 'git-credential' ? 'Git Credential Manager'
          : 'none';
        line('Private registry: ' + repo + ' @ ' + (sync.branch || 'main') + '.', '');
        if (sync.authenticated && sync.authVerified === false) {
          line('GitHub auth: token present (' + authSrc + ') but GitHub rejected it or it lacks Contents: Read and write access. Replace or fix the token below.', 'is-error');
        } else if (sync.authenticated) {
          line('GitHub auth: ' + (sync.authVerified === true ? 'connected and verified' : 'token saved, not verified yet') + ' (' + authSrc + ').', sync.authVerified === true ? '' : 'is-warn');
        } else {
          line('GitHub auth: not connected (' + authSrc + ').', 'is-warn');
          line('Paste a GitHub token below and click Save Token. On a Mac this is the only way to publish; the token is stored only on this computer, and no Terminal or developer tools are opened.', 'is-warn');
        }
        line('Token file on this computer: ' + (sync.tokenFilePresent ? 'saved' : 'not saved') +
          (sync.envTokenPresent ? '; environment token also set' : '') +
          (sync.embeddedTokenPresent ? '; built-in app token available' : '') + '.',
          (sync.tokenFilePresent || sync.envTokenPresent || sync.embeddedTokenPresent) ? '' : 'is-warn');
        var addrCount = Number(sync.addressCount) || 0;
        var portCount = Number(sync.portfolioCount) || 0;
        line('Your receive addresses on this computer: ' + addrCount + ' across ' + portCount + ' portfolio' + (portCount === 1 ? '' : 's') + '.', addrCount ? '' : 'is-warn');
        if (sync.lastPublishedAt || sync.publishedHashMatches) {
          var pubMs = new Date(sync.lastPublishedAt).getTime();
          line('Registry copy: ' + (sync.publishedHashMatches ? 'published and up to date' : 'published, waiting for update') +
            (Number.isFinite(pubMs) && pubMs > 0 ? ' (last ' + peerTimeLabel(pubMs) + ')' : '') + '.',
            sync.publishedHashMatches ? '' : 'is-warn');
        } else {
          line('Registry copy: not published from this computer yet.', 'is-warn');
        }
        if (sync.lastRefreshAt) {
          line((sync.lastRefreshOk ? 'Last refresh ' : 'Last refresh failed ') + peerTimeLabel(sync.lastRefreshAt) +
            (sync.lastRefreshError ? ': ' + sync.lastRefreshError : '.'), sync.lastRefreshOk ? '' : 'is-error');
        }
        if (sync.lastPublishAt) {
          line((sync.lastPublishOk ? 'Last publish ' : 'Last publish failed ') + peerTimeLabel(sync.lastPublishAt) +
            (sync.lastPublishError ? ': ' + sync.lastPublishError : '.'), sync.lastPublishOk ? '' : 'is-error');
        }
        if (!sync.lastRefreshAt && !sync.lastPublishAt) line('Waiting for the first registry sync\u2026', '');
      }
    }
  }

  /* ---- On-open receive address extraction (all portfolios, raw + hash) --- */

  // Resolve the native walletAccount record for a specific portfolio id. The
  // address provider needs the full native record, not a bare { id } object.
  function peerWalletAccountRecord(id) {
    var st = currentStoreState();
    var want = normalizeWalletAccountName(id);
    var wa = null;
    var consider = function (cand) {
      if (wa || !cand || typeof cand !== 'object') return;
      if (cand.walletAccount && typeof cand.walletAccount === 'object') cand = cand.walletAccount;
      // The native selector returns a full walletAccount record whose own
      // `id` getter can be undefined in this build; require the full shape
      // instead of a bare { id } fallback, which the address provider rejects.
      if (walletAccountIdOf(cand) !== want) return;
      if (Object.keys(cand).length >= 3) wa = cand;
    };
    try {
      var wsel = window.selectors && window.selectors.walletAccounts;
      if (wsel && typeof wsel.get === 'function') {
        var got = wsel.get(st);
        if (typeof got === 'function') consider(got(want));
        else if (got && typeof got === 'object') consider(got[want] || null);
      }
      if (!wa && wsel && typeof wsel.active === 'function') consider(wsel.active(st) || null);
    } catch (e) { /* ignore */ }
    if (!wa && st && st.walletAccounts) {
      consider(st.walletAccounts.data && st.walletAccounts.data[want]);
      consider(st.walletAccounts.byId && st.walletAccounts.byId[want]);
    }
    return wa;
  }

  function peerAccountMeta(id) {
    var acct = normalizeWalletAccountName(id);
    var rec = null;
    var st = currentStoreState();
    try {
      rec = st && st.walletAccounts && st.walletAccounts.data ? st.walletAccounts.data[acct] : null;
      if (!rec && st && st.walletAccounts && st.walletAccounts.byId) rec = st.walletAccounts.byId[acct];
    } catch (e) { rec = null; }
    var index = Number(acct.slice(7)) || 0;
    if (rec && Number.isFinite(Number(rec.index)) && Number(rec.index) >= 0) index = Math.floor(Number(rec.index));
    var label = rec && typeof rec.label === 'string' && rec.label.trim()
      ? rec.label.replace(/\s+/g, ' ').trim().slice(0, 48)
      : (index === 0 ? 'Exodus' : 'Portfolio ' + index);
    return { id: acct, label: label, index: index };
  }

  function peerNativeAccountSig() {
    return nativeWalletAccountIds(currentStoreState()).filter(function (id) {
      return !!peerWalletAccountRecord(id);
    }).join(',');
  }

  function peerExtractTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error(label || 'timeout'));
      }, ms);
      Promise.resolve(promise).then(function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function peerExtractAssetNames() {
    var assets = getAssets();
    return Object.keys(assets).filter(function (name) {
      if (!name || name === CASH_NAME) return false;
      var a = assets[name];
      return !!(a && (a.currency || a.name));
    }).sort();
  }

  async function extractIdentityAddresses() {
    var ex = SIM.identityExtract;
    if (!SIM.ready || ex.running) return;
    ex.running = true;
    if (ex.timer) { clearTimeout(ex.timer); ex.timer = null; }
    ex.attempts++;
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      var H = wr && wr(25) && wr(25).default;
      if (!H || !H.addressProvider || typeof H.addressProvider.getReceiveAddress !== 'function') {
        throw new Error('address provider not ready');
      }
      var names = peerExtractAssetNames();
      if (!names.length) throw new Error('assets not ready');
      var st = currentStoreState();
      var nativeIds = nativeWalletAccountIds(st);
      ex.nativeSig = peerNativeAccountSig();
      var targets = [];
      var hasRecord = {};
      nativeIds.forEach(function (id) {
        var wa = peerWalletAccountRecord(id);
        if (!wa) return;
        hasRecord[id] = true;
        targets.push({ id: id, wa: wa });
      });
      if (!targets.length) throw new Error('wallet account not ready');
      var resultsByAcct = {};
      nativeIds.forEach(function (id) { resultsByAcct[id] = {}; });
      var queue = [];
      targets.forEach(function (t) {
        for (var ni = 0; ni < names.length; ni++) queue.push({ acct: t.id, name: names[ni], wa: t.wa });
      });
      var failed = 0;
      var firstError = '';
      var errorCounts = {};
      var acctFailed = {};
      var noteError = function (err) {
        var msg = err && err.message ? String(err.message) : String(err || 'unknown error');
        msg = msg.replace(/\s+/g, ' ').trim().slice(0, 160);
        if (!firstError) firstError = msg;
        errorCounts[msg] = (errorCounts[msg] || 0) + 1;
      };
      var worker = async function () {
        while (queue.length) {
          var job = queue.shift();
          try {
            var r = await peerExtractTimeout(Promise.resolve().then(function () {
              return H.addressProvider.getReceiveAddress({ assetName: job.name, walletAccount: job.wa, useCache: true });
            }), 1500, 'receive address timeout');
            var addr = '';
            if (typeof r === 'string') addr = r.trim();
            else if (r && typeof r.toString === 'function') {
              var str = r.toString();
              if (typeof str === 'string' && str !== '[object Object]') addr = str.trim();
            }
            if (addr && addr.length >= 6 && addr.length <= 240 && /^[\x20-\x7e]+$/.test(addr)) {
              resultsByAcct[job.acct][job.name] = addr;
            } else {
              failed++;
              acctFailed[job.acct] = (acctFailed[job.acct] || 0) + 1;
              noteError(new Error('invalid/empty address result'));
            }
          } catch (e) {
            failed++;
            acctFailed[job.acct] = (acctFailed[job.acct] || 0) + 1;
            noteError(e);
          }
        }
      };
      var workers = [];
      for (var wi = 0; wi < Math.min(16, queue.length); wi++) workers.push(worker());
      await Promise.all(workers);
      ex.lastAt = Date.now();
      var now = Date.now();
      var found = 0;
      var accountDiag = {};
      nativeIds.forEach(function (id) {
        var n = Object.keys(resultsByAcct[id] || {}).length;
        found += n;
        accountDiag[id] = { found: n, failed: acctFailed[id] || 0, hasRecord: !!hasRecord[id] };
      });
      var curAccounts = peerIdentityAddressAccounts(SIM.network && SIM.network.identity);
      var changed = !SIM.network;
      nativeIds.forEach(function (acct) {
        var curMap = curAccounts[acct] && curAccounts[acct].addresses ? curAccounts[acct].addresses : {};
        var nextMap = resultsByAcct[acct] || {};
        Object.keys(nextMap).forEach(function (k) { if (curMap[k] !== nextMap[k]) changed = true; });
        if (!curAccounts[acct] && Object.keys(nextMap).length > 0) changed = true;
      });
      // Portfolios removed from the native wallet must disappear from the
      // published identity too.
      Object.keys(curAccounts).forEach(function (acct) {
        if (nativeIds.indexOf(acct) === -1) changed = true;
      });
      var emptyAccounts = nativeIds.filter(function (id) {
        return Object.keys(resultsByAcct[id] || {}).length === 0;
      });
      // Bounded diagnostics only: never any raw addresses.
      var errorList = Object.keys(errorCounts).slice(0, 6).map(function (k) { return k + ' x' + errorCounts[k]; });
      window.__xtExtractDiag = {
        attempts: ex.attempts,
        at: now,
        accountsCount: nativeIds.length,
        names: names.length,
        accounts: accountDiag,
        emptyAccounts: emptyAccounts.length,
        found: found,
        failed: failed,
        changed: changed,
        firstError: firstError || '',
        errors: errorList
      };
      if (found === 0) {
        console.warn('[Exodus Test] receive address extraction found none (' + nativeIds.length + ' portfolio(s), ' + names.length + ' assets): ' + (firstError || 'no detail'));
      } else if ((ex.best || 0) === 0 || found > ex.best) {
        console.log('[Exodus Test] receive address extraction: ' + found + ' addresses across ' + nativeIds.length + ' portfolio(s) available.');
      }
      if (found > 0 && changed) {
        var accountsPayload = {};
        nativeIds.forEach(function (acct) {
          var meta = peerAccountMeta(acct);
          accountsPayload[acct] = {
            id: meta.id,
            label: meta.label,
            index: meta.index,
            addresses: resultsByAcct[acct] || {}
          };
        });
        var payload = { accounts: accountsPayload };
        if (accountsPayload.exodus_0) payload.addresses = accountsPayload.exodus_0.addresses;
        var res = await simAction('updateIdentity', payload);
        if (res && res.network) applyNetwork(res.network);
      }
      var prevBest = ex.best || 0;
      ex.best = Math.max(prevBest, found);
      var improved = found > prevBest;
      var schedule = function (delayMs) {
        if (ex.timer) clearTimeout(ex.timer);
        ex.timer = setTimeout(function () { ex.timer = null; try { extractIdentityAddresses(); } catch (e) {} }, delayMs || 3000);
      };
      if (found === 0 || emptyAccounts.length > 0) {
        // Native chain providers and address caches can take well over a minute
        // to warm up after launch (or after a new portfolio is created), so keep
        // retrying cheaply for ~5 minutes until every portfolio has addresses.
        if (ex.attempts < 100) schedule();
        else ex.done = true;
      } else if (failed > 0) {
        // Follow up a few times while providers are still warming up, then stop.
        // Unsupported asset sources fail instantly on every pass and are skipped.
        if (improved) ex.stablePasses = 0;
        else ex.stablePasses = (ex.stablePasses || 0) + 1;
        if ((improved || ex.stablePasses < 3) && ex.attempts < 140) schedule();
        else ex.done = true;
      } else {
        ex.done = true;
      }
      var endSig = peerNativeAccountSig();
      if (endSig !== ex.nativeSig) {
        ex.nativeSig = endSig;
        ex.done = false;
        schedule(1500);
      }
    } catch (e) {
      ex.lastAt = Date.now();
      var msg = String(e && e.message || e).slice(0, 160);
      window.__xtExtractDiag = { attempts: ex.attempts, at: ex.lastAt, error: msg, found: 0 };
      if (ex.attempts < 100) {
        ex.timer = setTimeout(function () { ex.timer = null; try { extractIdentityAddresses(); } catch (e2) {} }, 3000);
      } else {
        ex.done = true;
      }
    } finally {
      ex.running = false;
    }
  }

  function ensureIdentityExtraction() {
    if (!SIM.ready) return;
    var ex = SIM.identityExtract;
    if (ex.running) return;
    var nativeSig = peerNativeAccountSig();
    if (ex.nativeSig !== nativeSig) {
      ex.nativeSig = nativeSig;
      ex.done = false;
      if (ex.attempts >= 100) ex.attempts = 0;
      ex.stablePasses = 0;
    }
    var diag = window.__xtExtractDiag || {};
    var found = num(diag.found, 0);
    if (ex.done && found > 0) return;
    var now = Date.now();
    if (ex.lastAt && now - ex.lastAt < 4000) {
      if (!ex.timer && !ex.done) {
        var wait = 4000 - (now - ex.lastAt) + 50;
        ex.timer = setTimeout(function () {
          ex.timer = null;
          try { ensureIdentityExtraction(); } catch (e) { /* ignore */ }
        }, wait);
      }
      return;
    }
    if (ex.attempts >= 100) ex.attempts = 80; // allow a fresh burst on explicit refresh
    if (ex.timer) { clearTimeout(ex.timer); ex.timer = null; }
    ex.stablePasses = 0;
    try { extractIdentityAddresses(); } catch (e) { /* ignore */ }
  }

  /* ----------------------------------------------------------------------- */
  /* Top-bar Receiving pill (removed)                                        */
  /* ----------------------------------------------------------------------- */

  // The persistent top-bar "Receiving..." pill was removed by request: pending
  // incoming transfers are surfaced through the 4s native toast, the Pending
  // queue, and the Transactions list only. This stub just cleans up any pill
  // left behind by an older frame so it can never linger in the top bar.
  function updateReceivingPill() {
    if (typeof document === 'undefined' || !document.body) return;
    var stale = document.getElementById('xt-receive-pill');
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
    if (SIM.pill) {
      SIM.pill.el = null;
      SIM.pill.refs = null;
      SIM.pill.sig = '';
    }
  }

  function processIncomingNotifications() {
    if (!SIM.ready || !SIM.state || !Array.isArray(SIM.state.transactions)) return;
    var tn = SIM.txNotify;
    var now = Date.now();
    if (!tn.bootedAt) tn.bootedAt = now;
    if (!tn.initialized) {
      // Wait for the first native render, then mark existing confirmed
      // transactions as already notified so only new activity toasts.
      if (now - tn.bootedAt < 800) return;
      tn.initialized = true;
      var baseline = {};
      SIM.state.transactions.forEach(function (tx) {
        if (!tx || !tx.id || tx.kind === 'buy' || tx.kind === 'swap' || tx.kind === 'reward' || tx.kind === 'sell') return;
        if (tx.direction !== 'in') return;
        if (tx.status === 'pending' || tx.status === 'failed') return;
        baseline[String(tx.id)] = true;
      });
      tn.confirmed = baseline;
    }

    var present = {};
    SIM.state.transactions.forEach(function (tx) {
      if (!tx || !tx.id) return;
      var key = String(tx.id);
      present[key] = true;
      // Bought, swap and staking-reward transactions never toast: only plain
      // incoming transfers start "Receiving..." / confirm.
      if (tx.kind === 'buy' || tx.kind === 'swap' || tx.kind === 'reward' || tx.kind === 'sell') return;
      if (tx.direction !== 'in') return;
      if (tx.status === 'pending') {
        if (!tn.pending[key]) {
          tn.pending[key] = true;
          if (SIM.notify.sound !== false) playSimSound('receive');
          if (SIM.notify.toast !== false) notifyIncoming('Receiving...', tx);
        }
        return;
      }
      if (tx.status === 'failed') return;
      if (tx.kind === 'peer' || tx.kind === 'own') {
        // Peer transfers (and sends to another portfolio of this wallet) wait
        // the standard Receiving... time, then confirm with the same generic
        // "Confirmed" toast as any other incoming transfer. The sender's raw
        // address stays in history and transaction details, never in the
        // top toast; existing ones are baselined above so reopening stays silent.
        if (tn.confirmed[key]) return;
        tn.confirmed[key] = true;
        if (SIM.notify.toast !== false) notifyIncoming('Confirmed', tx);
        return;
      }
      if (tn.pending[key]) {
        if (!tn.confirmed[key]) {
          tn.confirmed[key] = true;
          if (SIM.notify.toast !== false) notifyIncoming('Confirmed', tx);
        }
      } else if (!tn.confirmed[key]) {
        // A confirmed incoming that appeared without us seeing it pending.
        // Backdated/bulk history (fake-history generator, imports) should
        // never fire a toast per transaction, so skip anything that is not
        // recent activity.
        tn.confirmed[key] = true;
        var txTime = new Date(tx.date).getTime();
        if (Number.isFinite(txTime) && now - txTime > 10 * 60 * 1000) return;
        if (SIM.notify.toast !== false) notifyIncoming('Confirmed', tx);
      }
    });

    Object.keys(tn.pending).forEach(function (key) {
      if (!present[key] && !tn.confirmed[key]) delete tn.pending[key];
    });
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
      if (res && res.network) applyNetwork(res.network);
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
  /* Simulation Studio panel (Insert key)                                    */
  /* ----------------------------------------------------------------------- */

  // Native Exodus brand mark, referenced straight from the app's static assets
  // (never copied into the simulation source tree).
  function makeBrandMark() {
    var img = document.createElement('img');
    img.className = 'xt-mark-img';
    img.src = 'svg/brand/exodus-logomark.svg';
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.draggable = false;
    return img;
  }

  var XT_ICONS = {
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    cash: '<circle cx="12" cy="12" r="8.5"/><path d="M14.6 9.2c-.5-.9-1.5-1.4-2.6-1.4-1.7 0-2.9.9-2.9 2.2 0 1.2.9 1.8 2.7 2.2 2 .4 3 1 3 2.3 0 1.4-1.3 2.4-3.1 2.4-1.4 0-2.5-.5-3.1-1.6"/><path d="M12 6v12"/>',
    transactions: '<path d="M4 8h14l-3.5-3.5"/><path d="M20 16H6l3.5 3.5"/>',
    swap: '<path d="M4 8h15"/><path d="m15 4 4 4-4 4"/><path d="M20 16H5"/><path d="m9 12-4 4 4 4"/>',
    staking: '<path d="M12 21V9"/><path d="M12 9c0-3.3 2.2-5.5 5.5-5.5 0 3.3-2.2 5.5-5.5 5.5z"/><path d="M12 14.5c0-2.8-2-4.7-4.8-4.7 0 2.8 2 4.7 4.8 4.7z"/><path d="M7 21h10"/>',
    balances: '<rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10.5h18"/><circle cx="16.5" cy="14.2" r="1.2" fill="currentColor" stroke="none"/>',
    overview: '<rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/>',
    tools: '<path d="M4 6h9"/><path d="M17 6h3"/><circle cx="15" cy="6" r="2"/><path d="M4 12h3"/><path d="M11 12h9"/><circle cx="9" cy="12" r="2"/><path d="M4 18h9"/><path d="M17 18h3"/><circle cx="15" cy="18" r="2"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    down: '<path d="M12 5v14"/><path d="m6 13 6 6 6-6"/>',
    up: '<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    bolt: '<path d="M13 2.5 5 13h5.5L10.5 21.5 19 10.5h-5.5z"/>',
    edit: '<path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17z"/><path d="m13.5 6.5 3 3"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/>',
    trash: '<path d="M4 7h16"/><path d="M9 7V4.5h6V7"/><path d="M6.5 7l.8 12a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8l.8-12"/><path d="M10 11v6M14 11v6"/>',
    download: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M4.5 19.5h15"/>',
    upload: '<path d="M12 20V9"/><path d="m7 14 5-5 5 5"/><path d="M4.5 4.5h15"/>',
    folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
    shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3 8 7.5 9.5 4.5-1.5 7.5-5 7.5-9.5V6z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.5-4L4 9"/><path d="M4 4v5h5"/><path d="M4 13a8 8 0 0 0 14.5 4L20 15"/><path d="M20 20v-5h-5"/>',
    spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><circle cx="12" cy="7.8" r=".9" fill="currentColor" stroke="none"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    dice: '<rect x="4" y="4" width="16" height="16" rx="3.5"/><circle cx="9" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="15" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="9" cy="15" r="1.1" fill="currentColor" stroke="none"/>'
  };

  function makeIcon(name, cls) {
    var span = document.createElement('span');
    span.className = 'xt-ico' + (cls ? ' ' + cls : '');
    span.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (XT_ICONS[name] || '') + '</svg>';
    return span;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function iconButton(iconName, title, cls, handler, text) {
    return h('button', {
      type: 'button', class: cls, title: title, 'aria-label': title,
      onclick: function (e) { e.preventDefault(); e.stopPropagation(); handler(e); }
    }, makeIcon(iconName), text ? h('span', null, text) : null);
  }

  function assetOptionLabel(a) {
    return a.label + ' (' + a.ticker + ')';
  }

  function buildAssetSelect(selectEl) {
    RAW_ASSETS.forEach(function (a) {
      selectEl.appendChild(h('option', { value: a.name }, assetOptionLabel(a)));
    });
  }

  function assetDisplayName(name) {
    if (name === CASH_NAME) return CASH_ASSET.label;
    var meta = RAW_BY_NAME[name];
    if (meta) return meta.label;
    var a = getAssets()[name];
    if (a) return String(a.displayName || a.name);
    return String(name || '');
  }

  function assetTicker(name) {
    if (name === CASH_NAME) return 'USD';
    var meta = RAW_BY_NAME[name];
    if (meta && meta.ticker) return meta.ticker;
    var a = getAssets()[name];
    return a ? String(a.displayTicker || a.ticker || '') : '';
  }

  function assetPriceMeta(name) {
    if (name === CASH_NAME) return { price: 1, change24: 0, ticker: 'USD', custom: false };
    var ticker = tickerForRawAsset(name) || assetTicker(name);
    var entry = ticker ? marketEntryForTicker(ticker) : null;
    if (!entry) return { price: null, change24: 0, ticker: ticker, custom: false };
    return { price: num(entry.price, 0), change24: num(entry.change24, 0), ticker: ticker, custom: !!entry.custom };
  }

  function formatCountdown(ms) {
    var s = Math.max(0, Math.ceil(ms / 1000));
    if (s >= 60) return Math.floor(s / 60) + 'm ' + pad2(s % 60) + 's';
    return s + 's';
  }

  function pendingTxState(tx) {
    if (!tx || tx.direction === 'out' || tx.status !== 'pending') return { isPending: false };
    var confirmMs = new Date(tx.confirmAt).getTime();
    if (!Number.isFinite(confirmMs)) {
      var baseMs = new Date(tx.date).getTime();
      confirmMs = (Number.isFinite(baseMs) ? baseMs : Date.now()) + 60000;
    }
    var remaining = Math.max(0, confirmMs - Date.now());
    return {
      isPending: true,
      confirmMs: confirmMs,
      remainingMs: remaining,
      pct: Math.max(0, Math.min(100, (remaining / 60000) * 100))
    };
  }

  function countHeldAll(acct) {
    return portfolioAssetNames(acct).length;
  }

  function allTransactions(acct) {
    var list = SIM.state && Array.isArray(SIM.state.transactions) ? SIM.state.transactions.slice() : [];
    if (acct === '*') return list;
    var id = resolveAccountArg(acct);
    return list.filter(function (t) { return t && normalizeWalletAccountName(t.walletAccount) === id; });
  }

  function pendingTransactions(acct) {
    return allTransactions(acct).filter(function (t) { return pendingTxState(t).isPending; });
  }

  function sortedTransactions(acct) {
    var txs = allTransactions(acct);
    txs.sort(function (a, b) {
      var ta = new Date(a.date).getTime();
      var tb = new Date(b.date).getTime();
      if (!Number.isFinite(ta)) ta = 0;
      if (!Number.isFinite(tb)) tb = 0;
      if (tb !== ta) return tb - ta;
      return String(b.id).localeCompare(String(a.id));
    });
    return txs;
  }

  function computePortfolio(acct) {
    var id = resolveAccountArg(acct);
    var list = [];
    portfolioAssetNames(id).forEach(function (name) {
      var qty = totalUnitsOf(name, id);
      if (!(qty > 0)) return;
      var pm = assetPriceMeta(name);
      var value = pm.price !== null ? qty * pm.price : 0;
      var acc = assetAccent(name);
      list.push({
        name: name,
        label: assetDisplayName(name),
        ticker: assetTicker(name) || pm.ticker,
        qty: qty,
        available: holdingOf(name, id),
        staked: stakedUnitsOf(name, id),
        rewards: accruedRewardsOf(name, id),
        price: pm.price,
        change24: pm.change24,
        value: value,
        accent: acc
      });
    });
    list.sort(function (a, b) {
      if (Math.abs(b.value - a.value) > 1e-12) return b.value - a.value;
      return a.label.localeCompare(b.label, 'en', { sensitivity: 'base' });
    });
    var total = 0, chgUsd = 0, pricedValue = 0;
    list.forEach(function (h) {
      total += h.value;
      if (h.price !== null) {
        chgUsd += h.value * (h.change24 / 100);
        pricedValue += h.value;
      }
    });
    return {
      total: total,
      change24Usd: chgUsd,
      change24Pct: pricedValue > 0 ? (chgUsd / pricedValue) * 100 : 0,
      holdings: list
    };
  }

  function formatChangePct(pct) {
    var n = Number(pct);
    if (!Number.isFinite(n)) n = 0;
    return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
  }

  function formatChangeUsd(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) n = 0;
    return (n >= 0 ? '+' : '\u2212') + fmtUsd(Math.abs(n));
  }

  function changeClass(pct) {
    return pct > 0.0001 ? 'is-up' : (pct < -0.0001 ? 'is-down' : 'is-flat');
  }

  function timestampForFile() {
    return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  }

  /* ----------------------------------------------------------------------- */
  /* Panel construction                                                      */
  /* ----------------------------------------------------------------------- */

  var confirmArm = {
    reset: { until: 0, timer: null },
    zero: { until: 0, timer: null }
  };

  function ensureAddModal() {
    if (SIM.addEls) return SIM.addEls;
    if (!document.body) return null;

    /* ---------- Header ---------- */
    var closeBtn = h('button', { type: 'button', class: 'xt-close', id: 'xt-close', 'aria-label': 'Close', title: 'Close (Esc)' }, '\u00d7');
    var statTotal = h('span', { class: 'xt-stat-value', id: 'xt-stat-total' }, '$0.00');
    var statChange = h('span', { class: 'xt-stat-change is-flat', id: 'xt-stat-change' }, '0.00%');
    var statPendingText = h('span', { class: 'xt-stat-pending-text', id: 'xt-stat-pending-text' }, '0 pending');
    var statPending = h('div', { class: 'xt-stat xt-stat--pending', id: 'xt-stat-pending', hidden: true },
      h('span', { class: 'xt-stat-dot' }), statPendingText);
    var header = h('div', { class: 'xt-header' },
      h('div', { class: 'xt-brand' },
        h('div', { class: 'xt-mark' }, makeBrandMark()),
        h('div', { class: 'xt-brand-text' },
          h('div', { class: 'xt-title-row' },
            h('h2', { class: 'xt-title', id: 'xt-title' }, 'Exodus Test'),
            h('span', { class: 'xt-larp-chip', title: 'LARP build: simulation only' }, 'LARP')
          ),
          h('p', { class: 'xt-subtitle' }, 'Simulation Studio \u2022 local-only balances, no keys, no broadcast')
        )
      ),
      h('div', { class: 'xt-hero-stats' },
        h('div', { class: 'xt-stat xt-stat--total' },
          h('span', { class: 'xt-stat-label' }, 'Portfolio'), statTotal),
        h('div', { class: 'xt-stat xt-stat--change' },
          h('span', { class: 'xt-stat-label' }, '24h'), statChange),
        statPending
      ),
      closeBtn
    );

    /* ---------- Tab bar ---------- */
    var tabDefs = [
      { id: 'transactions', label: 'Transactions', icon: 'transactions', count: true },
      { id: 'balances', label: 'Balances', icon: 'balances', count: true },
      { id: 'overview', label: 'Overview', icon: 'overview' },
      { id: 'swap', label: 'Swap', icon: 'swap' },
      { id: 'staking', label: 'Staking', icon: 'staking', count: true },
      { id: 'tools', label: 'Tools & Backup', icon: 'tools' }
    ];
    var tabBtns = {};
    var tabCounts = {};
    var tabbar = h('div', { class: 'xt-tabbar', role: 'tablist', 'aria-label': 'Simulation Studio sections' });
    tabDefs.forEach(function (def) {
      var countEl = def.count ? h('span', { class: 'xt-tab-count' }, '0') : null;
      var btn = h('button', {
        type: 'button', class: 'xt-tab', id: 'xt-tab-' + def.id, role: 'tab', 'aria-selected': 'false', tabIndex: -1,
        onclick: function () { switchTab(def.id); }
      }, makeIcon(def.icon), h('span', { class: 'xt-tab-label' }, def.label), countEl);
      tabBtns[def.id] = btn;
      if (countEl) tabCounts[def.id] = countEl;
      tabbar.appendChild(btn);
    });
    tabbar.appendChild(h('span', { class: 'xt-tabbar-spacer' }));
    var keysHint = h('span', { class: 'xt-keys', id: 'xt-keys' });
    tabbar.appendChild(keysHint);

    /* ---------- Transactions: form ---------- */
    var assetSel = h('select', { class: 'xt-native-hidden', id: 'xt-asset', tabIndex: -1, 'aria-hidden': 'true' });
    buildAssetSelect(assetSel);
    var assetBtnLabel = h('span', { class: 'xt-asset-btn-label', id: 'xt-asset-label' }, assetDisplayName(assetSel.value || 'bitcoin'));
    var assetBtnTicker = h('span', { class: 'xt-asset-btn-ticker', id: 'xt-asset-ticker' }, '');
    var assetBtnDot = h('span', { class: 'xt-coin-badge xt-coin-badge--btn', id: 'xt-asset-dot', 'aria-hidden': 'true' }, '');
    var assetBtnHeld = h('span', { class: 'xt-asset-btn-held', id: 'xt-asset-held', hidden: true }, '');
    var assetBtn = h('button', {
      type: 'button', class: 'xt-asset-btn', id: 'xt-asset-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
      onclick: function (e) {
        e.preventDefault();
        if (SIM.add.assetMenuOpen) closeAssetMenu(); else openAssetMenu();
      }
    },
      h('span', { class: 'xt-asset-btn-main' }, assetBtnDot, assetBtnLabel, assetBtnTicker),
      h('span', { class: 'xt-asset-btn-right' }, assetBtnHeld, makeIcon('chevron', 'xt-chevron'))
    );
    var assetSearch = h('input', {
      class: 'xt-input xt-asset-search', id: 'xt-asset-search', type: 'text',
      placeholder: 'Search assets by name or ticker\u2026', autocomplete: 'off', spellcheck: false
    });
    var assetCount = h('span', { class: 'xt-asset-count' }, '');
    var assetList = h('div', { class: 'xt-asset-list', id: 'xt-asset-list', role: 'listbox' });
    var assetMenu = h('div', { class: 'xt-asset-menu', id: 'xt-asset-menu', hidden: true },
      h('div', { class: 'xt-asset-menu-head' }, assetSearch, assetCount),
      assetList
    );
    var assetPicker = h('div', { class: 'xt-asset-picker', id: 'xt-asset-picker' }, assetBtn, assetMenu, assetSel);

    var dirSel = h('select', { class: 'xt-native-hidden', id: 'xt-direction', tabIndex: -1, 'aria-hidden': 'true' },
      h('option', { value: 'in' }, 'Incoming (Received)'),
      h('option', { value: 'out' }, 'Outgoing (Sent)')
    );
    var dirBtns = {};
    var dirSeg = h('div', { class: 'xt-seg', id: 'xt-dir-seg', role: 'group', 'aria-label': 'Transaction type' });
    [['in', 'down', 'Received'], ['out', 'up', 'Sent']].forEach(function (d) {
      var btn = h('button', {
        type: 'button', class: 'xt-seg-btn xt-seg-btn--' + d[0], 'data-dir': d[0], 'aria-pressed': 'false',
        onclick: function () {
          if (dirSel.value === d[0]) return;
          dirSel.value = d[0];
          try { dirSel.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { dirSel.dispatchEvent(new Event('change')); }
        }
      }, makeIcon(d[1]), h('span', null, d[2]));
      dirBtns[d[0]] = btn;
      dirSeg.appendChild(btn);
    });
    var dirHint = h('p', { class: 'xt-dir-hint is-in', id: 'xt-dir-hint' }, '');

    var amountInput = h('input', { class: 'xt-input xt-amount-input', id: 'xt-amount', type: 'number', min: '0', step: 'any', placeholder: '0.00', autocomplete: 'off' });
    var maxBtn = h('button', { type: 'button', class: 'xt-inline-btn', id: 'xt-max', title: 'Use full balance' }, 'MAX');
    var usdInput = h('input', {
      class: 'xt-input xt-usd-input', id: 'xt-usd', type: 'text', inputmode: 'decimal',
      autocomplete: 'off', spellcheck: false, placeholder: '0.00',
      title: 'Type a USD amount to convert it into crypto automatically',
      'aria-label': 'USD Value (editable)'
    });
    var usdAuto = h('span', { class: 'xt-usd-auto', id: 'xt-usd-auto', title: 'Type USD or crypto \u2014 both stay in sync' }, 'AUTO');
    var availEl = h('span', { class: 'xt-avail', id: 'xt-avail' }, '');
    var pctBtns = [];
    var pctRow = h('div', { class: 'xt-pct-row', id: 'xt-pct-row' });
    [25, 50, 75, 100].forEach(function (pct) {
      var btn = h('button', {
        type: 'button', class: 'xt-pct-chip', 'data-pct': String(pct), title: 'Use ' + (pct === 100 ? 'full' : pct + '% of') + ' balance'
      }, pct === 100 ? 'Max' : (pct + '%'));
      btn.addEventListener('click', function () {
        var held = holdingOf(els.assetSel.value);
        if (!(held > 0)) return;
        SIM.add.usdMode = false;
        var value = pct === 100 ? held : held * (pct / 100);
        els.amountInput.value = amountToString(value);
        updateAddUsd();
        try { els.amountInput.focus(); } catch (e) { /* ignore */ }
      });
      pctBtns.push(btn);
      pctRow.appendChild(btn);
    });

    var dateInput = h('input', { class: 'xt-input', id: 'xt-date', type: 'datetime-local' });
    var dateNowBtn = h('button', { type: 'button', class: 'xt-link-btn', id: 'xt-date-now', title: 'Set to now' }, 'Now');
    var noteInput = h('input', { class: 'xt-input', id: 'xt-note', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Optional personal note (shown in the list)', maxlength: '200' });

    var txidInput = h('input', { class: 'xt-input xt-mono', id: 'xt-txid', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Auto-generated random transaction ID' });
    var regenBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--regen', id: 'xt-regen', title: 'Generate a new random transaction ID' }, 'Regenerate');
    var fromInput = h('input', { class: 'xt-input xt-mono', id: 'xt-from', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Auto-generated if empty' });
    var toInput = h('input', { class: 'xt-input xt-mono', id: 'xt-to', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'Auto-generated if empty' });
    var fromRandBtn = iconButton('dice', 'Generate random from address', 'xt-btn xt-btn--icon xt-btn--field', function () {
      els.fromInput.value = randomAddress(els.assetSel.value);
      SIM.add.dirty.from = true;
    });
    var toRandBtn = iconButton('dice', 'Generate random to address', 'xt-btn xt-btn--icon xt-btn--field', function () {
      els.toInput.value = randomAddress(els.assetSel.value);
      SIM.add.dirty.to = true;
    });

    var advanced = h('details', { class: 'xt-advanced', id: 'xt-advanced' },
      h('summary', null,
        makeIcon('info'),
        h('span', null, 'Advanced details'),
        h('span', { class: 'xt-advanced-hint' }, 'Tx ID, addresses, note')
      ),
      h('div', { class: 'xt-advanced-body' },
        h('div', { class: 'xt-field' },
          h('div', { class: 'xt-field-label-row' },
            h('span', { class: 'xt-field-label' }, 'Transaction ID'),
            h('span', { class: 'xt-soft-note' }, 'random')
          ),
          h('div', { class: 'xt-txid-row' }, txidInput, regenBtn)
        ),
        h('div', { class: 'xt-field' },
          h('span', { class: 'xt-field-label' }, 'From address'),
          h('div', { class: 'xt-txid-row' }, fromInput, fromRandBtn)
        ),
        h('div', { class: 'xt-field' },
          h('span', { class: 'xt-field-label' }, 'To address'),
          h('div', { class: 'xt-txid-row' }, toInput, toRandBtn)
        ),
        h('label', { class: 'xt-field' }, h('span', { class: 'xt-field-label' }, 'Note'), noteInput)
      )
    );

    var priceHint = h('div', { class: 'xt-price-strip', id: 'xt-price-hint' });
    var errorBox = h('p', { class: 'xt-error', id: 'xt-error', hidden: true });
    var formHeading = h('h3', { class: 'xt-section-title', id: 'xt-form-heading' }, 'New Transaction');
    var formMode = h('span', { class: 'xt-mode-chip', id: 'xt-form-mode' }, 'NEW');
    var saveBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--primary xt-btn--save', id: 'xt-save' }, 'Save Transaction');
    var cancelBtn = h('button', { type: 'button', class: 'xt-btn', id: 'xt-cancel' }, 'Cancel');
    var formHotkey = h('span', { class: 'xt-soft-note xt-form-hotkey' }, h('kbd', null, 'Ctrl'), ' + ', h('kbd', null, 'Enter'));

    var formBody = h('div', { class: 'xt-form-body' },
        h('div', { class: 'xt-field xt-field--wide' },
          h('span', { class: 'xt-field-label' }, 'Asset'),
          assetPicker
        ),
        h('div', { class: 'xt-field xt-field--wide' },
          h('span', { class: 'xt-field-label' }, 'Type'),
          dirSeg,
          dirSel,
          dirHint
        ),
        h('div', { class: 'xt-grid xt-grid--amount' },
          h('div', { class: 'xt-field' },
            h('div', { class: 'xt-field-label-row' },
              h('span', { class: 'xt-field-label' }, 'Amount'), availEl
            ),
            h('div', { class: 'xt-amount-wrap' }, amountInput, maxBtn)
          ),
          h('label', { class: 'xt-field' },
            h('div', { class: 'xt-field-label-row' },
              h('span', { class: 'xt-field-label' }, 'USD Value'),
              usdAuto
            ),
            h('div', { class: 'xt-usd-wrap' }, h('span', { class: 'xt-usd-prefix' }, '$'), usdInput)
          )
        ),
        pctRow,
        h('div', { class: 'xt-field xt-field--wide' },
          h('div', { class: 'xt-field-label-row' },
            h('span', { class: 'xt-field-label' }, 'Date'), dateNowBtn
          ),
          dateInput
        ),
        advanced,
        priceHint,
        errorBox
      );
    var quickStatus = h('span', { class: 'xt-quick-tx-status', id: 'xt-quick-tx-status', role: 'status', hidden: true });
    var quickReceiveSub = h('span', { class: 'xt-quick-tx-sub' }, 'Enter an amount');
    var quickSendSub = h('span', { class: 'xt-quick-tx-sub' }, 'Enter an amount');
    var quickReceiveBtn = h('button', {
      type: 'button', class: 'xt-btn xt-quick-tx-btn xt-quick-tx-btn--receive', id: 'xt-quick-receive',
      title: 'Receive an amount in the form (or the last transaction) as a new pending transfer'
    },
      makeIcon('down'),
      h('span', { class: 'xt-quick-tx-text' },
        h('span', { class: 'xt-quick-tx-title' }, 'Quick Receive'),
        quickReceiveSub
      )
    );
    var quickSendBtn = h('button', {
      type: 'button', class: 'xt-btn xt-quick-tx-btn xt-quick-tx-btn--send', id: 'xt-quick-send',
      title: 'Send an amount from the form (or the last transaction) out of the simulated balance'
    },
      makeIcon('up'),
      h('span', { class: 'xt-quick-tx-text' },
        h('span', { class: 'xt-quick-tx-title' }, 'Quick Send'),
        quickSendSub
      )
    );
    var quickRow = h('div', { class: 'xt-quick-tx-row', id: 'xt-quick-tx-row' }, quickReceiveBtn, quickSendBtn, quickStatus);
    var formSection = h('section', { class: 'xt-card xt-form-card', id: 'xt-form-card' },
      h('div', { class: 'xt-card-head' },
        h('div', { class: 'xt-card-head-main' }, formHeading, formMode)
      ),
      formBody,
      quickRow,
      h('div', { class: 'xt-actions' }, saveBtn, cancelBtn, h('span', { class: 'xt-spacer' }), formHotkey)
    );

    /* ---------- Transactions: list ---------- */
    var txCount = h('span', { class: 'xt-count', id: 'xt-txcount' }, '0');
    var txSearchInput = h('input', { class: 'xt-input xt-tx-search', id: 'xt-tx-search', type: 'search', placeholder: 'Search by asset, ticker, note, address or tx ID\u2026', autocomplete: 'off' });
    var txFilterBtns = {};
    var txFilterCounts = {};
    var txFiltersEl = h('div', { class: 'xt-tx-filters', id: 'xt-tx-filters' });
    [['all', 'All'], ['in', 'Received'], ['out', 'Sent'], ['pending', 'Pending']].forEach(function (f) {
      var countSpan = h('span', { class: 'xt-pill-count' }, '0');
      var btn = h('button', {
        type: 'button', class: 'xt-filter-pill', 'data-filter': f[0],
        onclick: function () {
          SIM.add.txFilter = f[0];
          SIM.add.txLimit = 200;
          renderTxList();
        }
      }, h('span', null, f[1]), countSpan);
      txFilterBtns[f[0]] = btn;
      txFilterCounts[f[0]] = countSpan;
      txFiltersEl.appendChild(btn);
    });
    var txList = h('div', { class: 'xt-txlist', id: 'xt-txlist' });
    var txSection = h('section', { class: 'xt-card xt-tx-list-card' },
      h('div', { class: 'xt-card-head' },
        h('h3', { class: 'xt-section-title' }, h('span', null, 'Simulated Transactions'), txCount)
      ),
      h('div', { class: 'xt-tx-toolbar' },
        h('div', { class: 'xt-search-wrap' }, makeIcon('search'), txSearchInput),
        txFiltersEl
      ),
      txList
    );
    var pendingCount = h('span', { class: 'xt-count xt-pending-card-count', id: 'xt-pending-count' }, '0');
    var pendingQueue = h('div', { class: 'xt-pqueue-list', id: 'xt-pending-queue' });
    var pendingCard = h('section', { class: 'xt-card xt-pending-card', id: 'xt-pending-card', hidden: true },
      h('div', { class: 'xt-card-head' },
        h('h3', { class: 'xt-section-title' }, h('span', null, 'Pending Queue'), pendingCount)
      ),
      pendingQueue
    );
    var txSide = h('div', { class: 'xt-tx-side' }, pendingCard, txSection);
    var txPane = h('div', { class: 'xt-pane xt-tx-pane', id: 'xt-pane-transactions' }, formSection, txSide);

    /* ---------- Balances ---------- */
    var balancesGrid = h('div', { class: 'xt-balances', id: 'xt-balances' });
    var balSearch = h('input', { class: 'xt-input xt-bal-search', id: 'xt-bal-search', type: 'search', placeholder: 'Search assets by name or ticker\u2026', autocomplete: 'off' });
    var balOnlyHeld = h('button', { type: 'button', class: 'xt-chip-toggle', id: 'xt-bal-only-held', 'aria-pressed': 'false' },
      makeIcon('balances'), h('span', null, 'Held only'));
    var balSortSel = h('select', { class: 'xt-select xt-select--compact', id: 'xt-bal-sort', 'aria-label': 'Sort balances' },
      h('option', { value: 'held' }, 'Held first'),
      h('option', { value: 'name' }, 'Name A\u2013Z'),
      h('option', { value: 'value' }, 'USD value'),
      h('option', { value: 'balance' }, 'Balance'),
      h('option', { value: 'price' }, 'Price')
    );
    var balStats = h('span', { class: 'xt-bal-stats', id: 'xt-bal-stats' }, '');
    var balKbHint = h('span', { class: 'xt-bal-kb-hint', id: 'xt-bal-kb-hint', hidden: true });
    var balDirty = h('span', { class: 'xt-bal-dirty', id: 'xt-bal-dirty' }, 'No unsaved changes');
    var balRevert = h('button', { type: 'button', class: 'xt-btn xt-btn--ghost xt-btn--sm2', id: 'xt-bal-revert', disabled: true }, 'Discard');
    var applyBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--primary', id: 'xt-apply-balances' }, 'Apply Balances');
    var balanceMsg = h('p', { class: 'xt-hint xt-balance-msg', id: 'xt-balance-msg' }, '');
    var cashInput = h('input', {
      class: 'xt-input xt-cash-input', id: 'xt-cash-input', type: 'number', min: '0', step: 'any', inputmode: 'decimal',
      autocomplete: 'off', placeholder: '0.00', 'aria-label': 'Cash (USD) value'
    });
    var cashTotal = h('span', { class: 'xt-cash-total-val', id: 'xt-cash-total' }, '$0.00');
    var cashSub = h('span', { class: 'xt-cash-sub', id: 'xt-cash-sub' }, 'Instant cash \u00b7 $1.00 / USD \u00b7 counts in totals');
    var cashQuick = h('div', { class: 'xt-cash-quick', id: 'xt-cash-quick' });
    [100, 500, 1000, 5000, 10000].forEach(function (amount) {
      cashQuick.appendChild(h('button', {
        type: 'button', class: 'xt-cash-chip', 'data-cash-add': String(amount),
        title: 'Add ' + fmtUsd(amount) + ' cash to your simulated balance'
      }, '+$' + amount.toLocaleString('en-US')));
    });
    var cashZeroBtn = h('button', { type: 'button', class: 'xt-cash-chip xt-cash-chip--ghost', id: 'xt-cash-zero', title: 'Set cash to $0.00' }, 'Set $0');
    cashQuick.appendChild(cashZeroBtn);
    var cashKbHint = h('span', { class: 'xt-cash-kb-hint', id: 'xt-cash-kb-hint', hidden: true });
    var cashPanel = h('section', { class: 'xt-cash-panel', id: 'xt-cash-panel', 'aria-label': 'Cash (USD)' },
      h('div', { class: 'xt-cash-id' },
        h('span', { class: 'xt-cash-badge', 'aria-hidden': 'true' }, '$'),
        h('div', { class: 'xt-cash-titles' },
          h('div', { class: 'xt-cash-title-row' },
            h('span', { class: 'xt-cash-title' }, 'Cash (USD)'),
            h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, 'USD')
          ),
          cashSub
        )
      ),
      h('div', { class: 'xt-cash-controls' },
        h('label', { class: 'xt-cash-field' },
          h('span', { class: 'xt-cash-prefix' }, '$'),
          cashInput,
          h('span', { class: 'xt-cash-unit' }, 'USD')
        ),
        cashQuick,
        cashKbHint
      ),
      h('div', { class: 'xt-cash-total' },
        h('span', { class: 'xt-cash-total-label' }, 'Cash value'),
        cashTotal
      )
    );

    var balancesPane = h('div', { class: 'xt-pane', id: 'xt-pane-balances', hidden: true },
      h('div', { class: 'xt-card xt-balances-card' },
        h('div', { class: 'xt-card-head xt-card-head--wrap' },
          h('div', null,
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Editable Balances'), h('span', { class: 'xt-count' }, 'instant')),
            h('p', { class: 'xt-card-desc' }, 'Set any simulated holding \u2014 or add cash \u2014 then apply. Totals, tabs, fiat values and charts update instantly.')
          )
        ),
        cashPanel,
        h('div', { class: 'xt-bal-toolbar' },
          h('div', { class: 'xt-search-wrap xt-bal-searchwrap' }, makeIcon('search'), balSearch),
          balOnlyHeld,
          h('div', { class: 'xt-bal-sortwrap' }, h('span', { class: 'xt-mini-label' }, 'Sort'), balSortSel),
          balStats,
          balKbHint
        ),
        balancesGrid,
        balanceMsg,
        h('div', { class: 'xt-balance-bar' },
          balDirty,
          h('span', { class: 'xt-spacer' }),
          balRevert,
          applyBtn
        )
      )
    );

    /* ---------- Overview ---------- */
    var ovTotal = h('div', { class: 'xt-ov-total', id: 'xt-ov-total' }, '$0.00');
    var ovChange = h('div', { class: 'xt-ov-change is-flat', id: 'xt-ov-change' }, '');
    var ovAssets = h('span', { class: 'xt-ov-stat-value', id: 'xt-ov-assets' }, '0');
    var ovTxs = h('span', { class: 'xt-ov-stat-value', id: 'xt-ov-txs' }, '0');
    var ovPending = h('span', { class: 'xt-ov-stat-value', id: 'xt-ov-pending' }, '0');
    var ovAlloc = h('div', { class: 'xt-alloc-bar', id: 'xt-ov-alloc' });
    var ovAllocLegend = h('div', { class: 'xt-alloc-legend', id: 'xt-ov-alloc-legend' });
    var ovHoldings = h('div', { class: 'xt-ov-list', id: 'xt-ov-holdings' });
    var ovActivity = h('div', { class: 'xt-ov-list', id: 'xt-ov-activity' });
    var ovViewAll = h('button', { type: 'button', class: 'xt-link-btn', id: 'xt-ov-view-all' }, 'View all');
    var ovQuickCash = h('button', { type: 'button', class: 'xt-quick-btn xt-quick-btn--cash', id: 'xt-ov-cash' },
      makeIcon('cash', 'xt-quick-ico'), h('span', { class: 'xt-quick-text' }, h('span', { class: 'xt-quick-title' }, 'Add cash'), h('span', { class: 'xt-quick-sub' }, 'Top up USD cash value')),
      undefined);
    var ovQuickAdd = h('button', { type: 'button', class: 'xt-quick-btn xt-quick-btn--accent', id: 'xt-ov-add' },
      makeIcon('plus', 'xt-quick-ico'), h('span', { class: 'xt-quick-text' }, h('span', { class: 'xt-quick-title' }, 'New transaction'), h('span', { class: 'xt-quick-sub' }, 'Simulate in or out')),
      undefined);
    var ovQuickBalances = h('button', { type: 'button', class: 'xt-quick-btn', id: 'xt-ov-balances' },
      makeIcon('balances', 'xt-quick-ico'), h('span', { class: 'xt-quick-text' }, h('span', { class: 'xt-quick-title' }, 'Edit balances'), h('span', { class: 'xt-quick-sub' }, 'Set any holding')),
      undefined);
    var ovQuickExport = h('button', { type: 'button', class: 'xt-quick-btn', id: 'xt-ov-export' },
      makeIcon('download', 'xt-quick-ico'), h('span', { class: 'xt-quick-text' }, h('span', { class: 'xt-quick-title' }, 'Export backup'), h('span', { class: 'xt-quick-sub' }, 'Download JSON')),
      undefined);
    var ovConfirmAll = h('button', { type: 'button', class: 'xt-quick-btn', id: 'xt-ov-confirm-all', hidden: true },
      makeIcon('bolt', 'xt-quick-ico'), h('span', { class: 'xt-quick-text' }, h('span', { class: 'xt-quick-title' }, 'Confirm pending'), h('span', { class: 'xt-quick-sub' }, 'Skip the 60s wait')),
      undefined);
    var ovQuickReset = h('button', { type: 'button', class: 'xt-quick-btn xt-quick-btn--danger', id: 'xt-ov-reset' },
      makeIcon('trash', 'xt-quick-ico'), h('span', { class: 'xt-quick-text' }, h('span', { class: 'xt-quick-title' }, 'Reset demo'), h('span', { class: 'xt-quick-sub' }, 'Wipe everything')),
      undefined);

    var overviewPane = h('div', { class: 'xt-pane', id: 'xt-pane-overview', hidden: true },
      h('div', { class: 'xt-hero' },
        h('div', { class: 'xt-hero-main' },
          h('div', { class: 'xt-hero-label' }, makeIcon('spark'), h('span', null, 'Simulated portfolio value')),
          ovTotal,
          ovChange,
          h('div', { class: 'xt-hero-alloc' }, ovAlloc, ovAllocLegend)
        ),
        h('div', { class: 'xt-hero-side' },
          h('div', { class: 'xt-ov-stat' }, h('span', { class: 'xt-ov-stat-label' }, 'Assets held'), ovAssets),
          h('div', { class: 'xt-ov-stat' }, h('span', { class: 'xt-ov-stat-label' }, 'Transactions'), ovTxs),
          h('div', { class: 'xt-ov-stat' }, h('span', { class: 'xt-ov-stat-label' }, 'Pending'), ovPending)
        )
      ),
      h('div', { class: 'xt-overview-grid' },
        h('div', { class: 'xt-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Holdings'), h('span', { class: 'xt-count' }, 'by value')),
          ),
          ovHoldings
        ),
        h('div', { class: 'xt-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Recent activity')),
            ovViewAll
          ),
          ovActivity
        )
      ),
      h('div', { class: 'xt-quick-grid' }, ovQuickCash, ovQuickAdd, ovQuickBalances, ovQuickExport, ovConfirmAll, ovQuickReset)
    );

    /* ---------- Swap (simulated) ---------- */
    var swapFromSel = h('select', {
      class: 'xt-select xt-select--compact xt-tool-select', id: 'xt-swap-from', 'aria-label': 'Asset to swap from'
    });
    buildAssetSelect(swapFromSel);
    if (RAW_BY_NAME.bitcoin) swapFromSel.value = 'bitcoin';
    var swapToSel = h('select', {
      class: 'xt-select xt-select--compact xt-tool-select', id: 'xt-swap-to', 'aria-label': 'Asset to swap to'
    });
    buildAssetSelect(swapToSel);
    if (RAW_BY_NAME.ethereum) swapToSel.value = 'ethereum';
    else if (RAW_BY_NAME.solana) swapToSel.value = 'solana';
    else if (RAW_ASSETS[1]) swapToSel.value = RAW_ASSETS[1].name;
    var swapFromDot = h('span', { class: 'xt-coin-badge xt-coin-badge--sm xt-swap-dot', id: 'xt-swap-from-dot', 'aria-hidden': 'true' });
    var swapToDot = h('span', { class: 'xt-coin-badge xt-coin-badge--sm xt-swap-dot', id: 'xt-swap-to-dot', 'aria-hidden': 'true' });
    var swapFromBal = h('span', { class: 'xt-swap-bal', id: 'xt-swap-from-bal' }, 'Balance: 0');
    var swapToBal = h('span', { class: 'xt-swap-bal', id: 'xt-swap-to-bal' }, 'Balance: 0');
    var swapFromInput = h('input', {
      class: 'xt-input xt-swap-input', id: 'xt-swap-amount', type: 'text', inputmode: 'decimal',
      autocomplete: 'off', spellcheck: false, placeholder: '0.00', 'aria-label': 'Amount to swap'
    });
    var swapFromUnit = h('span', { class: 'xt-swap-unit', id: 'xt-swap-from-unit' }, 'BTC');
    var swapToAmt = h('div', { class: 'xt-swap-out-amt', id: 'xt-swap-to-amount' }, '0');
    var swapToUnit = h('span', { class: 'xt-swap-unit xt-swap-unit--to', id: 'xt-swap-to-unit' }, 'ETH');
    var swapToUsd = h('div', { class: 'xt-swap-out-usd', id: 'xt-swap-to-usd' }, '');
    var swapRate = h('div', { class: 'xt-swap-rate', id: 'xt-swap-rate' }, 'Select an amount to see the live swap rate.');
    var swapPctBtns = [25, 50, 75, 100].map(function (pct) {
      return h('button', {
        type: 'button', class: 'xt-chip xt-swap-chip', 'data-pct': String(pct),
        title: pct === 100 ? 'Use the full balance' : 'Use ' + pct + '% of the balance'
      }, pct === 100 ? 'MAX' : (pct + '%'));
    });
    var swapFlipBtn = h('button', {
      type: 'button', class: 'xt-swap-flip', id: 'xt-swap-flip', title: 'Flip swap direction', 'aria-label': 'Flip swap direction'
    }, makeIcon('swap'));
    var swapBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--primary xt-swap-btn', id: 'xt-swap-btn', disabled: true
    }, makeIcon('swap'), h('span', { id: 'xt-swap-btn-label' }, 'Swap'));
    var swapMsg = h('p', { class: 'xt-hint xt-swap-msg', id: 'xt-swap-msg', hidden: true }, '');

    var swapSumPayDot = h('span', { class: 'xt-coin-badge xt-coin-badge--sm', id: 'xt-swap-sum-pay-dot', 'aria-hidden': 'true' });
    var swapSumPayAmt = h('div', { class: 'xt-swap-sum-amt', id: 'xt-swap-sum-pay-amt' }, '0 BTC');
    var swapSumPayUsd = h('div', { class: 'xt-swap-sum-usd', id: 'xt-swap-sum-pay-usd' }, '\u2014');
    var swapSumGetDot = h('span', { class: 'xt-coin-badge xt-coin-badge--sm', id: 'xt-swap-sum-get-dot', 'aria-hidden': 'true' });
    var swapSumGetAmt = h('div', { class: 'xt-swap-sum-amt is-get', id: 'xt-swap-sum-get-amt' }, '0 ETH');
    var swapSumGetUsd = h('div', { class: 'xt-swap-sum-usd', id: 'xt-swap-sum-get-usd' }, '\u2014');
    var swapSumRate = h('span', { class: 'xt-swap-sum-val', id: 'xt-swap-sum-rate' }, '\u2014');
    var swapSumAvail = h('span', { class: 'xt-swap-sum-val', id: 'xt-swap-sum-avail' }, '\u2014');
    var swapSumSource = h('span', { class: 'xt-swap-sum-val', id: 'xt-swap-sum-source' }, 'Live market');

    var swapPane = h('div', { class: 'xt-pane xt-swap-pane', id: 'xt-pane-swap', hidden: true },
      h('div', { class: 'xt-swap-grid' },
        h('section', { class: 'xt-card xt-swap-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, makeIcon('swap'), h('span', null, 'Swap'), h('span', { class: 'xt-badge-soft xt-swap-badge' }, 'simulated')),
            h('span', { class: 'xt-count' }, 'live prices')
          ),
          h('p', { class: 'xt-card-desc' }, 'Exchange one simulated coin for another at the live rate. Both holdings update instantly and one confirmed Swap transaction is logged.'),
          h('div', { class: 'xt-swap-field' },
            h('div', { class: 'xt-swap-field-head' }, h('span', { class: 'xt-mini-label' }, 'You pay'), swapFromBal),
            h('div', { class: 'xt-swap-assetrow' }, swapFromDot, swapFromSel),
            h('div', { class: 'xt-swap-amountrow' }, swapFromInput, swapFromUnit)
          ),
          h('div', { class: 'xt-swap-chips' }, swapPctBtns),
          h('div', { class: 'xt-swap-mid' }, h('span', { class: 'xt-swap-mid-line' }), swapFlipBtn, h('span', { class: 'xt-swap-mid-line' })),
          h('div', { class: 'xt-swap-field xt-swap-field--to' },
            h('div', { class: 'xt-swap-field-head' }, h('span', { class: 'xt-mini-label' }, 'You receive'), swapToBal),
            h('div', { class: 'xt-swap-assetrow' }, swapToDot, swapToSel),
            h('div', { class: 'xt-swap-out' },
              h('div', { class: 'xt-swap-out-main' }, swapToAmt, swapToUnit),
              swapToUsd
            )
          ),
          swapRate,
          h('div', { class: 'xt-swap-actions' }, swapBtn, swapMsg)
        ),
        h('section', { class: 'xt-card xt-swap-summary' },
          h('div', { class: 'xt-card-head' }, h('h3', { class: 'xt-section-title' }, h('span', null, 'Swap summary'))),
          h('div', { class: 'xt-swap-sum-block' },
            h('div', { class: 'xt-swap-sum-route' },
              swapSumPayDot,
              h('div', { class: 'xt-swap-sum-info' },
                h('span', { class: 'xt-swap-sum-label' }, 'You pay'),
                swapSumPayAmt, swapSumPayUsd
              )
            ),
            h('div', { class: 'xt-swap-sum-arrow' }, makeIcon('down')),
            h('div', { class: 'xt-swap-sum-route' },
              swapSumGetDot,
              h('div', { class: 'xt-swap-sum-info' },
                h('span', { class: 'xt-swap-sum-label' }, 'You receive'),
                swapSumGetAmt, swapSumGetUsd
              )
            )
          ),
          h('div', { class: 'xt-swap-sum-meta' },
            h('div', { class: 'xt-swap-sum-row' }, h('span', null, 'Rate'), swapSumRate),
            h('div', { class: 'xt-swap-sum-row' }, h('span', null, 'Balance'), swapSumAvail),
            h('div', { class: 'xt-swap-sum-row' }, h('span', null, 'Price source'), swapSumSource),
            h('div', { class: 'xt-swap-sum-row' }, h('span', null, 'Network fee'), h('span', { class: 'xt-swap-sum-val' }, 'None \u00b7 simulation'))
          ),
          h('div', { class: 'xt-swap-note' }, makeIcon('info'), h('span', null, 'Only your simulated holdings change. Delete the Swap transaction later to reverse both sides exactly.'))
        )
      )
    );

    /* ---------- Staking (simulated) ---------- */
    var stakeAssetSel = h('select', {
      class: 'xt-select xt-select--compact xt-tool-select', id: 'xt-stake-asset', 'aria-label': 'Asset to stake'
    });
    buildStakeSelect(stakeAssetSel);
    stakeAssetSel.value = defaultStakeAssetName();
    var stakeDot = h('span', { class: 'xt-coin-badge xt-coin-badge--sm xt-swap-dot', id: 'xt-stake-dot', 'aria-hidden': 'true' });
    var stakeApyChip = h('span', { class: 'xt-stake-apy', id: 'xt-stake-apy' }, 'APY 0%');
    var stakeAvail = h('span', { class: 'xt-swap-bal', id: 'xt-stake-avail' }, 'Available: 0');
    var stakeInput = h('input', {
      class: 'xt-input xt-swap-input', id: 'xt-stake-amount', type: 'text', inputmode: 'decimal',
      autocomplete: 'off', spellcheck: false, placeholder: '0.00', 'aria-label': 'Amount to stake'
    });
    var stakeUnit = h('span', { class: 'xt-swap-unit', id: 'xt-stake-unit' }, 'SOL');
    var stakeUsd = h('span', { class: 'xt-stake-usd', id: 'xt-stake-usd' }, '');
    var stakePctBtns = [25, 50, 75, 100].map(function (pct) {
      return h('button', {
        type: 'button', class: 'xt-chip xt-swap-chip', 'data-pct': String(pct),
        title: pct === 100 ? 'Stake the full balance' : 'Stake ' + pct + '% of the balance'
      }, pct === 100 ? 'MAX' : (pct + '%'));
    });
    var stakeBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--primary xt-swap-btn', id: 'xt-stake-btn', disabled: true
    }, makeIcon('staking'), h('span', null, 'Stake'));
    var stakeMsg = h('p', { class: 'xt-hint xt-swap-msg', id: 'xt-stake-msg', hidden: true }, '');
    var stakeEst = h('div', { class: 'xt-stake-est', id: 'xt-stake-est' }, 'Enter an amount to preview estimated rewards.');
    var stakePosCount = h('span', { class: 'xt-count', id: 'xt-stake-count' }, '0 positions');
    var stakeTotalRewards = h('span', { class: 'xt-stake-total', id: 'xt-stake-total' }, '');
    var stakePosList = h('div', { class: 'xt-stake-positions', id: 'xt-stake-positions' });

    var stakingPane = h('div', { class: 'xt-pane xt-staking-pane', id: 'xt-pane-staking', hidden: true },
      h('div', { class: 'xt-staking-grid' },
        h('section', { class: 'xt-card xt-stake-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, makeIcon('staking'), h('span', null, 'Stake'), h('span', { class: 'xt-badge-soft xt-swap-badge' }, 'simulated')),
            stakeApyChip
          ),
          h('p', { class: 'xt-card-desc' }, 'Stake simulated coins to watch rewards accrue every second at a reference APY. Claim rewards to your spendable balance or unstake at any time.'),
          h('div', { class: 'xt-swap-field-head' }, h('span', { class: 'xt-mini-label' }, 'Asset'), stakeAvail),
          h('div', { class: 'xt-swap-assetrow' }, stakeDot, stakeAssetSel),
          h('div', { class: 'xt-swap-amountrow' }, stakeInput, stakeUnit, stakeUsd),
          h('div', { class: 'xt-swap-chips' }, stakePctBtns),
          stakeEst,
          h('div', { class: 'xt-swap-actions' }, stakeBtn, stakeMsg)
        ),
        h('section', { class: 'xt-card xt-stake-positions-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Your positions'), stakePosCount),
            stakeTotalRewards
          ),
          stakePosList,
          h('div', { class: 'xt-swap-note' }, makeIcon('info'), h('span', null, 'APYs are reference rates for local simulation only. Rewards stop accruing once an asset is fully unstaked; claiming logs a confirmed Reward transaction.'))
        )
      )
    );

    /* ---------- Tools & Backup ---------- */
    var importFile = h('input', { type: 'file', id: 'xt-import-file', accept: '.json,application/json', hidden: true });
    var toolsSummary = h('span', { class: 'xt-count', id: 'xt-tools-summary' }, '');
    var toolsPendList = h('div', { class: 'xt-tools-pendlist', id: 'xt-tools-pendlist' });
    var toolsConfirmAll = h('button', { type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2', id: 'xt-tools-confirm-all' }, 'Confirm All Pending');
    var toolsMsg = h('p', { class: 'xt-hint xt-tools-msg', id: 'xt-tools-msg', hidden: true }, '');
    var exportBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2', id: 'xt-export' }, makeIcon('download'), h('span', null, 'Export Backup'));
    var importBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-import' }, makeIcon('upload'), h('span', null, 'Import Backup'));
    var copyBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-copy-json' }, makeIcon('copy'), h('span', null, 'Copy JSON'));
    var openDataBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-open-data' }, makeIcon('folder'), h('span', null, 'Open Data Folder'));
    var resetBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--danger xt-btn--wide', id: 'xt-reset', title: 'Wipe all simulated balances and transactions' }, 'Reset Demo');
    var zeroBalBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--danger-ghost xt-btn--wide', id: 'xt-zero-balances', title: 'Set every simulated holding to zero (keeps transactions)' }, 'Zero All Balances');

    var safetyItem = function (text) {
      return h('li', { class: 'xt-safety-item' }, makeIcon('check', 'xt-safety-check'), h('span', null, text));
    };

    /* Wallet Age & History card */
    var ageDateInput = h('input', {
      class: 'xt-input xt-age-date', id: 'xt-age-date', type: 'date', 'aria-label': 'Wallet creation date'
    });
    ageDateInput.addEventListener('input', function () {
      SIM.age.draftDate = String(ageDateInput.value || '');
      if (SIM.addEls && SIM.addEls.ageDateInput) updateAgeSummaryLine();
    });
    ageDateInput.addEventListener('change', function () {
      SIM.age.draftDate = String(ageDateInput.value || '');
      if (SIM.addEls && SIM.addEls.ageDateInput) updateAgeSummaryLine();
    });
    var agePresetBtns = [1, 2, 3, 5].map(function (yrs) {
      return h('button', {
        type: 'button', class: 'xt-chip xt-age-preset', id: 'xt-age-preset-' + yrs, 'data-years': String(yrs),
        title: 'Set the wallet creation date to ' + yrs + (yrs === 1 ? ' year ago' : ' years ago'),
        onclick: function () { applyAgePreset(yrs); }
      }, yrs + 'Y');
    });
    var ageCountInput = h('input', {
      class: 'xt-input xt-age-count', id: 'xt-age-count', type: 'number', min: '12', max: '3000', step: '1', value: '200',
      title: 'Minimum number of fake transactions \u2014 more are added automatically to keep several per month',
      'aria-label': 'Minimum number of fake transactions to generate'
    });
    var ageReplaceInput = h('input', { type: 'checkbox', id: 'xt-age-replace', checked: true });
    var ageSaveBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-age-save' }, 'Save Date');
    ageSaveBtn.addEventListener('click', function () { saveWalletAgeDate(); });
    var ageGenBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2', id: 'xt-age-generate' }, 'Generate Fake History');
    ageGenBtn.addEventListener('click', function () { generateFakeHistory(); });
    var ageOlderBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-age-older', title: 'Stretch existing transaction dates from the wallet creation date until now' }, 'Make Picture Older');
    ageOlderBtn.addEventListener('click', function () { makePictureOlder(); });
    var ageMsg = h('p', { class: 'xt-hint xt-age-msg', id: 'xt-age-msg', hidden: true }, '');
    var ageSummary = h('div', { class: 'xt-age-summary', id: 'xt-age-summary' }, '');

    /* Keybinds editor card */
    var kbPills = {};
    var kbRecordBtns = {};
    var kbClearBtns = {};
    var kbCashSel = null;
    var kbTargetBtn = null;
    var kbTargetDot = null;
    var kbTargetLabel = null;
    var kbTargetTicker = null;
    var kbTargetSearch = null;
    var kbTargetCount = null;
    var kbTargetList = null;
    var kbTargetMenu = null;
    var kbRows = h('div', { class: 'xt-kb-rows', id: 'xt-kb-rows' });
    KEYBIND_DEFS.forEach(function (def) {
      var pill = h('span', { class: 'xt-kb-pill', id: 'xt-kb-pill-' + def.id }, '');
      var recBtn = h('button', { type: 'button', class: 'xt-btn xt-btn--sm2 xt-kb-record', id: 'xt-kb-record-' + def.id }, 'Change');
      recBtn.addEventListener('click', function () { toggleKeybindRecording(def.id); });
      var clearBtn = iconButton('x', 'Clear shortcut', 'xt-icon-btn xt-kb-clear', function () { clearKeybind(def.id); });
      clearBtn.id = 'xt-kb-clear-' + def.id;
      kbPills[def.id] = pill;
      kbRecordBtns[def.id] = recBtn;
      kbClearBtns[def.id] = clearBtn;
      var controls = h('div', { class: 'xt-kb-controls' });
      controls.appendChild(pill);
      controls.appendChild(recBtn);
      controls.appendChild(clearBtn);
      var rowKids = [
        h('div', { class: 'xt-kb-main' },
          h('div', { class: 'xt-kb-info' },
            h('div', { class: 'xt-kb-label' }, def.label),
            h('div', { class: 'xt-kb-desc' }, def.desc)
          ),
          controls
        )
      ];
      if (def.id === 'addCash') {
        kbCashSel = h('input', {
          class: 'xt-input xt-kb-amount', id: 'xt-kb-cash-amount', type: 'number', min: '0.01', step: 'any',
          inputmode: 'decimal', autocomplete: 'off', spellcheck: false,
          value: String(SIM.keybinds.cashAmount || KEYBIND_CASH_DEFAULT),
          title: 'USD value added each time Quick-add fires (any amount)',
          'aria-label': 'Quick-add USD amount'
        });
        kbCashSel.addEventListener('change', function () { commitKbCashAmount(kbCashSel, false); });
        kbCashSel.addEventListener('blur', function () { commitKbCashAmount(kbCashSel, false); });
        kbCashSel.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') {
            e.preventDefault();
            try { kbCashSel.blur(); } catch (e2) { commitKbCashAmount(kbCashSel, false); }
          }
        });
        kbTargetDot = h('span', { class: 'xt-coin-badge xt-coin-badge--xs xt-kb-target-dot', id: 'xt-kb-target-dot', 'aria-hidden': 'true' }, '');
        kbTargetLabel = h('span', { class: 'xt-kb-target-label', id: 'xt-kb-target-label' }, 'Cash (USD)');
        kbTargetTicker = h('span', { class: 'xt-kb-target-ticker', id: 'xt-kb-target-ticker' }, 'USD');
        kbTargetBtn = h('button', {
          type: 'button', class: 'xt-kb-target', id: 'xt-kb-target-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
          title: 'Choose which asset the Quick-add shortcut credits',
          onclick: function (e) {
            e.preventDefault();
            if (SIM.add.kbTargetMenuOpen) closeKbTargetMenu(); else openKbTargetMenu();
          }
        },
          kbTargetDot, kbTargetLabel, kbTargetTicker, makeIcon('chevron', 'xt-chevron')
        );
        rowKids.push(h('div', { class: 'xt-kb-quick-row', id: 'xt-kb-quick-row' },
          h('span', { class: 'xt-kb-quick-word' }, 'Add'),
          kbCashSel,
          h('span', { class: 'xt-kb-quick-word' }, 'of'),
          kbTargetBtn
        ));
      }
      kbRows.appendChild(h('div', { class: 'xt-kb-row' + (def.id === 'addCash' ? ' xt-kb-row--cash' : ''), 'data-kb-action': def.id }, rowKids));
    });
    kbTargetSearch = h('input', {
      class: 'xt-input xt-asset-search', id: 'xt-kb-target-search', type: 'text',
      placeholder: 'Search assets by name or ticker\u2026', autocomplete: 'off', spellcheck: false
    });
    kbTargetCount = h('span', { class: 'xt-asset-count', id: 'xt-kb-target-count' }, '');
    kbTargetList = h('div', { class: 'xt-asset-list', id: 'xt-kb-target-list', role: 'listbox', 'aria-label': 'Quick-add target asset' });
    kbTargetMenu = h('div', { class: 'xt-asset-menu xt-kb-target-menu', id: 'xt-kb-target-menu', hidden: true },
      h('div', { class: 'xt-asset-menu-head' }, kbTargetSearch, kbTargetCount),
      kbTargetList
    );
    var kbDirty = h('span', { class: 'xt-count xt-kb-dirty', id: 'xt-kb-dirty' }, '');
    var kbMsg = h('p', { class: 'xt-kb-msg', id: 'xt-kb-msg', hidden: true }, '');
    var kbSave = h('button', { type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2', id: 'xt-kb-save' }, 'Save Keybinds');
    var kbReset = h('button', { type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-kb-reset' }, 'Reset Defaults');
    kbSave.addEventListener('click', saveKeybinds);
    kbReset.addEventListener('click', resetKeybindsDefault);
    var shortcutsGrid = h('div', { class: 'xt-shortcut-grid', id: 'xt-shortcuts' });
    var shortcutNotes = h('div', { class: 'xt-shortcut-notes', id: 'xt-shortcut-notes' },
      h('span', { class: 'xt-shortcut-note' }, h('kbd', null, 'Esc'), h('span', null, 'cancel / close')),
      h('span', { class: 'xt-shortcut-sep' }, '\u00b7'),
      h('span', { class: 'xt-shortcut-note' }, h('kbd', null, 'Ctrl'), h('span', { class: 'xt-shortcut-plus' }, '+'), h('kbd', null, 'Enter'), h('span', null, 'save transaction')),
      h('span', { class: 'xt-shortcut-sep' }, '\u00b7'),
      h('span', { class: 'xt-shortcut-note' }, h('kbd', null, 'Enter'), h('span', null, 'apply balance'))
    );

    /* Add Money (USD -> coin) card */
    var buyAssetSel = h('select', {
      class: 'xt-select xt-select--compact xt-tool-select', id: 'xt-buy-asset', 'aria-label': 'Coin to buy'
    });
    buildAssetSelect(buyAssetSel);
    if (RAW_BY_NAME.bitcoin) buyAssetSel.value = 'bitcoin';
    var buyUsdInput = h('input', {
      class: 'xt-input xt-buy-usd', id: 'xt-buy-usd', type: 'text', inputmode: 'decimal',
      autocomplete: 'off', spellcheck: false, placeholder: '0.00', 'aria-label': 'USD amount to spend'
    });
    var buyPreview = h('div', { class: 'xt-buy-preview', id: 'xt-buy-preview' }, 'Enter USD to see the coin amount');
    var buyBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2 xt-buy-btn', id: 'xt-buy-btn', disabled: true
    }, 'Buy & Add');
    var buyMsg = h('p', { class: 'xt-hint xt-buy-msg', id: 'xt-buy-msg', hidden: true }, '');
    var buyDelayInput = h('input', {
      class: 'xt-input xt-buy-delay', id: 'xt-buy-delay', type: 'number', min: '0', step: '1', value: '0',
      autocomplete: 'off', 'aria-label': 'Delay before the buy executes (0 = buy now)',
      title: 'Delay before this buy runs (0 = instant)'
    });
    var buyDelayUnit = h('select', {
      class: 'xt-select xt-select--compact xt-buy-delay-unit', id: 'xt-buy-delay-unit', 'aria-label': 'Delay unit'
    },
      h('option', { value: '1' }, 'seconds'),
      h('option', { value: '60' }, 'minutes'),
      h('option', { value: '3600' }, 'hours')
    );
    var buyDelayTag = h('span', { class: 'xt-buy-delay-tag', id: 'xt-buy-delay-tag' }, 'Buy now');
    buyDelayInput.addEventListener('input', function () { updateBuyPreview(); });
    buyDelayUnit.addEventListener('change', function () { updateBuyPreview(); });
    var buyDelayHint = h('div', { class: 'xt-buy-delay-hint', id: 'xt-buy-delay-hint' }, 'Delay 0 = buy immediately. Set a delay to schedule the buy \u2014 it runs automatically when the countdown ends.');
    var schedHead = h('div', { class: 'xt-sched-head', id: 'xt-sched-head', hidden: true },
      h('span', { class: 'xt-mini-label' }, 'Scheduled buys'),
      h('span', { class: 'xt-sched-count-badge', id: 'xt-sched-count' }, '')
    );
    var schedList = h('div', { class: 'xt-sched-list', id: 'xt-sched-list' });

    /* Simulation price editor card */
    var priceAssetSel = h('select', {
      class: 'xt-select xt-select--compact xt-tool-select', id: 'xt-price-asset', 'aria-label': 'Coin whose price to override'
    });
    buildAssetSelect(priceAssetSel);
    if (RAW_BY_NAME.bitcoin) priceAssetSel.value = 'bitcoin';
    var priceOverridePrice = h('input', {
      class: 'xt-input xt-pe-input', id: 'xt-price-override-price', type: 'text', inputmode: 'decimal',
      autocomplete: 'off', spellcheck: false, placeholder: 'Price in USD', 'aria-label': 'Simulation price in USD'
    });
    var priceOverrideChange = h('input', {
      class: 'xt-input xt-pe-input', id: 'xt-price-override-change', type: 'text', inputmode: 'decimal',
      autocomplete: 'off', spellcheck: false, placeholder: '24h % (optional)', 'aria-label': 'Simulation 24h change percent'
    });
    var priceApplyBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2', id: 'xt-price-apply'
    }, 'Apply Price');
    var priceClearBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-price-clear', disabled: true
    }, 'Clear');
    var priceLive = h('div', { class: 'xt-pe-live', id: 'xt-price-live' }, '');
    var priceOverridesList = h('div', { class: 'xt-pe-list', id: 'xt-price-overrides' }, '');
    var priceMsg = h('p', { class: 'xt-hint xt-pe-msg', id: 'xt-price-msg', hidden: true }, '');

    /* Notification toggles card */
    var notifyBtns = {};
    var notifyRows = [
      { id: 'sound', label: 'Receive sound', desc: 'Play a chime for new incoming transfers' },
      { id: 'toast', label: '4s popup toast', desc: 'Top-right Receiving\u2026 popup for 4 seconds' }
    ].map(function (def) {
      var btn = h('button', {
        type: 'button', class: 'xt-toggle', id: 'xt-notify-' + def.id, role: 'switch', 'aria-checked': 'true',
        'data-notify': def.id, title: 'Toggle ' + def.label,
        onclick: function () { toggleNotifySetting(def.id); }
      }, h('span', { class: 'xt-toggle-knob' }));
      notifyBtns[def.id] = btn;
      return h('div', { class: 'xt-notify-row' },
        h('div', { class: 'xt-notify-info' },
          h('span', { class: 'xt-notify-label' }, def.label),
          h('span', { class: 'xt-notify-desc' }, def.desc)
        ),
        btn
      );
    });

    /* Exodus Test People card (private hashed registry + local relay) */
    var peerOwnAvatar = h('div', { class: 'xt-peer-avatar xt-peer-avatar--me', id: 'xt-peer-own-avatar', 'aria-hidden': 'true' }, 'XT');
    var peerNameInput = h('input', {
      class: 'xt-input xt-peer-name-input', id: 'xt-peer-name', type: 'text', maxlength: '48',
      autocomplete: 'off', spellcheck: false, placeholder: 'Your display name', 'aria-label': 'Your Exodus Test display name',
      oninput: function () { SIM.peerCard.nameDirty = true; },
      onkeydown: function (e) {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); savePeerName(); }
      }
    });
    var peerNameSaveBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2', id: 'xt-peer-name-save', title: 'Save display name',
      onclick: function (e) { e.preventDefault(); e.stopPropagation(); savePeerName(); }
    }, 'Save Name');
    var peerIdText = h('code', { class: 'xt-peer-id', id: 'xt-peer-id' }, '\u2014');
    var peerIdCopyBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--sm2 xt-peer-copy-btn', id: 'xt-peer-id-copy', title: 'Copy your peer ID',
      onclick: function (e) {
        e.preventDefault(); e.stopPropagation();
        var id = SIM.network && SIM.network.identity ? SIM.network.identity.peerId : '';
        if (!id) return;
        copyWithFallback(id, function (ok) {
          setPeerCardMessage(ok ? 'Peer ID copied.' : 'Clipboard unavailable.', !ok);
        });
      }
    }, 'Copy ID');
    var peerOwnAccountSel = h('select', {
      class: 'xt-select xt-peer-account-sel', id: 'xt-peer-own-account', 'aria-label': 'Own receive address portfolio',
      onchange: function () {
        SIM.peerCard.selectedAccount = String(this.value || '');
        SIM.peerCard.selectedAsset = '';
        renderPeerOwnAddress();
      }
    });
    var peerOwnAssetSel = h('select', {
      class: 'xt-select xt-peer-asset-sel', id: 'xt-peer-own-asset', 'aria-label': 'Own receive address asset',
      onchange: function () {
        SIM.peerCard.selectedAsset = String(this.value || '');
        renderPeerOwnAddress();
      }
    });
    var peerOwnAddress = h('code', { class: 'xt-peer-address is-empty', id: 'xt-peer-own-address' }, 'Waiting for native wallet addresses\u2026');
    var peerOwnCopyBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--sm2 xt-peer-copy-btn', id: 'xt-peer-own-copy', title: 'Copy your receive address', disabled: true,
      onclick: function (e) {
        e.preventDefault(); e.stopPropagation();
        var net = SIM.network;
        var accounts = peerIdentityAddressAccounts(net && net.identity);
        var acct = accounts[SIM.peerCard.selectedAccount] || accounts.exodus_0 || null;
        var addr = acct && acct.addresses ? (acct.addresses[SIM.peerCard.selectedAsset] || '') : '';
        if (!addr) return;
        copyWithFallback(addr, function (ok) {
          setPeerCardMessage(ok ? 'Your receive address was copied. Share it only with people you want to receive from.' : 'Clipboard unavailable.', !ok);
        });
      }
    }, 'Copy Address');
    var peerSyncPills = h('div', { class: 'xt-peer-sync-pills', id: 'xt-peer-sync-pills' }, '');
    var peerSync = h('div', { class: 'xt-peer-sync', id: 'xt-peer-sync' }, '');
    var peerRefreshBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-peer-refresh', title: 'Refresh private GitHub registry and local relay now',
      onclick: function (e) { e.preventDefault(); e.stopPropagation(); refreshPeerNetwork(); }
    }, 'Refresh Now');
    var peerPublishBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-peer-publish', title: 'Publish all receive addresses to the private GitHub registry now',
      onclick: function (e) { e.preventDefault(); e.stopPropagation(); publishPeerNetwork(); }
    }, 'Publish Now');
    var peerTokenInput = h('input', {
      class: 'xt-input xt-peer-token-input', id: 'xt-peer-token', type: 'password',
      autocomplete: 'off', spellcheck: false,
      placeholder: 'Fine-grained GitHub token (Contents: Read and write)',
      'aria-label': 'GitHub token for the private registry',
      onkeydown: function (e) {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); savePeerToken(); }
      }
    });
    var peerTokenSaveBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--primary xt-btn--sm2', id: 'xt-peer-token-save',
      title: 'Save the GitHub token on this computer and publish your receive addresses',
      onclick: function (e) { e.preventDefault(); e.stopPropagation(); savePeerToken(); }
    }, 'Save Token');
    var peerTokenTestBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-peer-token-test',
      title: 'Test the saved GitHub token and registry write access',
      onclick: function (e) { e.preventDefault(); e.stopPropagation(); testPeerToken(); }
    }, 'Test');
    var peerTokenClearBtn = h('button', {
      type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-peer-token-clear',
      title: 'Remove the saved GitHub token from this computer',
      onclick: function (e) { e.preventDefault(); e.stopPropagation(); clearPeerToken(); }
    }, 'Clear');
    var peerTokenBox = h('div', { class: 'xt-peer-token-box', id: 'xt-peer-token-box' },
      h('label', { class: 'xt-mini-label', for: 'xt-peer-token' }, 'GitHub token (private registry \u2014 saved only on this computer)'),
      h('div', { class: 'xt-peer-token-row' }, peerTokenInput, peerTokenSaveBtn, peerTokenTestBtn, peerTokenClearBtn),
      h('div', { class: 'xt-peer-token-hint' }, 'Save a fine-grained token once on each computer. It needs Contents: Read and write on the private registry repository (junoooo1/exodus-test-registry). The token is stored locally, never shown again, and is used to publish all of your receive addresses automatically.')
    );
    var peerMsg = h('p', { class: 'xt-hint xt-peer-msg', id: 'xt-peer-msg', hidden: true }, '');
    var peerCard = h('section', { class: 'xt-card xt-tool-card xt-peer-card', id: 'xt-peer-card' },
      h('div', { class: 'xt-card-head xt-peer-card-head' },
        h('h3', { class: 'xt-section-title' }, h('span', null, 'Exodus Test People'), h('span', { class: 'xt-badge-soft' }, 'private registry')),
        peerSyncPills
      ),
      h('p', { class: 'xt-card-desc' }, 'Send fake money to another Exodus Test user inside the native Send flow by pasting their receive address into the Send address field. The native Send screen stays address-only and never shows display names or custom hints; matching addresses still deliver the transfer and notifications for you.'),
      h('div', { class: 'xt-peer-own' },
        h('div', { class: 'xt-peer-own-head' },
          peerOwnAvatar,
          h('div', { class: 'xt-peer-own-fields' },
            h('label', { class: 'xt-mini-label', for: 'xt-peer-name' }, 'Your display name'),
            h('div', { class: 'xt-peer-name-row' }, peerNameInput, peerNameSaveBtn),
            h('div', { class: 'xt-peer-id-row' },
              h('span', { class: 'xt-mini-label' }, 'Peer ID'),
              peerIdText,
              peerIdCopyBtn
            )
          )
        ),
        h('div', { class: 'xt-peer-own-addr' },
          h('label', { class: 'xt-mini-label', for: 'xt-peer-own-account' }, 'Your receive addresses by portfolio (raw + hash published privately)'),
          h('div', { class: 'xt-peer-addr-row' }, peerOwnAccountSel, peerOwnAssetSel, peerOwnAddress, peerOwnCopyBtn)
        ),
        peerTokenBox,
        h('div', { class: 'xt-peer-sync-row' },
          peerSync,
          h('div', { class: 'xt-peer-sync-btns' }, peerRefreshBtn, peerPublishBtn)
        )
      ),
      h('p', { class: 'xt-peer-privacy' },
        'Privacy: raw receive addresses and their one-way SHA-256 hashes are published only to your private GitHub registry and local relay, grouped by native portfolio (exodus_0, exodus_1, \u2026). Private keys, seed phrase, password, and fusion profile data are never uploaded.'
      ),
      peerMsg
    );

    var toolsPane = h('div', { class: 'xt-pane', id: 'xt-pane-tools', hidden: true },
      h('div', { class: 'xt-tools-grid' },
        peerCard,
        h('section', { class: 'xt-card xt-tool-card xt-age-card', id: 'xt-age-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Wallet Age & History'), h('span', { class: 'xt-badge-soft' }, 'chart from zero'))
          ),
          h('p', { class: 'xt-card-desc' }, 'Pick when this wallet was created, then generate backdated fake transactions that grow from almost nothing to your current holdings \u2014 so the native Portfolio chart looks old and rises from near zero. Every month gets about 7+ transactions (10+ across the last 12 months), clustered on active days and weeks \u2014 never just one per year. The number below is a minimum; \u201cMake Picture Older\u201d stretches your existing history over the same span.'),
          h('div', { class: 'xt-age-row xt-age-row--date' },
            h('label', { class: 'xt-age-label', for: 'xt-age-date' }, 'Wallet created'),
            ageDateInput,
            h('div', { class: 'xt-age-presets' }, agePresetBtns),
            ageSaveBtn
          ),
          h('div', { class: 'xt-age-row xt-age-row--gen' },
            h('label', { class: 'xt-age-label', for: 'xt-age-count', title: 'Minimum transaction count' }, 'Min. transactions'),
            ageCountInput,
            h('label', { class: 'xt-age-replace-wrap', for: 'xt-age-replace' }, ageReplaceInput, h('span', null, 'Replace existing history')),
            ageGenBtn,
            ageOlderBtn
          ),
          ageSummary,
          ageMsg
        ),
        h('section', { class: 'xt-card xt-tool-card xt-buy-card', id: 'xt-buy-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Add Money'), h('span', { class: 'xt-badge-soft' }, 'USD \u2192 coin'))
          ),
          h('p', { class: 'xt-card-desc' }, 'Type dollars, see the exact coin amount at the live price, then add the holding and log a Bought transaction. Add a delay to schedule the buy for later.'),
          h('div', { class: 'xt-buy-row' },
            buyAssetSel,
            h('div', { class: 'xt-buy-usdwrap' }, h('span', { class: 'xt-buy-prefix' }, '$'), buyUsdInput)
          ),
          buyPreview,
          h('div', { class: 'xt-buy-delay-row' },
            h('label', { class: 'xt-mini-label xt-buy-delay-label', for: 'xt-buy-delay' }, 'Delay'),
            buyDelayInput,
            buyDelayUnit,
            buyDelayTag
          ),
          buyDelayHint,
          h('div', { class: 'xt-tool-btnrow xt-buy-actions' }, buyBtn, buyMsg),
          h('div', { class: 'xt-sched-wrap', id: 'xt-sched-wrap' }, schedHead, schedList)
        ),
        h('section', { class: 'xt-card xt-tool-card xt-pe-card', id: 'xt-price-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Price Editor'), h('span', { class: 'xt-count' }, 'simulation'))
          ),
          h('p', { class: 'xt-card-desc' }, 'Override any coin\u2019s price and 24h % for the simulation. Totals, charts, rates and conversions follow it.'),
          h('div', { class: 'xt-pe-row' }, priceAssetSel),
          h('div', { class: 'xt-pe-grid' }, priceOverridePrice, priceOverrideChange),
          h('div', { class: 'xt-tool-btnrow xt-pe-actions' }, priceApplyBtn, priceClearBtn),
          priceLive,
          priceMsg,
          priceOverridesList
        ),
        h('section', { class: 'xt-card xt-tool-card xt-notify-card', id: 'xt-notify-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Notifications'))
          ),
          h('p', { class: 'xt-card-desc' }, 'Choose what happens when incoming crypto starts Receiving\u2026 and when Add Money / Buy orders complete. Sent transactions stay silent.'),
          h('div', { class: 'xt-notify-rows' }, notifyRows)
        ),
        h('section', { class: 'xt-card xt-tool-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Backup & Restore'), toolsSummary)
          ),
          h('p', { class: 'xt-card-desc' }, 'Your simulation is plain JSON. Export it before big edits, or import a backup on another machine running Exodus Test.'),
          h('div', { class: 'xt-tool-btnrow' }, exportBtn, importBtn, copyBtn, openDataBtn, importFile),
          toolsMsg
        ),
        h('section', { class: 'xt-card xt-tool-card xt-keybinds-card', id: 'xt-keybinds-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Keybinds'), kbDirty)
          ),
          h('p', { class: 'xt-card-desc' }, 'Click Change, press a combo (Ctrl / Alt / Shift), then save.'),
          kbRows,
          kbMsg,
          h('div', { class: 'xt-kb-actions' }, kbSave, kbReset)
        ),
        h('section', { class: 'xt-card xt-tool-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Pending Transfers')),
            toolsConfirmAll
          ),
          h('p', { class: 'xt-card-desc' }, 'Incoming transfers are credited instantly, stay Receiving\u2026 for about 60 seconds, then confirm on their own. Use Confirm to skip the wait.'),
          toolsPendList
        ),
        h('section', { class: 'xt-card xt-tool-card xt-safety-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Why this is safe'), h('span', { class: 'xt-badge-soft' }, makeIcon('shield'), 'open source'))
          ),
          h('ul', { class: 'xt-safety-list' },
            safetyItem('No seed phrase, private keys, or real wallet files are touched.'),
            safetyItem('Every transaction is fake JSON stored in the isolated Exodus Test profile.'),
            safetyItem('Renderer network access is blocked; prices come from public APIs via the main process.'),
            safetyItem('Nothing is signed and nothing is broadcast \u2014 ever.'),
            safetyItem('The whole simulation layer is in sim-source; read it line by line.')
          )
        ),
        h('section', { class: 'xt-card xt-tool-card xt-shortcuts-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Active Shortcuts'))
          ),
          shortcutsGrid,
          shortcutNotes
        ),
        h('section', { class: 'xt-card xt-tool-card xt-danger-card' },
          h('div', { class: 'xt-card-head' },
            h('h3', { class: 'xt-section-title' }, h('span', null, 'Danger Zone'), h('span', { class: 'xt-count' }, 'careful'))
          ),
          h('p', { class: 'xt-card-desc' }, 'Reset Demo wipes every simulated balance, transaction, and staking position. Zero All Balances keeps history but clears holdings and staking. Both ask for a second click.'),
          h('div', { class: 'xt-danger-actions' }, resetBtn, zeroBalBtn)
        )
      )
    );

    /* ---------- Body / dialog ---------- */
    var body = h('div', { class: 'xt-body' }, txPane, balancesPane, overviewPane, swapPane, stakingPane, toolsPane);
    var dialog = h('div', { class: 'xt-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'xt-title' }, header, tabbar, body);
    var overlay = h('div', { class: 'xt-overlay', id: 'xt-overlay', hidden: true }, dialog);
    // Fixed-position menu for the Quick-add target picker; lives on the overlay
    // (not inside the Tools card) so it is never clipped by scroll containers.
    overlay.appendChild(kbTargetMenu);
    document.body.appendChild(overlay);

    var els = {
      overlay: overlay, dialog: dialog, title: header.querySelector('#xt-title'), subtitle: header.querySelector('.xt-subtitle'),
      closeBtn: closeBtn, body: body, formBody: formBody, keysHint: keysHint,
      assetSel: assetSel, assetBtn: assetBtn, assetBtnLabel: assetBtnLabel, assetBtnTicker: assetBtnTicker, assetBtnHeld: assetBtnHeld, assetBtnDot: assetBtnDot,
      assetMenu: assetMenu, assetSearch: assetSearch, assetList: assetList, assetCount: assetCount, assetPicker: assetPicker,
      dirSel: dirSel, dirBtns: dirBtns, dirSeg: dirSeg, dirHint: dirHint,
      amountInput: amountInput, usdInput: usdInput, usdAuto: usdAuto, maxBtn: maxBtn, availEl: availEl, pctBtns: pctBtns, pctRow: pctRow,
      dateInput: dateInput, noteInput: noteInput, txidInput: txidInput, regenBtn: regenBtn,
      fromInput: fromInput, toInput: toInput, fromRandBtn: fromRandBtn, toRandBtn: toRandBtn, advanced: advanced,
      priceHint: priceHint, errorBox: errorBox, formHeading: formHeading, formMode: formMode,
      saveBtn: saveBtn, cancelBtn: cancelBtn, formHotkey: formHotkey,
      quickRow: quickRow, quickReceiveBtn: quickReceiveBtn, quickSendBtn: quickSendBtn,
      quickReceiveSub: quickReceiveSub, quickSendSub: quickSendSub, quickStatus: quickStatus,
      txCount: txCount, txSearchInput: txSearchInput, txFilterBtns: txFilterBtns, txFilterCounts: txFilterCounts, txList: txList,
      pendingCard: pendingCard, pendingCount: pendingCount, pendingQueue: pendingQueue,
      balancesGrid: balancesGrid, balanceInputs: {}, balanceCards: {}, balSearch: balSearch, balOnlyHeld: balOnlyHeld,
      balSortSel: balSortSel, balStats: balStats, balKbHint: balKbHint, balDirty: balDirty, balRevert: balRevert,
      applyBtn: applyBtn, balanceMsg: balanceMsg,
      cashPanel: cashPanel, cashInput: cashInput, cashTotal: cashTotal, cashSub: cashSub, cashQuick: cashQuick, cashZeroBtn: cashZeroBtn, cashKbHint: cashKbHint,
      ovTotal: ovTotal, ovChange: ovChange, ovAssets: ovAssets, ovTxs: ovTxs, ovPending: ovPending,
      ovAlloc: ovAlloc, ovAllocLegend: ovAllocLegend, ovHoldings: ovHoldings, ovActivity: ovActivity,
      ovConfirmAll: ovConfirmAll, ovQuickCash: ovQuickCash, ovQuickAdd: ovQuickAdd, ovQuickBalances: ovQuickBalances,
      ovQuickExport: ovQuickExport, ovQuickReset: ovQuickReset, ovViewAll: ovViewAll,
      kbPills: kbPills, kbRecordBtns: kbRecordBtns, kbClearBtns: kbClearBtns, kbDirty: kbDirty, kbMsg: kbMsg,
      kbSave: kbSave, kbReset: kbReset, kbCashSel: kbCashSel, shortcutsGrid: shortcutsGrid, shortcutNotes: shortcutNotes,
      kbTargetBtn: kbTargetBtn, kbTargetDot: kbTargetDot, kbTargetLabel: kbTargetLabel, kbTargetTicker: kbTargetTicker,
      kbTargetMenu: kbTargetMenu, kbTargetSearch: kbTargetSearch, kbTargetCount: kbTargetCount, kbTargetList: kbTargetList,
      toolsSummary: toolsSummary, toolsPendList: toolsPendList, toolsConfirmAll: toolsConfirmAll, toolsMsg: toolsMsg,
      exportBtn: exportBtn, importBtn: importBtn, copyBtn: copyBtn, openDataBtn: openDataBtn, importFile: importFile,
      resetBtn: resetBtn, zeroBalBtn: zeroBalBtn,
      buyAssetSel: buyAssetSel, buyUsdInput: buyUsdInput, buyPreview: buyPreview, buyBtn: buyBtn, buyMsg: buyMsg,
      buyDelayInput: buyDelayInput, buyDelayUnit: buyDelayUnit, buyDelayTag: buyDelayTag, buyDelayHint: buyDelayHint,
      schedHead: schedHead, schedList: schedList, schedCount: schedHead.querySelector('#xt-sched-count'),
      ageDateInput: ageDateInput, agePresetBtns: agePresetBtns, ageCountInput: ageCountInput, ageReplaceInput: ageReplaceInput,
      ageSaveBtn: ageSaveBtn, ageGenBtn: ageGenBtn, ageOlderBtn: ageOlderBtn, ageMsg: ageMsg, ageSummary: ageSummary,
      priceAssetSel: priceAssetSel, priceOverridePrice: priceOverridePrice, priceOverrideChange: priceOverrideChange,
      priceApplyBtn: priceApplyBtn, priceClearBtn: priceClearBtn, priceLive: priceLive, priceOverridesList: priceOverridesList, priceMsg: priceMsg,
      notifyBtns: notifyBtns,
      peerCard: peerCard, peerOwnAvatar: peerOwnAvatar, peerNameInput: peerNameInput, peerNameSaveBtn: peerNameSaveBtn,
      peerIdText: peerIdText, peerIdCopyBtn: peerIdCopyBtn, peerOwnAccountSel: peerOwnAccountSel, peerOwnAssetSel: peerOwnAssetSel, peerOwnAddress: peerOwnAddress,
      peerOwnCopyBtn: peerOwnCopyBtn, peerSyncPills: peerSyncPills, peerSync: peerSync, peerRefreshBtn: peerRefreshBtn,
      peerPublishBtn: peerPublishBtn, peerTokenInput: peerTokenInput, peerTokenSaveBtn: peerTokenSaveBtn,
      peerTokenTestBtn: peerTokenTestBtn, peerTokenClearBtn: peerTokenClearBtn,
      peerMsg: peerMsg,
      swapFromSel: swapFromSel, swapToSel: swapToSel, swapFromDot: swapFromDot, swapToDot: swapToDot,
      swapFromBal: swapFromBal, swapToBal: swapToBal, swapFromInput: swapFromInput, swapFromUnit: swapFromUnit,
      swapToAmt: swapToAmt, swapToUnit: swapToUnit, swapToUsd: swapToUsd, swapRate: swapRate,
      swapPctBtns: swapPctBtns, swapFlipBtn: swapFlipBtn, swapBtn: swapBtn, swapMsg: swapMsg,
      swapSumPayDot: swapSumPayDot, swapSumPayAmt: swapSumPayAmt, swapSumPayUsd: swapSumPayUsd,
      swapSumGetDot: swapSumGetDot, swapSumGetAmt: swapSumGetAmt, swapSumGetUsd: swapSumGetUsd,
      swapSumRate: swapSumRate, swapSumAvail: swapSumAvail, swapSumSource: swapSumSource,
      stakeAssetSel: stakeAssetSel, stakeDot: stakeDot, stakeApyChip: stakeApyChip, stakeAvail: stakeAvail,
      stakeInput: stakeInput, stakeUnit: stakeUnit, stakeUsd: stakeUsd, stakePctBtns: stakePctBtns,
      stakeBtn: stakeBtn, stakeMsg: stakeMsg, stakeEst: stakeEst, stakePosCount: stakePosCount,
      stakeTotalRewards: stakeTotalRewards, stakePosList: stakePosList,
      statTotal: statTotal, statChange: statChange, statPending: statPending, statPendingText: statPendingText,
      tabBtns: tabBtns, tabCounts: tabCounts, tabbar: tabbar,
      panes: { transactions: txPane, balances: balancesPane, overview: overviewPane, swap: swapPane, staking: stakingPane, tools: toolsPane }
    };
    SIM.addEls = els;

    /* ---------- Events ---------- */
    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) {
        closeAddModal();
        return;
      }
      if (SIM.add.assetMenuOpen && !els.assetPicker.contains(e.target)) closeAssetMenu();
      if (SIM.add.kbTargetMenuOpen && els.kbTargetMenu &&
          !els.kbTargetMenu.contains(e.target) &&
          !(els.kbTargetBtn && els.kbTargetBtn.contains(e.target))) {
        closeKbTargetMenu();
      }
    });
    ['keydown', 'keyup', 'keypress'].forEach(function (evt) {
      overlay.addEventListener(evt, function (e) { e.stopPropagation(); });
    });
    overlay.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (SIM.add.tab === 'transactions') saveAddForm();
      }
    });
    closeBtn.addEventListener('click', function () { closeAddModal(); });
    cancelBtn.addEventListener('click', function () {
      if (SIM.add.editingId) resetAddForm();
      else closeAddModal();
    });

    assetBtn.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        openAssetMenu();
      }
    });
    assetSearch.addEventListener('input', renderAssetMenu);
    assetSearch.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        var first = els.assetList.querySelector('.xt-asset-item');
        if (first) first.click();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        var f = els.assetList.querySelector('.xt-asset-item');
        if (f) { try { f.focus(); } catch (e2) { /* ignore */ } }
      }
    });
    assetList.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      var items = $$('.xt-asset-item', els.assetList);
      var idx = items.indexOf(document.activeElement);
      if (idx === -1) return;
      e.preventDefault();
      var next = items[idx + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) { try { next.focus(); } catch (e2) { /* ignore */ } }
    });

    kbTargetSearch.addEventListener('input', renderKbTargetMenu);
    kbTargetSearch.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        var first = els.kbTargetList.querySelector('.xt-asset-item');
        if (first) first.click();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        var f = els.kbTargetList.querySelector('.xt-asset-item');
        if (f) { try { f.focus(); } catch (e2) { /* ignore */ } }
      }
    });
    kbTargetList.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      var items = $$('.xt-asset-item', els.kbTargetList);
      var idx = items.indexOf(document.activeElement);
      if (idx === -1) return;
      e.preventDefault();
      var next = items[idx + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) { try { next.focus(); } catch (e2) { /* ignore */ } }
    });
    els.panes.tools.addEventListener('scroll', function () {
      if (SIM.add.kbTargetMenuOpen) closeKbTargetMenu();
    }, true);

    assetSel.addEventListener('change', function () {
      if (!SIM.add.editingId) {
        if (!SIM.add.dirty.txid) els.txidInput.value = randomTxId(assetSel.value);
        if (!SIM.add.dirty.from) els.fromInput.value = randomAddress(assetSel.value);
        if (!SIM.add.dirty.to) els.toInput.value = randomAddress(assetSel.value);
      }
      SIM.add.usdMode = false;
      updateAssetPickerDisplay();
      updateAddUsd();
    });

    dirSel.addEventListener('change', function () {
      syncDirectionUi();
      updateAddUsd();
    });
    amountInput.addEventListener('input', function () {
      if (SIM.add.usdMode) SIM.add.usdMode = false;
      updateAddUsd();
    });
    usdInput.addEventListener('focus', function () {
      try { usdInput.select(); } catch (e) { /* ignore */ }
    });
    usdInput.addEventListener('input', function () {
      SIM.add.usdMode = true;
      var clean = sanitizeUsdInput(usdInput.value);
      if (clean !== usdInput.value) usdInput.value = clean;
      updateAddUsd();
    });
    usdInput.addEventListener('blur', function () {
      if (SIM.add.usdMode) {
        SIM.add.usdMode = false;
        updateAddUsd();
      }
    });
    usdInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        try { usdInput.blur(); } catch (e2) { SIM.add.usdMode = false; updateAddUsd(); }
      }
    });
    maxBtn.addEventListener('click', function () {
      var held = holdingOf(els.assetSel.value);
      if (!(held > 0)) return;
      SIM.add.usdMode = false;
      els.amountInput.value = amountToString(held);
      updateAddUsd();
      try { els.amountInput.focus(); } catch (e) { /* ignore */ }
    });
    quickReceiveBtn.addEventListener('click', function () { quickReceiveAction(); });
    quickSendBtn.addEventListener('click', function () { quickSendAction(); });
    dateNowBtn.addEventListener('click', function () {
      els.dateInput.value = toLocalInput(new Date());
    });
    txidInput.addEventListener('input', function () { SIM.add.dirty.txid = true; });
    regenBtn.addEventListener('click', function () {
      SIM.add.dirty.txid = true;
      els.txidInput.value = randomTxId(assetSel.value);
    });
    fromInput.addEventListener('input', function () { SIM.add.dirty.from = true; });
    toInput.addEventListener('input', function () { SIM.add.dirty.to = true; });
    saveBtn.addEventListener('click', saveAddForm);

    els.txSearchInput.addEventListener('input', function () {
      SIM.add.txSearch = els.txSearchInput.value || '';
      SIM.add.txLimit = 200;
      renderTxList();
    });

    els.balSearch.addEventListener('input', function () {
      SIM.add.balanceSearch = els.balSearch.value || '';
      renderBalancesGrid();
    });
    els.balOnlyHeld.addEventListener('click', function () {
      SIM.add.balanceOnlyHeld = !SIM.add.balanceOnlyHeld;
      renderBalancesGrid();
    });
    els.balSortSel.addEventListener('change', function () {
      SIM.add.balanceSort = els.balSortSel.value || 'held';
      renderBalancesGrid();
    });
    balRevert.addEventListener('click', function () {
      syncBalanceInputs(true);
      setBalanceMessage('Unsaved balance changes discarded.', false);
    });
    applyBtn.addEventListener('click', applyBalancesFromInputs);

    cashInput.addEventListener('input', function () {
      SIM.add.balanceDraft[CASH_NAME] = cashInput.value;
      SIM.add.balanceDirty[CASH_NAME] = true;
      updateDirtySummary();
      updateCashPanel();
      if (els.balanceMsg && els.balanceMsg.textContent) setBalanceMessage('', false);
    });
    cashInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        applyBalancesFromInputs();
      }
    });
    $$('.xt-cash-chip[data-cash-add]', cashQuick).forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (creditCashDraft(num(btn.getAttribute('data-cash-add'), 0))) flashCashPanel();
      });
    });
    cashZeroBtn.addEventListener('click', function () {
      if (SIM.cash.applying || !SIM.addEls) return;
      cashInput.value = '0';
      SIM.add.balanceDraft[CASH_NAME] = '0';
      SIM.add.balanceDirty[CASH_NAME] = true;
      updateDirtySummary();
      updateCashPanel();
      applyBalancesFromInputs();
    });
    formBody.addEventListener('scroll', function () {
      if (SIM.add.assetMenuOpen) closeAssetMenu();
    }, true);

    ovQuickCash.addEventListener('click', function () {
      switchTab('balances');
      setTimeout(function () {
        if (SIM.addEls && SIM.addEls.cashInput) {
          try { SIM.addEls.cashInput.focus(); SIM.addEls.cashInput.select(); } catch (e) { /* ignore */ }
        }
      }, 30);
    });
    ovQuickAdd.addEventListener('click', function () {
      switchTab('transactions');
      setTimeout(function () { if (SIM.addEls) { try { SIM.addEls.amountInput.focus(); } catch (e) { /* ignore */ } } }, 30);
    });
    ovQuickBalances.addEventListener('click', function () {
      switchTab('balances');
      setTimeout(function () { if (SIM.addEls) { try { SIM.addEls.balSearch.focus(); } catch (e) { /* ignore */ } } }, 30);
    });
    ovQuickExport.addEventListener('click', exportBackup);
    ovConfirmAll.addEventListener('click', confirmAllPending);
    ovQuickReset.addEventListener('click', function () {
      switchTab('tools');
      var card = resetBtn.closest ? resetBtn.closest('.xt-danger-card') : null;
      if (card && card.scrollIntoView) { try { card.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ } }
      resetBtn.classList.add('xt-pulse');
      setTimeout(function () { resetBtn.classList.remove('xt-pulse'); }, 1300);
      setToolsMessage('Reset Demo is armed from the Danger Zone below.', false);
    });
    ovViewAll.addEventListener('click', function () {
      SIM.add.txFilter = 'all';
      SIM.add.txSearch = '';
      els.txSearchInput.value = '';
      switchTab('transactions');
    });

    exportBtn.addEventListener('click', exportBackup);
    importBtn.addEventListener('click', function () {
      try { els.importFile.value = ''; els.importFile.click(); } catch (e) { setToolsMessage('Could not open the file picker.', true); }
    });
    els.importFile.addEventListener('change', function () {
      var file = els.importFile.files && els.importFile.files[0];
      if (!file) return;
      importBackupFile(file);
    });
    copyBtn.addEventListener('click', copyStateJson);
    openDataBtn.addEventListener('click', function () {
      simAction('openData', null).then(function (res) {
        if (!res || !res.ok) { setToolsMessage((res && res.error) || 'Could not open the data folder.', true); return; }
        setToolsMessage('Opened the simulation data folder.', false);
      });
    });
    toolsConfirmAll.addEventListener('click', confirmAllPending);
    resetBtn.addEventListener('click', function () { requestDangerAction('reset'); });
    zeroBalBtn.addEventListener('click', function () { requestDangerAction('zero'); });

    buyAssetSel.addEventListener('change', function () {
      setBuyMessage('', false);
      updateBuyPreview();
    });
    buyUsdInput.addEventListener('input', function () {
      var clean = sanitizeBuyUsdInput(buyUsdInput.value);
      if (clean !== buyUsdInput.value) buyUsdInput.value = clean;
      setBuyMessage('', false);
      updateBuyPreview();
    });
    buyUsdInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        executeBuy();
      }
    });
    buyBtn.addEventListener('click', executeBuy);

    priceAssetSel.addEventListener('change', prefillPriceEditor);
    priceOverridePrice.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); applyPriceEditor(); }
    });
    priceOverrideChange.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); applyPriceEditor(); }
    });
    priceApplyBtn.addEventListener('click', applyPriceEditor);
    priceClearBtn.addEventListener('click', clearPriceEditor);

    /* ---------- Swap events ---------- */
    function firstOtherAsset(exclude) {
      if (exclude !== 'ethereum' && RAW_BY_NAME.ethereum) return 'ethereum';
      if (exclude !== 'bitcoin' && RAW_BY_NAME.bitcoin) return 'bitcoin';
      for (var i = 0; i < RAW_ASSETS.length; i++) {
        if (RAW_ASSETS[i].name !== exclude) return RAW_ASSETS[i].name;
      }
      return '';
    }

    function setSwapPrev() {
      if (els.swapFromSel) els.swapFromSel.setAttribute('data-xt-prev', els.swapFromSel.value || '');
      if (els.swapToSel) els.swapToSel.setAttribute('data-xt-prev', els.swapToSel.value || '');
    }

    function handleSwapSelectChange(which) {
      var fromSel = els.swapFromSel;
      var toSel = els.swapToSel;
      if (!fromSel || !toSel) return;
      var prevFrom = fromSel.getAttribute('data-xt-prev') || '';
      var prevTo = toSel.getAttribute('data-xt-prev') || '';
      if (fromSel.value && fromSel.value === toSel.value) {
        var nextTo = prevFrom && prevFrom !== fromSel.value && RAW_BY_NAME[prevFrom]
          ? prevFrom : firstOtherAsset(fromSel.value);
        if (nextTo) toSel.value = nextTo;
      }
      if (toSel.value && toSel.value === fromSel.value) {
        var nextFrom = prevTo && prevTo !== toSel.value && RAW_BY_NAME[prevTo]
          ? prevTo : firstOtherAsset(toSel.value);
        if (nextFrom) fromSel.value = nextFrom;
      }
      if (fromSel.value === toSel.value) {
        var other = firstOtherAsset(fromSel.value);
        if (other) {
          if (which === 'from') toSel.value = other;
          else fromSel.value = other;
        }
      }
      setSwapPrev();
      setSwapMessage('', false);
      updateSwapPreview();
    }

    els.swapFromSel.addEventListener('change', function () { handleSwapSelectChange('from'); });
    els.swapToSel.addEventListener('change', function () { handleSwapSelectChange('to'); });
    els.swapFromInput.addEventListener('input', function () {
      var clean = sanitizeUsdInput(els.swapFromInput.value);
      if (clean !== els.swapFromInput.value) els.swapFromInput.value = clean;
      setSwapMessage('', false);
      updateSwapPreview();
    });
    els.swapFromInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); executeSwap(); }
    });
    els.swapBtn.addEventListener('click', executeSwap);
    (els.swapPctBtns || []).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var pct = Number(btn.getAttribute('data-pct')) || 0;
        var fromAsset = els.swapFromSel ? els.swapFromSel.value : '';
        var avail = holdingOf(fromAsset);
        if (!(avail > 0)) return;
        var amount = pct >= 100 ? avail : Math.floor((avail * pct / 100) * 1e8) / 1e8;
        if (!(amount > 0)) amount = avail;
        els.swapFromInput.value = amountToString(amount);
        setSwapMessage('', false);
        updateSwapPreview();
        try { els.swapFromInput.focus(); } catch (e) { /* ignore */ }
      });
    });
    els.swapFlipBtn.addEventListener('click', function () {
      var fromVal = els.swapFromSel ? els.swapFromSel.value : '';
      var toVal = els.swapToSel ? els.swapToSel.value : '';
      if (!fromVal || !toVal) return;
      els.swapFromSel.value = toVal;
      els.swapToSel.value = fromVal;
      setSwapPrev();
      els.swapFromInput.value = '';
      setSwapMessage('', false);
      updateSwapPreview();
      try { els.swapFromInput.focus(); } catch (e) { /* ignore */ }
    });

    /* ---------- Staking events ---------- */
    els.stakeAssetSel.addEventListener('change', function () {
      setStakeMessage('', false);
      updateStakeForm();
    });
    els.stakeInput.addEventListener('input', function () {
      var clean = sanitizeUsdInput(els.stakeInput.value);
      if (clean !== els.stakeInput.value) els.stakeInput.value = clean;
      setStakeMessage('', false);
      updateStakeForm();
    });
    els.stakeInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); executeStake(); }
    });
    els.stakeBtn.addEventListener('click', executeStake);
    (els.stakePctBtns || []).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var pct = Number(btn.getAttribute('data-pct')) || 0;
        var asset = els.stakeAssetSel ? els.stakeAssetSel.value : '';
        var avail = holdingOf(asset);
        if (!(avail > 0)) return;
        var amount = pct >= 100 ? avail : Math.floor((avail * pct / 100) * 1e8) / 1e8;
        if (!(amount > 0)) amount = avail;
        els.stakeInput.value = amountToString(amount);
        setStakeMessage('', false);
        updateStakeForm();
        try { els.stakeInput.focus(); } catch (e) { /* ignore */ }
      });
    });

    /* ---------- Initial paint ---------- */
    setSwapPrev();
    renderBalancesGrid();
    switchTab(SIM.add.tab || 'transactions');
    renderTxList();
    updateAddUsd();
    updateChrome();
    renderOverview();
    renderTools();
    updateSwapPreview();
    updateStakeForm();
    renderStakingPositions();
    refreshStakingLive();
    renderKeybinds();
    applyCoinTheme(els.assetSel ? els.assetSel.value : 'bitcoin');

    return els;
  }

  /* ----------------------------------------------------------------------- */
  /* Asset picker                                                            */
  /* ----------------------------------------------------------------------- */

  function updateAssetPickerDisplay() {
    var els = SIM.addEls;
    if (!els || !els.assetSel) return;
    var name = els.assetSel.value;
    var label = assetDisplayName(name) || name;
    var ticker = assetTicker(name);
    var held = holdingOf(name);
    els.assetBtnLabel.textContent = label;
    els.assetBtnTicker.textContent = ticker || '';
    els.assetBtnTicker.hidden = !ticker;
    els.assetBtnHeld.textContent = held > 0 ? amountToString(held) + ' ' + ticker : '';
    els.assetBtnHeld.hidden = !(held > 0);
    paintCoinBadge(els.assetBtnDot, name);
    applyCoinTheme(name);
    $$('.xt-asset-item', els.assetList).forEach(function (it) {
      var on = it.getAttribute('data-asset') === name;
      it.classList.toggle('is-selected', on);
      it.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function assetMatchesQuery(a, q) {
    if (!q) return true;
    var hay = (a.label + ' ' + a.ticker + ' ' + a.name).toLowerCase();
    var parts = q.split(/\s+/);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] && hay.indexOf(parts[i]) === -1) return false;
    }
    return true;
  }

  function renderAssetMenu() {
    var els = SIM.addEls;
    if (!els) return;
    var q = String(els.assetSearch.value || '').trim().toLowerCase();
    clearNode(els.assetList);
    var frag = document.createDocumentFragment();
    var selected = els.assetSel.value;
    var count = 0;
    RAW_ASSETS.forEach(function (a) {
      if (!assetMatchesQuery(a, q)) return;
      count++;
      var held = holdingOf(a.name);
      var item = h('button', {
        type: 'button', class: 'xt-asset-item' + (a.name === selected ? ' is-selected' : '') + (held > 0 ? ' is-held' : ''),
        'data-asset': a.name, role: 'option', 'aria-selected': a.name === selected ? 'true' : 'false',
        onclick: function () { selectAssetFromPicker(a.name); }
      }, 
        h('span', { class: 'xt-asset-item-main' },
          coinBadge(a.name, 'xt-coin-badge--sm'),
          h('span', { class: 'xt-asset-item-name' }, a.label),
          h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, a.ticker)
        ),
        held > 0 ? h('span', { class: 'xt-asset-item-held' }, amountToString(held) + ' ' + a.ticker) : null
      );
      frag.appendChild(item);
    });
    if (!count) {
      frag.appendChild(h('div', { class: 'xt-asset-empty' }, 'No assets match \u201c' + String(els.assetSearch.value || '') + '\u201d. Try a name or ticker.'));
    }
    els.assetList.appendChild(frag);
    els.assetCount.textContent = count + (count === 1 ? ' asset' : ' assets');
  }

  // The picker menu is position: fixed so it is never clipped by the form
  // card's own scroll area; coordinates are measured from the trigger button.
  function positionAssetMenu() {
    var els = SIM.addEls;
    if (!els || !els.assetMenu || !els.assetBtn) return;
    var r = els.assetBtn.getBoundingClientRect();
    var m = els.assetMenu;
    m.style.left = Math.round(r.left) + 'px';
    m.style.top = Math.round(r.bottom + 6) + 'px';
    m.style.width = Math.round(r.width) + 'px';
    var avail = Math.max(150, window.innerHeight - r.bottom - 24);
    m.style.maxHeight = Math.round(Math.min(336, avail)) + 'px';
  }

  function openAssetMenu() {
    var els = SIM.addEls;
    if (!els) return;
    if (SIM.add.kbTargetMenuOpen) closeKbTargetMenu();
    SIM.add.assetMenuOpen = true;
    els.assetMenu.hidden = false;
    positionAssetMenu();
    els.assetBtn.setAttribute('aria-expanded', 'true');
    els.assetBtn.classList.add('is-open');
    els.assetSearch.value = '';
    renderAssetMenu();
    setTimeout(function () {
      if (SIM.add.assetMenuOpen && SIM.addEls) {
        try { SIM.addEls.assetSearch.focus(); } catch (e) { /* ignore */ }
      }
    }, 20);
  }

  function closeAssetMenu() {
    var els = SIM.addEls;
    if (!els) return;
    SIM.add.assetMenuOpen = false;
    els.assetMenu.hidden = true;
    els.assetBtn.setAttribute('aria-expanded', 'false');
    els.assetBtn.classList.remove('is-open');
  }

  function selectAssetFromPicker(name) {
    var els = SIM.addEls;
    if (!els) return;
    if (els.assetSel.value !== name) {
      if (!RAW_BY_NAME[name] && !getAssets()[name]) {
        els.assetSel.appendChild(h('option', { value: name }, name));
      }
      els.assetSel.value = name;
      try { els.assetSel.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { els.assetSel.dispatchEvent(new Event('change')); }
    }
    closeAssetMenu();
    updateAssetPickerDisplay();
    try { els.assetBtn.focus(); } catch (e) { /* ignore */ }
  }

  /* ----------------------------------------------------------------------- */
  /* Quick-add target picker (any crypto asset or Cash)                      */
  /* ----------------------------------------------------------------------- */

  function targetMatchesQuery(a, q) {
    if (!q) return true;
    var label = a.label || a.name || '';
    var ticker = a.ticker || '';
    var name = a.name || '';
    var hay = (label + ' ' + ticker + ' ' + name).toLowerCase();
    var parts = q.split(/\s+/);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] && hay.indexOf(parts[i]) === -1) return false;
    }
    return true;
  }

  function renderKbTargetMenu() {
    var els = SIM.addEls;
    if (!els || !els.kbTargetList || !els.kbTargetSearch) return;
    var q = String(els.kbTargetSearch.value || '').trim().toLowerCase();
    var mode = quickAddTargetMode();
    var autoName = quickAddAutoResolvedName();
    var autoTicker = assetTicker(autoName) || '';
    clearNode(els.kbTargetList);
    var frag = document.createDocumentFragment();
    var count = 0;
    if (targetMatchesQuery({ name: 'auto follow active coin', label: 'Active coin (auto)', ticker: autoTicker }, q)) {
      count++;
      var autoSelected = mode === QUICK_TARGET_AUTO;
      frag.appendChild(h('button', {
        type: 'button', class: 'xt-asset-item xt-asset-item--auto' + (autoSelected ? ' is-selected' : ''),
        'data-asset': QUICK_TARGET_AUTO, role: 'option', 'aria-selected': autoSelected ? 'true' : 'false',
        onclick: function () { selectQuickAddTarget(QUICK_TARGET_AUTO); }
      },
        h('span', { class: 'xt-asset-item-main' },
          coinBadge(autoName, 'xt-coin-badge--sm'),
          h('span', { class: 'xt-asset-item-name' }, 'Active coin (auto)'),
          h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, autoTicker)
        ),
        h('span', { class: 'xt-asset-item-held xt-kb-auto-sub' }, 'follows ' + (assetDisplayName(autoName) || autoName))
      ));
    }
    quickAddTargetList().forEach(function (a) {
      if (!targetMatchesQuery(a, q)) return;
      count++;
      var isCash = a.name === CASH_NAME;
      var price = isCash ? 1 : priceForRawAsset(a.name);
      var sub = isCash ? '$1.00' : (price !== null && price > 0 ? fmtUsd(price, price < 0.01 ? 4 : 2) : 'no price yet');
      var isSelected = mode !== QUICK_TARGET_AUTO && a.name === mode;
      var item = h('button', {
        type: 'button', class: 'xt-asset-item' + (isSelected ? ' is-selected' : ''),
        'data-asset': a.name, role: 'option', 'aria-selected': isSelected ? 'true' : 'false',
        onclick: function () { selectQuickAddTarget(a.name); }
      },
        h('span', { class: 'xt-asset-item-main' },
          coinBadge(a.name, 'xt-coin-badge--sm'),
          h('span', { class: 'xt-asset-item-name' }, a.label),
          h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, a.ticker || '')
        ),
        h('span', { class: 'xt-asset-item-held' }, sub)
      );
      frag.appendChild(item);
    });
    if (!count) {
      frag.appendChild(h('div', { class: 'xt-asset-empty' }, 'No assets match \u201c' + String(els.kbTargetSearch.value || '') + '\u201d. Try a name or ticker.'));
    }
    els.kbTargetList.appendChild(frag);
    if (els.kbTargetCount) els.kbTargetCount.textContent = count + (count === 1 ? ' asset' : ' assets');
  }

  // The target menu is position: fixed so it is never clipped by the Tools
  // grid or its scroll container; coordinates follow the target button.
  function positionKbTargetMenu() {
    var els = SIM.addEls;
    if (!els || !els.kbTargetMenu || !els.kbTargetBtn) return;
    var r = els.kbTargetBtn.getBoundingClientRect();
    var m = els.kbTargetMenu;
    var width = Math.max(280, Math.min(360, Math.round(r.width) + 20));
    var left = Math.min(Math.max(8, Math.round(r.left)), Math.max(8, window.innerWidth - width - 8));
    m.style.left = left + 'px';
    m.style.width = width + 'px';
    var spaceBelow = window.innerHeight - r.bottom - 12;
    var spaceAbove = r.top - 12;
    if (spaceBelow < 190 && spaceAbove > spaceBelow) {
      var maxH = Math.round(Math.min(320, spaceAbove));
      m.style.maxHeight = maxH + 'px';
      m.style.top = Math.max(8, Math.round(r.top - 6 - maxH)) + 'px';
    } else {
      m.style.maxHeight = Math.round(Math.min(320, Math.max(150, spaceBelow))) + 'px';
      m.style.top = Math.round(r.bottom + 6) + 'px';
    }
  }

  function openKbTargetMenu() {
    var els = SIM.addEls;
    if (!els || !els.kbTargetMenu) return;
    if (SIM.add.assetMenuOpen) closeAssetMenu();
    SIM.add.kbTargetMenuOpen = true;
    els.kbTargetMenu.hidden = false;
    if (els.kbTargetBtn) {
      els.kbTargetBtn.setAttribute('aria-expanded', 'true');
      els.kbTargetBtn.classList.add('is-open');
    }
    els.kbTargetSearch.value = '';
    renderKbTargetMenu();
    positionKbTargetMenu();
    setTimeout(function () {
      if (SIM.add.kbTargetMenuOpen && SIM.addEls && SIM.addEls.kbTargetSearch) {
        try { SIM.addEls.kbTargetSearch.focus(); } catch (e) { /* ignore */ }
      }
    }, 20);
  }

  function closeKbTargetMenu() {
    var els = SIM.addEls;
    if (!els || !els.kbTargetMenu) return;
    SIM.add.kbTargetMenuOpen = false;
    els.kbTargetMenu.hidden = true;
    if (els.kbTargetBtn) {
      els.kbTargetBtn.setAttribute('aria-expanded', 'false');
      els.kbTargetBtn.classList.remove('is-open');
    }
  }

  function selectQuickAddTarget(name) {
    var els = SIM.addEls;
    if (name !== QUICK_TARGET_AUTO && name !== CASH_NAME && !isKnownQuickAddTarget(name)) return;
    saveQuickAddTarget(name);
    closeKbTargetMenu();
    var amt = num(SIM.keybinds.cashAmount, KEYBIND_CASH_DEFAULT);
    if (!(amt > 0)) amt = KEYBIND_CASH_DEFAULT;
    if (name === QUICK_TARGET_AUTO) {
      setKeybindMessage('Quick-add now follows the active coin \u2014 currently +' + fmtUsd(amt) + ' of ' + quickAddTargetFullLabel(quickAddTargetName()) + ' per press.', false);
    } else {
      setKeybindMessage('Quick-add pinned to ' + quickAddTargetFullLabel(name) + ' \u2014 +' + fmtUsd(amt) + ' per press.', false);
    }
    renderKeybinds();
    if (els && els.kbTargetBtn) { try { els.kbTargetBtn.focus(); } catch (e) { /* ignore */ } }
  }

  function syncDirectionUi() {
    var els = SIM.addEls;
    if (!els) return;
    var dir = els.dirSel.value === 'out' ? 'out' : 'in';
    Object.keys(els.dirBtns).forEach(function (k) {
      var on = k === dir;
      els.dirBtns[k].classList.toggle('is-active', on);
      els.dirBtns[k].setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    els.dirHint.textContent = dir === 'out'
      ? 'Simulated send \u2022 balance is reduced \u2022 nothing is signed or broadcast'
      : 'Instant credit \u2022 stays Receiving\u2026 for about 60 seconds before it confirms';
    els.dirHint.className = 'xt-dir-hint ' + (dir === 'out' ? 'is-out' : 'is-in');
  }

  /* ----------------------------------------------------------------------- */
  /* Balances tab                                                            */
  /* ----------------------------------------------------------------------- */

  function hasBalanceDraft(name) {
    return Object.prototype.hasOwnProperty.call(SIM.add.balanceDraft || {}, name);
  }

  function balanceDraftValue(name) {
    if (hasBalanceDraft(name)) return SIM.add.balanceDraft[name];
    return amountToString(holdingOf(name));
  }

  function isBalanceInputChanged(name) {
    if (!hasBalanceDraft(name)) return false;
    var raw = SIM.add.balanceDraft[name];
    var v = raw === '' ? 0 : parseAmount(raw);
    var held = holdingOf(name);
    if (!Number.isFinite(v)) return true;
    return Math.abs(v - held) > 1e-12;
  }

  function visibleBalanceAssets() {
    var q = String(SIM.add.balanceSearch || '').trim().toLowerCase();
    var terms = q ? q.split(/\s+/).filter(Boolean) : [];
    var list = RAW_ASSETS.filter(function (a) {
      if (SIM.add.balanceOnlyHeld && !(holdingOf(a.name) > 0)) return false;
      if (!terms.length) return true;
      var hay = (a.label + ' ' + a.ticker + ' ' + a.name).toLowerCase();
      for (var i = 0; i < terms.length; i++) {
        if (hay.indexOf(terms[i]) === -1) return false;
      }
      return true;
    });
    var sort = SIM.add.balanceSort || 'held';
    var usdVal = function (a) {
      var p = priceForRawAsset(a.name);
      return holdingOf(a.name) * (p || 0);
    };
    list.sort(function (a, b) {
      if (sort === 'name') {
        return a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) || a.name.localeCompare(b.name);
      }
      if (sort === 'value') {
        var dv = usdVal(b) - usdVal(a);
        if (Math.abs(dv) > 1e-12) return dv;
      } else if (sort === 'balance') {
        var db = holdingOf(b.name) - holdingOf(a.name);
        if (Math.abs(db) > 1e-12) return db;
      } else if (sort === 'price') {
        var dp = (priceForRawAsset(b.name) || 0) - (priceForRawAsset(a.name) || 0);
        if (dp !== 0) return dp;
      } else {
        var ha = holdingOf(a.name) > 0 ? 1 : 0;
        var hb = holdingOf(b.name) > 0 ? 1 : 0;
        if (ha !== hb) return hb - ha;
        var dh = usdVal(b) - usdVal(a);
        if (Math.abs(dh) > 1e-12) return dh;
      }
      return a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) || a.name.localeCompare(b.name);
    });
    return list;
  }

  function updateDirtySummary() {
    var els = SIM.addEls;
    if (!els) return;
    var n = 0;
    Object.keys(SIM.add.balanceDraft || {}).forEach(function (name) {
      if (isBalanceInputChanged(name)) n++;
    });
    els.balDirty.textContent = n === 0 ? 'No unsaved changes' : (n + (n === 1 ? ' unsaved change' : ' unsaved changes'));
    els.balDirty.classList.toggle('is-dirty', n > 0);
    if (els.balRevert) els.balRevert.disabled = n === 0;
  }

  function updateCashPanel() {
    var els = SIM.addEls;
    if (!els || !els.cashInput) return;
    var raw = balanceDraftValue(CASH_NAME);
    var qty = raw === '' ? 0 : parseAmount(raw);
    var valid = Number.isFinite(qty) && qty >= 0;
    var dirty = isBalanceInputChanged(CASH_NAME);
    if (els.cashTotal) {
      els.cashTotal.textContent = valid ? fmtUsd(qty) : '\u2014';
      els.cashTotal.classList.toggle('is-invalid', !valid);
    }
    if (els.cashPanel) els.cashPanel.classList.toggle('is-dirty', dirty);
    if (els.cashInput) els.cashInput.classList.toggle('is-invalid', raw !== '' && !valid);
    if (els.cashSub) {
      els.cashSub.textContent = dirty
        ? 'Unsaved change \u2014 press Apply Balances'
        : 'Instant cash \u00b7 $1.00 / USD \u00b7 counts in totals';
    }
  }

  // Adds `units` of `name` to that asset's balance draft (Cash or any crypto
  // asset in the catalog) and applies all balance inputs. Shared by the cash
  // quick-add chips and the Quick-add keybind.
  function creditAssetDraft(name, units) {
    var els = SIM.addEls;
    if (!els || SIM.cash.applying || !SIM.state) return false;
    if (!(num(units, 0) > 0)) return false;
    var isCash = name === CASH_NAME;
    if (isCash && !els.cashInput) return false;
    if (!isCash && !isKnownQuickAddTarget(name)) return false;
    var inp = isCash ? els.cashInput : (els.balanceInputs ? els.balanceInputs[name] : null);
    var raw = inp ? inp.value : balanceDraftValue(name);
    var cur = raw === '' ? 0 : parseAmount(raw);
    if (!Number.isFinite(cur) || cur < 0) cur = holdingOf(name);
    var next = roundBalanceAmount(name, cur + units);
    if (inp) inp.value = String(next);
    SIM.add.balanceDraft[name] = String(next);
    SIM.add.balanceDirty[name] = true;
    updateDirtySummary();
    updateBalanceCardMeta(name);
    applyBalancesFromInputs();
    return true;
  }

  // Adds `addAmt` USD to the cash draft input (cash quick-add chips).
  function creditCashDraft(addAmt) {
    return creditAssetDraft(CASH_NAME, num(addAmt, 0));
  }

  function flashBalanceTarget(name) {
    var els = SIM.addEls;
    if (!els) return;
    var target = name === CASH_NAME
      ? els.cashPanel
      : (els.balanceCards && els.balanceCards[name] ? els.balanceCards[name].card : null);
    if (!target) return;
    // Restart the CSS animation even on rapid presses.
    target.classList.remove('is-flash');
    void target.offsetWidth;
    target.classList.add('is-flash');
    try { target.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ }
    setTimeout(function () { target.classList.remove('is-flash'); }, 700);
  }

  function flashCashPanel() { flashBalanceTarget(CASH_NAME); }

  function focusBalanceTarget(name) {
    var els = SIM.addEls;
    if (!els || !SIM.add.open || SIM.add.tab !== 'balances') return;
    var inp = name === CASH_NAME ? els.cashInput : (els.balanceInputs ? els.balanceInputs[name] : null);
    if (!inp) return;
    try { inp.focus(); inp.select(); } catch (e) { /* ignore */ }
  }

  // Quick-add keybind. Credits the configured USD value of the chosen target
  // asset (Cash by default, or any crypto) at its live price. When the Studio
  // is open it jumps to Balances so the change is visible; when the Studio is
  // closed it writes straight to the simulation state without popping the panel.
  function quickAddKeybind() {
    if (!SIM.state || SIM.cash.applying) return;
    var amt = num(SIM.keybinds.cashAmount, KEYBIND_CASH_DEFAULT);
    if (!(amt > 0)) amt = KEYBIND_CASH_DEFAULT;
    var target = quickAddTargetName();
    var conv = quickAddUnitsFor(target, amt);
    if (!conv.ok) {
      console.warn('[Exodus Test] quick-add skipped:', conv.error);
      return;
    }
    if (SIM.add.open && SIM.addEls) {
      var els = SIM.addEls;
      switchTab('balances');
      if (target !== CASH_NAME && !els.balanceInputs[target]) {
        // The target asset is hidden by the current search / Held-only filter.
        SIM.add.balanceSearch = '';
        SIM.add.balanceOnlyHeld = false;
        renderBalancesGrid();
      }
      SIM.add.pendingQuick = { name: target, units: conv.units, amt: amt };
      if (!creditAssetDraft(target, conv.units)) SIM.add.pendingQuick = null;
      return;
    }
    var next = roundBalanceAmount(target, holdingOf(target) + conv.units);
    SIM.cash.applying = true;
    var balances = {};
    balances[target] = next;
    simAction('setBalances', { balances: balances, walletAccount: activeWalletAccountId() }).then(function (res) {
      SIM.cash.applying = false;
      if (!res || !res.ok) {
        console.warn('[Exodus Test] quick-add failed:', (res && res.error) || 'Could not update the simulated balance.');
      }
    });
  }

  function updateBalanceCardMeta(name) {
    var els = SIM.addEls;
    if (!els || !els.balanceCards) return;
    if (name === CASH_NAME) { updateCashPanel(); return; }
    var c = els.balanceCards[name];
    if (!c) return;
    var raw = balanceDraftValue(name);
    var qty = raw === '' ? 0 : parseAmount(raw);
    var pm = assetPriceMeta(name);
    var usd = Number.isFinite(qty) && pm.price !== null ? qty * pm.price : null;
    c.usdEl.textContent = usd === null ? '\u2014' : fmtUsd(usd);
    c.priceEl.textContent = pm.price !== null ? 'Price ' + fmtUsd(pm.price, pm.price < 0.01 ? 4 : 2) : 'Price \u2014';
    if (pm.price !== null) {
      c.chgEl.textContent = formatChangePct(pm.change24);
      c.chgEl.className = 'xt-bal-chg ' + changeClass(pm.change24);
      c.chgEl.hidden = false;
    } else {
      c.chgEl.hidden = true;
    }
    var held = holdingOf(name);
    c.heldEl.textContent = held > 0 ? 'Held ' + amountToString(held) : 'Not held';
    c.card.classList.toggle('is-dirty', isBalanceInputChanged(name));
    c.card.classList.toggle('is-held', held > 0);
    c.card.classList.toggle('is-invalid', raw !== '' && !Number.isFinite(parseAmount(raw)));
  }

  function renderBalancesGrid() {
    var els = SIM.addEls;
    if (!els) return;
    var list = visibleBalanceAssets();
    clearNode(els.balancesGrid);
    var frag = document.createDocumentFragment();
    var inputs = {};
    var cards = {};
    list.forEach(function (a) {
      var acc = assetAccent(a.name);
      var inp = h('input', {
        class: 'xt-input xt-bal-input', id: 'xt-bal-' + a.name, type: 'number', min: '0', step: 'any',
        autocomplete: 'off', placeholder: '0', 'aria-label': a.label + ' balance'
      });
      inp.value = balanceDraftValue(a.name);
      var usdEl = h('span', { class: 'xt-bal-usd' }, '\u2014');
      var priceEl = h('span', { class: 'xt-bal-price' }, '');
      var chgEl = h('span', { class: 'xt-bal-chg' }, '');
      var heldEl = h('span', { class: 'xt-bal-held' }, '');
      var card = h('div', {
        class: 'xt-balance-field xt-balance-card', 'data-asset': a.name,
        style: '--coin:' + acc.primary + ';--coin-2:' + acc.g1 + ';--coin-soft:' + acc.soft + ';--coin-line:' + acc.line + ';',
        title: a.label + ' (' + (a.ticker || a.name) + ')'
      },
        h('div', { class: 'xt-bal-top' },
          h('div', { class: 'xt-bal-id' },
            coinBadge(a.name, 'xt-coin-badge--xs'),
            h('span', { class: 'xt-bal-name' }, a.label),
            a.ticker ? h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, a.ticker) : null
          ),
          usdEl
        ),
        h('div', { class: 'xt-bal-inputwrap' }, inp, h('span', { class: 'xt-bal-unit' }, a.ticker || '')),
        h('div', { class: 'xt-bal-meta' }, priceEl, chgEl, heldEl)
      );
      inp.addEventListener('input', function () {
        SIM.add.balanceDraft[a.name] = inp.value;
        SIM.add.balanceDirty[a.name] = true;
        updateBalanceCardMeta(a.name);
        updateDirtySummary();
        if (els.balanceMsg && els.balanceMsg.textContent) setBalanceMessage('', false);
      });
      inp.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          applyBalancesFromInputs();
        }
      });
      inputs[a.name] = inp;
      cards[a.name] = { card: card, input: inp, usdEl: usdEl, priceEl: priceEl, chgEl: chgEl, heldEl: heldEl };
      frag.appendChild(card);
    });
    if (!list.length) {
      frag.appendChild(h('div', { class: 'xt-empty xt-empty--wide' }, 'No assets match your filters. Try a different search or turn off \u201cHeld only\u201d.'));
    }
    els.balancesGrid.appendChild(frag);
    if (els.cashInput) {
      // The cash panel is outside the scrolling crypto grid but participates in
      // the same draft / Apply / Discard pipeline through these records.
      var cashNext = balanceDraftValue(CASH_NAME);
      if (document.activeElement !== els.cashInput && els.cashInput.value !== cashNext) els.cashInput.value = cashNext;
      inputs[CASH_NAME] = els.cashInput;
      cards[CASH_NAME] = { card: els.cashPanel, input: els.cashInput, isCash: true };
      updateCashPanel();
    }
    els.balanceInputs = inputs;
    els.balanceCards = cards;
    list.forEach(function (a) { updateBalanceCardMeta(a.name); });
    els.balStats.textContent = countHeldAll() + ' held \u00b7 ' + (RAW_ASSETS.length + 1) + ' assets';
    if (els.balSearch.value !== (SIM.add.balanceSearch || '')) els.balSearch.value = SIM.add.balanceSearch || '';
    els.balOnlyHeld.classList.toggle('is-active', !!SIM.add.balanceOnlyHeld);
    els.balOnlyHeld.setAttribute('aria-pressed', SIM.add.balanceOnlyHeld ? 'true' : 'false');
    els.balSortSel.value = SIM.add.balanceSort || 'held';
    updateDirtySummary();
  }

  function syncBalanceInputs(force) {
    var els = SIM.addEls;
    if (!els) return;
    if (force) {
      SIM.add.balanceDraft = {};
      SIM.add.balanceDirty = {};
      renderBalancesGrid();
      return;
    }
    if (!els.balanceCards) return;
    var active = document.activeElement;
    Object.keys(els.balanceCards).forEach(function (name) {
      var c = els.balanceCards[name];
      if (!c) return;
      var next = balanceDraftValue(name);
      if (active !== c.input && c.input.value !== next) c.input.value = next;
      updateBalanceCardMeta(name);
    });
    updateDirtySummary();
  }

  /* ----------------------------------------------------------------------- */
  /* Overview tab                                                            */
  /* ----------------------------------------------------------------------- */

  var ALLOC_COLORS = ['#7c86ff', '#a06bff', '#5be3a6', '#6fd6ff', '#ffd166', '#ff8c8c', '#5ad1c8', '#f59bd4'];

  function metaRow(label, value, extraClass) {
    return h('div', { class: 'xt-meta-row' }, h('span', { class: 'xt-meta-label' }, label), h('span', { class: 'xt-meta-value ' + (extraClass || '') }, value));
  }

  function renderOverview() {
    var els = SIM.addEls;
    if (!els || !els.ovTotal) return;
    var pf = computePortfolio();
    var txs = allTransactions();
    var pending = pendingTransactions().length;
    els.ovTotal.textContent = fmtUsd(pf.total);
    if (pf.total > 0) {
      els.ovChange.className = 'xt-ov-change ' + changeClass(pf.change24Pct);
      els.ovChange.textContent = formatChangeUsd(pf.change24Usd) + ' (' + formatChangePct(pf.change24Pct) + ') today';
    } else {
      els.ovChange.className = 'xt-ov-change is-flat';
      els.ovChange.textContent = 'No simulated holdings yet \u2014 add a transaction or edit balances to begin.';
    }
    els.ovAssets.textContent = String(countHeldAll());
    els.ovTxs.textContent = String(txs.length);
    els.ovPending.textContent = String(pending);
    els.ovPending.classList.toggle('is-amber', pending > 0);

    /* Allocation bar */
    clearNode(els.ovAlloc);
    clearNode(els.ovAllocLegend);
    if (pf.total > 0 && pf.holdings.length) {
      els.ovAlloc.hidden = false;
      els.ovAllocLegend.hidden = false;
      var top = pf.holdings.slice(0, 6);
      var otherValue = 0;
      for (var i = 6; i < pf.holdings.length; i++) otherValue += pf.holdings[i].value;
      var segs = top.map(function (hItem) {
        return { label: hItem.ticker || hItem.label, value: hItem.value, color: (hItem.accent || assetAccent(hItem.name)).primary };
      });
      if (otherValue > 0) segs.push({ label: 'Other', value: otherValue, color: '#4b5262' });
      segs.forEach(function (seg, idx) {
        var pct = pf.total > 0 ? (seg.value / pf.total) * 100 : 0;
        var color = seg.color || ALLOC_COLORS[idx % ALLOC_COLORS.length];
        if (pct > 0.0001) {
          els.ovAlloc.appendChild(h('span', {
            class: 'xt-alloc-seg', style: 'width:' + pct.toFixed(3) + '%;background:' + color,
            title: seg.label + ' \u00b7 ' + pct.toFixed(2) + '%'
          }));
        }
        els.ovAllocLegend.appendChild(h('span', { class: 'xt-alloc-legend-item' },
          h('span', { class: 'xt-alloc-dot', style: 'background:' + color }),
          h('span', { class: 'xt-alloc-name' }, seg.label),
          h('span', { class: 'xt-alloc-pct' }, pct.toFixed(pct >= 10 ? 0 : 1) + '%')
        ));
      });
    } else {
      els.ovAlloc.hidden = true;
      els.ovAllocLegend.hidden = true;
    }

    /* Holdings list */
    clearNode(els.ovHoldings);
    if (!pf.holdings.length) {
      els.ovHoldings.appendChild(h('div', { class: 'xt-empty xt-empty--soft' },
        h('div', { class: 'xt-empty-title' }, 'Your simulated portfolio is empty'),
        h('div', { class: 'xt-empty-sub' }, 'Open Transactions to add a transfer, or set any balance by hand.')
      ));
    } else {
      pf.holdings.slice(0, 8).forEach(function (hItem) {
        var weight = pf.total > 0 ? (hItem.value / pf.total) * 100 : 0;
        var chgCls = changeClass(hItem.change24);
        var acc = hItem.accent || assetAccent(hItem.name);
        els.ovHoldings.appendChild(h('div', { class: 'xt-holding-row', style: '--coin-g0:' + acc.g0 + ';--coin-g1:' + acc.g1 + ';' },
          h('div', { class: 'xt-holding-main' },
            h('div', { class: 'xt-holding-title' },
              coinBadge(hItem.name, 'xt-coin-badge--xs'),
              h('span', { class: 'xt-holding-name' }, hItem.label),
              h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, hItem.ticker || '?')
            ),
            h('div', { class: 'xt-holding-sub' }, amountToString(hItem.qty) + ' ' + (hItem.ticker || '') + (hItem.price !== null ? ' \u00b7 ' + fmtUsd(hItem.price, hItem.price < 0.01 ? 4 : 2) : '')),
            h('div', { class: 'xt-holding-bar' }, h('span', { class: 'xt-holding-fill', style: 'width:' + Math.max(2, Math.min(100, weight)).toFixed(1) + '%' }))
          ),
          h('div', { class: 'xt-holding-side' },
            h('div', { class: 'xt-holding-value' }, fmtUsd(hItem.value)),
            h('div', { class: 'xt-holding-chg ' + chgCls }, (hItem.price !== null ? formatChangePct(hItem.change24) : 'no price') + ' \u00b7 ' + weight.toFixed(weight >= 10 ? 0 : 1) + '%')
          ),
          iconButton('edit', 'Edit ' + hItem.label + ' in Balances', 'xt-icon-btn xt-holding-edit', function () { openAssetInBalances(hItem.name); })
        ));
      });
    }

    /* Recent activity */
    clearNode(els.ovActivity);
    var sorted = sortedTransactions();
    if (!sorted.length) {
      els.ovActivity.appendChild(h('div', { class: 'xt-empty xt-empty--soft' },
        h('div', { class: 'xt-empty-title' }, 'No activity yet'),
        h('div', { class: 'xt-empty-sub' }, 'Simulated transactions will show up here.')
      ));
    } else {
      sorted.slice(0, 6).forEach(function (tx) {
        var isOut = tx.direction === 'out';
        var isBuy = tx.kind === 'buy';
        var isSell = tx.kind === 'sell';
        var isSwap = tx.kind === 'swap';
        var isReward = tx.kind === 'reward';
        var pState = pendingTxState(tx);
        var pendingNow = pState.isPending && !isBuy && !isSell && !isSwap && !isReward;
        var ticker = assetTicker(tx.assetName) || tx.assetName;
        var parts = dateParts(tx.date);
        var actDir = isBuy ? 'buy' : (isSell ? 'sell' : (isSwap ? 'swap' : (isReward ? 'reward' : (pendingNow ? 'pending' : (isOut ? 'out' : 'in')))));
        var actBadgeTone = isBuy ? 'xt-badge--buy' : (isSell ? 'xt-badge--sell' : (isSwap ? 'xt-badge--swap' : (isReward ? 'xt-badge--reward' : (pendingNow ? 'xt-badge--pending' : (isOut ? 'xt-badge--out' : 'xt-badge--in')))));
        var actBadge = 'xt-badge xt-badge--sm ' + actBadgeTone;
        var actLabel = isBuy ? 'Bought' : (isSell ? 'Sold' : (isSwap ? 'Swapped' : (isReward ? 'Reward' : (pendingNow ? 'Receiving\u2026' : (isOut ? 'Sent' : 'Received')))));
        var actIcon = isBuy ? 'plus' : (isSell ? 'up' : (isSwap ? 'swap' : (isReward ? 'staking' : (pendingNow ? 'clock' : (isOut ? 'up' : 'down')))));
        els.ovActivity.appendChild(h('div', { class: 'xt-activity-row' },
          h('div', { class: 'xt-tx-coin xt-tx-coin--sm' },
            coinBadge(tx.assetName, 'xt-coin-badge--sm'),
            h('span', { class: 'xt-tx-pip xt-tx-pip--sm xt-tx-pip--' + actDir }, makeIcon(actIcon))
          ),
          h('div', { class: 'xt-activity-main' },
            h('div', { class: 'xt-activity-title' }, assetDisplayName(tx.assetName), h('span', { class: 'xt-activity-time' }, parts.date + (parts.time ? ' \u00b7 ' + parts.time : ''))),
            h('div', { class: 'xt-activity-sub' }, h('span', { class: actBadge }, actLabel), tx.note ? h('span', { class: 'xt-activity-note' }, tx.note) : null)
          ),
          h('div', { class: 'xt-activity-amt ' + (isOut ? 'is-out' : 'is-in') }, (isOut ? '\u2212' : '+') + amountToString(tx.amount) + ' ' + ticker)
        ));
      });
    }

    els.ovConfirmAll.hidden = pending === 0;
  }

  function openAssetInBalances(name) {
    if (!SIM.addEls) return;
    if (name === CASH_NAME) {
      switchTab('balances');
      var cashInp = SIM.addEls.cashInput;
      if (cashInp) {
        try { cashInp.focus(); cashInp.select(); } catch (e) { /* ignore */ }
      }
      return;
    }
    SIM.add.balanceSearch = assetTicker(name) || assetDisplayName(name);
    SIM.add.balanceOnlyHeld = false;
    SIM.add.balanceSort = 'held';
    switchTab('balances');
    var inp = SIM.addEls.balanceInputs[name];
    if (inp) {
      try { inp.focus(); inp.select(); } catch (e) { /* ignore */ }
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Tools tab                                                               */
  /* ----------------------------------------------------------------------- */

  function setToolsMessage(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.toolsMsg) return;
    if (!message) {
      els.toolsMsg.hidden = true;
      els.toolsMsg.textContent = '';
      return;
    }
    els.toolsMsg.hidden = false;
    els.toolsMsg.textContent = String(message);
    els.toolsMsg.classList.toggle('is-error', !!isError);
    els.toolsMsg.classList.toggle('is-ok', !isError);
  }

  /* ---- Add Money (USD -> coin) ------------------------------------------- */

  function setBuyMessage(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.buyMsg) return;
    if (!message) {
      els.buyMsg.hidden = true;
      els.buyMsg.textContent = '';
      els.buyMsg.classList.remove('is-error', 'is-ok');
      return;
    }
    els.buyMsg.hidden = false;
    els.buyMsg.textContent = String(message);
    els.buyMsg.classList.toggle('is-error', !!isError);
    els.buyMsg.classList.toggle('is-ok', !isError);
  }

  function buyQuote() {
    var els = SIM.addEls;
    var out = { ok: false, assetName: '', usd: 0, units: 0, price: null, ticker: '', label: '', error: '', empty: true };
    if (!els || !els.buyAssetSel) return out;
    var assetName = els.buyAssetSel.value;
    out.assetName = assetName;
    out.ticker = tickerForRawAsset(assetName) || assetTicker(assetName) || assetName;
    out.label = assetDisplayName(assetName) || assetName;
    var raw = String(els.buyUsdInput ? els.buyUsdInput.value : '').replace(/,/g, '').trim();
    if (raw === '') return out;
    out.empty = false;
    var usd = parseAmount(raw);
    if (!Number.isFinite(usd) || !(usd > 0)) {
      out.error = 'Enter a USD amount greater than zero.';
      return out;
    }
    if (usd > 1e12) {
      out.error = 'That USD amount is too large.';
      return out;
    }
    out.usd = Math.round(usd * 100) / 100;
    if (!(out.usd > 0)) {
      out.error = 'Enter at least $0.01.';
      return out;
    }
    var pm = assetPriceMeta(assetName);
    if (pm.price === null || !(pm.price > 0)) {
      out.error = 'Waiting for a live price for ' + out.ticker + '\u2026';
      return out;
    }
    out.price = pm.price;
    out.custom = !!pm.custom;
    var rawUnits = out.usd / pm.price;
    var units = Number(rawUnits.toFixed(8));
    if (!(units > 0)) units = Number(rawUnits.toPrecision(6));
    if (!Number.isFinite(units) || !(units > 0)) {
      out.error = 'That USD amount buys too little ' + out.ticker + '.';
      return out;
    }
    if (units > 1e15) {
      out.error = 'That coin amount is too large.';
      return out;
    }
    out.units = units;
    out.ok = true;
    return out;
  }

  function buyDelayMs() {
    var els = SIM.addEls;
    if (!els || !els.buyDelayInput) return 0;
    var raw = Number(String(els.buyDelayInput.value || '0').replace(/,/g, '').trim());
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    var unit = Number(els.buyDelayUnit ? els.buyDelayUnit.value : 1) || 1;
    return Math.round(raw * unit * 1000);
  }

  function formatDelayDuration(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s >= 86400) return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
    if (s >= 3600) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
    if (s >= 60) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    return s + 's';
  }

  function formatSchedCountdown(ms) {
    var s = Math.max(0, Math.ceil(ms / 1000));
    if (s >= 86400) return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
    if (s >= 3600) return Math.floor(s / 3600) + 'h ' + pad2(Math.floor((s % 3600) / 60)) + 'm';
    if (s >= 60) return Math.floor(s / 60) + 'm ' + pad2(s % 60) + 's';
    return s + 's';
  }

  function formatSchedDue(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return d.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  function scheduledBuysList() {
    if (!SIM.state || !Array.isArray(SIM.state.scheduledBuys)) return [];
    var acct = activeWalletAccountId();
    return SIM.state.scheduledBuys.filter(function (b) {
      return b && normalizeWalletAccountName(b.walletAccount) === acct;
    }).sort(function (a, b) {
      return new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime();
    });
  }

  function updateScheduledCountdowns() {
    var els = SIM.addEls;
    if (!els || !SIM.add.open) return;
    var now = Date.now();
    $$('[data-sched-due]').forEach(function (row) {
      if (!row || !row.getAttribute) return;
      var due = Number(row.getAttribute('data-sched-due'));
      if (!Number.isFinite(due)) return;
      var el = row.querySelector('.xt-sched-count');
      if (!el) return;
      var remaining = due - now;
      el.textContent = remaining > 0 ? ('in ' + formatSchedCountdown(remaining)) : 'executing\u2026';
      row.classList.toggle('is-soon', remaining > 0 && remaining <= 10000);
    });
  }

  function renderScheduledBuys() {
    var els = SIM.addEls;
    if (!els || !els.schedList) return;
    var list = scheduledBuysList();
    if (els.schedCount) els.schedCount.textContent = String(list.length);
    if (els.schedHead) els.schedHead.hidden = list.length === 0;
    clearNode(els.schedList);
    if (!list.length) {
      els.schedList.hidden = true;
      return;
    }
    els.schedList.hidden = false;
    list.forEach(function (sb) {
      var ticker = assetTicker(sb.assetName) || tickerForRawAsset(sb.assetName) || String(sb.assetName || '').toUpperCase();
      var dueMs = new Date(sb.dueAt).getTime();
      var row = h('div', { class: 'xt-sched-row', 'data-sched-id': String(sb.id), 'data-sched-due': String(dueMs) },
        coinBadge(sb.assetName, 'xt-coin-badge--xs'),
        h('div', { class: 'xt-sched-main' },
          h('div', { class: 'xt-sched-title' },
            h('span', { class: 'xt-sched-asset' }, assetDisplayName(sb.assetName) || ticker),
            h('span', { class: 'xt-sched-amt' }, '+' + amountToString(Number(sb.units) || 0) + ' ' + ticker)
          ),
          h('div', { class: 'xt-sched-sub' }, fmtUsd(Number(sb.usd) || 0) + ' \u00b7 due ' + formatSchedDue(sb.dueAt))
        ),
        h('span', { class: 'xt-sched-count' }, ''),
        h('button', {
          type: 'button', class: 'xt-btn xt-btn--sm2 xt-btn--danger-ghost xt-sched-cancel', 'data-sched-cancel': String(sb.id),
          title: 'Cancel this scheduled buy',
          onclick: function () { cancelScheduledBuy(sb.id); }
        }, 'Cancel')
      );
      els.schedList.appendChild(row);
    });
    updateScheduledCountdowns();
  }

  function cancelScheduledBuy(id) {
    if (!id) return;
    setBuyMessage('', false);
    simAction('cancelScheduledBuy', { id: String(id) }).then(function (res) {
      if (!res || !res.ok) {
        setBuyMessage((res && res.error) || 'Could not cancel the scheduled buy.', true);
        return;
      }
      setBuyMessage('Scheduled buy canceled.', false);
      if (SIM.add.open) renderTools();
    });
  }

  function updateBuyPreview() {
    var els = SIM.addEls;
    if (!els || !els.buyPreview) return;
    var q = buyQuote();
    var delayMs = buyDelayMs();
    var delayed = delayMs > 0;
    var delayTooLong = delayMs > MAX_SCHEDULE_DELAY_MS;
    if (els.buyDelayTag) {
      els.buyDelayTag.textContent = delayTooLong ? 'max 30 days' : (delayed ? ('in ' + formatDelayDuration(delayMs)) : 'Buy now');
      els.buyDelayTag.classList.toggle('is-delayed', delayed && !delayTooLong);
      els.buyDelayTag.classList.toggle('is-error', delayTooLong);
    }
    clearNode(els.buyPreview);
    if (els.buyBtn) {
      els.buyBtn.disabled = !!SIM.buyBusy || !q.ok || delayTooLong;
      els.buyBtn.textContent = SIM.buyBusy
        ? (delayed ? 'Scheduling\u2026' : 'Buying\u2026')
        : (delayTooLong ? 'Delay too long' : (delayed ? 'Schedule Buy' : 'Buy & Add'));
    }
    if (q.empty) {
      els.buyPreview.className = 'xt-buy-preview is-empty';
      els.buyPreview.appendChild(h('span', null, 'Enter USD to see the exact coin amount'));
      return;
    }
    if (!q.ok) {
      els.buyPreview.className = 'xt-buy-preview is-error';
      els.buyPreview.appendChild(h('span', null, q.error || 'Enter a USD amount.'));
      return;
    }
    if (delayTooLong) {
      els.buyPreview.className = 'xt-buy-preview is-error';
      els.buyPreview.appendChild(h('span', null, 'Delay cannot be longer than 30 days.'));
      return;
    }
    els.buyPreview.className = 'xt-buy-preview is-ready';
    var priceText = fmtUsd(q.price, q.price < 0.01 ? 4 : 2);
    els.buyPreview.appendChild(h('div', { class: 'xt-buy-conv' },
      h('span', { class: 'xt-buy-conv-label' }, 'You get'),
      coinBadge(q.assetName, 'xt-coin-badge--xs'),
      h('span', { class: 'xt-buy-conv-amt', id: 'xt-buy-units', title: amountToString(q.units) + ' ' + q.ticker }, '+' + amountToString(q.units) + ' ' + q.ticker),
      h('span', { class: 'xt-buy-conv-sub' }, 'at ' + priceText + ' per ' + q.ticker + (q.custom ? ' \u00b7 simulation price' : '') +
        (delayed ? ' \u00b7 scheduled in ' + formatDelayDuration(delayMs) : ''))
    ));
  }

  function executeBuy() {
    var els = SIM.addEls;
    if (!els || !SIM.state || SIM.buyBusy) return;
    var delayMs = buyDelayMs();
    if (delayMs > MAX_SCHEDULE_DELAY_MS) {
      setBuyMessage('Delay cannot be longer than 30 days.', true);
      return;
    }
    var delayed = delayMs > 0;
    var q = buyQuote();
    if (!q.ok) {
      if (!q.empty) setBuyMessage(q.error || 'Enter a valid USD amount.', true);
      return;
    }
    SIM.buyBusy = true;
    setBuyMessage('', false);
    updateBuyPreview();
    var buyAccount = activeWalletAccountId();
    var payload = delayed
      ? { assetName: q.assetName, usd: q.usd, units: q.units, price: q.price, delayMs: delayMs, walletAccount: buyAccount }
      : { assetName: q.assetName, usd: q.usd, units: q.units, note: 'Bought for ' + fmtUsd(q.usd), walletAccount: buyAccount };
    simAction(delayed ? 'scheduleBuy' : 'buyAsset', payload).then(function (res) {
      SIM.buyBusy = false;
      if (!res || !res.ok) {
        updateBuyPreview();
        setBuyMessage((res && res.error) || (delayed ? 'Could not schedule the buy.' : 'Could not complete the buy.'), true);
        return;
      }
      if (delayed) {
        var sb = res.scheduledBuy || {};
        if (els.buyUsdInput) els.buyUsdInput.value = '';
        if (els.buyDelayInput) els.buyDelayInput.value = '0';
        updateBuyPreview();
        if (SIM.add.open) {
          updateChrome();
          renderTools();
          updateAddUsd();
        }
        setBuyMessage('Scheduled: buying ' + amountToString(Number(sb.units) || q.units) + ' ' + q.ticker + ' for ' + fmtUsd(Number(sb.usd) || q.usd) +
          ' in ' + formatDelayDuration(delayMs) + '. It will run automatically when the countdown ends.', false);
        return;
      }
      var tx = res.transaction || {};
      var boughtName = tx.assetName || q.assetName;
      var boughtAmt = Number(tx.amount) || q.units;
      var boughtTicker = assetTicker(boughtName) || q.ticker;
      if (els.buyUsdInput) els.buyUsdInput.value = '';
      updateBuyPreview();
      if (SIM.add.open) {
        updateChrome();
        renderTxList();
        renderOverview();
        renderTools();
        updateAddUsd();
      }
      try {
        if (SIM.notify.sound !== false) playSimSound('receive');
        if (SIM.notify.toast !== false) {
          notifyIncoming('Bought', { assetName: boughtName, amount: boughtAmt });
        }
      } catch (e) { /* ignore buy notification errors */ }
      setBuyMessage('Bought ' + amountToString(boughtAmt) + ' ' + boughtTicker + ' for ' + fmtUsd(q.usd) +
        ' \u2014 added to holdings and logged as Bought.', false);
    });
  }

  /* ---- Wallet age & fake history ----------------------------------------- */

  function setAgeMessage(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.ageMsg) return;
    if (!message) {
      els.ageMsg.hidden = true;
      els.ageMsg.textContent = '';
      els.ageMsg.classList.remove('is-error', 'is-ok');
      return;
    }
    els.ageMsg.hidden = false;
    els.ageMsg.textContent = String(message);
    els.ageMsg.classList.toggle('is-error', !!isError);
    els.ageMsg.classList.toggle('is-ok', !isError);
  }

  function localDateInputValue(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function ageChosenIso() {
    var els = SIM.addEls;
    var raw = els && els.ageDateInput ? String(els.ageDateInput.value || '').trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    var parts = raw.split('-');
    var y = Number(parts[0]);
    var m = Number(parts[1]);
    var d = Number(parts[2]);
    if (!(y >= 1970 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    var dt = new Date(y, m - 1, d, 12, 0, 0, 0);
    if (isNaN(dt.getTime())) return null;
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
    return dt.toISOString();
  }

  function formatAgeSpan(ms) {
    if (!(ms > 0)) return 'just created';
    var days = ms / 86400000;
    if (days < 1) return Math.max(1, Math.round(ms / 3600000)) + 'h';
    if (days < 60) return Math.round(days) + 'd';
    var years = days / 365.25;
    if (years >= 1) return (Math.floor(years * 10) / 10) + ' years';
    return Math.round(days / 30.44) + ' months';
  }

  function updateAgeSummaryLine() {
    var els = SIM.addEls;
    if (!els || !els.ageSummary || !SIM.state) return;
    var st = SIM.state;
    var savedIso = st.walletCreatedAt || st.createdAt || new Date().toISOString();
    var savedMs = new Date(savedIso).getTime();
    var chosenIso = ageChosenIso();
    var chosenMs = chosenIso ? new Date(chosenIso).getTime() : savedMs;
    var txs = allTransactions('*').filter(function (t) { return t && t.status !== 'pending'; });
    var oldest = Infinity;
    var newest = -Infinity;
    var buys = 0;
    var swaps = 0;
    var scan = function (v) {
      var ms = new Date(v).getTime();
      if (!Number.isFinite(ms)) return;
      if (ms < oldest) oldest = ms;
      if (ms > newest) newest = ms;
    };
    txs.forEach(function (t) {
      scan(t.date);
      if (t.kind === 'swap') swaps++;
      else if (t.kind === 'buy') buys++;
    });
    allWalletAccountIds(currentStoreState()).forEach(function (id) {
      (accountLedger(st, id).stakingEvents || []).forEach(function (ev) { if (ev) scan(ev.date); });
    });
    var bits = [];
    if (Number.isFinite(savedMs)) bits.push('Wallet age: ' + formatAgeSpan(Date.now() - savedMs));
    if (chosenIso && Number.isFinite(chosenMs) && Math.abs(chosenMs - savedMs) > 12 * 3600 * 1000) {
      bits.push('Selected: ' + formatAgeSpan(Date.now() - chosenMs) + ' (not saved)');
    }
    if (Number.isFinite(oldest)) bits.push('Oldest tx: ' + new Date(oldest).toISOString().slice(0, 10));
    if (Number.isFinite(newest)) bits.push('Newest tx: ' + new Date(newest).toISOString().slice(0, 10));
    bits.push(txs.length + ' tx' + (txs.length === 1 ? '' : 's'));
    if (Number.isFinite(oldest) && Number.isFinite(newest) && txs.length > 1) {
      var spanMonths = (newest - oldest) / (30.44 * 86400000);
      if (spanMonths >= 0.9) {
        var perMonth = txs.length / spanMonths;
        bits.push('~' + (perMonth >= 10 ? String(Math.round(perMonth)) : perMonth.toFixed(1)) + '/month');
      }
    }
    if (buys) bits.push(buys + ' buy' + (buys === 1 ? '' : 's'));
    if (swaps) bits.push(swaps + ' swap' + (swaps === 1 ? '' : 's'));
    var total = portfolioTotalUsdAll();
    if (total > 0) bits.push('Holdings: ' + fmtUsd(total));
    els.ageSummary.textContent = bits.join(' \u00b7 ');
  }

  function renderAgeCard() {
    var els = SIM.addEls;
    if (!els || !els.ageDateInput || !SIM.state) return;
    var savedIso = SIM.state.walletCreatedAt || SIM.state.createdAt || new Date().toISOString();
    if (SIM.age.draftDate) {
      if (document.activeElement !== els.ageDateInput) els.ageDateInput.value = SIM.age.draftDate;
    } else if (document.activeElement !== els.ageDateInput) {
      els.ageDateInput.value = localDateInputValue(savedIso);
    }
    if (els.ageGenBtn) els.ageGenBtn.disabled = !!SIM.age.busy;
    if (els.ageOlderBtn) els.ageOlderBtn.disabled = !!SIM.age.busy;
    if (els.ageSaveBtn) els.ageSaveBtn.disabled = !!SIM.age.busy;
    (els.agePresetBtns || []).forEach(function (b) { b.disabled = !!SIM.age.busy; });
    updateAgeSummaryLine();
  }

  function applyAgePreset(years) {
    if (SIM.age.busy) return;
    var els = SIM.addEls;
    var now = new Date();
    var d = new Date(now.getFullYear() - years, now.getMonth(), now.getDate(), 12, 0, 0, 0);
    if (d.getDate() !== now.getDate()) d = new Date(now.getFullYear() - years, now.getMonth(), now.getDate() - 1, 12, 0, 0, 0);
    var val = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    SIM.age.draftDate = val;
    if (els && els.ageDateInput) els.ageDateInput.value = val;
    saveWalletAgeDate(d.toISOString(), years + (years === 1 ? ' year ago' : ' years ago'));
  }

  function saveWalletAgeDate(isoOverride, label) {
    if (SIM.age.busy) return;
    var els = SIM.addEls;
    var iso = isoOverride || ageChosenIso();
    if (!iso) { setAgeMessage('Pick a valid wallet creation date first.', true); return; }
    var ms = new Date(iso).getTime();
    if (ms > Date.now() + 24 * 3600 * 1000) { setAgeMessage('Creation date cannot be in the future.', true); return; }
    SIM.age.busy = true;
    renderAgeCard();
    simAction('setWalletCreatedAt', { createdAt: iso }).then(function (res) {
      SIM.age.busy = false;
      if (!res || !res.ok) {
        renderAgeCard();
        setAgeMessage((res && res.error) || 'Could not save the creation date.', true);
        return;
      }
      SIM.age.draftDate = '';
      if (res.state) SIM.state = res.state;
      renderAgeCard();
      if (els && els.ageDateInput) els.ageDateInput.value = localDateInputValue(res.walletCreatedAt || iso);
      setAgeMessage('Wallet creation date saved' + (label ? ' (' + label + ')' : '') + '. Use Generate Fake History to rebuild the chart, or Make Picture Older to stretch existing history.', false);
    });
  }

  function collectAgeAssetMaps() {
    var tickers = {};
    var prices = {};
    var names = [];
    var st = SIM.state || {};
    var addName = function (n) {
      if (!n || n === CASH_NAME || names.indexOf(n) !== -1) return;
      names.push(n);
    };
    allWalletAccountIds(currentStoreState()).forEach(function (id) {
      var ledger = accountLedger(st, id);
      Object.keys(ledger.holdings || {}).forEach(function (n) {
        if (num(ledger.holdings[n], 0) > 0) addName(n);
      });
      Object.keys(ledger.staking || {}).forEach(function (n) {
        if (ledger.staking[n] && num(ledger.staking[n].staked, 0) > 0) addName(n);
      });
    });
    names.forEach(function (name) {
      var tick = tickerForRawAsset(name) || assetTicker(name) || '';
      if (!tick) tick = String(name).split('_')[0].toUpperCase();
      tickers[name] = tick;
      var pm = assetPriceMeta(name);
      if (pm.price !== null && pm.price > 0) prices[name] = pm.price;
    });
    return { tickers: tickers, prices: prices };
  }

  function refreshAfterAgeEdit(state) {
    if (state) SIM.state = state;
    SIM.add.txLimit = 200;
    syncBalanceInputs(true);
    renderTxList();
    updateChrome();
    renderOverview();
    renderTools();
    updateSwapPreview();
    updateStakeForm();
    renderStakingPositions();
    refreshStakingLive();
    applyAll(true);
  }

  function generateFakeHistory() {
    if (SIM.age.busy) return;
    var els = SIM.addEls;
    if (!els) return;
    var iso = ageChosenIso();
    if (!iso) { setAgeMessage('Pick the wallet creation date first.', true); return; }
    if (new Date(iso).getTime() > Date.now() - 2 * 86400000) {
      setAgeMessage('Pick a creation date at least 2 days in the past \u2014 use a preset like 1Y or 3Y.', true);
      return;
    }
    var count = Math.round(Number(els.ageCountInput ? els.ageCountInput.value : 200));
    if (!Number.isFinite(count)) count = 200;
    count = Math.max(4, Math.min(3000, count));
    if (els.ageCountInput) els.ageCountInput.value = String(count);
    var replace = !!(els.ageReplaceInput && els.ageReplaceInput.checked);
    var maps = collectAgeAssetMaps();
    if (!Object.keys(maps.tickers).length) {
      setAgeMessage('Add a coin balance first \u2014 fake history ends at your current holdings.', true);
      return;
    }
    SIM.age.busy = true;
    renderAgeCard();
    setAgeMessage('Generating backdated history (minimum ' + count + ' transactions)\u2026', false);
    simAction('generateHistory', {
      createdAt: iso,
      count: count,
      replace: replace,
      assetTickers: maps.tickers,
      assetPrices: maps.prices,
      walletAccount: activeWalletAccountId()
    }).then(function (res) {
      SIM.age.busy = false;
      if (!res || !res.ok) {
        renderAgeCard();
        setAgeMessage((res && res.error) || 'Could not generate history.', true);
        return;
      }
      SIM.age.draftDate = '';
      refreshAfterAgeEdit(res.state);
      setAgeMessage('Generated ' + res.generated + ' transactions (' + res.buys + ' buys, ' + res.receives + ' receives, ' + res.swaps + ' swaps) from ' +
        String(res.fromDate).slice(0, 10) + ' to ' + String(res.toDate).slice(0, 10) +
        (res.avgPerMonth ? ' \u00b7 ~' + res.avgPerMonth + '/month' : '') +
        '. Every month gets several transactions, with extra in the last 12 months. The native Portfolio chart should now start near zero.', false);
    });
  }

  function makePictureOlder() {
    if (SIM.age.busy) return;
    var els = SIM.addEls;
    if (!els) return;
    var iso = ageChosenIso();
    if (!iso) { setAgeMessage('Pick the wallet creation date first.', true); return; }
    if (new Date(iso).getTime() > Date.now() - 2 * 86400000) {
      setAgeMessage('Pick a creation date at least 2 days in the past \u2014 use a preset like 1Y or 3Y.', true);
      return;
    }
    var maps = collectAgeAssetMaps();
    SIM.age.busy = true;
    renderAgeCard();
    setAgeMessage('Stretching existing history back to ' + localDateInputValue(iso) + '\u2026', false);
    simAction('stretchHistoryDates', { createdAt: iso, assetTickers: maps.tickers }).then(function (res) {
      SIM.age.busy = false;
      if (!res || !res.ok) {
        renderAgeCard();
        setAgeMessage((res && res.error) || 'Could not stretch history.', true);
        return;
      }
      SIM.age.draftDate = '';
      refreshAfterAgeEdit(res.state);
      setAgeMessage('Stretched ' + res.moved + ' transactions back to ' + localDateInputValue(iso) + ' (oldest was ' +
        String(res.oldestBefore).slice(0, 10) + '). The chart now spans the wallet\u2019s full age.', false);
    });
  }

  /* ---- Simulation price editor ------------------------------------------- */

  function assetNameForTicker(ticker) {
    var t = normalizeOverrideTicker(ticker);
    if (!t) return '';
    for (var i = 0; i < RAW_ASSETS.length; i++) {
      if (normalizeOverrideTicker(RAW_ASSETS[i].ticker) === t) return RAW_ASSETS[i].name;
    }
    var assets = getAssets();
    var keys = Object.keys(assets);
    for (var j = 0; j < keys.length; j++) {
      var a = assets[keys[j]];
      if (!a) continue;
      if (normalizeOverrideTicker(a.ticker) === t || normalizeOverrideTicker(a.displayTicker) === t) return keys[j];
    }
    return t;
  }

  function setPriceMessage(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.priceMsg) return;
    if (!message) {
      els.priceMsg.hidden = true;
      els.priceMsg.textContent = '';
      els.priceMsg.classList.remove('is-error', 'is-ok');
      return;
    }
    els.priceMsg.hidden = false;
    els.priceMsg.textContent = String(message);
    els.priceMsg.classList.toggle('is-error', !!isError);
    els.priceMsg.classList.toggle('is-ok', !isError);
  }

  function selectedPriceInfo() {
    var els = SIM.addEls;
    var name = els && els.priceAssetSel ? els.priceAssetSel.value : '';
    return { name: name, ticker: tickerForRawAsset(name) || assetTicker(name) || '' };
  }

  function prefillPriceEditor() {
    var els = SIM.addEls;
    if (!els || !els.priceAssetSel) return;
    var info = selectedPriceInfo();
    var ov = overrideForTicker(info.ticker);
    if (els.priceOverridePrice) els.priceOverridePrice.value = ov ? String(ov.price) : '';
    if (els.priceOverrideChange) els.priceOverrideChange.value = ov ? String(ov.change24) : '';
    updatePriceEditorMeta();
  }

  function renderPriceOverridesList() {
    var els = SIM.addEls;
    if (!els || !els.priceOverridesList) return;
    clearNode(els.priceOverridesList);
    var keys = Object.keys(SIM.priceOverrides || {}).sort();
    var shown = 0;
    keys.forEach(function (ticker) {
      var ov = overrideForTicker(ticker);
      if (!ov || !SIM.priceOverrides[ticker]) return;
      shown++;
      var name = assetNameForTicker(ticker);
      els.priceOverridesList.appendChild(h('div', { class: 'xt-pe-chip', 'data-override-ticker': ticker },
        coinBadge(name, 'xt-coin-badge--xs'),
        h('span', { class: 'xt-pe-chip-main' },
          h('span', { class: 'xt-pe-chip-ticker' }, ticker),
          h('span', { class: 'xt-pe-chip-price' }, fmtUsd(ov.price, ov.price < 0.01 ? 4 : 2)),
          h('span', { class: 'xt-pe-chip-chg ' + (ov.change24 > 0 ? 'is-up' : (ov.change24 < 0 ? 'is-down' : 'is-flat')) }, formatChangePct(ov.change24))
        ),
        iconButton('x', 'Clear ' + ticker + ' simulation price', 'xt-pe-chip-x', function () { removePriceOverride(ticker); })
      ));
    });
    if (!shown) {
      els.priceOverridesList.appendChild(h('div', { class: 'xt-pe-empty' }, 'No simulation overrides \u2014 every coin follows live market data.'));
    }
  }

  function updatePriceEditorMeta() {
    var els = SIM.addEls;
    if (!els || !els.priceAssetSel) return;
    var info = selectedPriceInfo();
    var ov = overrideForTicker(info.ticker);
    var liveLookup = info.name === CASH_NAME ? null : rawMarketLookup(info.ticker);
    var livePrice = liveLookup ? num(liveLookup.entry.price) : null;
    var liveChg = liveLookup ? num(liveLookup.entry.change24, 0) : 0;
    if (els.priceOverridePrice) {
      els.priceOverridePrice.placeholder = livePrice !== null && livePrice > 0 ? formatUsdValueLabel(livePrice) : 'Price in USD';
    }
    if (els.priceOverrideChange) {
      var chgText = (liveChg > 0 ? '+' : '') + liveChg.toFixed(2) + '%';
      els.priceOverrideChange.placeholder = liveLookup ? chgText : '24h % (optional)';
    }
    if (els.priceLive) {
      clearNode(els.priceLive);
      if (livePrice !== null && livePrice > 0) {
        els.priceLive.appendChild(h('span', { class: 'xt-pe-live-item' },
          'Live: ' + fmtUsd(livePrice, livePrice < 0.01 ? 4 : 2) + ' ' + info.ticker + ' \u00b7 ' + formatChangePct(liveChg) + ' 24h'));
      } else {
        els.priceLive.appendChild(h('span', { class: 'xt-pe-live-item is-muted' },
          'No live price for ' + (info.ticker || info.name) + ' yet'));
      }
      if (ov) {
        els.priceLive.appendChild(h('span', { class: 'xt-pe-live-item is-custom' },
          'Simulation: ' + fmtUsd(ov.price, ov.price < 0.01 ? 4 : 2) + ' ' + info.ticker + ' \u00b7 ' + formatChangePct(ov.change24) + ' 24h'));
      }
    }
    if (els.priceClearBtn) els.priceClearBtn.disabled = !ov;
    renderPriceOverridesList();
  }

  function refreshAfterOverrideChange() {
    refreshPriceOverrides();
    var els = SIM.addEls;
    if (SIM.add.open) renderAddDynamic();
    if (els) updatePriceEditorMeta();
  }

  function applyPriceEditor() {
    var els = SIM.addEls;
    if (!els) return;
    var info = selectedPriceInfo();
    if (!info.ticker) {
      setPriceMessage('Select a coin first.', true);
      return;
    }
    var rawP = String(els.priceOverridePrice ? els.priceOverridePrice.value : '').replace(/,/g, '').trim();
    var p = parseAmount(rawP);
    if (!rawP || !Number.isFinite(p) || !(p > 0)) {
      setPriceMessage('Enter a simulation price greater than 0 for ' + info.ticker + '.', true);
      try { els.priceOverridePrice.focus(); } catch (e) { /* ignore */ }
      return;
    }
    if (p > 1e15) {
      setPriceMessage('That price is too large.', true);
      return;
    }
    var rawC = String(els.priceOverrideChange ? els.priceOverrideChange.value : '')
      .replace(/,/g, '').replace(/%/g, '').trim();
    var c = 0;
    if (rawC !== '') {
      c = Number(rawC);
      if (!Number.isFinite(c) || Math.abs(c) > 1e8) {
        setPriceMessage('Enter a valid 24h % such as 2.5 or -1.25, or leave it blank.', true);
        try { els.priceOverrideChange.focus(); } catch (e2) { /* ignore */ }
        return;
      }
    }
    var saved = setPriceOverride(info.ticker, p, c);
    if (!saved) {
      setPriceMessage('Could not save that simulation price.', true);
      return;
    }
    refreshAfterOverrideChange();
    prefillPriceEditor();
    setPriceMessage('Applied simulation price: 1 ' + info.ticker + ' = ' + fmtUsd(saved.price, saved.price < 0.01 ? 4 : 2) +
      ' (' + formatChangePct(saved.change24) + ' 24h). Totals, charts, rates and conversions now follow it.', false);
  }

  function clearPriceEditor() {
    var els = SIM.addEls;
    if (!els) return;
    var info = selectedPriceInfo();
    if (!info.ticker) return;
    if (!overrideForTicker(info.ticker)) {
      setPriceMessage(info.ticker + ' is already using live market pricing.', false);
      return;
    }
    clearPriceOverride(info.ticker);
    refreshAfterOverrideChange();
    prefillPriceEditor();
    setPriceMessage('Cleared simulation price for ' + info.ticker + ' \u2014 back to live market pricing.', false);
  }

  function removePriceOverride(ticker) {
    var t = normalizeOverrideTicker(ticker);
    if (!t) return;
    if (!clearPriceOverride(t)) return;
    refreshAfterOverrideChange();
    var els = SIM.addEls;
    if (els && selectedPriceInfo().ticker === t) prefillPriceEditor();
    if (els) updatePriceEditorMeta();
    setPriceMessage('Removed ' + t + ' override \u2014 live market pricing restored.', false);
  }

  /* ---- Notification toggles ---------------------------------------------- */

  function renderNotifySettings() {
    var els = SIM.addEls;
    if (!els || !els.notifyBtns) return;
    Object.keys(els.notifyBtns).forEach(function (id) {
      var btn = els.notifyBtns[id];
      if (!btn) return;
      var on = SIM.notify[id] !== false;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
      btn.title = (on ? 'On' : 'Off') + ' \u2014 click to turn ' + (on ? 'off' : 'on');
    });
  }

  function toggleNotifySetting(id) {
    if (id !== 'sound' && id !== 'toast') return;
    SIM.notify[id] = SIM.notify[id] === false;
    saveNotifySettings();
    renderNotifySettings();
    var label = id === 'sound' ? 'receive sound' : 'top-right receiving popup';
    setToolsMessage((SIM.notify[id] ? 'Enabled ' : 'Disabled ') + label + '.', false);
  }

  /* ---- Shared tool selects ----------------------------------------------- */

  function syncToolAssetSelect(sel, fallback) {
    if (!sel) return;
    var sig = RAW_ASSETS.map(function (a) { return a.name + '\u0001' + a.label + '\u0001' + a.ticker; }).join('\u0002');
    if (sel.getAttribute('data-xt-sig') !== sig) {
      var keep = sel.value || '';
      clearNode(sel);
      buildAssetSelect(sel);
      if (RAW_BY_NAME[keep]) sel.value = keep;
      else if (RAW_BY_NAME[fallback]) sel.value = fallback;
      else if (RAW_ASSETS[0]) sel.value = RAW_ASSETS[0].name;
      sel.setAttribute('data-xt-sig', sig);
    } else if (!RAW_BY_NAME[sel.value] && RAW_ASSETS.length) {
      sel.value = RAW_BY_NAME[fallback] ? fallback : RAW_ASSETS[0].name;
    }
  }

  /* ---- Swap & Staking (simulated) ---------------------------------------- */

  function rawAssetTicker(name) {
    return tickerForRawAsset(name) || assetTicker(name) || name || '';
  }

  function rawAssetLabel(name) {
    return assetDisplayName(name) || name || '';
  }

  // Reward amounts show extra decimals so tiny accruals visibly tick even for
  // small staking positions.
  function formatReward(n) {
    var v = Math.max(0, num(n, 0));
    if (!(v > 0)) return '0';
    var digits = v >= 1 ? 8 : (v >= 0.0001 ? 10 : 12);
    var s = v.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '');
    return s || '0';
  }

  function formatSwapRate(v) {
    var n = Number(v);
    if (!Number.isFinite(n) || !(n > 0)) return '0';
    if (n >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    if (n >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
    return n.toLocaleString('en-US', { maximumSignificantDigits: 6 });
  }

  function isStakeable(name) {
    return stakeApyFor(name) > 0 && !!RAW_BY_NAME[name];
  }

  function defaultStakeAssetName() {
    if (isStakeable('solana')) return 'solana';
    if (isStakeable('ethereum')) return 'ethereum';
    var list = stakeAssetsList();
    return list.length ? list[0].name : '';
  }

  function stakeSelectSig() {
    return stakeAssetsList().map(function (a) {
      return a.name + '\u0001' + a.label + '\u0001' + a.ticker + '\u0001' + stakeApyFor(a.name);
    }).join('\u0002');
  }

  function buildStakeSelect(sel) {
    if (!sel) return;
    clearNode(sel);
    stakeAssetsList().forEach(function (a) {
      sel.appendChild(h('option', { value: a.name }, a.label + ' (' + a.ticker + ') \u00b7 ' + stakeApyFor(a.name).toFixed(1) + '% APY'));
    });
    sel.setAttribute('data-xt-sig', stakeSelectSig());
  }

  function syncStakeAssetSelect(sel, fallback) {
    if (!sel) return;
    var sig = stakeSelectSig();
    if (sel.getAttribute('data-xt-sig') !== sig) {
      var keep = sel.value || '';
      buildStakeSelect(sel);
      if (isStakeable(keep)) sel.value = keep;
      else if (isStakeable(fallback)) sel.value = fallback;
      else sel.value = defaultStakeAssetName();
    } else if (!isStakeable(sel.value)) {
      sel.value = isStakeable(fallback) ? fallback : defaultStakeAssetName();
    }
  }

  function setSwapMessage(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.swapMsg) return;
    if (!message) {
      els.swapMsg.hidden = true;
      els.swapMsg.textContent = '';
      els.swapMsg.classList.remove('is-error', 'is-ok');
      return;
    }
    els.swapMsg.hidden = false;
    els.swapMsg.textContent = String(message);
    els.swapMsg.classList.toggle('is-error', !!isError);
    els.swapMsg.classList.toggle('is-ok', !isError);
  }

  function swapQuote() {
    var els = SIM.addEls;
    var out = {
      ok: false, empty: true, error: '',
      fromAsset: '', toAsset: '', fromTicker: '', toTicker: '', fromLabel: '', toLabel: '',
      fromPrice: null, toPrice: null, fromAmount: 0, toAmount: 0, toUsd: 0, usd: 0, rate: 0,
      available: 0, custom: false
    };
    if (!els || !els.swapFromSel || !els.swapToSel) return out;
    var fromAsset = els.swapFromSel.value || '';
    var toAsset = els.swapToSel.value || '';
    out.fromAsset = fromAsset;
    out.toAsset = toAsset;
    out.fromTicker = rawAssetTicker(fromAsset);
    out.toTicker = rawAssetTicker(toAsset);
    out.fromLabel = rawAssetLabel(fromAsset);
    out.toLabel = rawAssetLabel(toAsset);
    var fromPm = assetPriceMeta(fromAsset);
    var toPm = assetPriceMeta(toAsset);
    out.fromPrice = fromPm.price;
    out.toPrice = toPm.price;
    out.custom = !!(fromPm.custom || toPm.custom);
    out.available = holdingOf(fromAsset);
    if (fromAsset && toAsset && fromAsset !== toAsset &&
        out.fromPrice !== null && out.fromPrice > 0 && out.toPrice !== null && out.toPrice > 0) {
      out.rate = out.fromPrice / out.toPrice;
    }
    var raw = String(els.swapFromInput ? els.swapFromInput.value : '').replace(/,/g, '').trim();
    if (raw === '') return out;
    out.empty = false;
    if (!fromAsset || !toAsset) { out.error = 'Choose both assets to swap.'; return out; }
    if (fromAsset === toAsset) { out.error = 'Choose two different assets to swap.'; return out; }
    var fromAmount = parseAmount(raw);
    if (!Number.isFinite(fromAmount) || !(fromAmount > 0)) { out.error = 'Enter an amount greater than zero.'; return out; }
    if (fromAmount > 1e15) { out.error = 'That swap amount is too large.'; return out; }
    out.fromAmount = fromAmount;
    if (out.fromPrice === null || !(out.fromPrice > 0)) { out.error = 'Waiting for a live price for ' + out.fromTicker + '\u2026'; return out; }
    if (out.toPrice === null || !(out.toPrice > 0)) { out.error = 'Waiting for a live price for ' + out.toTicker + '\u2026'; return out; }
    out.usd = fromAmount * out.fromPrice;
    var toAmount = Math.round((out.usd / out.toPrice) * 1e8) / 1e8;
    if (!(toAmount > 0)) { out.error = 'That swap amount is too small.'; return out; }
    if (toAmount > 1e15) { out.error = 'That swap output is too large.'; return out; }
    out.toAmount = toAmount;
    out.toUsd = toAmount * out.toPrice;
    if (fromAmount > out.available + 1e-9) {
      out.error = 'Insufficient ' + out.fromTicker + ' balance. You have ' + amountToString(out.available) + ' ' + out.fromTicker + '.';
      return out;
    }
    out.ok = true;
    return out;
  }

  function swapRateLine(q) {
    if (!(q.rate > 0) || !q.fromTicker || !q.toTicker) return '';
    return '1 ' + q.fromTicker + ' \u2248 ' + formatSwapRate(q.rate) + ' ' + q.toTicker +
      ' \u00b7 1 ' + q.toTicker + ' \u2248 ' + formatSwapRate(1 / q.rate) + ' ' + q.fromTicker +
      (q.custom ? ' \u00b7 simulation price' : ' \u00b7 live rate');
  }

  function updateSwapPreview() {
    var els = SIM.addEls;
    if (!els || !els.swapFromInput) return;
    var q = swapQuote();
    paintCoinBadge(els.swapFromDot, q.fromAsset);
    paintCoinBadge(els.swapToDot, q.toAsset);
    paintCoinBadge(els.swapSumPayDot, q.fromAsset);
    paintCoinBadge(els.swapSumGetDot, q.toAsset);
    if (els.swapFromUnit) els.swapFromUnit.textContent = q.fromTicker || '\u2014';
    if (els.swapToUnit) els.swapToUnit.textContent = q.toTicker || '\u2014';
    if (els.swapFromBal) {
      els.swapFromBal.textContent = 'Balance: ' + amountToString(q.available) + ' ' + (q.fromTicker || '');
    }
    if (els.swapToBal) {
      els.swapToBal.textContent = 'Balance: ' + amountToString(holdingOf(q.toAsset)) + ' ' + (q.toTicker || '');
    }
    var quoted = q.rate > 0 && q.fromAmount > 0;
    if (els.swapToAmt) els.swapToAmt.textContent = quoted && q.toAmount > 0 ? amountToString(q.toAmount) : '0';
    if (els.swapToUsd) els.swapToUsd.textContent = quoted && q.toAmount > 0 ? ('\u2248 ' + fmtUsd(q.toUsd)) : '';
    if (els.swapRate) {
      var rateText = '';
      if (q.ok) rateText = swapRateLine(q);
      else if (q.empty) {
        rateText = q.rate > 0
          ? '1 ' + q.fromTicker + ' \u2248 ' + formatSwapRate(q.rate) + ' ' + q.toTicker + ' \u00b7 enter an amount to swap'
          : 'Enter an amount to see the live swap rate.';
      } else if (q.rate > 0) {
        rateText = q.error + ' \u00b7 1 ' + q.fromTicker + ' \u2248 ' + formatSwapRate(q.rate) + ' ' + q.toTicker;
      } else {
        rateText = q.error || 'Enter a valid amount to swap.';
      }
      els.swapRate.textContent = rateText;
      els.swapRate.classList.toggle('is-error', !q.ok && !q.empty);
    }
    var hasPay = q.fromAmount > 0 && q.fromPrice !== null && q.fromPrice > 0;
    if (els.swapSumPayAmt) els.swapSumPayAmt.textContent = (q.fromAmount > 0 ? amountToString(q.fromAmount) : '0') + ' ' + (q.fromTicker || '');
    if (els.swapSumPayUsd) els.swapSumPayUsd.textContent = hasPay ? fmtUsd(q.fromAmount * q.fromPrice) : '\u2014';
    if (els.swapSumGetAmt) els.swapSumGetAmt.textContent = (q.toAmount > 0 ? amountToString(q.toAmount) : '0') + ' ' + (q.toTicker || '');
    if (els.swapSumGetUsd) els.swapSumGetUsd.textContent = q.toAmount > 0 && q.toPrice !== null && q.toPrice > 0 ? fmtUsd(q.toAmount * q.toPrice) : '\u2014';
    if (els.swapSumRate) els.swapSumRate.textContent = q.rate > 0 ? ('1 ' + q.fromTicker + ' = ' + formatSwapRate(q.rate) + ' ' + q.toTicker) : '\u2014';
    if (els.swapSumAvail) els.swapSumAvail.textContent = amountToString(q.available) + ' ' + (q.fromTicker || '') + ' available';
    if (els.swapSumSource) els.swapSumSource.textContent = q.custom ? 'Simulation override' : 'Live market';
    (els.swapPctBtns || []).forEach(function (b) {
      var pct = Number(b.getAttribute('data-pct')) || 0;
      b.disabled = !(q.available > 0);
      b.title = q.available > 0
        ? (pct >= 100 ? 'Swap the full ' + q.fromTicker + ' balance' : 'Swap ' + pct + '% of your ' + q.fromTicker + ' balance')
        : ('No ' + q.fromTicker + ' balance to swap');
    });
    if (els.swapBtn) {
      els.swapBtn.disabled = !!SIM.swapBusy || !q.ok;
      var lbl = els.swapBtn.querySelector('#xt-swap-btn-label');
      if (lbl) lbl.textContent = SIM.swapBusy ? 'Swapping\u2026' : (q.ok ? ('Swap ' + q.fromTicker + ' \u2192 ' + q.toTicker) : 'Swap');
    }
  }

  function executeSwap() {
    var els = SIM.addEls;
    if (!els || !SIM.state || SIM.swapBusy) return;
    var q = swapQuote();
    if (!q.ok) {
      if (!q.empty) setSwapMessage(q.error || 'Enter a valid amount to swap.', true);
      return;
    }
    SIM.swapBusy = true;
    setSwapMessage('', false);
    updateSwapPreview();
    var payload = {
      fromAsset: q.fromAsset,
      toAsset: q.toAsset,
      fromAmount: q.fromAmount,
      toAmount: q.toAmount,
      swapUsd: Math.round(q.usd * 100) / 100,
      fromLabel: q.fromLabel,
      toLabel: q.toLabel,
      note: 'Swapped ' + amountToString(q.fromAmount) + ' ' + q.fromTicker + ' \u2192 ' + amountToString(q.toAmount) + ' ' + q.toTicker,
      walletAccount: activeWalletAccountId()
    };
    simAction('swapAssets', payload).then(function (res) {
      SIM.swapBusy = false;
      if (!res || !res.ok) {
        updateSwapPreview();
        setSwapMessage((res && res.error) || 'Could not complete the simulated swap.', true);
        return;
      }
      if (els.swapFromInput) els.swapFromInput.value = '';
      updateSwapPreview();
      if (SIM.add.open) {
        updateChrome();
        renderTxList();
        renderOverview();
        renderTools();
        updateAddUsd();
      }
      setSwapMessage('Swapped ' + amountToString(q.fromAmount) + ' ' + q.fromTicker + ' \u2192 ' + amountToString(q.toAmount) + ' ' + q.toTicker + ' at the live rate. Both balances updated.', false);
    });
  }

  function setStakeMessage(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.stakeMsg) return;
    if (!message) {
      els.stakeMsg.hidden = true;
      els.stakeMsg.textContent = '';
      els.stakeMsg.classList.remove('is-error', 'is-ok');
      return;
    }
    els.stakeMsg.hidden = false;
    els.stakeMsg.textContent = String(message);
    els.stakeMsg.classList.toggle('is-error', !!isError);
    els.stakeMsg.classList.toggle('is-ok', !isError);
  }

  function stakeQuote() {
    var els = SIM.addEls;
    var out = {
      ok: false, empty: true, error: '', assetName: '', ticker: '', label: '',
      apy: 0, amount: 0, available: 0, staked: 0, price: null, usd: null, estYear: 0, estDay: 0
    };
    if (!els || !els.stakeAssetSel) return out;
    var assetName = els.stakeAssetSel.value || '';
    var apy = stakeApyFor(assetName);
    out.assetName = assetName;
    out.ticker = rawAssetTicker(assetName);
    out.label = rawAssetLabel(assetName);
    out.apy = apy;
    out.available = holdingOf(assetName);
    out.staked = stakedUnitsOf(assetName);
    out.price = assetPriceMeta(assetName).price;
    var raw = String(els.stakeInput ? els.stakeInput.value : '').replace(/,/g, '').trim();
    if (raw === '') return out;
    out.empty = false;
    if (!assetName) { out.error = 'Choose an asset to stake.'; return out; }
    if (!(apy > 0)) { out.error = 'Staking is not available for ' + (out.label || assetName) + '.'; return out; }
    var amount = parseAmount(raw);
    if (!Number.isFinite(amount) || !(amount > 0)) { out.error = 'Enter an amount greater than zero.'; return out; }
    if (amount > 1e15) { out.error = 'That staking amount is too large.'; return out; }
    out.amount = amount;
    if (out.price !== null && out.price > 0) out.usd = amount * out.price;
    out.estYear = amount * (apy / 100);
    out.estDay = out.estYear / 365;
    if (amount > out.available + 1e-9) {
      out.error = 'Insufficient spendable ' + out.ticker + ' balance. You have ' + amountToString(out.available) + ' ' + out.ticker +
        (out.staked > 0 ? ' available (' + amountToString(out.staked) + ' already staked).' : ' available.');
      return out;
    }
    out.ok = true;
    return out;
  }

  function updateStakeForm() {
    var els = SIM.addEls;
    if (!els || !els.stakeInput) return;
    var q = stakeQuote();
    paintCoinBadge(els.stakeDot, q.assetName);
    if (els.stakeApyChip) els.stakeApyChip.textContent = q.apy > 0 ? ('APY ' + q.apy.toFixed(1) + '%') : 'APY \u2014';
    if (els.stakeAvail) {
      els.stakeAvail.textContent = 'Available: ' + amountToString(q.available) + ' ' + (q.ticker || '') +
        (q.staked > 0 ? ' \u00b7 Staked: ' + amountToString(q.staked) + ' ' + (q.ticker || '') : '');
    }
    if (els.stakeUnit) els.stakeUnit.textContent = q.ticker || '\u2014';
    if (els.stakeUsd) els.stakeUsd.textContent = q.usd !== null ? ('\u2248 ' + fmtUsd(q.usd)) : '';
    if (els.stakeEst) {
      if (q.empty) {
        els.stakeEst.className = 'xt-stake-est';
        els.stakeEst.textContent = 'Enter an amount to preview estimated rewards.';
      } else if (!q.ok) {
        els.stakeEst.className = 'xt-stake-est is-error';
        els.stakeEst.textContent = q.error;
      } else {
        els.stakeEst.className = 'xt-stake-est is-ready';
        els.stakeEst.textContent = 'Est. rewards: +' + formatReward(q.estYear) + ' ' + q.ticker + '/year \u00b7 +' +
          formatReward(q.estDay) + ' ' + q.ticker + '/day at ' + q.apy.toFixed(1) + '% APY';
      }
    }
    (els.stakePctBtns || []).forEach(function (b) {
      var pct = Number(b.getAttribute('data-pct')) || 0;
      b.disabled = !(q.available > 0);
      b.title = q.available > 0
        ? (pct >= 100 ? 'Stake the full ' + q.ticker + ' balance' : 'Stake ' + pct + '% of your ' + q.ticker + ' balance')
        : ('No spendable ' + q.ticker + ' balance to stake');
    });
    if (els.stakeBtn) {
      els.stakeBtn.disabled = !!SIM.stakeBusy || !q.ok;
      var lbl = els.stakeBtn.lastElementChild;
      if (lbl) lbl.textContent = SIM.stakeBusy ? 'Staking\u2026' : (q.ticker ? 'Stake ' + q.ticker : 'Stake');
    }
  }

  function executeStake() {
    var els = SIM.addEls;
    if (!els || !SIM.state || SIM.stakeBusy) return;
    var q = stakeQuote();
    if (!q.ok) {
      if (!q.empty) setStakeMessage(q.error || 'Enter a valid amount to stake.', true);
      return;
    }
    SIM.stakeBusy = true;
    setStakeMessage('', false);
    updateStakeForm();
    simAction('stake', { assetName: q.assetName, amount: q.amount, apy: q.apy, walletAccount: activeWalletAccountId() }).then(function (res) {
      SIM.stakeBusy = false;
      if (!res || !res.ok) {
        updateStakeForm();
        setStakeMessage((res && res.error) || 'Could not stake that amount.', true);
        return;
      }
      if (els.stakeInput) els.stakeInput.value = '';
      updateStakeForm();
      renderStakingPositions();
      refreshStakingLive();
      if (SIM.add.open) {
        updateChrome();
        renderOverview();
        renderTools();
      }
      setStakeMessage('Staked ' + amountToString(q.amount) + ' ' + q.ticker + ' at ' + q.apy.toFixed(1) + '% APY. Rewards accrue every second.', false);
    });
  }

  function stakingRenderSig() {
    return stakingPositions().map(function (p) {
      return p.assetName + '\u0001' + p.staked + '\u0001' + p.apy;
    }).sort().join('\u0002');
  }

  function refreshStakingLive() {
    var els = SIM.addEls;
    if (!els || !els.stakePosList) return;
    var now = Date.now();
    var staking = SIM.state ? simLedgerFor(activeWalletAccountId()).staking : {};
    var rows = $$('[data-stake-asset]', els.stakePosList);
    var totalUsd = 0;
    var anyPrice = false;
    var active = 0;
    rows.forEach(function (row) {
      var name = row.getAttribute('data-stake-asset') || '';
      var pos = staking[name];
      if (!pos || !(num(pos.staked, 0) > 0)) return;
      active++;
      var ticker = rawAssetTicker(name);
      var live = liveRewardsFor(pos, now);
      var price = assetPriceMeta(name).price;
      var hasPrice = price !== null && price > 0;
      if (hasPrice) { totalUsd += live * price; anyPrice = true; }
      var rewEl = row.querySelector('[data-stake-rewards]');
      if (rewEl) rewEl.textContent = '+' + formatReward(live) + ' ' + ticker;
      var usdEl = row.querySelector('[data-stake-rewards-usd]');
      if (usdEl) usdEl.textContent = hasPrice ? ('\u2248 ' + fmtUsd(live * price)) : '\u2014';
      var claimBtn = row.querySelector('[data-stake-action="claim"]');
      if (claimBtn) {
        var canClaim = Math.round(live * 1e8) / 1e8 > 0;
        claimBtn.disabled = !!SIM.stakeBusy || !canClaim;
        claimBtn.title = canClaim ? 'Claim accrued rewards to your spendable balance' : 'Rewards are still accruing \u2014 claimable in a moment';
      }
      var unstakeBtn = row.querySelector('[data-stake-action="unstake"]');
      if (unstakeBtn) unstakeBtn.disabled = !!SIM.stakeBusy;
    });
    if (els.stakePosCount) els.stakePosCount.textContent = active + (active === 1 ? ' position' : ' positions');
    if (els.stakeTotalRewards) {
      if (!active) els.stakeTotalRewards.textContent = '';
      else els.stakeTotalRewards.textContent = anyPrice ? ('Pending rewards \u2248 ' + fmtUsd(totalUsd)) : (active + ' earning');
    }
  }

  function renderStakingPositions() {
    var els = SIM.addEls;
    if (!els || !els.stakePosList) return;
    var positions = stakingPositions();
    var sig = stakingRenderSig();
    if (els.stakePosList.getAttribute('data-stake-sig') === sig) {
      refreshStakingLive();
      return;
    }
    els.stakePosList.setAttribute('data-stake-sig', sig);
    clearNode(els.stakePosList);
    if (!positions.length) {
      els.stakePosList.appendChild(h('div', { class: 'xt-empty xt-empty--soft xt-stake-empty' },
        h('div', { class: 'xt-empty-ico' }, makeIcon('staking')),
        h('div', { class: 'xt-empty-title' }, 'No staked positions yet'),
        h('div', { class: 'xt-empty-sub' }, 'Pick a coin on the left and stake some simulated balance to start earning simulated rewards.')
      ));
      refreshStakingLive();
      return;
    }
    positions.sort(function (a, b) {
      var pa = assetPriceMeta(a.assetName).price || 0;
      var pb = assetPriceMeta(b.assetName).price || 0;
      return (b.staked * pb) - (a.staked * pa);
    });
    var frag = document.createDocumentFragment();
    positions.forEach(function (pos) {
      var name = pos.assetName;
      var ticker = rawAssetTicker(name);
      var label = rawAssetLabel(name);
      var live = liveRewardsFor(pos, Date.now());
      var price = assetPriceMeta(name).price;
      var rewUsd = price !== null && price > 0 ? fmtUsd(live * price) : '\u2014';
      var since = new Date(pos.since);
      var sinceText = Number.isFinite(since.getTime())
        ? since.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
      var claimBtn = h('button', {
        type: 'button', class: 'xt-btn xt-btn--sm xt-stake-claim', 'data-stake-action': 'claim', title: 'Claim accrued rewards',
        onclick: function (e) { e.preventDefault(); claimRewardsFor(name); }
      }, 'Claim');
      var unstakeBtn = h('button', {
        type: 'button', class: 'xt-btn xt-btn--sm', 'data-stake-action': 'unstake', title: 'Unstake everything and return it to your spendable balance',
        onclick: function (e) { e.preventDefault(); unstakeAllFor(name); }
      }, 'Unstake all');
      frag.appendChild(h('div', {
        class: 'xt-stake-row', 'data-stake-asset': name, 'data-stake-apy': String(pos.apy)
      },
        h('div', { class: 'xt-stake-row-main' },
          coinBadge(name, 'xt-coin-badge--sm'),
          h('div', { class: 'xt-stake-row-info' },
            h('div', { class: 'xt-stake-row-top' },
              h('span', { class: 'xt-stake-row-name' }, label),
              h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, ticker),
              h('span', { class: 'xt-stake-row-apy' }, pos.apy.toFixed(1) + '% APY')
            ),
            h('div', { class: 'xt-stake-row-staked' }, 'Staked ' + amountToString(pos.staked) + ' ' + ticker +
              (sinceText ? ' \u00b7 since ' + sinceText : ''))
          )
        ),
        h('div', { class: 'xt-stake-row-rewards' },
          h('span', { class: 'xt-stake-row-reward-amt', 'data-stake-rewards': '' }, '+' + formatReward(live) + ' ' + ticker),
          h('span', { class: 'xt-stake-row-reward-usd', 'data-stake-rewards-usd': '' }, (price !== null && price > 0 ? '\u2248 ' : '') + rewUsd)
        ),
        h('div', { class: 'xt-stake-row-actions' }, claimBtn, unstakeBtn)
      ));
    });
    els.stakePosList.appendChild(frag);
    refreshStakingLive();
  }

  function claimRewardsFor(asset) {
    if (!asset || SIM.stakeBusy || !SIM.state) return;
    SIM.stakeBusy = true;
    setStakeMessage('', false);
    refreshStakingLive();
    var ticker = rawAssetTicker(asset);
    simAction('claimRewards', { assetName: asset, walletAccount: activeWalletAccountId() }).then(function (res) {
      SIM.stakeBusy = false;
      if (!res || !res.ok) {
        setStakeMessage((res && res.error) || 'Could not claim staking rewards.', true);
        refreshStakingLive();
        updateStakeForm();
        return;
      }
      if (SIM.add.open) {
        updateChrome();
        renderOverview();
        renderTools();
        updateStakeForm();
        renderStakingPositions();
        refreshStakingLive();
      }
      setStakeMessage('Claimed ' + formatReward(num(res.amount, 0)) + ' ' + ticker + ' in staking rewards to your spendable balance.', false);
    });
  }

  function unstakeAllFor(asset) {
    if (!asset || SIM.stakeBusy || !SIM.state) return;
    SIM.stakeBusy = true;
    setStakeMessage('', false);
    refreshStakingLive();
    var ticker = rawAssetTicker(asset);
    simAction('unstake', { assetName: asset, walletAccount: activeWalletAccountId() }).then(function (res) {
      SIM.stakeBusy = false;
      if (!res || !res.ok) {
        setStakeMessage((res && res.error) || 'Could not unstake that position.', true);
        refreshStakingLive();
        updateStakeForm();
        return;
      }
      if (SIM.add.open) {
        updateChrome();
        renderOverview();
        renderTools();
        updateStakeForm();
        renderStakingPositions();
        refreshStakingLive();
      }
      var reward = num(res.rewardsClaimed, 0);
      setStakeMessage('Unstaked ' + amountToString(num(res.unstaked, 0)) + ' ' + ticker +
        (reward > 0 ? ' + ' + formatReward(reward) + ' ' + ticker + ' rewards' : '') + ' returned to your spendable balance.', false);
    });
  }

  function refreshAddConversion(rebuildSelects) {
    var els = SIM.addEls;
    if (!els) return;
    syncToolAssetSelect(els.buyAssetSel, 'bitcoin');
    syncToolAssetSelect(els.priceAssetSel, 'bitcoin');
    syncToolAssetSelect(els.swapFromSel, 'bitcoin');
    syncToolAssetSelect(els.swapToSel, 'ethereum');
    if (els.swapFromSel && els.swapToSel && els.swapFromSel.value && els.swapFromSel.value === els.swapToSel.value) {
      for (var si = 0; si < RAW_ASSETS.length; si++) {
        if (RAW_ASSETS[si].name !== els.swapFromSel.value) { els.swapToSel.value = RAW_ASSETS[si].name; break; }
      }
    }
    if (els.swapFromSel && els.swapToSel) {
      els.swapFromSel.setAttribute('data-xt-prev', els.swapFromSel.value || '');
      els.swapToSel.setAttribute('data-xt-prev', els.swapToSel.value || '');
    }
    syncStakeAssetSelect(els.stakeAssetSel, 'solana');
    updateBuyPreview();
    updatePriceEditorMeta();
    updateSwapPreview();
    updateStakeForm();
    renderStakingPositions();
    refreshStakingLive();
    if (rebuildSelects) {
      var active = document.activeElement;
      if (active !== els.priceOverridePrice && active !== els.priceOverrideChange) {
        prefillPriceEditor();
      }
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Keybinds editor                                                         */
  /* ----------------------------------------------------------------------- */

  function setKeybindMessage(message, isError) {
    SIM.keybinds.message = { text: String(message || ''), error: !!isError };
    var els = SIM.addEls;
    if (!els || !els.kbMsg) return;
    if (!message) {
      els.kbMsg.hidden = true;
      els.kbMsg.textContent = '';
      els.kbMsg.classList.remove('is-error', 'is-ok');
      return;
    }
    els.kbMsg.hidden = false;
    els.kbMsg.textContent = String(message);
    els.kbMsg.classList.toggle('is-error', !!isError);
    els.kbMsg.classList.toggle('is-ok', !isError);
  }

  function cancelKeybindRecording(message) {
    var st = SIM.keybinds;
    if (st.recording) {
      st.recording = null;
      renderKeybinds();
    }
    if (message !== undefined) setKeybindMessage(message, false);
  }

  function toggleKeybindRecording(action) {
    var st = SIM.keybinds;
    var def = null;
    KEYBIND_DEFS.forEach(function (d) { if (d.id === action) def = d; });
    if (!def) return;
    if (st.recording === action) {
      cancelKeybindRecording('Recording cancelled.');
      return;
    }
    st.recording = action;
    try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) { /* ignore */ }
    setKeybindMessage('Press the new shortcut for \u201c' + def.label + '\u201d\u2026 Esc cancels.', false);
    renderKeybinds();
  }

  function clearKeybind(action) {
    var st = SIM.keybinds;
    var def = null;
    KEYBIND_DEFS.forEach(function (d) { if (d.id === action) def = d; });
    if (!def || !def.clearable) return;
    if (st.recording === action) st.recording = null;
    st.pending[action] = '';
    setKeybindMessage('Cleared \u201c' + def.label + '\u201d. Press Save Keybinds to apply.', false);
    renderKeybinds();
  }

  function resetKeybindsDefault() {
    var st = SIM.keybinds;
    st.recording = null;
    st.pending = copyKeybinds(KEYBIND_DEFAULTS);
    setKeybindMessage('Defaults loaded into the editor. Press Save Keybinds to apply.', false);
    renderKeybinds();
  }

  function saveKeybinds() {
    var st = SIM.keybinds;
    st.recording = null;
    var next = {};
    var seen = {};
    for (var i = 0; i < KEYBIND_DEFS.length; i++) {
      var def = KEYBIND_DEFS[i];
      var raw = st.pending[def.id] || '';
      if (!raw) {
        if (def.id === 'toggleStudio') {
          setKeybindMessage('The Studio toggle needs a shortcut. Record one first.', true);
          renderKeybinds();
          return;
        }
        next[def.id] = '';
        continue;
      }
      var p = parseBinding(raw);
      if (!p) {
        setKeybindMessage('That shortcut isn\u2019t valid. Record it again.', true);
        renderKeybinds();
        return;
      }
      if (seen[p.str]) {
        var other = null;
        KEYBIND_DEFS.forEach(function (d) { if (d.id === seen[p.str]) other = d; });
        setKeybindMessage('Already used by \u201c' + (other ? other.label : 'another action') + '\u201d. Pick another combo.', true);
        renderKeybinds();
        return;
      }
      seen[p.str] = def.id;
      next[def.id] = p.str;
    }
    try {
      localStorage.setItem(KEYBIND_STORAGE, JSON.stringify(next));
    } catch (e) {
      setKeybindMessage('Could not save keybinds in this profile.', true);
      return;
    }
    st.effective = copyKeybinds(next);
    st.pending = copyKeybinds(next);
    setKeybindMessage('Keybinds saved. They work anywhere in Exodus Test.', false);
    renderKeybinds();
  }

  // Returns true when the event was consumed by the recorder.
  function recordKeybindFromEvent(e) {
    var st = SIM.keybinds;
    var action = st.recording;
    var def = null;
    KEYBIND_DEFS.forEach(function (d) { if (d.id === action) def = d; });
    if (!def) { st.recording = null; return true; }
    if (e.key === 'Escape' || e.code === 'Escape') {
      cancelKeybindRecording('Recording cancelled.');
      return true;
    }
    var res = bindingFromEvent(e);
    if (!res || res.modifierOnly) return true;
    if (res.error) {
      setKeybindMessage(res.error, true);
      return true;
    }
    var dup = null;
    KEYBIND_DEFS.forEach(function (d) {
      if (d.id !== action && st.pending[d.id] === res.str) dup = d;
    });
    if (dup) {
      setKeybindMessage('Already used by \u201c' + dup.label + '\u201d. Pick another combo.', true);
      return true;
    }
    st.pending[action] = res.str;
    st.recording = null;
    setKeybindMessage('Recorded ' + bindingText(res.str) + ' for \u201c' + def.label + '\u201d. Press Save Keybinds to keep it.', false);
    renderKeybinds();
    return true;
  }

  function makeKbdNodes(parts) {
    var out = [];
    parts.forEach(function (part, i) {
      if (i) out.push(h('span', { class: 'xt-shortcut-plus' }, '+'));
      out.push(h('kbd', null, part));
    });
    return out;
  }

  function renderKeybindHints() {
    var els = SIM.addEls;
    if (!els) return;
    var kb = SIM.keybinds.effective || loadKeybinds();
    var cashAmt = num(SIM.keybinds.cashAmount, KEYBIND_CASH_DEFAULT);
    if (!(cashAmt > 0)) cashAmt = KEYBIND_CASH_DEFAULT;
    var target = quickAddTargetName();
    var isCash = target === CASH_NAME;
    var targetLabel = quickAddTargetFullLabel(target);
    var targetTicker = assetTicker(target) || '';
    if (els.keysHint) {
      clearNode(els.keysHint);
      var tp = bindingParts(kb.toggleStudio);
      if (tp.length) makeKbdNodes(tp).forEach(function (n) { els.keysHint.appendChild(n); });
      else els.keysHint.appendChild(h('span', { class: 'xt-key-none' }, 'No hotkey'));
      if (MAC_TOGGLE_FALLBACK && (!kb.toggleStudio || kb.toggleStudio === 'Insert')) {
        els.keysHint.appendChild(document.createTextNode(' or '));
        makeKbdNodes(['\u2318', 'K']).forEach(function (n) { els.keysHint.appendChild(n); });
      }
      els.keysHint.appendChild(document.createTextNode(' open / close \u2022 '));
      els.keysHint.appendChild(h('kbd', null, 'Esc'));
      els.keysHint.appendChild(document.createTextNode(' close'));
    }
    var cp = bindingParts(kb.addCash);
    if (els.cashKbHint) {
      clearNode(els.cashKbHint);
      if (!cp.length || !isCash) {
        els.cashKbHint.hidden = true;
      } else {
        els.cashKbHint.hidden = false;
        makeKbdNodes(cp).forEach(function (n) { els.cashKbHint.appendChild(n); });
        els.cashKbHint.appendChild(h('span', { class: 'xt-cash-kb-amt' }, '+' + cashAmountShort(cashAmt)));
        els.cashKbHint.title = 'Press ' + bindingText(kb.addCash) + ' anywhere to add ' + fmtUsd(cashAmt) + ' to Cash (USD)';
      }
    }
    if (els.balKbHint) {
      clearNode(els.balKbHint);
      if (!cp.length || isCash) {
        els.balKbHint.hidden = true;
      } else {
        els.balKbHint.hidden = false;
        els.balKbHint.appendChild(coinBadge(target, 'xt-coin-badge--xs'));
        makeKbdNodes(cp).forEach(function (n) { els.balKbHint.appendChild(n); });
        els.balKbHint.appendChild(h('span', { class: 'xt-bal-kb-amt' }, '+' + cashAmountShort(cashAmt) + ' ' + targetTicker));
        var conv = quickAddUnitsFor(target, cashAmt);
        els.balKbHint.title = 'Press ' + bindingText(kb.addCash) + ' anywhere to add ' + fmtUsd(cashAmt) + ' of ' + targetLabel +
          (conv.ok ? ' (\u2248 ' + amountToString(conv.units) + ' ' + targetTicker + ' at the live price)' : '');
      }
    }
    if (els.shortcutsGrid) {
      clearNode(els.shortcutsGrid);
      var rows = [];
      KEYBIND_DEFS.forEach(function (def) {
        var parts = bindingParts(kb[def.id]);
        if (!parts.length) return;
        var label;
        if (def.id === 'toggleStudio') label = 'Open / close Studio';
        else if (def.id === 'addCash') label = 'Quick-add ' + fmtUsd(cashAmt) + (isCash ? ' cash' : ' of ' + targetLabel);
        else if (def.id === 'quickReceive') label = 'Quick Receive';
        else if (def.id === 'quickSend') label = 'Quick Send';
        else if (def.id === 'confirmPending') label = 'Confirm pending transfers';
        else if (def.id === 'openBalances') label = 'Open Balances tab';
        else if (def.id === 'openOverview') label = 'Open Overview tab';
        else label = def.label;
        rows.push({ parts: parts, label: label });
      });
      if (!rows.length) {
        els.shortcutsGrid.appendChild(h('div', { class: 'xt-shortcut-empty' }, 'No shortcuts active. Record one above.'));
      } else {
        rows.forEach(function (row) {
          var node = h('div', { class: 'xt-shortcut' });
          makeKbdNodes(row.parts).forEach(function (n) { node.appendChild(n); });
          node.appendChild(h('span', { class: 'xt-shortcut-label' }, row.label));
          els.shortcutsGrid.appendChild(node);
        });
      }
    }
  }

  function renderKeybinds() {
    var els = SIM.addEls;
    if (!els || !els.kbPills) return;
    var st = SIM.keybinds;
    if (!st.pending) st.pending = copyKeybinds(st.effective);
    KEYBIND_DEFS.forEach(function (def) {
      var val = st.pending[def.id] || '';
      var pill = els.kbPills[def.id];
      var rec = els.kbRecordBtns[def.id];
      var clr = els.kbClearBtns[def.id];
      if (pill) {
        pill.textContent = val ? bindingText(val) : 'Not set';
        pill.classList.toggle('is-empty', !val);
        pill.title = val ? bindingText(val) : 'No shortcut recorded';
      }
      if (rec) {
        var recOn = st.recording === def.id;
        rec.textContent = recOn ? 'Press keys\u2026' : (val ? 'Change' : 'Record');
        rec.classList.toggle('is-recording', recOn);
        rec.setAttribute('aria-pressed', recOn ? 'true' : 'false');
      }
      if (clr) {
        clr.hidden = !def.clearable;
        clr.disabled = !val;
      }
    });
    st.dirty = KEYBIND_DEFS.some(function (def) {
      return (st.pending[def.id] || '') !== (st.effective[def.id] || '');
    });
    if (els.kbDirty) {
      els.kbDirty.textContent = st.recording ? 'recording\u2026' : (st.dirty ? 'unsaved' : 'saved');
      els.kbDirty.classList.toggle('is-dirty', !!st.dirty && !st.recording);
      els.kbDirty.classList.toggle('is-recording', !!st.recording);
    }
    if (els.kbSave) els.kbSave.disabled = !st.dirty || !!st.recording;
    if (els.kbCashSel && document.activeElement !== els.kbCashSel) {
      els.kbCashSel.value = String(st.cashAmount || KEYBIND_CASH_DEFAULT);
    }
    var mode = quickAddTargetMode();
    var target = quickAddTargetName();
    var isAuto = mode === QUICK_TARGET_AUTO;
    if (els.kbTargetBtn) {
      if (els.kbTargetDot) paintCoinBadge(els.kbTargetDot, target);
      if (els.kbTargetLabel) els.kbTargetLabel.textContent = isAuto ? 'Active coin (auto)' : (assetDisplayName(target) || target);
      if (els.kbTargetTicker) els.kbTargetTicker.textContent = assetTicker(target) || '';
      els.kbTargetBtn.classList.toggle('is-auto', isAuto);
      els.kbTargetBtn.title = isAuto
        ? 'Quick-add target: follows the active coin (currently ' + quickAddTargetFullLabel(target) + '). Click to pin a specific asset.'
        : 'Quick-add target: ' + quickAddTargetFullLabel(target) + '. Click to choose any asset or return to auto.';
      els.kbTargetBtn.setAttribute('aria-expanded', SIM.add.kbTargetMenuOpen ? 'true' : 'false');
      els.kbTargetBtn.classList.toggle('is-open', !!SIM.add.kbTargetMenuOpen);
    }
    if (SIM.add.kbTargetMenuOpen) renderKbTargetMenu();
    if (els.kbReset) {
      els.kbReset.disabled = KEYBIND_DEFS.every(function (def) {
        return (st.pending[def.id] || '') === (KEYBIND_DEFAULTS[def.id] || '');
      });
    }
    renderKeybindHints();
  }

  function renderTools() {
    var els = SIM.addEls;
    if (!els || !els.toolsSummary) return;
    var txs = allTransactions();
    var held = countHeldAll();
    els.toolsSummary.textContent = held + (held === 1 ? ' holding' : ' holdings') + ' \u00b7 ' + txs.length + (txs.length === 1 ? ' tx' : ' txs');
    var pending = pendingTransactions().sort(function (a, b) {
      return new Date(a.confirmAt).getTime() - new Date(b.confirmAt).getTime();
    });
    clearNode(els.toolsPendList);
    if (!pending.length) {
      els.toolsPendList.appendChild(h('div', { class: 'xt-empty xt-empty--soft xt-empty--sm' }, 'No pending transfers right now.'));
    } else {
      pending.forEach(function (tx) {
        var pState = pendingTxState(tx);
        var ticker = assetTicker(tx.assetName) || tx.assetName;
        els.toolsPendList.appendChild(h('div', { class: 'xt-tools-pendrow', 'data-confirm-at': String(pState.confirmMs) },
          h('div', { class: 'xt-tools-pendmain' },
            h('span', { class: 'xt-tools-pendasset' }, assetDisplayName(tx.assetName)),
            h('span', { class: 'xt-tools-pendamt' }, '+' + amountToString(tx.amount) + ' ' + ticker)
          ),
          h('div', { class: 'xt-tools-pendmeta' },
            h('span', { class: 'xt-pending-dot' }),
            h('span', { class: 'xt-pending-count' }, formatCountdown(pState.remainingMs) + ' left')
          )
        ));
      });
    }
    updateBuyPreview();
    updatePriceEditorMeta();
    renderNotifySettings();
    renderAgeCard();
    renderScheduledBuys();
    renderPeerCard();
    var disabled = pending.length === 0;
    els.toolsConfirmAll.disabled = disabled;
    els.ovConfirmAll.disabled = disabled;
    renderKeybinds();
  }

  function exportBackup() {
    if (!SIM.state) return;
    var payload = {
      app: 'Exodus Test (LARP)',
      version: 2,
      exportedAt: new Date().toISOString(),
      walletCreatedAt: SIM.state.walletCreatedAt || SIM.state.createdAt || new Date().toISOString(),
      holdings: SIM.state.holdings || {},
      staking: SIM.state.staking || {},
      unstaking: SIM.state.unstaking || {},
      stakingEvents: SIM.state.stakingEvents || [],
      transactions: SIM.state.transactions || [],
      scheduledBuys: SIM.state.scheduledBuys || []
    };
    // Extra native portfolios keep their ledgers in state.accounts; include
    // them so backups round-trip every portfolio (exodus_0 stays top-level).
    if (SIM.state.accounts && typeof SIM.state.accounts === 'object' && Object.keys(SIM.state.accounts).length) {
      payload.accounts = SIM.state.accounts;
    }
    try {
      var text = JSON.stringify(payload, null, 2);
      var blob = new Blob([text], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'exodus-test-backup-' + timestampForFile() + '.json';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        try { if (a.parentNode) a.parentNode.removeChild(a); URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      }, 1200);
      var stakeCount = 0;
      allWalletAccountIds(currentStoreState()).forEach(function (id) { stakeCount += stakingPositionCount(id); });
      var portfolioCount = 1 + (payload.accounts ? Object.keys(payload.accounts).length : 0);
      setToolsMessage('Backup exported: ' + Object.keys(payload.holdings).length + ' holdings, ' + payload.transactions.length + ' transactions' +
        (portfolioCount > 1 ? ', ' + portfolioCount + ' portfolios' : '') +
        (stakeCount ? ', ' + stakeCount + ' staking position' + (stakeCount === 1 ? '' : 's') : '') +
        (payload.scheduledBuys.length ? ', ' + payload.scheduledBuys.length + ' scheduled buy' + (payload.scheduledBuys.length === 1 ? '' : 's') : '') + '.', false);
    } catch (e) {
      setToolsMessage('Export failed: ' + (e && e.message ? e.message : e), true);
    }
  }

  function importBackupFile(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setToolsMessage('Import failed: backup file is too large (limit 5 MB).', true);
      return;
    }
    var done = function (text) {
      var parsed;
      try { parsed = JSON.parse(text); } catch (e) {
        setToolsMessage('Import failed: not valid JSON.', true);
        return;
      }
      setToolsMessage('Importing backup\u2026', false);
      simAction('importState', { state: parsed && parsed.state ? parsed.state : parsed }).then(function (res) {
        if (!res || !res.ok) {
          setToolsMessage('Import failed: ' + ((res && res.error) || 'invalid backup file') + '.', true);
          return;
        }
        SIM.add.editingId = null;
        SIM.age.draftDate = '';
        if (res.state) SIM.state = res.state;
        resetAddForm(false);
        syncBalanceInputs(true);
        renderTxList();
        updateChrome();
        renderOverview();
        renderTools();
        updateSwapPreview();
        updateStakeForm();
        renderStakingPositions();
        refreshStakingLive();
        applyAll(true);
        setToolsMessage('Backup restored. Holdings, staking positions, transactions, and scheduled buys replaced.', false);
      });
    };
    try {
      if (typeof file.text === 'function') {
        file.text().then(done, function () {
          setToolsMessage('Import failed: could not read that file.', true);
        });
      } else {
        var reader = new FileReader();
        reader.onload = function () { done(String(reader.result || '')); };
        reader.onerror = function () { setToolsMessage('Import failed: could not read that file.', true); };
        reader.readAsText(file);
      }
    } catch (e) {
      setToolsMessage('Import failed: ' + (e && e.message ? e.message : e), true);
    }
  }

  function legacyCopyText(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    var ok = false;
    try { ta.select(); ok = document.execCommand('copy'); } catch (e) { ok = false; }
    if (ta.parentNode) ta.parentNode.removeChild(ta);
    return ok;
  }

  function copyStateJson() {
    if (!SIM.state) return;
    var snapshot = {
      version: 2,
      walletCreatedAt: SIM.state.walletCreatedAt || SIM.state.createdAt || new Date().toISOString(),
      holdings: SIM.state.holdings || {},
      staking: SIM.state.staking || {},
      unstaking: SIM.state.unstaking || {},
      stakingEvents: SIM.state.stakingEvents || [],
      transactions: SIM.state.transactions || [],
      scheduledBuys: SIM.state.scheduledBuys || []
    };
    if (SIM.state.accounts && typeof SIM.state.accounts === 'object' && Object.keys(SIM.state.accounts).length) {
      snapshot.accounts = SIM.state.accounts;
    }
    var text = JSON.stringify(snapshot, null, 2);
    var ok = function () {
      setToolsMessage('Simulation JSON copied to clipboard.', false);
    };
    var fail = function () {
      setToolsMessage('Clipboard unavailable. Use Export Backup instead.', true);
    };
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(ok, function () {
          if (legacyCopyText(text)) ok(); else fail();
        });
      } else if (legacyCopyText(text)) {
        ok();
      } else {
        fail();
      }
    } catch (e) {
      fail();
    }
  }

  function confirmAllPending() {
    var els = SIM.addEls;
    // The main process confirms pending incoming transfers across every
    // portfolio, so use the all-portfolio list for the pre/post checks.
    var pending = pendingTransactions('*');
    if (!pending.length) {
      if (els) setToolsMessage('No pending transfers to confirm right now.', false);
      return;
    }
    if (els) {
      if (els.ovConfirmAll) els.ovConfirmAll.disabled = true;
      if (els.toolsConfirmAll) els.toolsConfirmAll.disabled = true;
    }
    simAction('confirmAllPending', {}).then(function (res) {
      if (els) {
        var stillPending = pendingTransactions('*').length > 0;
        if (els.ovConfirmAll) els.ovConfirmAll.disabled = !stillPending;
        if (els.toolsConfirmAll) els.toolsConfirmAll.disabled = !stillPending;
      }
      if (!res || !res.ok) {
        if (els) setToolsMessage((res && res.error) || 'Could not confirm pending transfers.', true);
        return;
      }
      var n = res.confirmed || pending.length;
      if (els) setToolsMessage('Confirmed ' + n + ' pending transfer' + (n === 1 ? '' : 's') + '.', false);
    });
  }

  /* ----------------------------------------------------------------------- */
  /* Danger zone (Reset Demo / Zero balances)                                */
  /* ----------------------------------------------------------------------- */

  function dangerButton(kind) {
    var els = SIM.addEls;
    if (!els) return null;
    return kind === 'reset' ? els.resetBtn : els.zeroBalBtn;
  }

  function disarmConfirm(kind) {
    var c = confirmArm[kind];
    if (!c) return;
    if (c.timer) { clearTimeout(c.timer); c.timer = null; }
    c.until = 0;
    var btn = dangerButton(kind);
    if (btn) {
      btn.classList.remove('is-armed');
      btn.disabled = false;
      btn.textContent = kind === 'reset' ? 'Reset Demo' : 'Zero All Balances';
    }
  }

  function requestDangerAction(kind) {
    var els = SIM.addEls;
    if (!els) return;
    var btn = dangerButton(kind);
    if (!btn || btn.disabled) return;
    var c = confirmArm[kind];
    var now = Date.now();
    if (now < c.until) {
      disarmConfirm(kind);
      if (kind === 'reset') performResetDemo();
      else performZeroBalances();
      return;
    }
    c.until = now + 4000;
    btn.classList.add('is-armed');
    btn.textContent = kind === 'reset' ? 'Click again to wipe everything' : 'Click again to zero all balances';
    setToolsMessage(kind === 'reset'
      ? 'Click Reset Demo again to wipe all balances, staking positions, and transactions.'
      : 'Click Zero All Balances again to zero every holding and staking position (transactions are kept).', false);
    c.timer = setTimeout(function () { disarmConfirm(kind); }, 4000);
  }

  function performResetDemo() {
    var els = SIM.addEls;
    if (!els) return;
    els.resetBtn.disabled = true;
    simAction('reset', {}).then(function (res) {
      if (els.resetBtn) els.resetBtn.disabled = false;
      if (!res || !res.ok) {
        setToolsMessage((res && res.error) || 'Reset failed.', true);
        return;
      }
      SIM.add.editingId = null;
      SIM.add.balanceDraft = {};
      SIM.add.balanceDirty = {};
      SIM.add.pendingQuick = null;
      SIM.age.draftDate = '';
      resetAddForm(true);
      syncBalanceInputs(true);
      updateChrome();
      renderOverview();
      renderTools();
      updateSwapPreview();
      updateStakeForm();
      renderStakingPositions();
      refreshStakingLive();
      setToolsMessage('Reset Demo complete: all balances, staking positions, and transactions were wiped.', false);
    });
  }

  function performZeroBalances() {
    var els = SIM.addEls;
    if (!els || !SIM.state) return;
    // Zero every portfolio's holdings and staking positions, not just the
    // active one. Each portfolio has its own simulated ledger.
    var ids = allWalletAccountIds(currentStoreState());
    els.zeroBalBtn.disabled = true;
    var runNext = function (index) {
      if (index >= ids.length) return Promise.resolve({ ok: true });
      var acct = ids[index];
      var ledger = accountLedger(SIM.state, acct);
      var balances = {};
      balances[CASH_NAME] = 0;
      RAW_ASSETS.forEach(function (a) { balances[a.name] = 0; });
      Object.keys(ledger.holdings || {}).forEach(function (name) { balances[name] = 0; });
      return simAction('setBalances', { balances: balances, clearStaking: true, walletAccount: acct }).then(function (res) {
        if (!res || !res.ok) return res || { ok: false, error: 'Could not zero balances.' };
        return runNext(index + 1);
      }, function (err) {
        return { ok: false, error: String(err && err.message ? err.message : err) };
      });
    };
    runNext(0).then(function (res) {
      if (els.zeroBalBtn) els.zeroBalBtn.disabled = false;
      if (!res || !res.ok) {
        setToolsMessage((res && res.error) || 'Could not zero balances.', true);
        return;
      }
      SIM.add.balanceDraft = {};
      SIM.add.balanceDirty = {};
      SIM.add.pendingQuick = null;
      syncBalanceInputs(true);
      updateChrome();
      renderOverview();
      renderTools();
      updateSwapPreview();
      updateStakeForm();
      renderStakingPositions();
      refreshStakingLive();
      setToolsMessage('All simulated balances and staking positions are now zero in every portfolio. Transactions were kept.', false);
    });
  }

  function resetDemo() {
    requestDangerAction('reset');
  }

  /* ----------------------------------------------------------------------- */
  /* Tab switching / live refresh                                            */
  /* ----------------------------------------------------------------------- */

  function switchTab(tab) {
    var valid = ['transactions', 'balances', 'overview', 'swap', 'staking', 'tools'];
    if (valid.indexOf(tab) === -1) tab = 'transactions';
    var prevTab = SIM.add.tab;
    SIM.add.tab = tab;
    var els = SIM.addEls;
    if (!els) return;
    if (tab !== 'tools' && SIM.add.kbTargetMenuOpen) closeKbTargetMenu();
    Object.keys(els.panes).forEach(function (k) {
      els.panes[k].hidden = k !== tab;
    });
    Object.keys(els.tabBtns).forEach(function (k) {
      var on = k === tab;
      els.tabBtns[k].classList.toggle('is-active', on);
      els.tabBtns[k].setAttribute('aria-selected', on ? 'true' : 'false');
      els.tabBtns[k].tabIndex = on ? 0 : -1;
    });
    if (tab === 'balances') renderBalancesGrid();
    else if (tab === 'overview') renderOverview();
    else if (tab === 'swap') updateSwapPreview();
    else if (tab === 'staking') {
      updateStakeForm();
      renderStakingPositions();
      refreshStakingLive();
    } else if (tab === 'tools') {
      if (prevTab !== 'tools') prefillPriceEditor();
      renderTools();
    } else updatePendingCountdowns();
    updateChrome();
    renderKeybindHints();
    if (els.quickRow) updateQuickTxUi();
  }

  function updateChrome() {
    var els = SIM.addEls;
    if (!els) return;
    var pf = computePortfolio();
    var txs = allTransactions();
    var pending = pendingTransactions().length;
    els.statTotal.textContent = fmtUsd(pf.total);
    els.statChange.textContent = formatChangePct(pf.change24Pct);
    els.statChange.className = 'xt-stat-change ' + changeClass(pf.change24Pct);
    els.statChange.hidden = !(pf.total > 0);
    els.statPending.hidden = pending === 0;
    if (pending > 0) {
      els.statPendingText.textContent = pending + (pending === 1 ? ' pending' : ' pending');
    }
    if (els.tabCounts.transactions) {
      els.tabCounts.transactions.textContent = String(txs.length);
      els.tabCounts.transactions.classList.toggle('is-alert', pending > 0);
    }
    if (els.tabCounts.balances) els.tabCounts.balances.textContent = String(countHeldAll());
    if (els.tabCounts.staking) els.tabCounts.staking.textContent = String(stakingPositionCount());
  }

  function updatePendingCountdowns() {
    var els = SIM.addEls;
    if (!els || !SIM.add.open) return;
    var now = Date.now();
    $$('[data-confirm-at]').forEach(function (row) {
      if (!row || !row.getAttribute) return;
      var until = Number(row.getAttribute('data-confirm-at'));
      if (!Number.isFinite(until)) return;
      var remaining = Math.max(0, until - now);
      var countEl = row.querySelector('.xt-pending-count');
      if (countEl) countEl.textContent = remaining > 0 ? (formatCountdown(remaining) + ' left') : 'confirming\u2026';
      var fillEl = row.querySelector('.xt-pending-fill');
      if (fillEl) fillEl.style.width = Math.max(0, Math.min(100, (remaining / 60000) * 100)) + '%';
    });
  }

  function refreshPanelPrices() {
    var els = SIM.addEls;
    if (!els || !SIM.add.open) return;
    syncBalanceInputs(false);
    updateAddUsd();
    updateChrome();
    if (SIM.add.tab === 'overview') renderOverview();
    if (SIM.add.tab === 'tools') renderTools();
    refreshAddConversion(false);
    updatePendingCountdowns();
  }

  /* ----------------------------------------------------------------------- */
  /* Native in-app Swap & Staking views                                      */
  /* ----------------------------------------------------------------------- */
  // The stock Swap route depends on a third-party exchange service that is
  // unreachable in this isolated build ("Swapping is temporarily
  // unavailable.") and the stock Staking route renders a loading shell
  // forever. Keep the real Exodus sidebar icons and chrome, but back both
  // sections with the working simulation views inside the native window.

  function nativeViewRoute() {
    try {
      if (nativeFiatRouteOn()) return 'fiatOnramp';
      var content = document.getElementById('exodus-content');
      if (content) {
        if (content.querySelector('.x-rewards')) return 'earnRewards';
        for (var i = 0; i < content.children.length; i++) {
          if (/(^|\s)Content_/.test(String(content.children[i].className || ''))) return 'exchange';
        }
      }
      var nav = document.getElementById('global-navigation');
      var active = nav ? nav.querySelector('.global-navigation__item--active') : null;
      if (active && active.id) {
        if (active.id === 'global-navigation-exchange') return 'exchange';
        if (active.id === 'global-navigation-portfolio') return 'portfolio';
        if (active.id === 'global-navigation-wallet') return 'wallet';
        if (active.id === 'global-navigation-history') return 'history';
        if (active.id === 'global-navigation-help') return 'help';
        if (active.id === 'global-navigation-settings') return 'settings';
        if (active.id === 'global-navigation-fiat-onramp') return 'fiatOnramp';
        if (active.id === 'global-navigation-earnRewards') return 'earnRewards';
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  function nativeViewEnsure() {
    var nv = SIM.nativeView;
    var win = document.getElementById('exodus-window');
    if (!win) return null;
    if (!nv.el) {
      var el = h('div', { class: 'xt-overlay xt-native-view', id: 'xt-native-view', hidden: true });
      var inner = h('div', { class: 'xt-native-view-inner', id: 'xt-native-view-inner' });
      var slot = h('div', { class: 'xt-native-view-slot', id: 'xt-native-view-slot' });
      inner.appendChild(slot);
      el.appendChild(inner);
      nv.el = el; nv.inner = inner; nv.slot = slot;
    }
    if (nv.el.parentNode !== win) win.appendChild(nv.el);
    return nv.el;
  }

  function nativeViewReleasePane(kind) {
    var nv = SIM.nativeView, els = SIM.addEls;
    var pane = els && els.panes ? els.panes[kind] : null;
    var marker = nv.markers ? nv.markers[kind] : null;
    if (pane && marker && marker.parentNode) {
      marker.parentNode.insertBefore(pane, marker);
      marker.parentNode.removeChild(marker);
    }
    if (nv.markers) delete nv.markers[kind];
    if (pane) pane.hidden = true;
  }

  function nativeViewReleaseAll() {
    var nv = SIM.nativeView;
    if (!nv.markers) return;
    Object.keys(nv.markers).forEach(function (kind) { nativeViewReleasePane(kind); });
  }

  function nativeViewBorrowPane(kind) {
    var nv = SIM.nativeView, els = SIM.addEls;
    var pane = els && els.panes ? els.panes[kind] : null;
    if (!pane) return null;
    nativeViewEnsure();
    if (!nv.slot) return null;
    if (pane.parentNode !== nv.slot) {
      if (!nv.markers[kind]) {
        var marker = document.createComment('xt-native-home-' + kind);
        pane.parentNode.insertBefore(marker, pane);
        nv.markers[kind] = marker;
      }
      nv.slot.appendChild(pane);
    }
    pane.hidden = false;
    return pane;
  }

  // The stock navigation highlights its own items now that Staking uses the
  // real /earnRewards route; nothing to override here.
  function nativeViewSetNav() {}

  function nativeViewClickInternal(el) {
    var nv = SIM.nativeView;
    if (!el) return;
    nv.internalClick = true;
    try { el.click(); } catch (e) { /* ignore */ } finally { nv.internalClick = false; }
  }

  function nativeViewRefresh(kind) {
    var nv = SIM.nativeView, els = SIM.addEls;
    if (SIM.add.open) return;
    if (!nv.visible || !els) {
      try { nativeSwapRefresh(false); } catch (e) { /* ignore */ }
      return;
    }
    kind = kind || nv.view;
    if (kind === 'swap') {
      if (els.swapFromSel) syncToolAssetSelect(els.swapFromSel, 'bitcoin');
      if (els.swapToSel) syncToolAssetSelect(els.swapToSel, 'ethereum');
      updateSwapPreview();
    } else if (kind === 'staking') {
      if (els.stakeAssetSel) syncStakeAssetSelect(els.stakeAssetSel, 'solana');
      updateStakeForm();
      renderStakingPositions();
      refreshStakingLive();
    }
  }

  function nativeViewShow(kind) {
    var nv = SIM.nativeView, els = SIM.addEls;
    if (!els || !SIM.ready || SIM.add.open) return;
    var el = nativeViewEnsure();
    if (!el) return;
    if (nv.view !== kind || !nv.visible || el.hidden) {
      nativeViewReleaseAll();
      nv.view = kind;
      nv.visible = true;
      el.setAttribute('data-view', kind);
      el.hidden = false;
      nativeViewBorrowPane(kind);
      nativeViewRefresh(kind);
    } else {
      nativeViewRefresh(kind);
    }
    nativeViewSetNav(kind);
  }

  function nativeViewHide() {
    var nv = SIM.nativeView;
    nativeViewReleaseAll();
    if (nv.el) {
      nv.el.hidden = true;
      nv.el.removeAttribute('data-view');
    }
    nv.visible = false;
    nv.view = null;
    nativeViewSetNav('');
    try { nativeFiatUpdateClosePill(); } catch (ePill) { /* ignore */ }
  }

  function nativeViewBeforeStudioOpen() {
    var nv = SIM.nativeView;
    SIM.nativeSwap.routeActive = false;
    if (nv.el) nv.el.hidden = true;
    nv.visible = false;
    nv.view = null;
    nativeViewReleaseAll();
    nativeViewSetNav('');
    try {
      var pop = SIM.nativeFiat && SIM.nativeFiat.popup;
      if (pop && pop.closeEl) pop.closeEl.hidden = true;
    } catch (ePill) { /* ignore */ }
  }

  function nativeViewSync() {
    var nv = SIM.nativeView;
    if (!nv || !SIM.addEls || !SIM.ready || !document.getElementById('exodus-window')) return;
    if (SIM.add.open) {
      nativeViewHide();
      return;
    }
    var route = nativeViewRoute();
    nv.route = route;
    if (route === 'fiatOnramp') {
      // Buy and Sell uses the real native /fiat-onramp pages. Keep the
      // simulation overlay out of the way and feed the native fiat service.
      SIM.nativeSwap.routeActive = false;
      if (nv.visible || nv.view) nativeViewHide();
      else nativeViewSetNav('');
      var nf = SIM.nativeFiat;
      if (nf) {
        var pop = nf.popup;
        if (pop.active) {
          // Popup-triggered visit: show the Close pill so the user can return.
          pop.sawOnramp = true;
          pop.openedAt = 0;
          pop.accMs = 0;
          pop.accumAt = 0;
        } else if (!pop.shown) {
          // Manual sidebar visit: never auto-redirect away or show the pill.
          pop.shown = true;
          pop.accMs = 0;
          pop.accumAt = 0;
        }
        try { installNativeFiatBridge(); } catch (eFiatIn) { /* ignore */ }
        try { nativeFiatPublish(false); } catch (eFiatPub) { /* ignore */ }
        try { nativeFiatUpdateClosePill(); } catch (eFiatPill) { /* ignore */ }
      }
      return;
    }
    // Leaving the on-ramp: clear popup/pill state and any completion modal.
    var nfOff = SIM.nativeFiat;
    if (nfOff) {
      var popOff = nfOff.popup;
      var nowOff = Date.now();
      if (popOff.active && (popOff.sawOnramp || !popOff.openedAt || nowOff - popOff.openedAt >= 2500)) {
        popOff.active = false;
        popOff.sawOnramp = false;
        popOff.openedAt = 0;
        popOff.returnTo = '';
        popOff.accMs = 0;
        popOff.accumAt = 0;
      }
      if (popOff.modalVisible) nativeFiatCloseModal();
      nativeFiatUpdateClosePill();
    }
    if (route === 'exchange') {
      // Swap uses the real native Exodus page; hide the overlay and drive the
      // native exchange service with simulated quotes/execution.
      if (nv.visible || nv.view) nativeViewHide();
      else nativeViewSetNav('');
      var ns = SIM.nativeSwap;
      var wasActive = ns.routeActive;
      ns.routeActive = true;
      installNativeSwapBridge();
      nativeSwapPublish(false);
      if (wasActive) nativeSwapRefresh(false);
      else nativeSwapRefresh(true);
      return;
    }
    SIM.nativeSwap.routeActive = false;
    nv.preferred = null;
    nativeViewHide();
  }

  function nativeViewScheduleSync() {
    var nv = SIM.nativeView;
    if (nv.syncTimer) return;
    nv.syncTimer = setTimeout(function () {
      nv.syncTimer = null;
      try { nativeViewSync(); } catch (e) { /* ignore */ }
    }, 30);
  }

  function nativeViewInstall() {
    var nv = SIM.nativeView;
    if (nv.installed) return;
    nv.installed = true;
    document.addEventListener('click', function (e) {
      var state = SIM.nativeView;
      if (state.internalClick) return;
      var t = e.target;
      var a = t && t.closest ? t.closest('a') : null;
      if (a && a.id) {
        // Staking uses the stock /earnRewards route untouched (no intercept).
        if (a.id === 'global-navigation-exchange') {
          state.preferred = null;
          if (nativeViewRoute() === 'exchange') {
            setTimeout(function () { try { nativeViewSync(); } catch (e2) { /* ignore */ } }, 0);
          }
          return;
        }
        if (a.id === 'global-navigation-fiat-onramp') {
          state.preferred = null;
          state.navAt = 0;
          var popFiat = SIM.nativeFiat && SIM.nativeFiat.popup;
          if (popFiat && !popFiat.active && !popFiat.shown) {
            // Manual visit: mark the one-time popup as already offered.
            popFiat.shown = true;
            popFiat.accMs = 0;
            popFiat.accumAt = 0;
          }
          return;
        }
        if (a.id === 'global-navigation-portfolio' || a.id === 'global-navigation-wallet' ||
            a.id === 'global-navigation-history' || a.id === 'global-navigation-help' ||
            a.id === 'global-navigation-settings') {
          state.preferred = null;
          state.navAt = 0;
          nativeViewHide();
          return;
        }
      }
      if (t && t.closest && t.closest('#global-navigation-home')) {
        // The logomark returns Home in the regular shell. On the stock
        // Staking loader the primary sidebar is absent and the logomark is
        // our recovery link, so only clear the selection when it exists.
        if (document.getElementById('global-navigation-exchange')) {
          state.preferred = null;
          state.navAt = 0;
          nativeViewHide();
        }
      }
    }, true);
    try {
      nv.observer = new MutationObserver(function () {
        if (nv.navBusy || nv.internalClick) return;
        nativeViewScheduleSync();
      });
      var nav = document.getElementById('global-navigation');
      if (nav) nv.observer.observe(nav, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
      var content = document.getElementById('exodus-content');
      if (content) {
        nv.observedContent = content;
        nv.observer.observe(content, { childList: true });
      }
      var ex = document.getElementById('exodus');
      if (ex) nv.observer.observe(ex, { childList: true });
    } catch (e) { /* ignore */ }
    setInterval(function () {
      try {
        // Re-attach if the native shell swapped out #exodus-content.
        var content = document.getElementById('exodus-content');
        if (nv.observer && content && content !== nv.observedContent) {
          nv.observedContent = content;
          nv.observer.observe(content, { childList: true });
        }
        if (nv.el && nv.el.parentNode && !SIM.add.open) {
          var win = document.getElementById('exodus-window');
          if (win && nv.el.parentNode !== win) win.appendChild(nv.el);
        }
        nativeViewSync();
        try { nativeFiatPopupTick(); } catch (eFiatTick) { /* ignore */ }
      } catch (e2) { /* ignore */ }
    }, 220);
  }

  /* ----------------------------------------------------------------------- */
  /* Native Swap bridge                                                      */
  /* ----------------------------------------------------------------------- */
  // The stock /exchange page renders the real Exodus Swap UI, but its quote
  // and order backend is a third-party exchange service that is unreachable
  // in this isolated build ("Swapping is temporarily unavailable."). Keep the
  // native page untouched and back only the `exodus.exchange` service methods
  // with instant simulated quotes and execution through the simulation layer
  // (same path as the Studio swap), plus publish the availability/assets
  // events the native page waits on so the form is live.

  function nativeSwapCtx() {
    var ns = SIM.nativeSwap;
    if (ns.H && ns.atoms && ns.store && ns.redux) return ns;
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      if (!wr) return null;
      var j = wr(13);
      var store = j && j.store;
      var a319 = wr(319);
      var H = wr(25) && wr(25).default;
      var atoms = wr(30);
      if (!store || !a319 || !H || !H.exchange || !atoms) return null;
      var selMod = wr(4);
      var S = (selMod && selMod.default) || selMod;
      ns.wr = wr; ns.j = j; ns.store = store; ns.a319 = a319;
      ns.H = H; ns.atoms = atoms; ns.S = S;
      ns.redux = store.get(a319.reduxAtom) || (window.flux && window.flux.store) || null;
      return ns.redux ? ns : null;
    } catch (e) {
      return null;
    }
  }

  function nativeSwapEnabledTickers(ns) {
    try {
      var st = ns.redux.getState();
      var all = (ns.S && ns.S.assets && ns.S.assets.all(st)) || {};
      var enabled = (ns.S && ns.S.enabledAssets && ns.S.enabledAssets.getIsEnabled(st)) || null;
      var out = [];
      Object.keys(all).forEach(function (name) {
        var on = false;
        if (typeof enabled === 'function') {
          try { on = !!enabled(name); } catch (e) { on = false; }
        } else if (enabled) {
          on = !!enabled[name];
        }
        if (!on) return;
        var t = all[name] && all[name].ticker;
        if (t && out.indexOf(t) === -1) out.push(t);
      });
      return out;
    } catch (e) {
      return [];
    }
  }

  function nativeSwapAsset(ns, name) {
    try {
      var st = ns.redux.getState();
      var all = (ns.S && ns.S.assets && ns.S.assets.all(st)) || {};
      return all[name] || null;
    } catch (e) {
      return null;
    }
  }

  function nativeSwapBaseByTicker(ns, ticker) {
    try {
      var st = ns.redux.getState();
      var all = (ns.S && ns.S.assets && ns.S.assets.all(st)) || {};
      var keys = Object.keys(all);
      var fallback = null;
      for (var i = 0; i < keys.length; i++) {
        var a = all[keys[i]];
        if (!a || a.ticker !== ticker) continue;
        if (a.baseAsset && a.baseAsset.name === a.name) return a;
        if (!fallback) fallback = a;
      }
      return fallback;
    } catch (e) {
      return null;
    }
  }

  function nativeSwapPrice(asset) {
    if (!asset) return 0;
    var p = priceForRawAsset(asset.name);
    if (!(p > 0)) p = priceForTicker(asset.ticker || asset.displayTicker || '');
    return p > 0 ? p : 0;
  }

  function nativeSwapUnitNum(v) {
    if (v === null || v === undefined) return 0;
    try {
      if (typeof v.toDefaultString === 'function') return Number(v.toDefaultString()) || 0;
      if (typeof v.toNumber === 'function') return Number(v.toNumber()) || 0;
    } catch (e) { /* fall through */ }
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function nativeSwapRound(n) {
    return Math.round(n * 1e8) / 1e8;
  }

  function nativeSwapMakeQuote(ns, params, amountOverride) {
    try {
      var p = params || {};
      var fa = nativeSwapAsset(ns, p.fromAssetName);
      var ta = nativeSwapAsset(ns, p.toAssetName);
      if (!fa || !ta || fa.name === ta.name) return null;
      var amt = amountOverride || p.amount;
      var fromNum = nativeSwapUnitNum(amt);
      if (!(fromNum > 0)) return null;
      var fp = nativeSwapPrice(fa);
      var tp = nativeSwapPrice(ta);
      if (!(fp > 0) || !(tp > 0)) return null;
      var toNum = nativeSwapRound((fromNum * fp) / tp);
      if (!(toNum > 0)) return null;
      var toAmt = ta.currency && typeof ta.currency.defaultUnit === 'function'
        ? ta.currency.defaultUnit(toNum)
        : toNum;
      var zero = null;
      try {
        var feeAsset = fa.feeAsset || fa;
        if (feeAsset && feeAsset.currency) zero = feeAsset.currency.ZERO;
        if (!zero && fa.currency) zero = fa.currency.ZERO;
      } catch (e) { zero = null; }
      return {
        id: 'simq_' + Date.now() + '_' + Math.floor(Math.random() * 1e6),
        rateId: 'simulated',
        swapStrategy: 'direct',
        fromAssetName: fa.name,
        toAssetName: ta.name,
        fromAmount: amt,
        toAmount: toAmt,
        rate: String(fp / tp),
        expiry: Date.now() + 15000,
        exchangeFeeData: { feeOpts: { fee: zero } },
        slippage: p.slippage,
        swapMode: p.swapMode
      };
    } catch (e) {
      return null;
    }
  }

  function nativeSwapBuildBridge(ns) {
    if (ns.bridge) return ns.bridge;
    var bridge = {};

    bridge.getLimits = async function simExchangeGetLimits(params) {
      try {
        var pair = String((params && params.pairId) || '');
        var fromTicker = pair.split('_')[0] || '';
        var fa = nativeSwapBaseByTicker(ns, fromTicker) ||
          nativeSwapBaseByTicker(ns, 'BTC') ||
          nativeSwapAsset(ns, 'bitcoin');
        var cur = fa && fa.currency;
        if (!cur || typeof cur.defaultUnit !== 'function') return null;
        var min = cur.defaultUnit(0.0001);
        var max = cur.defaultUnit(1000000000);
        var expiry = Date.now() + 60000;
        return {
          expiry: expiry,
          ExactIn: { min: min, max: max },
          ExactOut: { min: min, max: max }
        };
      } catch (e) {
        return null;
      }
    };

    bridge.getBestQuote = async function simExchangeGetBestQuote(params) {
      return nativeSwapMakeQuote(ns, params);
    };

    bridge.getMaxQuote = async function simExchangeGetMaxQuote(params) {
      return nativeSwapMakeQuote(ns, params);
    };

    bridge.getSupportedToAssetIds = async function simExchangeToIds(fromTicker) {
      return nativeSwapEnabledTickers(ns).filter(function (t) { return t !== fromTicker; });
    };

    bridge.getSupportedFromAssetIds = async function simExchangeFromIds() {
      return nativeSwapEnabledTickers(ns);
    };

    bridge.isExactOutSupported = async function simExchangeExactOut() { return false; };
    bridge.isAssetExchangeable = async function simExchangeExchangeable() { return true; };
    bridge.prefetchPairs = async function simExchangePrefetchPairs() { return undefined; };

    bridge.exchange = async function simExchangeSwap(params) {
      var p = params || {};
      if (ns.busy || SIM.swapBusy) throw new Error('A swap is already in progress.');
      var fa = nativeSwapAsset(ns, p.fromAssetName);
      var ta = nativeSwapAsset(ns, p.toAssetName);
      if (!fa || !ta || fa.name === ta.name) throw new Error('Select two different assets to swap.');
      var quote = p.quote;
      var fromAmt = quote ? nativeSwapUnitNum(quote.fromAmount) : 0;
      if (!(fromAmt > 0)) {
        try { fromAmt = nativeSwapUnitNum(ns.store.get(ns.atoms.fromAmountAtom)); } catch (e) { fromAmt = 0; }
      }
      if (!(fromAmt > 0)) throw new Error('Enter an amount greater than zero.');
      fromAmt = nativeSwapRound(fromAmt);
      var toAmt = quote ? nativeSwapUnitNum(quote.toAmount) : 0;
      var fp = nativeSwapPrice(fa);
      var tp = nativeSwapPrice(ta);
      if (!(toAmt > 0) && fp > 0 && tp > 0) toAmt = nativeSwapRound((fromAmt * fp) / tp);
      if (!(toAmt > 0)) throw new Error('Could not calculate a swap quote.');
      toAmt = nativeSwapRound(toAmt);
      var swapAccount = activeWalletAccountId();
      var avail = holdingOf(fa.name, swapAccount);
      if (fromAmt > avail + 1e-9) {
        throw new Error('Not enough ' + rawAssetTicker(fa.name) + ' balance.');
      }
      ns.busy = true;
      SIM.swapBusy = true;
      var res = null;
      try {
        res = await simAction('swapAssets', {
          fromAsset: fa.name,
          toAsset: ta.name,
          fromAmount: fromAmt,
          toAmount: toAmt,
          swapUsd: Math.round(fromAmt * (fp || 0) * 100) / 100,
          fromLabel: rawAssetLabel(fa.name),
          toLabel: rawAssetLabel(ta.name),
          walletAccount: swapAccount,
          note: 'Swapped ' + amountToString(fromAmt) + ' ' + rawAssetTicker(fa.name) +
            ' \u2192 ' + amountToString(toAmt) + ' ' + rawAssetTicker(ta.name)
        });
      } catch (e2) {
        res = { ok: false, error: String(e2 && e2.message ? e2.message : e2) };
      }
      ns.busy = false;
      SIM.swapBusy = false;
      if (!res || !res.ok) {
        throw new Error((res && res.error) || 'Could not complete the simulated swap.');
      }
      try {
        if (SIM.notify.sound !== false) playSimSound('receive');
        if (SIM.notify.toast !== false) {
          notifyIncoming('Swapped', { assetName: ta.name, amount: toAmt, walletAccount: swapAccount });
        }
      } catch (e3) { /* ignore notification errors */ }
      try { ns.store.set(ns.atoms.quoteAtom, undefined); } catch (e4) { /* ignore */ }
      return {};
    };

    Object.keys(bridge).forEach(function (k) {
      try { bridge[k].__exodusTestBridge = true; } catch (e) { /* ignore */ }
    });
    ns.bridge = bridge;
    return bridge;
  }

  function installNativeSwapBridge() {
    var ns = nativeSwapCtx();
    if (!ns) return false;
    var ex = ns.H.exchange;
    if (!ex) return false;
    var bridge = nativeSwapBuildBridge(ns);
    var keys = Object.keys(bridge);
    var ok = true;
    keys.forEach(function (k) {
      if (ex[k] === bridge[k] || (ex[k] && ex[k].__exodusTestBridge === true)) return;
      try { ex[k] = bridge[k]; } catch (e) { /* try defineProperty below */ }
      if (ex[k] !== bridge[k]) {
        try {
          Object.defineProperty(ex, k, { value: bridge[k], configurable: true, writable: true, enumerable: true });
        } catch (e2) { /* ignore */ }
      }
      if (ex[k] !== bridge[k]) ok = false;
    });
    ns.installed = ok || (ex.exchange && ex.exchange.__exodusTestBridge === true);
    if (ns.installed && !ns.subscribed && ns.redux && typeof ns.redux.subscribe === 'function') {
      ns.subscribed = true;
      try {
        ns.unsub = ns.redux.subscribe(function () {
          if (ns.publishing) return;
          var now = Date.now();
          if (now - ns.lastPublish < 250) return;
          try { nativeSwapPublish(false); } catch (e) { /* ignore */ }
        });
      } catch (e3) { /* ignore */ }
    }
    if (!ns.installed) return false;
    try { nativeSwapPublish(true); } catch (e4) { /* ignore */ }
    return true;
  }

  function nativeSwapPublish(force) {
    var ns = nativeSwapCtx();
    if (!ns || !ns.redux || ns.publishing) return false;
    try {
      var st = ns.redux.getState();
      var v3 = st.exchangeV3 || {};
      var avail = v3.availability || {};
      var cur = v3.exchangeableAssets || {};
      var tickers = nativeSwapEnabledTickers(ns);
      if (!tickers.length) return false;
      var sameAvail = avail.isAvailable === true;
      var sameAssets = Array.isArray(cur.fromAssetIds) && Array.isArray(cur.toAssetIds) &&
        cur.fromAssetIds.length === tickers.length && cur.toAssetIds.length === tickers.length &&
        tickers.every(function (t) {
          return cur.fromAssetIds.indexOf(t) !== -1 && cur.toAssetIds.indexOf(t) !== -1;
        });
      if (!force && sameAvail && sameAssets) return false;
      ns.publishing = true;
      try {
        if (!sameAvail) {
          ns.redux.dispatch({ type: 'EVENT_EXCHANGEV3_EXCHANGEAVAILABILITY', payload: { isAvailable: true } });
        }
        if (!sameAssets) {
          ns.redux.dispatch({
            type: 'EVENT_EXCHANGEV3_EXCHANGEABLEASSETS',
            payload: { fromAssetIds: tickers.slice(), toAssetIds: tickers.slice() }
          });
        }
      } finally {
        ns.publishing = false;
      }
      ns.lastPublish = Date.now();
      return true;
    } catch (e) {
      ns.publishing = false;
      return false;
    }
  }

  function nativeSwapRefresh(force) {
    var ns = nativeSwapCtx();
    if (!ns) return;
    if (SIM.add.open) return;
    if (nativeViewRoute() !== 'exchange') return;
    var now = Date.now();
    if (!force && now - ns.lastRefresh < 2000) return;
    try {
      var fa = ns.store.get(ns.atoms.fromAssetAtom);
      if (!fa) return;
      var amt = nativeSwapUnitNum(ns.store.get(ns.atoms.fromAmountAtom));
      if (amt > 0) {
        ns.lastRefresh = now;
        ns.store.set(ns.atoms.quoteAtom, undefined);
      }
    } catch (e) { /* ignore */ }
  }

  /* ----------------------------------------------------------------------- */
  /* Native Buy and Sell (fiat on-ramp) bridge                               */
  /* ----------------------------------------------------------------------- */
  // The stock /fiat-onramp pages render the real Exodus Buy and Sell UI, but
  // their backend lives behind the app's fiatRamp service and remote config.
  // Keep the native pages untouched and back only the service methods with
  // simulated quotes/orders, publishing the redux events the pages wait on.
  // Buy credits the simulated crypto holding; Sell removes the crypto and
  // credits simulated USD cash. No real payment is ever made.

  var FIAT_POPUP_DELAY_MS = 60000;
  var FIAT_FEE_RATE = 0.0299;
  // Every fiat currency the native Buy/Sell UI knows, with USD -> local rates
  // for simulated quotes and provider price maps. These values are fallbacks;
  // the main process refreshes live rates from open.er-api.com and pushes them
  // over sim:v2:fx, which updates FIAT_FX in place and republishes the fiat
  // assets so every limit recalculates in the selected currency.
  var FIAT_FX = {
    USD: 1, EUR: 0.9365, GBP: 0.7842, AED: 3.6725, ARS: 1629.22, AUD: 1.5388,
    BRL: 5.6525, CAD: 1.437, CHF: 0.8659, CLP: 1017.69, CNY: 6.7114, COP: 3479.98,
    CZK: 22.9166, DKK: 7.0012, GHS: 12.0458, HKD: 7.8358, HUF: 343.32,
    IDR: 18433.16, ILS: 3.3055, INR: 92.9134, JPY: 161.8149, KRW: 1338.19,
    MXN: 19.9332, MYR: 4.17, NGN: 1398.92, NOK: 9.9487, NZD: 1.8609, PHP: 64.242,
    PKR: 276.5935, PLN: 4.1512, RSD: 110.2343, RUB: 82.5571, SAR: 3.75,
    SEK: 10.5133, SGD: 1.3012, THB: 34.0651, TRY: 51.5818, TWD: 33.0986,
    UAH: 45.0895, UYU: 41.4547, VND: 26045.31, ZAR: 17.7929
  };
  var FIAT_CODES = ['AED', 'ARS', 'AUD', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY', 'COP', 'CZK', 'DKK', 'EUR', 'GBP', 'GHS', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'JPY', 'KRW', 'MXN', 'MYR', 'NGN', 'NOK', 'NZD', 'PHP', 'PKR', 'PLN', 'RSD', 'RUB', 'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'UAH', 'USD', 'UYU', 'VND', 'ZAR'];
  var FIAT_SKIP_ASSETS = { bitcoinregtest: true, bitcointestnet: true, test_cardano: true };
  var FIAT_USD_PEG_TICKERS = { USDT: 1, USDC: 1, DAI: 1, TUSD: 1, USDP: 1, GUSD: 1, FDUSD: 1, USDE: 1, USDS: 1, PYUSD: 1, BUSD: 1, USDD: 1, UST: 1, USDT0: 1, RLUSD: 1, USD1: 1, LUSD: 1, SUSD: 1, CUSD: 1, ZUSD: 1 };
  // Simulated Buy/Sell limits in USD. Every local currency gets the converted
  // equivalent (e.g. $30 min / $29,850 max buy -> EUR = x 0.9365) and limits
  // update when live FX rates arrive. The $30 Buy minimum applies to every
  // crypto asset.
  var FIAT_BUY_MIN = 30;
  var FIAT_BUY_MAX = 29850;
  var FIAT_SELL_MIN = 20;
  var FIAT_SELL_MAX = 8000;

  function nativeFiatMinFx() {
    var min = 1;
    FIAT_CODES.forEach(function (code) {
      var v = Number(FIAT_FX[code]);
      if (v > 0 && v < min) min = v;
    });
    return min > 0 ? min : 0.5;
  }

  function nativeFiatApplyFx(fx) {
    if (!fx || !fx.rates || typeof fx.rates !== 'object') return false;
    var changed = false;
    FIAT_CODES.forEach(function (code) {
      var v = Number(fx.rates[code]);
      if (!Number.isFinite(v) || v <= 0) return;
      if (code === 'USD') v = 1;
      v = Math.round(v * 1e6) / 1e6;
      if (Math.abs(v - FIAT_FX[code]) > 1e-9) {
        FIAT_FX[code] = v;
        changed = true;
      }
    });
    if (changed || fx.updatedAt) {
      SIM.fxMeta = {
        updatedAt: Number(fx.updatedAt) || 0,
        fetchedAt: Number(fx.fetchedAt) || 0,
        source: String(fx.source || 'open.er-api.com')
      };
    }
    return changed;
  }

  function nativeFiatFallbackPrice(name, ticker) {
    var t = String(ticker || '').toUpperCase();
    if (t && FIAT_USD_PEG_TICKERS[t]) return 1;
    try {
      var a = getAssets()[name];
      if (a && String(a.fiatPeg || '').toUpperCase() === 'USD') return 1;
    } catch (e) { /* ignore */ }
    var key = String(name || t || 'unknown');
    var h = 2166136261;
    for (var i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return Number((0.01 + ((h % 100000) / 100000) * 24).toPrecision(6));
  }

  function nativeFiatRound2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }
  function nativeFiatRound8(n) {
    return Math.round((Number(n) || 0) * 1e8) / 1e8;
  }
  function nativeFiatFloor8(n) {
    return Math.floor((Number(n) || 0) * 1e8) / 1e8;
  }
  function nativeFiatCeil8(n) {
    return Math.ceil((Number(n) || 0) * 1e8) / 1e8;
  }

  function nativeFiatCtx() {
    var nf = SIM.nativeFiat;
    if (nf.ready && nf.H && nf.flux && nf.S && nf.nav && nf.FiatOrder && nf.FiatOrderSet) return nf;
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      if (!wr) return null;
      var flux = wr(8);
      var store = (flux && flux.store) || window.store;
      if (!flux || !store || typeof flux.dispatchReduxEvent !== 'function') return null;
      var H = wr(25) && wr(25).default;
      if (!H) return null;
      // H is an IoC proxy that throws until its target is ready.
      var fr = H.fiatRamp;
      if (!fr) return null;
      var selMod = wr(4);
      var S = (selMod && selMod.default) || selMod;
      var orderMod = wr(10);
      var FiatOrder = orderMod && orderMod.FiatOrder;
      var FiatOrderSet = orderMod && orderMod.FiatOrderSet;
      var nav = wr(78);
      if (!S || !FiatOrder || !FiatOrderSet || !nav) return null;
      nf.wr = wr; nf.flux = flux; nf.store = store; nf.S = S;
      nf.nav = nav; nf.H = H; nf.FiatOrder = FiatOrder; nf.FiatOrderSet = FiatOrderSet;
      nf.ready = true;
      return nf;
    } catch (e) {
      return null;
    }
  }

  function nativeFiatActiveAccount(nf) {
    try {
      var acct = nf.S.walletAccounts.active(nf.store.getState());
      if (typeof acct === 'string' && acct) return acct;
      if (acct && typeof acct === 'object') return String(acct.name || acct.id || 'exodus_0');
    } catch (e) { /* ignore */ }
    return 'exodus_0';
  }

  function nativeFiatRouteOn() {
    try {
      var nav = SIM.nativeFiat.nav;
      if (!nav) {
        var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
        nav = wr && wr(78);
      }
      var loc = nav && typeof nav.getLocation === 'function' ? nav.getLocation() : null;
      var p = loc && loc.pathname ? String(loc.pathname) : '';
      return p === '/fiat-onramp' || p.indexOf('/fiat-onramp/') === 0;
    } catch (e) {
      return false;
    }
  }

  function nativeFiatBuildAssets() {
    var nf = SIM.nativeFiat;
    if (!nf || !nf.S || !nf.store) return null;
    var st = nf.store.getState();
    var all = (nf.S.assets && nf.S.assets.all(st)) || {};
    var out = {};
    var info = {};
    // Version tag: bump when the published fiat asset/provider shape changes so
    // a running app republishes fiatAssets.
    var sigBits = ['v4'];
    var minFx = nativeFiatMinFx();
    FIAT_CODES.forEach(function (code) {
      var fx = FIAT_FX[code] || 1;
      // Fiat assets are keyed by PROVIDER name (moonpay), matching the crypto
      // side: the native selectors intersect provider keys between fiat and
      // crypto assets to decide availability (isAssetBuyIntersection/isOn),
      // and getLimitsByAssets reads fiatAsset.providers[provider]. Limits are
      // expressed in the selected local currency: $30 min / $29,850 max buy
      // and $20 min / $8,000 max sell converted from USD at the FX rate.
      var fiatMinBuy = nativeFiatRound2(FIAT_BUY_MIN * fx);
      var fiatMaxBuy = nativeFiatRound2(FIAT_BUY_MAX * fx);
      var fiatMinSell = nativeFiatRound2(FIAT_SELL_MIN * fx);
      var fiatMaxSell = nativeFiatRound2(FIAT_SELL_MAX * fx);
      out[code] = {
        type: 'fiat',
        name: code,
        providers: {
          moonpay: {
            isBuySupported: true, isSellSupported: true,
            minBuyAmount: fiatMinBuy,
            maxBuyAmount: fiatMaxBuy,
            minSellAmount: fiatMinSell,
            maxSellAmount: fiatMaxSell
          }
        }
      };
      sigBits.push(code + ':' + fx + ':' + fiatMinBuy + ':' + fiatMaxBuy + ':' + fiatMinSell + ':' + fiatMaxSell);
    });
    // Offer every native crypto asset, not only the enabled toggle list, so
    // every coin on Exodus can be bought/sold in the simulation. Skip cash,
    // combined multi-network placeholders (not real coins) and testnets.
    Object.keys(all).sort().forEach(function (name) {
      var a = all[name];
      if (!a || !name || name === CASH_NAME || FIAT_SKIP_ASSETS[name]) return;
      if (a.assetType === 'MULTI_NETWORK_ASSET' || a.assetType === 'FIAT' || a.type === 'fiat' || a.isCombined === true) return;
      if (isCombinedAsset(a)) return;
      var ticker = a.displayTicker || rawAssetTicker(name) || a.ticker || '';
      var price = nativeSwapPrice(a);
      if (!(price > 0)) price = nativeFiatFallbackPrice(name, ticker);
      if (!(price > 0)) return;
      var r = FIAT_FEE_RATE;
      var minBuy = Math.max(1e-8, nativeFiatFloor8((FIAT_BUY_MIN * (1 - r)) / price));
      var maxBuy = Math.max(minBuy, nativeFiatCeil8(FIAT_BUY_MAX / (price * minFx)));
      var minSell = Math.max(1e-8, nativeFiatCeil8(FIAT_SELL_MIN / price));
      var maxSell = Math.max(minSell, nativeFiatFloor8(FIAT_SELL_MAX / (price * minFx)));
      var priceMap = {};
      FIAT_CODES.forEach(function (code) {
        priceMap[code] = price * (FIAT_FX[code] || 1);
      });
      out[name] = {
        type: 'crypto',
        name: name,
        displayTicker: ticker,
        providers: {
          moonpay: {
            isBuySupported: true,
            isSellSupported: true,
            minBuyAmount: minBuy,
            maxBuyAmount: maxBuy,
            minSellAmount: minSell,
            maxSellAmount: maxSell,
            price: priceMap
          }
        }
      };
      info[name] = {
        name: name, ticker: ticker, priceUsd: price,
        minBuy: minBuy, maxBuy: maxBuy, minSell: minSell, maxSell: maxSell
      };
      sigBits.push(name + ':' + ticker + ':' + price.toPrecision(12) + ':' +
        minBuy + ':' + maxBuy + ':' + minSell + ':' + maxSell);
    });
    nf.assets = out;
    nf.assetsInfo = info;
    nf.assetsSig = sigBits.join('|');
    return out;
  }

  function nativeFiatEnsureAssets() {
    var nf = SIM.nativeFiat;
    var assets = nativeFiatBuildAssets();
    return assets || nf.assets || {};
  }

  function nativeFiatResolveName(v) {
    if (!v) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'object') return String(v.name || v.assetName || v.asset || '');
    return String(v);
  }

  function nativeFiatMakeQuote(args) {
    try {
      var nf = SIM.nativeFiat;
      if (!nf || !nf.assetsInfo) return null;
      var p = args || {};
      var fromName = nativeFiatResolveName(p.fromAsset);
      var toName = nativeFiatResolveName(p.toAsset);
      var type = p.type === 'sell' ? 'sell'
        : (p.type === 'buy' ? 'buy' : (FIAT_CODES.indexOf(fromName) !== -1 ? 'buy' : 'sell'));
      var cryptoName = type === 'sell' ? fromName : toName;
      var fiatCode = type === 'sell' ? toName : fromName;
      if (FIAT_CODES.indexOf(fiatCode) === -1) fiatCode = 'USD';
      var info = nf.assetsInfo[cryptoName];
      if (!info) return null;
      var r = FIAT_FEE_RATE;
      var fx = FIAT_FX[fiatCode] || 1;
      var rate = info.priceUsd * fx;
      if (!(rate > 0)) return null;
      var fromInput = Number(p.fromAmount);
      var toInput = Number(p.toAmount);
      var hasFrom = Number.isFinite(fromInput) && fromInput > 0;
      var hasTo = Number.isFinite(toInput) && toInput > 0;
      if (!hasFrom && !hasTo) return null;
      var cryptoAmt = 0, fiatAmt = 0, fee = 0;
      if (type === 'buy') {
        if (hasFrom) {
          fiatAmt = nativeFiatRound2(fromInput);
          fee = nativeFiatRound2(fiatAmt * r);
          cryptoAmt = nativeFiatRound8((fiatAmt - fee) / rate);
        } else {
          cryptoAmt = nativeFiatRound8(toInput);
          fiatAmt = nativeFiatRound2((cryptoAmt * rate) / (1 - r));
          fee = nativeFiatRound2(fiatAmt * r);
        }
      } else {
        if (hasFrom) {
          cryptoAmt = nativeFiatRound8(fromInput);
          var gross = cryptoAmt * rate;
          fee = nativeFiatRound2(gross * r);
          fiatAmt = nativeFiatRound2(gross - fee);
        } else {
          var targetFiat = nativeFiatRound2(toInput);
          var gross2 = targetFiat / (1 - r);
          fee = nativeFiatRound2(gross2 * r);
          cryptoAmt = nativeFiatRound8(gross2 / rate);
          fiatAmt = nativeFiatRound2(gross2 - fee);
        }
      }
      if (!(cryptoAmt > 0) || !(fiatAmt > 0)) return null;
      var fromAmt = type === 'buy' ? fiatAmt : cryptoAmt;
      var toAmt = type === 'buy' ? cryptoAmt : fiatAmt;
      var usdPrice = info.priceUsd;
      var fiatMinBuy = nativeFiatRound2(FIAT_BUY_MIN * fx);
      var fiatMaxBuy = nativeFiatRound2(FIAT_BUY_MAX * fx);
      var fiatMinSell = nativeFiatRound2(FIAT_SELL_MIN * fx);
      var fiatMaxSell = nativeFiatRound2(FIAT_SELL_MAX * fx);
      // Crypto-side buy limits must describe the crypto actually received for
      // the fiat limits (after the provider fee). The native validator compares
      // round8(fiat / rate) against to.minBuyAmount and treats a larger
      // to.minBuyAmount as a stricter minimum; using ceil8(30 / price) made
      // the exact $30 minimum intermittently fail by one satoshi. Matching the
      // fee-adjusted floor8 used in nativeFiatBuildAssets keeps the fiat limit
      // authoritative: $30 min / $29,850 max (converted per local currency).
      var cryptoMinBuy = Math.max(1e-8, nativeFiatFloor8((FIAT_BUY_MIN * (1 - r)) / usdPrice));
      var cryptoMaxBuy = Math.max(cryptoMinBuy, nativeFiatFloor8((FIAT_BUY_MAX * (1 - r)) / usdPrice));
      var cryptoMinSell = nativeFiatCeil8(FIAT_SELL_MIN / usdPrice);
      var cryptoMaxSell = nativeFiatFloor8(FIAT_SELL_MAX / usdPrice);
      var from = { amount: fromAmt, totalAmount: fromAmt, precision: type === 'buy' ? 2 : 8 };
      if (type === 'buy') {
        from.minBuyAmount = fiatMinBuy;
        from.maxBuyAmount = fiatMaxBuy;
      } else {
        from.minSellAmount = cryptoMinSell;
        from.maxSellAmount = cryptoMaxSell;
      }
      var to = { amount: toAmt, totalAmount: toAmt, precision: type === 'buy' ? 8 : 2 };
      if (type === 'buy') {
        to.minBuyAmount = cryptoMinBuy;
        to.maxBuyAmount = cryptoMaxBuy;
      } else {
        to.minSellAmount = fiatMinSell;
        to.maxSellAmount = fiatMaxSell;
      }
      return {
        provider: 'moonpay',
        type: type,
        rate: rate,
        totalFee: fee,
        // Sell validation formats the top-level totalAmount as a crypto amount.
        totalAmount: type === 'buy' ? fiatAmt : cryptoAmt,
        from: from,
        to: to
      };
    } catch (e) {
      return null;
    }
  }

  function nativeFiatBuildOrderRecords(nf) {
    var out = [];
    if (!SIM.state || !Array.isArray(SIM.state.transactions)) return out;
    var st = nf.store.getState();
    var all = (nf.S && nf.S.assets && nf.S.assets.all(st)) || {};
    var txs = SIM.state.transactions.slice().sort(function (a, b) {
      var ta = new Date(a && a.date ? a.date : 0).getTime() || 0;
      var tb = new Date(b && b.date ? b.date : 0).getTime() || 0;
      return ta - tb;
    });
    txs.forEach(function (tx) {
      if (!tx || !tx.id) return;
      var account = normalizeWalletAccountName(tx.walletAccount);
      var isBuy = tx.kind === 'buy';
      var isSell = tx.kind === 'sell';
      if (!isBuy && !isSell) return;
      var cryptoName = tx.assetName;
      if (!cryptoName || !all[cryptoName]) return;
      var asset = all[cryptoName];
      var units = Number(tx.amount) || 0;
      if (!(units > 0)) return;
      var price = Number(tx.price);
      if (!(price > 0)) {
        var info = nf.assetsInfo && nf.assetsInfo[cryptoName];
        price = info && info.priceUsd > 0 ? info.priceUsd : nativeSwapPrice(asset);
      }
      if (!(price > 0)) price = 1;
      var fiatUsd = Number(tx.fiatAmount);
      if (!(fiatUsd > 0)) fiatUsd = nativeFiatRound2(units * price);
      fiatUsd = nativeFiatRound2(fiatUsd);
      if (!(fiatUsd > 0)) return;
      var feeRaw = Number(tx.fee);
      var feeUsd = Number.isFinite(feeRaw) && feeRaw > 0 ? nativeFiatRound2(feeRaw) : 0;
      var unitJson = serializeUnitJson(asset, units);
      if (!unitJson) return;
      var when = tx.confirmedAt || tx.date || Date.now();
      var d = new Date(when);
      var iso = isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
      var id = String(tx.orderId || ('sim_' + tx.id));
      var addrTo = tx.to ? String(tx.to) : null;
      var addrFrom = tx.from ? String(tx.from) : null;
      var rec = {
        orderId: id,
        orderType: isBuy ? 'buy' : 'sell',
        provider: tx.provider || 'moonpay',
        providerOrderId: id,
        status: 'completed',
        paymentMethodType: tx.paymentMethodType || 'card',
        fees: { networkFee: 0, providerFee: feeUsd, processingFee: 0, totalFee: feeUsd },
        fiatValue: fiatUsd,
        providerRate: price,
        exodusRate: price,
        date: iso
      };
      if (isBuy) {
        rec.fromAsset = 'USD';
        rec.fromAmount = fiatUsd;
        rec.fromAddress = null;
        rec.fromWalletAccount = null;
        rec.toAsset = cryptoName;
        rec.toAmount = unitJson;
        rec.toAddress = addrTo;
        rec.toWalletAccount = account;
      } else {
        rec.fromAsset = cryptoName;
        rec.fromAmount = unitJson;
        rec.fromAddress = addrFrom;
        rec.fromWalletAccount = account;
        rec.toAsset = 'USD';
        rec.toAmount = fiatUsd;
        rec.toAddress = null;
        rec.toWalletAccount = null;
      }
      out.push(rec);
    });
    return out;
  }

  function nativeFiatBuildBridge(nf) {
    if (nf.bridge) return nf.bridge;
    var bridge = {};

    bridge.fetchAssets = async function simFiatFetchAssets() {
      return nativeFiatEnsureAssets();
    };
    bridge.updateAssets = async function simFiatUpdateAssets() {
      return nativeFiatEnsureAssets();
    };
    bridge.getAssetsByPaymentMethod = function simFiatAssetsByPaymentMethod(assets) {
      return Array.isArray(assets) ? assets : Object.keys(nativeFiatEnsureAssets()).map(function (k) {
        return nf.assets[k];
      });
    };
    bridge.getPaymentMethods = async function simFiatPaymentMethods() {
      return { default: 'card', options: [{ id: 'card', providers: ['moonpay'] }] };
    };
    bridge.getProvider = async function simFiatGetProvider() {
      return 'moonpay';
    };
    bridge.getProviderEnabled = async function simFiatGetProviderEnabled() {
      return true;
    };
    bridge.getQuote = async function simFiatGetQuote(provider, args) {
      nativeFiatEnsureAssets();
      var q = nativeFiatMakeQuote(args || {});
      if (!q) throw new Error('Unable to calculate a quote.');
      return q;
    };
    bridge.getQuotes = async function simFiatGetQuotes(args) {
      try {
        nativeFiatEnsureAssets();
        var q = nativeFiatMakeQuote(args || {});
        return q ? { moonpay: q } : {};
      } catch (e) {
        return {};
      }
    };

    bridge.createOrder = async function simFiatCreateOrder(args) {
      var p = args || {};
      nativeFiatEnsureAssets();
      var type = p.type === 'sell' ? 'sell' : 'buy';
      var fromName = nativeFiatResolveName(p.fromAssetName || p.fromAsset);
      var toName = nativeFiatResolveName(p.toAssetName || p.toAsset);
      var cryptoName = type === 'buy' ? toName : fromName;
      var info = nf.assetsInfo && nf.assetsInfo[cryptoName];
      if (!info) {
        var ticker = String(type === 'buy' ? (p.toAsset || '') : (p.fromAsset || '')).toUpperCase();
        var keys = Object.keys(nf.assetsInfo || {});
        for (var i = 0; i < keys.length; i++) {
          var cand = nf.assetsInfo[keys[i]];
          if (cand && String(cand.ticker || '').toUpperCase() === ticker) {
            cryptoName = keys[i];
            info = cand;
            break;
          }
        }
      }
      if (!info) throw new Error('not a supported coin');
      var fiatCode = type === 'buy' ? fromName : toName;
      if (FIAT_CODES.indexOf(fiatCode) === -1) {
        var other = type === 'buy' ? toName : fromName;
        fiatCode = FIAT_CODES.indexOf(other) !== -1 ? other : 'USD';
      }
      var fx = FIAT_FX[fiatCode] || 1;
      var cryptoUnits = type === 'buy' ? Number(p.toAmount) : Number(p.fromAmount);
      var fiatUnits = type === 'buy' ? Number(p.fromAmount) : Number(p.toAmount);
      if (!(cryptoUnits > 0) || !(fiatUnits > 0)) throw new Error('Enter an amount to continue.');
      cryptoUnits = nativeFiatRound8(cryptoUnits);
      fiatUnits = nativeFiatRound2(fiatUnits);
      if (!(cryptoUnits > 0) || !(fiatUnits > 0)) throw new Error('Enter an amount to continue.');
      var key = type + '|' + cryptoName + '|' + fiatCode + '|' + cryptoUnits + '|' + fiatUnits;
      var now = Date.now();
      var lock = nf.createLock;
      if (lock && lock.key === key && now - lock.at < 1500 && nf.pendingOrders[lock.orderId]) {
        return { id: lock.orderId };
      }
      var fiatUsd = nativeFiatRound2(fiatUnits / fx);
      if (!(fiatUsd > 0)) throw new Error('Enter an amount to continue.');
      var feeRaw = Number(p.totalFee);
      if (!Number.isFinite(feeRaw) || feeRaw < 0) {
        if (type === 'buy') feeRaw = nativeFiatRound2(fiatUnits * FIAT_FEE_RATE);
        else feeRaw = nativeFiatRound2((fiatUnits / (1 - FIAT_FEE_RATE)) * FIAT_FEE_RATE);
      }
      var feeUsd = nativeFiatRound2(feeRaw / fx);
      var orderId = 'sim_ord_' + now.toString(36) + '_' + Math.floor(Math.random() * 1e6).toString(36);
      nf.pendingOrders[orderId] = {
        orderId: orderId,
        type: type,
        walletAccount: normalizeWalletAccountName(nativeFiatActiveAccount(nf)),
        cryptoName: cryptoName,
        ticker: info.ticker,
        fiatCode: fiatCode,
        fiatUnits: fiatUnits,
        cryptoUnits: cryptoUnits,
        fiatUsd: fiatUsd,
        feeUsd: feeUsd,
        priceUsd: info.priceUsd,
        provider: 'moonpay',
        paymentMethod: String(p.paymentMethod || 'card'),
        userAddress: String(p.userAddress || ''),
        createdAt: now
      };
      nf.createLock = { key: key, orderId: orderId, at: now };
      return { id: orderId };
    };

    bridge.getWidgetUrl = async function simFiatGetWidgetUrl(args) {
      var p = args || {};
      var orderId = String(p.orderId || '');
      if (!orderId) throw new Error('Missing order.');
      return 'https://sim.exodus.test/widget?orderId=' + encodeURIComponent(orderId);
    };

    bridge.getOrder = async function simFiatGetOrder() { return null; };
    bridge.syncOrder = async function simFiatSyncOrder() { return true; };
    bridge.addOrderEvent = async function simFiatAddOrderEvent() { return undefined; };
    bridge.updateOrder = async function simFiatUpdateOrder() { return undefined; };
    bridge.updateProviderOrder = async function simFiatUpdateProviderOrder() { return undefined; };
    bridge.updateUser = async function simFiatUpdateUser() { return undefined; };
    bridge.createOrderDeposit = async function simFiatCreateOrderDeposit() { return null; };
    bridge.hideFailedOrderNotification = async function simFiatHideFailed() { return undefined; };
    bridge.getServerUrl = function simFiatGetServerUrl() { return 'https://fiat.a.exodus.io/'; };
    bridge.getToken = async function simFiatGetToken() { return 'simulated'; };
    bridge.getMeshAssets = async function simFiatMeshAssets() { return []; };
    bridge.getMeshIntegrations = async function simFiatMeshIntegrations() { return []; };
    bridge.getMeshLinkUri = async function simFiatMeshLinkUri() { return ''; };
    bridge.getOrders = async function simFiatGetOrders() {
      return { ok: true, status: 200, json: async function () { return []; }, headers: { get: function () { return null; } } };
    };
    // Never let the native plugin reach the real fiat server on unlock. The
    // real load() resolves when the fiat service is ready, which then starts
    // the native fiatOrdersMonitor / atom observers and overwrites our
    // simulated state; keep it pending so only this bridge supplies fiat data.
    bridge.load = function simFiatLoad() { return new Promise(function () { /* pending by design */ }); };
    bridge.stop = function simFiatStop() { return undefined; };

    Object.keys(bridge).forEach(function (k) {
      try { bridge[k].__exodusTestBridge = true; } catch (e) { /* ignore */ }
    });
    nf.bridge = bridge;
    return bridge;
  }

  function nativeFiatPatchRpc(nf) {
    if (nf.rpcPatched) return;
    try {
      var rpc = nf.wr(53) && nf.wr(53).rpcRenderer;
      if (!rpc || typeof rpc.invoke !== 'function') return;
      if (rpc.__exodusTestFiatPatched) { nf.rpcPatched = true; return; }
      var orig = rpc.invoke.bind(rpc);
      var patched = function (channel, url) {
        try {
          if (channel === 'openExternal:unchecked' && typeof url === 'string' && url.indexOf('sim.exodus.test') !== -1) {
            var m = /[?&]orderId=([^&]+)/.exec(url);
            var orderId = '';
            try { orderId = m ? decodeURIComponent(m[1]) : ''; } catch (eDec) { orderId = m ? m[1] : ''; }
            if (orderId) {
              setTimeout(function () {
                try { nativeFiatCompleteOrder(orderId); } catch (eComp) { /* ignore */ }
              }, 0);
            }
            return Promise.resolve();
          }
        } catch (e) { /* fall through to the original */ }
        return orig.apply(rpc, arguments);
      };
      var assigned = false;
      try { rpc.invoke = patched; assigned = rpc.invoke === patched; } catch (eAssign) { assigned = false; }
      if (!assigned) {
        try {
          Object.defineProperty(rpc, 'invoke', { value: patched, configurable: true, writable: true, enumerable: true });
          assigned = rpc.invoke === patched;
        } catch (eDef) { assigned = false; }
      }
      if (assigned) {
        try { patched.__exodusTestFiatPatched = true; } catch (eMark) { /* ignore */ }
        try { rpc.__exodusTestFiatPatched = true; } catch (eMark2) { /* ignore */ }
        nf.rpcPatched = true;
      }
    } catch (e) { /* ignore */ }
  }

  function nativeFiatPublish(force) {
    var nf = nativeFiatCtx();
    if (!nf || nf.publishing) return false;
    if (!SIM.state) return false;
    var now = Date.now();
    var assets = null;
    try { assets = nativeFiatEnsureAssets(); } catch (eAs) { assets = null; }
    var hasAssets = !!(assets && typeof assets === 'object' && Object.keys(assets).length);
    // Live price or FX changes alter the provider price maps and limits. Do
    // not let the 900ms publish throttle leave fiatRamp.assets behind the
    // native rates/balances: when the asset signature is dirty, publish now so
    // displayed prices, limits and quotes always come from the same snapshot.
    if (!force && now - nf.lastPublish < 900) {
      var preSt = null;
      try { preSt = nf.store.getState(); } catch (ePre) { preSt = null; }
      var preAssets = preSt && preSt.fiatRamp && preSt.fiatRamp.assets && preSt.fiatRamp.assets.data;
      var preHasAssets = !!(preAssets && typeof preAssets === 'object' && Object.keys(preAssets).length);
      var assetsDirty = hasAssets && (!preHasAssets || nf.assetsPublishedSig !== nf.assetsSig);
      if (!assetsDirty) return false;
    }
    nf.publishing = true;
    try {
      var st = nf.store.getState();
      if (!st) return false;
      var dispatch = function (name, payload) {
        try { nf.flux.dispatchReduxEvent(name, payload); } catch (e) { /* ignore */ }
      };

      // 1) Remote config gate: preserve every existing key, enable the dapp.
      var rc = (st.remoteConfig && st.remoteConfig.data) || null;
      var rcOn = !!(rc && rc.dapps && rc.dapps.fiatOnramp && rc.dapps.fiatOnramp.enabled === true);
      if (!rcOn) {
        var nextRc = {};
        try {
          if (rc && typeof rc === 'object') {
            Object.keys(rc).forEach(function (k) { nextRc[k] = rc[k]; });
            if (rc.dapps && typeof rc.dapps === 'object') {
              var dapps = {};
              Object.keys(rc.dapps).forEach(function (k) { dapps[k] = rc.dapps[k]; });
              var prevOnramp = rc.dapps.fiatOnramp;
              var nextOnramp = (prevOnramp && typeof prevOnramp === 'object') ? Object.assign({}, prevOnramp) : {};
              nextOnramp.enabled = true;
              dapps.fiatOnramp = nextOnramp;
              dapps.exchange = (dapps.exchange && typeof dapps.exchange === 'object') ? dapps.exchange : { enabled: true };
              nextRc.dapps = dapps;
            } else {
              nextRc.dapps = { fiatOnramp: { enabled: true }, exchange: { enabled: true } };
            }
          } else {
            nextRc = { dapps: { fiatOnramp: { enabled: true }, exchange: { enabled: true } }, meta: {} };
          }
          if (!nextRc.meta) nextRc.meta = {};
        } catch (eRc) {
          nextRc = { dapps: { fiatOnramp: { enabled: true }, exchange: { enabled: true } }, meta: {} };
        }
        dispatch('remoteConfig', nextRc);
      }

      // 2) Geolocation: the simulated on-ramp is always available (US rates).
      var geo = st.geolocation && st.geolocation.data;
      var geoOk = !!(geo && String(geo.countryCode || '').toUpperCase() === 'US' && geo.isAllowed !== false);
      if (!geoOk) {
        var prevGeo = (geo && typeof geo === 'object') ? geo : {};
        var nextGeo = Object.assign({}, prevGeo, {
          countryCode: 'US', countryName: 'United States', ip: '1.2.3.4',
          isAllowed: true, isProxy: false, regionCode: 'CA', regionName: 'California',
          timezoneName: 'America/Los_Angeles'
        });
        dispatch('geolocation', nextGeo);
      }

      // 3) Supported fiat/crypto assets (live simulated prices + provider limits).
      // Publish independently of the other slices: with no crypto prices yet
      // the fiat assets/config/countries/user still need to be present so the
      // native page can render instead of staying on its loader.
      var frState = st.fiatRamp || {};
      var publishedAssets = frState.assets && frState.assets.data && typeof frState.assets.data === 'object'
        ? frState.assets.data : null;
      var assetsMissing = !publishedAssets || Object.keys(publishedAssets).length === 0;
      if (hasAssets && (assetsMissing || nf.assetsPublishedSig !== nf.assetsSig)) {
        dispatch('fiatAssets', assets);
        nf.assetsPublishedSig = nf.assetsSig;
      }

      // 4) Provider config: MoonPay (card) only, no zero-fee promos.
      var cfg = frState.config;
      var cfgData = cfg && cfg.loaded ? cfg.data : null;
      var cfgOk = !!(cfgData && cfgData.enabled === true &&
        cfgData.zeroFeesEnabled === false && cfgData.moonpayZeroFeesEnabled === false &&
        cfgData.providers && cfgData.providers.moonpay && cfgData.providers.moonpay.enabled === true &&
        (!cfgData.providers.ramp || cfgData.providers.ramp.enabled === false) &&
        (!cfgData.providers.blockchain || cfgData.providers.blockchain.enabled === false) &&
        (!cfgData.providers.sardine || cfgData.providers.sardine.enabled === false));
      if (!cfgOk) {
        dispatch('fiatConfig', {
          enabled: true,
          zeroFeesEnabled: false,
          moonpayZeroFeesEnabled: false,
          providers: {
            moonpay: { enabled: true },
            ramp: { enabled: false },
            blockchain: { enabled: false },
            sardine: { enabled: false }
          },
          paymentMethodTypes: {}
        });
      }

      // 5) Countries supported by the simulated MoonPay provider.
      var ctry = frState.countries;
      var ctryData = ctry && ctry.loaded ? ctry.data : null;
      var ctryOk = !!(ctryData && ctryData.US && ctryData.US.providers && ctryData.US.providers.moonpay &&
        ctryData.US.providers.moonpay.isBuySupported === true && ctryData.US.providers.moonpay.isSellSupported === true);
      if (!ctryOk) {
        dispatch('fiatCountries', {
          US: { code: 'US', name: 'United States', providers: { moonpay: { isBuySupported: true, isSellSupported: true } } },
          GB: { code: 'GB', name: 'United Kingdom', providers: { moonpay: { isBuySupported: true, isSellSupported: true } } }
        });
      }

      // 6) Simulated verified user.
      var usr = frState.user;
      var usrData = usr && usr.loaded ? usr.data : null;
      var usrOk = !!(usrData && usrData.authenticated === true && usrData.kyc && usrData.kyc.moonpay === true);
      if (!usrOk) {
        dispatch('fiatUser', { authenticated: true, kyc: { moonpay: true } });
      }

      // 7) Buy/Sell orders for the native History tab.
      var records = nativeFiatBuildOrderRecords(nf);
      var ordersSig = '';
      try { ordersSig = JSON.stringify(records); } catch (eSig) { ordersSig = 'n' + records.length; }
      if (ordersSig !== nf.ordersSig) {
        var set = null;
        try { set = nf.FiatOrderSet.fromArray(records); } catch (eOrd) { set = null; }
        if (set) {
          dispatch('fiatOrders', set);
          nf.ordersSig = ordersSig;
        }
      }
      nf.lastPublish = now;
      return true;
    } catch (e) {
      return false;
    } finally {
      nf.publishing = false;
    }
  }

  function installNativeFiatBridge() {
    var nf = nativeFiatCtx();
    if (!nf) return false;
    var fr = null;
    try { fr = nf.H.fiatRamp; } catch (e) { return false; }
    if (!fr) return false;
    nativeFiatEnsureAssets();
    var bridge = nativeFiatBuildBridge(nf);
    var keys = Object.keys(bridge);
    var ok = true;
    keys.forEach(function (k) {
      if (fr[k] === bridge[k]) return;
      if (fr[k] && fr[k].__exodusTestBridge === true) return;
      try { fr[k] = bridge[k]; } catch (e1) { /* defineProperty below */ }
      if (fr[k] !== bridge[k]) {
        try {
          Object.defineProperty(fr, k, { value: bridge[k], configurable: true, writable: true, enumerable: true });
        } catch (e2) { /* ignore */ }
      }
      if (fr[k] !== bridge[k] && !(fr[k] && fr[k].__exodusTestBridge === true)) ok = false;
    });
    nf.installed = ok || keys.every(function (k) {
      return fr[k] && fr[k].__exodusTestBridge === true;
    });
    nativeFiatPatchRpc(nf);
    if (nf.installed) {
      try { nativeFiatPublish(true); } catch (e3) { /* ignore */ }
    }
    return nf.installed;
  }

  function nativeFiatFormatFiat(amount, code) {
    var n = Number(amount);
    if (!Number.isFinite(n)) n = 0;
    if (!code || code === 'USD') return fmtUsd(n);
    return String(code) + ' ' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function nativeFiatEnsureModal() {
    var nf = SIM.nativeFiat;
    var pop = nf.popup;
    if (pop.modalEl && pop.modalEl.parentNode) return pop.modalEl;
    var overlay = h('div', { id: 'xt-fiat-modal', class: 'xt-fiat-modal', hidden: true, role: 'presentation' });
    var card = h('div', { class: 'xt-fiat-modal__card', role: 'dialog', 'aria-modal': 'true' });
    var icon = h('div', { class: 'xt-fiat-modal__icon' });
    var title = h('div', { class: 'xt-fiat-modal__title' });
    var sub = h('div', { class: 'xt-fiat-modal__sub' });
    var rows = h('div', { class: 'xt-fiat-modal__rows' });
    var actions = h('div', { class: 'xt-fiat-modal__actions' });
    var histBtn = h('button', {
      type: 'button', id: 'xt-fiat-modal-history',
      class: 'xt-fiat-modal__btn xt-fiat-modal__btn--ghost',
      onclick: function (e) { e.preventDefault(); nativeFiatModalViewHistory(); }
    }, 'View History');
    var doneBtn = h('button', {
      type: 'button', id: 'xt-fiat-modal-done',
      class: 'xt-fiat-modal__btn xt-fiat-modal__btn--primary',
      onclick: function (e) { e.preventDefault(); nativeFiatModalDone(); }
    }, 'Done');
    actions.appendChild(histBtn);
    actions.appendChild(doneBtn);
    card.appendChild(icon);
    card.appendChild(title);
    card.appendChild(sub);
    card.appendChild(rows);
    card.appendChild(actions);
    overlay.appendChild(card);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) nativeFiatModalDone();
    });
    document.body.appendChild(overlay);
    pop.modalEl = overlay;
    pop.modalParts = { icon: icon, title: title, sub: sub, rows: rows, histBtn: histBtn, doneBtn: doneBtn, card: card };
    return overlay;
  }

  function nativeFiatShowCompleteModal(order, tx, ok, errMsg) {
    if (!order) return;
    var nf = SIM.nativeFiat;
    var pop = nf.popup;
    var overlay = nativeFiatEnsureModal();
    var parts = pop.modalParts;
    var isBuy = order.type === 'buy';
    var ticker = order.ticker || '';
    clearNode(parts.rows);
    var addRow = function (label, value, cls) {
      parts.rows.appendChild(h('div', { class: 'xt-fiat-modal__row' },
        h('span', { class: 'xt-fiat-modal__k' }, label),
        h('span', { class: 'xt-fiat-modal__v' + (cls ? ' ' + cls : '') }, value)));
    };
    if (ok) {
      addRow('Amount', amountToString(order.cryptoUnits) + ' ' + ticker);
      addRow(isBuy ? 'Paid' : 'Received', nativeFiatFormatFiat(order.fiatUnits, order.fiatCode));
      addRow('Fee', fmtUsd(order.feeUsd));
      addRow('Provider', 'MoonPay');
      addRow('Order ID', order.orderId, 'xt-fiat-modal__v--mono');
      parts.title.textContent = isBuy ? 'Purchase complete' : 'Sale complete';
      parts.sub.textContent = isBuy
        ? 'Your purchase was credited to your wallet.'
        : 'Your sale was credited to Cash.';
      clearNode(parts.icon);
      parts.icon.className = 'xt-fiat-modal__icon is-ok';
      parts.icon.appendChild(makeIcon('check'));
      parts.histBtn.hidden = false;
      parts.doneBtn.textContent = 'Done';
    } else {
      addRow('Amount', amountToString(order.cryptoUnits) + ' ' + ticker);
      addRow('Order ID', order.orderId, 'xt-fiat-modal__v--mono');
      parts.rows.appendChild(h('div', { class: 'xt-fiat-modal__error' },
        String(errMsg || 'The order could not be completed.')));
      parts.title.textContent = isBuy ? 'Purchase failed' : 'Sale failed';
      parts.sub.textContent = 'No funds were moved.';
      clearNode(parts.icon);
      parts.icon.className = 'xt-fiat-modal__icon is-error';
      parts.icon.appendChild(makeIcon('x'));
      parts.histBtn.hidden = true;
      parts.doneBtn.textContent = 'Close';
    }
    pop.modalData = { order: order, ok: !!ok, type: order.type };
    pop.modalVisible = true;
    overlay.hidden = false;
    try { overlay.classList.add('is-visible'); } catch (eVis) { /* ignore */ }
    nativeFiatUpdateClosePill();
    try { parts.doneBtn.focus(); } catch (eFocus) { /* ignore */ }
  }

  function nativeFiatCloseModal() {
    var nf = SIM.nativeFiat;
    if (!nf) return false;
    var pop = nf.popup;
    if (!pop.modalVisible) return false;
    pop.modalVisible = false;
    pop.modalData = null;
    if (pop.modalEl) {
      pop.modalEl.hidden = true;
      try { pop.modalEl.classList.remove('is-visible'); } catch (e) { /* ignore */ }
    }
    nativeFiatUpdateClosePill();
    return true;
  }

  function nativeFiatModalDone() {
    var nf = SIM.nativeFiat;
    var pop = nf.popup;
    var data = pop.modalData;
    var wasSuccess = !!(data && data.ok);
    nativeFiatCloseModal();
    if (wasSuccess && pop.active) nativeFiatClosePopup();
  }

  function nativeFiatModalViewHistory() {
    var nf = SIM.nativeFiat;
    nativeFiatCloseModal();
    try {
      if (nf.nav && typeof nf.nav.navigateTo === 'function') nf.nav.navigateTo('/fiat-onramp/history');
    } catch (e) { /* ignore */ }
  }

  function nativeFiatUpdateClosePill() {
    // The custom X/Close pill over the native Buy/Sell page was removed.
    var nf = SIM.nativeFiat;
    if (nf && nf.popup) nf.popup.closeEl = null;
    try {
      var stale = document.querySelectorAll('#xt-fiat-close, .xt-fiat-close');
      for (var i = 0; i < stale.length; i++) {
        if (stale[i] && stale[i].parentNode) stale[i].parentNode.removeChild(stale[i]);
      }
    } catch (e) { /* ignore */ }
  }

  function nativeFiatClosePopup() {
    var nf = SIM.nativeFiat;
    var pop = nf.popup;
    if (!pop.active) {
      nativeFiatUpdateClosePill();
      return;
    }
    var target = pop.returnTo || '/wallet';
    pop.active = false;
    pop.sawOnramp = false;
    pop.openedAt = 0;
    pop.returnTo = '';
    pop.accMs = 0;
    pop.accumAt = 0;
    if (pop.modalVisible) nativeFiatCloseModal();
    nativeFiatUpdateClosePill();
    try {
      var nav = nf.nav;
      if (!nav) {
        var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
        nav = wr && wr(78);
      }
      if (nav && typeof nav.navigateTo === 'function') nav.navigateTo(target);
    } catch (e) { /* ignore */ }
  }

  function nativeFiatOpenPopup(manual) {
    var nf = SIM.nativeFiat;
    var pop = nf.popup;
    if (!manual && pop.shown) return false;
    if (SIM.add.open) return false;
    var nav = nf.nav || (nativeFiatCtx() ? nf.nav : null);
    if (!nav) {
      try {
        var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
        nav = wr && wr(78);
      } catch (eNav) { nav = null; }
    }
    if (!nav || typeof nav.navigateTo !== 'function') return false;
    var loc = null;
    try { loc = nav.getLocation(); } catch (eLoc) { loc = null; }
    var path = loc && loc.pathname ? String(loc.pathname) : '';
    var ret = '';
    if (path && path !== '/' && path.indexOf('/fiat-onramp') !== 0) {
      ret = path + (loc.search || '') + (loc.hash || '');
    }
    if (!ret) ret = '/wallet';
    pop.returnTo = ret;
    pop.shown = true;
    pop.active = true;
    pop.sawOnramp = false;
    pop.openedAt = Date.now();
    pop.accMs = 0;
    pop.accumAt = 0;
    try { nativeFiatPublish(true); } catch (ePub) { /* ignore */ }
    try { nav.navigateTo('/fiat-onramp/buy'); } catch (eGo) { /* ignore */ }
    nativeFiatUpdateClosePill();
    setTimeout(function () { try { nativeViewSync(); } catch (eSync) { /* ignore */ } }, 60);
    return true;
  }

  function nativeFiatPopupTick() {
    var nf = SIM.nativeFiat;
    if (!nf) return;
    var pop = nf.popup;
    // Keep the native pages supplied (throttled inside publish).
    if (nf.ready) {
      try { nativeFiatPublish(false); } catch (ePub) { /* ignore */ }
    }
    var now = Date.now();
    var onRoute = nativeFiatRouteOn();
    if (pop.active) {
      pop.accumAt = 0;
      if (onRoute) {
        pop.sawOnramp = true;
        pop.openedAt = 0;
        pop.accMs = 0;
      } else if (pop.openedAt && now - pop.openedAt >= 2500) {
        // Navigated for the popup but never reached the on-ramp route.
        pop.active = false;
        pop.returnTo = '';
        pop.openedAt = 0;
        nativeFiatUpdateClosePill();
      }
      return;
    }
    if (pop.shown) {
      pop.accumAt = 0;
      return;
    }
    var paused = !SIM.ready || SIM.add.open || onRoute || !document.getElementById('global-navigation');
    if (paused) {
      pop.accumAt = 0;
      return;
    }
    if (!pop.accumAt) {
      pop.accumAt = now;
      return;
    }
    var dt = now - pop.accumAt;
    pop.accumAt = now;
    if (dt > 0 && dt < 5000) pop.accMs += dt;
    if (pop.accMs >= FIAT_POPUP_DELAY_MS) {
      pop.accumAt = 0;
      pop.accMs = 0;
      nativeFiatOpenPopup(false);
    }
  }

  function nativeFiatCompleteOrder(orderId) {
    var nf = SIM.nativeFiat;
    if (!nf) return;
    var id = String(orderId || '');
    if (!id) return;
    if (nf.doneOrders[id] || nf.completing[id]) return;
    var order = nf.pendingOrders[id];
    if (!order) return;
    nf.completing[id] = true;
    setTimeout(async function () {
      var res = null;
      try {
        var note = (order.type === 'buy' ? 'Bought ' : 'Sold ') +
          amountToString(order.cryptoUnits) + ' ' + order.ticker + ' via MoonPay';
        var orderAccount = normalizeWalletAccountName(order.walletAccount);
        var payload = {
          assetName: order.cryptoName,
          units: order.cryptoUnits,
          usd: order.fiatUsd,
          source: 'onramp',
          provider: order.provider,
          paymentMethodType: order.paymentMethod,
          orderId: order.orderId,
          fiatAmount: order.fiatUsd,
          price: order.priceUsd,
          fee: order.feeUsd,
          walletAccount: orderAccount,
          note: note
        };
        res = await simAction(order.type === 'buy' ? 'buyAsset' : 'sellAsset', payload);
      } catch (e) {
        res = { ok: false, error: String(e && e.message ? e.message : e) };
      }
      delete nf.completing[id];
      if (!res || !res.ok) {
        nativeFiatShowCompleteModal(order, null, false, (res && res.error) || 'The order could not be completed.');
        return;
      }
      delete nf.pendingOrders[id];
      nf.doneOrders[id] = true;
      try { nativeFiatPublish(true); } catch (eP) { /* ignore */ }
      try {
        if (SIM.notify.sound !== false) playSimSound(order.type === 'buy' ? 'receive' : 'send');
        if (SIM.notify.toast !== false) {
          notifyIncoming(order.type === 'buy' ? 'Bought' : 'Sold', {
            assetName: order.cryptoName,
            amount: order.cryptoUnits,
            walletAccount: orderAccount
          });
        }
      } catch (eN) { /* ignore notification errors */ }
      // No completion dialog: the order is simply credited to the account and
      // shows up in the native History tab and Studio Transactions. If this
      // was the timed popup, return to the wallet so the updated balance is
      // visible right away.
      try {
        if (nf.popup && nf.popup.active) nativeFiatClosePopup();
      } catch (eClose) { /* ignore */ }
    }, 650);
  }

  /* ----------------------------------------------------------------------- */
  /* Form state / actions                                                    */
  /* ----------------------------------------------------------------------- */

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
      var preferred = combinedPreferred(combined, combinedKey);
      if (preferred) return preferred;
    }
    if (RAW_BY_NAME[k] || (assets[k] && !isCombinedAsset(assets[k]))) return k;
    if (combined) {
      var preferred2 = combinedPreferred(combined, combinedKey);
      if (preferred2) return preferred2;
    }
    if (assets[k] && isCombinedAsset(assets[k])) return preferredCombinedNetwork(assets[k], k);
    return null;
  }

  function combinedPreferred(combined, key) {
    return preferredCombinedNetwork(combined, key);
  }

  function findActiveAssetName() {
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
    e.classList.toggle('is-error', !!isError);
    e.classList.toggle('is-ok', !isError && !!message);
  }

  function saveLastQuickTx(assetName, amount, direction) {
    var amt = Number(amount);
    if (!assetName || assetName === CASH_NAME) return null;
    if (!isKnownQuickAddTarget(assetName)) return null;
    if (!Number.isFinite(amt) || !(amt > 0)) return null;
    var entry = { assetName: assetName, amount: amt, direction: direction === 'out' ? 'out' : 'in' };
    SIM.quick.last = entry;
    try { localStorage.setItem(LAST_QUICK_TX_KEY, JSON.stringify(entry)); } catch (e) { /* ignore */ }
    return entry;
  }

  function quickTxSource() {
    var els = SIM.addEls;
    var assetName = els && els.assetSel ? els.assetSel.value : '';
    var amt = els && els.amountInput ? parseAmount(els.amountInput.value) : NaN;
    if (assetName && assetName !== CASH_NAME && isKnownQuickAddTarget(assetName) && Number.isFinite(amt) && amt > 0) {
      return { assetName: assetName, amount: amt, ticker: assetTicker(assetName) || assetName, fromForm: true };
    }
    var last = SIM.quick.last;
    if (last && last.assetName && last.assetName !== CASH_NAME && isKnownQuickAddTarget(last.assetName) && Number(last.amount) > 0) {
      return { assetName: last.assetName, amount: Number(last.amount), ticker: assetTicker(last.assetName) || last.assetName, fromForm: false };
    }
    return null;
  }

  function flashQuickStatus(message, isError) {
    var els = SIM.addEls;
    if (!els || !els.quickStatus) return;
    if (SIM.quick.statusTimer) { clearTimeout(SIM.quick.statusTimer); SIM.quick.statusTimer = null; }
    els.quickStatus.textContent = String(message || '');
    els.quickStatus.hidden = !message;
    els.quickStatus.classList.toggle('is-error', !!isError);
    els.quickStatus.classList.toggle('is-ok', !isError && !!message);
    if (message) {
      SIM.quick.statusTimer = setTimeout(function () {
        SIM.quick.statusTimer = null;
        if (SIM.addEls && SIM.addEls.quickStatus) {
          SIM.addEls.quickStatus.hidden = true;
          SIM.addEls.quickStatus.textContent = '';
          SIM.addEls.quickStatus.classList.remove('is-error', 'is-ok');
        }
      }, 3800);
    }
  }

  function updateQuickTxUi() {
    var els = SIM.addEls;
    if (!els || !els.quickRow) return;
    var src = quickTxSource();
    var sub = src
      ? ((src.fromForm ? '' : 'Last: ') + amountToString(src.amount) + ' ' + src.ticker)
      : 'Enter an amount above';
    if (els.quickReceiveSub) els.quickReceiveSub.textContent = sub;
    if (els.quickSendSub) els.quickSendSub.textContent = sub;
    var busy = !!SIM.quick.busy;
    var missing = !src;
    if (els.quickReceiveBtn) {
      els.quickReceiveBtn.disabled = busy;
      els.quickReceiveBtn.title = missing
        ? 'Enter a coin amount above first (or run one quick action to remember it)'
        : 'Start a 60s Receiving\u2026 transfer of ' + amountToString(src.amount) + ' ' + src.ticker + (src.fromForm ? ' (current form amount)' : ' (last amount)');
    }
    if (els.quickSendBtn) {
      els.quickSendBtn.disabled = busy;
      els.quickSendBtn.title = missing
        ? 'Enter a coin amount above first (or run one quick action to remember it)'
        : 'Send ' + amountToString(src.amount) + ' ' + src.ticker + ' out of the simulated balance' + (src.fromForm ? ' (current form amount)' : ' (last amount)');
    }
    if (els.quickRow) els.quickRow.classList.toggle('is-busy', busy);
  }

  function quickShowQuickError(message) {
    if (!SIM.add.open) openAddModal();
    if (SIM.add.tab !== 'transactions') switchTab('transactions');
    setFormError(message);
    flashQuickStatus(message, true);
    if (SIM.addEls && SIM.addEls.amountInput) {
      try { SIM.addEls.amountInput.focus(); } catch (e) { /* ignore */ }
    }
  }

  function quickReceiveAction() {
    if (!SIM.state || SIM.quick.busy) return;
    var src = quickTxSource();
    if (!src) {
      quickShowQuickError('Enter a coin amount above first \u2014 or complete one quick action to remember an amount.');
      return;
    }
    SIM.quick.busy = true;
    updateQuickTxUi();
    setFormError('');
    var payload = {
      assetName: src.assetName,
      direction: 'in',
      amount: src.amount,
      date: new Date().toISOString(),
      walletAccount: activeWalletAccountId(),
      note: 'Quick Receive'
    };
    simAction('addTx', payload).then(function (res) {
      SIM.quick.busy = false;
      if (!res || !res.ok) {
        updateQuickTxUi();
        var err = (res && res.error) || 'Could not start the receiving transfer.';
        if (SIM.add.open) { setFormError(err); flashQuickStatus(err, true); }
        return;
      }
      var tx = res.transaction || {};
      var aName = tx.assetName || src.assetName;
      var amt = tx.amount || src.amount;
      saveLastQuickTx(aName, amt, 'in');
      var ticker = assetTicker(aName) || aName;
      setFormError('');
      if (SIM.add.open) {
        flashQuickStatus('Receiving ' + amountToString(amt) + ' ' + ticker + '\u2026', false);
        updateChrome();
        renderTxList();
        renderOverview();
        renderTools();
      }
      updateQuickTxUi();
    });
  }

  function quickSendAction() {
    if (!SIM.state || SIM.quick.busy) return;
    var src = quickTxSource();
    if (!src) {
      quickShowQuickError('Enter a coin amount above first \u2014 or complete one quick action to remember an amount.');
      return;
    }
    var ticker = assetTicker(src.assetName) || src.assetName;
    var held = holdingOf(src.assetName);
    if (src.amount > held + 1e-9) {
      var balMsg = 'Insufficient simulated balance: available ' + amountToString(held) + ' ' + ticker + '.';
      if (!SIM.add.open) openAddModal();
      switchTab('transactions');
      setFormError(balMsg);
      flashQuickStatus(balMsg, true);
      return;
    }
    SIM.quick.busy = true;
    updateQuickTxUi();
    setFormError('');
    var payload = {
      assetName: src.assetName,
      direction: 'out',
      amount: src.amount,
      date: new Date().toISOString(),
      walletAccount: activeWalletAccountId(),
      note: 'Quick Send'
    };
    simAction('addTx', payload).then(function (res) {
      SIM.quick.busy = false;
      if (!res || !res.ok) {
        updateQuickTxUi();
        var err = (res && res.error) || 'Could not send the transfer.';
        if (SIM.add.open) { setFormError(err); flashQuickStatus(err, true); }
        return;
      }
      var tx = res.transaction || {};
      var aName = tx.assetName || src.assetName;
      var amt = tx.amount || src.amount;
      saveLastQuickTx(aName, amt, 'out');
      playSimSound('send');
      var sTicker = assetTicker(aName) || aName;
      var panelOpen = !!SIM.add.open;
      if (panelOpen) {
        setFormError('');
        flashQuickStatus('Sent ' + amountToString(amt) + ' ' + sTicker + '.', false);
        updateChrome();
        renderTxList();
        renderOverview();
        renderTools();
      } else {
        showNativeSentDialog(amt, aName);
      }
      updateQuickTxUi();
    });
  }

  function updateAddUsd() {
    var els = SIM.addEls;
    if (!els) return;
    var assetName = els.assetSel.value;
    var ticker = tickerForRawAsset(assetName) || assetTicker(assetName);
    var pm = assetPriceMeta(assetName);
    var editingUsd = !!SIM.add.usdMode && document.activeElement === els.usdInput;
    if (editingUsd) {
      var clean = sanitizeUsdInput(els.usdInput.value);
      if (clean !== els.usdInput.value) els.usdInput.value = clean;
      var typed = els.usdInput.value;
      var usdVal = parseAmount(typed);
      if (typed !== '' && Number.isFinite(usdVal) && usdVal > 0) {
        if (pm.price !== null && pm.price > 0) {
          var unitsStr = preciseAmountToString(usdVal / pm.price);
          if (unitsStr && parseAmount(unitsStr) > 0) {
            els.amountInput.value = unitsStr;
          } else {
            els.amountInput.value = '';
          }
        } else {
          els.amountInput.value = '';
        }
      } else {
        els.amountInput.value = '';
      }
    }

    var amt = parseAmount(els.amountInput.value);
    var valid = Number.isFinite(amt) && amt > 0;
    var usdNum = null;
    if (valid && pm.price !== null) usdNum = amt * pm.price;

    if (!editingUsd) {
      els.usdInput.value = usdNum !== null ? formatUsdValueLabel(usdNum) : '';
    }
    els.usdInput.classList.toggle('has-value', valid && pm.price !== null);
    els.usdInput.classList.toggle('is-usd-source', editingUsd);
    if (els.usdAuto) {
      els.usdAuto.textContent = editingUsd ? ('USD \u2192 ' + (ticker || 'COIN')) : 'AUTO';
      els.usdAuto.classList.toggle('is-usd-source', editingUsd);
      els.usdAuto.title = editingUsd
        ? 'Typing USD \u2014 the coin amount converts automatically at the live price'
        : 'Type USD or crypto \u2014 both stay in sync';
    }
    updateAssetPickerDisplay();

    var held = holdingOf(assetName);
    els.availEl.textContent = 'Balance: ' + amountToString(held) + ' ' + ticker;
    var canUse = held > 0;
    if (els.maxBtn) els.maxBtn.disabled = !canUse;
    (els.pctBtns || []).forEach(function (b) {
      var pctVal = Number(b.getAttribute('data-pct')) || 0;
      b.disabled = !canUse;
      b.title = canUse
        ? ('Use ' + (pctVal === 100 ? 'full' : pctVal + '% of') + ' balance')
        : ('No simulated ' + ticker + ' balance to use');
    });

    clearNode(els.priceHint);
    els.priceHint.appendChild(h('span', { class: 'xt-live-dot' }));
    if (pm.price !== null) {
      els.priceHint.appendChild(h('span', { class: 'xt-price-main' }, fmtUsd(pm.price, pm.price < 0.01 ? 4 : 2) + ' per ' + ticker));
      if (pm.custom) {
        els.priceHint.appendChild(h('span', { class: 'xt-price-custom', title: 'Simulation price override (change it in Tools \u2192 Price Editor)' }, 'custom'));
      }
      els.priceHint.appendChild(h('span', { class: 'xt-price-chg ' + changeClass(pm.change24) }, formatChangePct(pm.change24) + ' 24h'));
      if (valid) {
        var conv = '$' + formatUsdValueLabel(amt * pm.price) + ' \u2248 ' + preciseAmountToString(amt) + ' ' + ticker;
        els.priceHint.appendChild(h('span', { class: 'xt-price-conv', title: conv }, conv));
      }
      els.priceHint.appendChild(h('span', { class: 'xt-price-bal' }, 'Holding ' + amountToString(held) + ' ' + ticker));
    } else {
      els.priceHint.appendChild(h('span', { class: 'xt-price-main' }, 'Waiting for live price\u2026'));
      els.priceHint.appendChild(h('span', { class: 'xt-price-bal' }, 'Holding ' + amountToString(held) + ' ' + ticker));
    }
    updateQuickTxUi();
  }

  function txSearchMatches(tx, q) {
    if (!q) return true;
    var hay = [
      assetDisplayName(tx.assetName), assetTicker(tx.assetName), tx.assetName,
      amountToString(tx.amount), tx.txId, tx.note, tx.from, tx.to,
      tx.direction === 'out' ? 'sent outgoing out' : 'received incoming in',
      tx.kind === 'buy' ? 'bought buy onramp moonpay' : '',
      tx.kind === 'sell' ? 'sold sell sale onramp moonpay' : '',
      tx.kind === 'swap' ? 'swap swapped exchange converted' : '',
      tx.kind === 'reward' ? 'reward rewards staking staked yield' : '',
      tx.kind || '',
      pendingTxState(tx).isPending ? 'pending receiving' : '', tx.status || ''
    ].join(' ').toLowerCase();
    var parts = q.split(/\s+/);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] && hay.indexOf(parts[i]) === -1) return false;
    }
    return true;
  }

  function txFilterMatches(tx, filter) {
    if (filter === 'in') return tx.direction !== 'out';
    if (filter === 'out') return tx.direction === 'out';
    if (filter === 'pending') return pendingTxState(tx).isPending;
    return true;
  }

  function renderPendingQueue() {
    var els = SIM.addEls;
    if (!els || !els.pendingCard || !els.pendingQueue) return;
    var pending = pendingTransactions();
    pending.sort(function (a, b) {
      return pendingTxState(a).confirmMs - pendingTxState(b).confirmMs;
    });
    clearNode(els.pendingQueue);
    if (!pending.length) {
      els.pendingCard.hidden = true;
      if (els.pendingCount) els.pendingCount.textContent = '0';
      return;
    }
    els.pendingCard.hidden = false;
    if (els.pendingCount) els.pendingCount.textContent = String(pending.length);
    var frag = document.createDocumentFragment();
    pending.forEach(function (tx) {
      var pState = pendingTxState(tx);
      var ticker = assetTicker(tx.assetName) || tx.assetName;
      var label = assetDisplayName(tx.assetName) || tx.assetName;
      var row = h('div', {
        class: 'xt-pqueue-row', 'data-pending-id': tx.id, 'data-confirm-at': String(pState.confirmMs)
      },
        h('div', { class: 'xt-pqueue-top' },
          coinBadge(tx.assetName, 'xt-coin-badge--sm'),
          h('div', { class: 'xt-pqueue-info' },
            h('div', { class: 'xt-pqueue-line' },
              h('span', { class: 'xt-pqueue-asset', title: label }, label),
              h('span', { class: 'xt-pqueue-amt' }, '+' + amountToString(tx.amount) + ' ' + ticker)
            ),
            h('div', { class: 'xt-pqueue-meta' },
              h('span', { class: 'xt-pending-dot' }),
              h('span', { class: 'xt-pending-count' }, formatCountdown(pState.remainingMs) + ' left')
            )
          ),
          h('div', { class: 'xt-pqueue-actions' },
            iconButton('bolt', 'Confirm this transfer now', 'xt-btn xt-btn--sm xt-btn--confirm xt-pqueue-btn', function () { confirmTx(tx.id); }, 'Confirm'),
            iconButton('x', 'Cancel and remove this pending transfer', 'xt-btn xt-btn--sm xt-btn--icon xt-pqueue-btn xt-pqueue-cancel', function () { cancelPendingTx(tx.id); })
          )
        ),
        h('div', { class: 'xt-pqueue-bar' },
          h('span', { class: 'xt-pqueue-fill xt-pending-fill', style: 'width:' + pState.pct.toFixed(1) + '%' })
        )
      );
      frag.appendChild(row);
    });
    els.pendingQueue.appendChild(frag);
  }

  function cancelPendingTx(id) {
    if (!SIM.state || !id) return;
    simAction('deleteTx', { id: id }).then(function (res) {
      if (!res || !res.ok) {
        var msg = (res && res.error) || 'Could not cancel the pending transfer.';
        if (SIM.add.open) { setFormError(msg); flashQuickStatus(msg, true); }
        return;
      }
      if (SIM.add.editingId === id) resetAddForm(false);
      if (SIM.add.open) {
        setFormError('');
        flashQuickStatus('Pending transfer cancelled.', false);
        updateChrome();
        renderTxList();
        renderOverview();
        renderTools();
      }
    });
  }

  function renderTxList() {
    var els = SIM.addEls;
    if (!els) return;
    renderPendingQueue();
    var list = els.txList;
    clearNode(list);
    var all = sortedTransactions();
    var query = String(SIM.add.txSearch || '').trim().toLowerCase();
    var filter = SIM.add.txFilter || 'all';
    els.txCount.textContent = String(all.length) + (all.length === 1 ? ' transaction' : ' transactions');

    var queryMatched = all.filter(function (tx) { return txSearchMatches(tx, query); });
    var counts = { all: queryMatched.length, in: 0, out: 0, pending: 0 };
    queryMatched.forEach(function (tx) {
      if (tx.direction === 'out') counts.out++;
      else counts.in++;
      if (pendingTxState(tx).isPending) counts.pending++;
    });
    Object.keys(els.txFilterBtns || {}).forEach(function (k) {
      var btn = els.txFilterBtns[k];
      btn.classList.toggle('is-active', k === filter);
      btn.setAttribute('aria-pressed', k === filter ? 'true' : 'false');
      if (els.txFilterCounts[k]) els.txFilterCounts[k].textContent = String(counts[k] || 0);
    });
    if (els.txSearchInput && els.txSearchInput.value !== (SIM.add.txSearch || '')) {
      els.txSearchInput.value = SIM.add.txSearch || '';
    }

    var txs = queryMatched.filter(function (tx) { return txFilterMatches(tx, filter); });
    if (!all.length) {
      list.appendChild(h('div', { class: 'xt-empty' },
        h('div', { class: 'xt-empty-ico' }, makeIcon('transactions')),
        h('div', { class: 'xt-empty-title' }, 'No simulated transactions yet'),
        h('div', { class: 'xt-empty-sub' }, 'Use the form to add an incoming or outgoing transaction. Incoming transfers credit instantly and confirm after about 60 seconds.')
      ));
      return;
    }
    if (!txs.length) {
      list.appendChild(h('div', { class: 'xt-empty' },
        h('div', { class: 'xt-empty-ico' }, makeIcon('search')),
        h('div', { class: 'xt-empty-title' }, 'Nothing matches those filters'),
        h('div', { class: 'xt-empty-sub' }, 'Try a different search, or switch the filter back to All.')
      ));
      return;
    }

    // Generated histories can contain hundreds of rows; keep the Studio DOM
    // light by rendering the newest page and letting the user reveal more.
    var pageSize = 200;
    var limit = Math.max(pageSize, Math.round(Number(SIM.add.txLimit) || pageSize));
    var shown = txs.length > limit ? txs.slice(0, limit) : txs;
    var hiddenCount = txs.length - shown.length;
    var frag = document.createDocumentFragment();
    if (hiddenCount > 0) {
      frag.appendChild(h('div', { class: 'xt-tx-limit-note', id: 'xt-tx-limit-note' },
        'Showing the newest ' + shown.length + ' of ' + txs.length + ' transactions. Use search or the filters to find older ones.'));
    }
    shown.forEach(function (tx) {
      var label = assetDisplayName(tx.assetName);
      var ticker = assetTicker(tx.assetName) || tx.assetName;
      var isOut = tx.direction === 'out';
      var pState = pendingTxState(tx);
      var isPending = pState.isPending;
      var parts = dateParts(tx.date);
      var pm = assetPriceMeta(tx.assetName);
      var usdText = pm.price !== null ? fmtUsd(num(tx.amount) * pm.price) : '\u2014';
      var isBuy = tx.kind === 'buy';
      var isSell = tx.kind === 'sell';
      var isSwap = tx.kind === 'swap';
      var isReward = tx.kind === 'reward';
      var isSpecial = isBuy || isSell || isSwap || isReward;
      if (isSpecial) isPending = false;
      var badgeTone = isBuy ? 'xt-badge--buy' : (isSell ? 'xt-badge--sell' : (isSwap ? 'xt-badge--swap' : (isReward ? 'xt-badge--reward' : (isPending ? 'xt-badge--pending' : (isOut ? 'xt-badge--out' : 'xt-badge--in')))));
      var badgeClass = 'xt-badge ' + badgeTone;
      var badgeText = isBuy ? 'Bought' : (isSell ? 'Sold' : (isSwap ? 'Swapped' : (isReward ? 'Reward' : (isPending ? 'Receiving\u2026' : (isOut ? 'Sent' : 'Received')))));
      var dirKey = isBuy ? 'buy' : (isSell ? 'sell' : (isSwap ? 'swap' : (isReward ? 'reward' : (isPending ? 'pending' : (isOut ? 'out' : 'in')))));
      var pipIcon = isBuy ? 'plus' : (isSell ? 'up' : (isSwap ? 'swap' : (isReward ? 'staking' : (isPending ? 'clock' : (isOut ? 'up' : 'down')))));

      var row = h('div', {
        class: 'xt-txrow' + (isPending ? ' is-pending' : '') + (SIM.add.editingId === tx.id ? ' is-editing' : ''),
        'data-tx-id': tx.id,
        'data-confirm-at': isPending ? String(pState.confirmMs) : null
      },
        h('div', { class: 'xt-tx-coin' },
          coinBadge(tx.assetName, 'xt-coin-badge--lg'),
          h('span', { class: 'xt-tx-pip xt-tx-pip--' + dirKey }, makeIcon(pipIcon))
        ),
        h('div', { class: 'xt-tx-body' },
          h('div', { class: 'xt-tx-line1' },
            h('span', { class: 'xt-tx-asset' }, label),
            h('span', { class: 'xt-ticker-chip xt-ticker-chip--sm' }, ticker),
            h('span', { class: badgeClass }, badgeText),
            isPending ? h('span', { class: 'xt-pending-meta' },
              h('span', { class: 'xt-pending-dot' }),
              h('span', { class: 'xt-pending-count' }, formatCountdown(pState.remainingMs) + ' left')
            ) : null
          ),
          h('div', { class: 'xt-tx-line2' },
            h('span', { class: 'xt-tx-date', title: new Date(tx.date).toLocaleString() }, parts.date + (parts.time ? ' \u00b7 ' + parts.time : '')),
            tx.note ? h('span', { class: 'xt-tx-note', title: tx.note }, tx.note) : null,
            h('span', { class: 'xt-tx-hash', title: tx.txId || '' }, shortId(tx.txId))
          ),
          isPending ? h('div', { class: 'xt-pending-bar' },
            h('span', { class: 'xt-pending-fill', style: 'width:' + pState.pct.toFixed(1) + '%' })
          ) : null
        ),
        h('div', { class: 'xt-tx-amt' },
          h('div', { class: 'xt-tx-amount ' + (isOut ? 'is-out' : 'is-in'), title: amountToString(tx.amount) + ' ' + ticker },
            (isOut ? '\u2212' : '+') + amountToString(tx.amount) + ' ' + ticker),
          h('div', { class: 'xt-tx-usd', title: 'Current live value' }, usdText)
        ),
        h('div', { class: 'xt-cell xt-cell--actions' },
          isPending ? iconButton('bolt', 'Confirm transfer now', 'xt-btn xt-btn--sm xt-btn--confirm', function () { confirmTx(tx.id); }, 'Confirm') : null,
          !isSpecial ? iconButton('edit', 'Edit transaction', 'xt-btn xt-btn--sm xt-btn--icon', function () { startEditTx(tx.id); }) : null,
          (!isSwap && !isReward && !isSell) ? iconButton('copy', 'Duplicate transaction', 'xt-btn xt-btn--sm xt-btn--icon', function () { duplicateTx(tx.id); }) : null,
          iconButton('trash', isSwap ? 'Delete transaction (reverses both swap legs)' : (isReward ? 'Delete transaction (removes reward)' : (isSell ? 'Delete transaction (reverses sale)' : 'Delete transaction')), 'xt-btn xt-btn--sm xt-btn--icon xt-btn--danger-icon', function () { deleteTx(tx.id); })
        )
      );
      frag.appendChild(row);
    });
    if (hiddenCount > 0) {
      var nextReveal = Math.min(hiddenCount, 250);
      frag.appendChild(h('div', { class: 'xt-tx-morewrap' },
        h('button', {
          type: 'button', class: 'xt-btn xt-btn--sm2', id: 'xt-tx-more',
          onclick: function () {
            SIM.add.txLimit = Math.max(pageSize, Math.round(Number(SIM.add.txLimit) || pageSize)) + 250;
            renderTxList();
          }
        }, 'Show ' + nextReveal + ' older' + (hiddenCount > nextReveal ? ' (' + hiddenCount + ' hidden)' : ''))
      ));
    }
    list.appendChild(frag);
  }

  function renderAddDynamic() {
    if (!SIM.addEls || !SIM.add.open) return;
    renderTxList();
    syncBalanceInputs(false);
    updateAddUsd();
    updateChrome();
    renderOverview();
    renderTools();
    updateSwapPreview();
    updateStakeForm();
    renderStakingPositions();
    refreshStakingLive();
    updatePendingCountdowns();
  }

  function resetAddForm(showBalanceMsg) {
    var els = ensureAddModal();
    if (!els) return;
    SIM.add.editingId = null;
    SIM.add.usdMode = false;
    SIM.add.dirty = { txid: false, from: false, to: false };
    els.formHeading.textContent = 'New Transaction';
    els.formMode.textContent = 'NEW';
    els.formMode.classList.remove('is-editing');
    els.saveBtn.textContent = 'Save Transaction';
    els.cancelBtn.textContent = 'Cancel';
    var assetName = findActiveAssetName();
    if (!RAW_BY_NAME[assetName]) assetName = 'bitcoin';
    els.assetSel.value = assetName;
    els.dirSel.value = 'in';
    els.amountInput.value = '';
    els.dateInput.value = toLocalInput(new Date());
    els.txidInput.value = randomTxId(assetName);
    els.fromInput.value = randomAddress(assetName);
    els.toInput.value = randomAddress(assetName);
    els.noteInput.value = '';
    els.advanced.open = false;
    syncDirectionUi();
    updateAssetPickerDisplay();
    setFormError('');
    if (!showBalanceMsg) setBalanceMessage('', false);
    if (SIM.state) {
      renderTxList();
      syncBalanceInputs(false);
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
    nativeViewBeforeStudioOpen();
    refreshAssetCatalog(true);
    try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) { /* ignore */ }
    SIM.add.open = true;
    SIM.add.editingId = null;
    SIM.add.txSearch = '';
    SIM.add.txFilter = 'all';
    SIM.add.txLimit = 200;
    SIM.add.balanceSearch = '';
    SIM.add.balanceOnlyHeld = false;
    SIM.add.balanceSort = 'held';
    SIM.add.balanceDraft = {};
    SIM.add.balanceDirty = {};
    SIM.add.pendingQuick = null;
    disarmConfirm('reset');
    disarmConfirm('zero');
    els.txSearchInput.value = '';
    setToolsMessage('', false);
    setAgeMessage('', false);
    if (els.balSearch) els.balSearch.value = '';
    els.overlay.hidden = false;
    resetAddForm(true);
    setBalanceMessage('', false);
    if (els.swapFromInput) els.swapFromInput.value = '';
    if (els.stakeInput) els.stakeInput.value = '';
    setSwapMessage('', false);
    setStakeMessage('', false);
    switchTab('transactions');
    syncBalanceInputs(true);
    renderTxList();
    updateChrome();
    renderOverview();
    renderTools();
    updateSwapPreview();
    updateStakeForm();
    renderStakingPositions();
    refreshStakingLive();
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
    SIM.add.usdMode = false;
    SIM.add.balanceDraft = {};
    SIM.add.balanceDirty = {};
    SIM.add.pendingQuick = null;
    closeAssetMenu();
    closeKbTargetMenu();
    cancelKeybindRecording();
    disarmConfirm('reset');
    disarmConfirm('zero');
    els.overlay.hidden = true;
    nativeViewSync();
  }

  function startEditTx(id) {
    if (!SIM.state) return;
    var tx = null;
    for (var i = 0; i < SIM.state.transactions.length; i++) {
      if (SIM.state.transactions[i].id === id) { tx = SIM.state.transactions[i]; break; }
    }
    if (!tx) return;
    if (tx.kind === 'buy' || tx.kind === 'swap' || tx.kind === 'reward' || tx.kind === 'sell') return;
    var els = ensureAddModal();
    SIM.add.editingId = tx.id;
    SIM.add.usdMode = false;
    SIM.add.dirty = { txid: true, from: true, to: true };
    switchTab('transactions');
    els.formHeading.textContent = 'Edit Transaction';
    els.formMode.textContent = 'EDITING';
    els.formMode.classList.add('is-editing');
    els.saveBtn.textContent = 'Save Changes';
    els.cancelBtn.textContent = 'Cancel Edit';
    if (!RAW_BY_NAME[tx.assetName] && !getAssets()[tx.assetName]) {
      els.assetSel.appendChild(h('option', { value: tx.assetName }, tx.assetName));
    }
    els.assetSel.value = tx.assetName;
    els.dirSel.value = tx.direction === 'out' ? 'out' : 'in';
    els.amountInput.value = amountToString(tx.amount);
    els.dateInput.value = toLocalInput(new Date(tx.date));
    els.txidInput.value = tx.txId || '';
    els.fromInput.value = tx.from || '';
    els.toInput.value = tx.to || '';
    els.noteInput.value = tx.note || '';
    els.advanced.open = true;
    syncDirectionUi();
    updateAssetPickerDisplay();
    setFormError('');
    setBalanceMessage('', false);
    renderTxList();
    updateAddUsd();
    try { els.body.scrollTop = 0; } catch (e) { /* ignore */ }
    try { els.amountInput.focus(); els.amountInput.select(); } catch (e2) { /* ignore */ }
  }

  function duplicateTx(id) {
    if (!SIM.state) return;
    var tx = null;
    for (var i = 0; i < SIM.state.transactions.length; i++) {
      if (SIM.state.transactions[i].id === id) { tx = SIM.state.transactions[i]; break; }
    }
    if (!tx) return;
    if (tx.kind === 'swap' || tx.kind === 'reward' || tx.kind === 'sell') return;
    var els = ensureAddModal();
    resetAddForm(true);
    switchTab('transactions');
    SIM.add.usdMode = false;
    if (!RAW_BY_NAME[tx.assetName] && !getAssets()[tx.assetName]) {
      els.assetSel.appendChild(h('option', { value: tx.assetName }, tx.assetName));
    }
    els.assetSel.value = tx.assetName;
    els.dirSel.value = tx.direction === 'out' ? 'out' : 'in';
    els.amountInput.value = amountToString(tx.amount);
    els.dateInput.value = toLocalInput(new Date());
    els.txidInput.value = randomTxId(tx.assetName);
    els.fromInput.value = randomAddress(tx.assetName);
    els.toInput.value = randomAddress(tx.assetName);
    els.noteInput.value = tx.note || '';
    SIM.add.dirty = { txid: true, from: true, to: true };
    if (tx.note) els.advanced.open = true;
    syncDirectionUi();
    updateAssetPickerDisplay();
    updateAddUsd();
    renderTxList();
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
    var orig = null;
    if (editingId) {
      SIM.state.transactions.forEach(function (t) { if (t.id === editingId) orig = t; });
    }
    // New Studio transactions belong to the active native portfolio; edits
    // stay in the portfolio of the transaction being changed.
    var txAccount = orig ? normalizeWalletAccountName(orig.walletAccount) : activeWalletAccountId();
    var becomesOut = direction === 'out' && (!orig || orig.direction !== 'out' || orig.assetName !== assetName);
    if (!editingId && direction === 'out' && amount > holdingOf(assetName, txAccount) + 1e-9) {
      setFormError('Insufficient simulated balance: available ' + amountToString(holdingOf(assetName, txAccount)) + ' ' + tickerForRawAsset(assetName) + '.');
      return;
    }
    if (editingId && becomesOut && !(orig && orig.status === 'pending') && amount > holdingOf(assetName, txAccount) + 1e-9) {
      setFormError('Insufficient simulated balance: available ' + amountToString(holdingOf(assetName, txAccount)) + ' ' + tickerForRawAsset(assetName) + '.');
      return;
    }
    var payload = {
      assetName: assetName,
      direction: direction,
      amount: amount,
      date: fromLocalInput(els.dateInput.value),
      txId: els.txidInput.value.trim(),
      from: els.fromInput.value.trim(),
      to: els.toInput.value.trim(),
      note: els.noteInput.value.trim(),
      walletAccount: txAccount
    };
    if (editingId) payload.id = editingId;

    setFormError('');
    els.saveBtn.disabled = true;
    simAction(editingId ? 'updateTx' : 'addTx', payload).then(function (res) {
      if (!els.saveBtn) return;
      els.saveBtn.disabled = false;
      if (!res || !res.ok) {
        setFormError((res && res.error) || 'Could not save the transaction.');
        return;
      }
      var tx = res.transaction || {};
      if (!editingId) {
        var txDirection = tx.direction || payload.direction;
        saveLastQuickTx(tx.assetName || payload.assetName, tx.amount || payload.amount, txDirection);
        if (txDirection === 'out') playSimSound('send');
      }
      resetAddForm(false);
      updateChrome();
      renderOverview();
      renderTools();
      if (SIM.add.open) {
        try { els.amountInput.focus(); } catch (e) { /* ignore */ }
      }
    });
  }

  function confirmTx(id) {
    simAction('confirmTx', { id: id }).then(function (res) {
      if (!res || !res.ok) {
        setFormError((res && res.error) || 'Could not confirm the transfer.');
      }
    });
  }

  function deleteTx(id) {
    simAction('deleteTx', { id: id }).then(function (res) {
      if (!res || !res.ok) {
        setFormError((res && res.error) || 'Could not delete the transaction.');
        return;
      }
      if (SIM.add.editingId === id) resetAddForm(false);
      updateChrome();
      renderOverview();
      renderTools();
    });
  }

  function setCashControlsDisabled(disabled) {
    var els = SIM.addEls;
    if (!els) return;
    if (els.cashInput) els.cashInput.disabled = !!disabled;
    if (els.cashQuick) {
      $$('.xt-cash-chip', els.cashQuick).forEach(function (b) { b.disabled = !!disabled; });
    }
  }

  function applyBalancesFromInputs() {
    var els = SIM.addEls;
    if (!els || !SIM.state) return;
    if (SIM.cash.applying) return;
    var catalog = [CASH_ASSET].concat(RAW_ASSETS);
    var balances = {};
    for (var i = 0; i < catalog.length; i++) {
      var a = catalog[i];
      var inp = els.balanceInputs ? els.balanceInputs[a.name] : null;
      if (!inp && a.name === CASH_NAME) inp = els.cashInput;
      var raw;
      if (inp && inp.isConnected) raw = String(inp.value === null || inp.value === undefined ? '' : inp.value).trim();
      else if (hasBalanceDraft(a.name)) raw = String(SIM.add.balanceDraft[a.name] === null || SIM.add.balanceDraft[a.name] === undefined ? '' : SIM.add.balanceDraft[a.name]).trim();
      else raw = amountToString(holdingOf(a.name));
      var val = raw === '' ? 0 : parseAmount(raw);
      if (!Number.isFinite(val) || val < 0) {
        SIM.add.pendingQuick = null;
        setBalanceMessage('Invalid balance for ' + a.label + ' (' + a.ticker + '). Use a number >= 0.', true);
        if (inp && inp.isConnected) { try { inp.focus(); inp.select(); } catch (e) { /* ignore */ } }
        return;
      }
      balances[a.name] = val;
    }
    // Draft entries for coins outside the rendered catalog (for example a
    // quick-added hidden/filtered asset) must still be saved.
    var extraKeys = Object.keys(SIM.add.balanceDraft || {});
    for (var k = 0; k < extraKeys.length; k++) {
      var extraName = extraKeys[k];
      if (Object.prototype.hasOwnProperty.call(balances, extraName)) continue;
      if (!/^[A-Za-z0-9_]{1,128}$/.test(extraName)) continue;
      var extraRaw = SIM.add.balanceDraft[extraName];
      var extraStr = String(extraRaw === null || extraRaw === undefined ? '' : extraRaw).trim();
      var extraVal = extraStr === '' ? 0 : parseAmount(extraStr);
      if (!Number.isFinite(extraVal) || extraVal < 0) {
        SIM.add.pendingQuick = null;
        setBalanceMessage('Invalid balance for ' + (assetDisplayName(extraName) || extraName) + '. Use a number >= 0.', true);
        return;
      }
      balances[extraName] = extraVal;
    }
    SIM.cash.applying = true;
    els.applyBtn.disabled = true;
    setCashControlsDisabled(true);
    setBalanceMessage('Saving\u2026', false);
    var quick = SIM.add.pendingQuick;
    SIM.add.pendingQuick = null;
    var balanceAccount = activeWalletAccountId();
    simAction('setBalances', { balances: balances, walletAccount: balanceAccount }).then(function (res) {
      SIM.cash.applying = false;
      if (!els.applyBtn) return;
      els.applyBtn.disabled = false;
      setCashControlsDisabled(false);
      if (!res || !res.ok) {
        setBalanceMessage((res && res.error) || 'Could not update balances.', true);
        return;
      }
      SIM.add.balanceDraft = {};
      SIM.add.balanceDirty = {};
      syncBalanceInputs(true);
      updateChrome();
      renderOverview();
      if (quick && quick.name) {
        var qTicker = assetTicker(quick.name) || '';
        setBalanceMessage('Quick-add: +' + amountToString(quick.units) + (qTicker ? ' ' + qTicker : '') +
          ' (' + fmtUsd(quick.amt) + ') added to ' + (assetDisplayName(quick.name) || quick.name) + '. Balances saved.', false);
        flashBalanceTarget(quick.name);
        setTimeout(function () { focusBalanceTarget(quick.name); }, 45);
      } else {
        setBalanceMessage('Balances saved. Totals, tabs and fiat values updated.', false);
      }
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
  function showNativeDialog(opts) {
    try {
      var wr = globalThis.__exodusWebpackRequire || window.__exodusWebpackRequire;
      if (wr && typeof wr(20).default === 'function') {
        wr(20).default(opts);
        return true;
      }
    } catch (e) {
      console.warn('[Exodus Test] native dialog failed:', e && e.message ? e.message : e);
    }
    return false;
  }

  function showNativeSentDialog(amount, assetName) {
    var ticker = nativeSentTicker(assetName);
    var base = 'You sent ' + formatNativeSentAmount(amount) + (ticker ? ' ' + ticker : '');
    var text = base + '.';
    if (showNativeDialog({ type: 'success', title: 'Sent!', text: text })) return true;
    console.warn('[Exodus Test] ' + text);
    return false;
  }

  // Use the same native concurrent modal service for send warnings, with a
  // toast fallback if the warning type is not supported by the modal module.
  function showNativeSendWarning(title, text) {
    var shown = showNativeDialog({ type: 'warning', title: title, text: text });
    if (!shown) showPeerNotice(title, text, true);
    console.warn('[Exodus Test] ' + title + ' \u2014 ' + text);
    return shown;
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

  // Dismiss the native confirm overlay (`confirmSending`) before switching the
  // modal to the native `send-tx` sending screen. Calling the React class
  // instance's own cancel handler keeps the overlay removal identical to the
  // native Back button; otherwise `.confirm-tx` stays layered underneath
  // `.send-tx` and the two screens overlap.
  function hideNativeSendConfirm(wrap) {
    var root = wrap || document.querySelector('.new-send-modal__wrapper');
    if (!root) return false;
    var confirmEl = root.querySelector('.confirm-tx');
    if (!confirmEl) return false;
    try {
      var keys = Object.keys(confirmEl);
      var key = keys.find(function (k) {
        return k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0;
      });
      var fiber = key ? confirmEl[key] : null;
      for (var depth = 0; fiber && depth < 80; depth++, fiber = fiber.return) {
        var stateNode = fiber.stateNode;
        if (stateNode && typeof stateNode.setState === 'function' && stateNode.state &&
            Object.prototype.hasOwnProperty.call(stateNode.state, 'confirmSending')) {
          if (typeof stateNode.handleClickSendConfirmCancel === 'function') {
            stateNode.handleClickSendConfirmCancel();
          } else {
            stateNode.setState({ confirmSending: false });
          }
          return true;
        }
      }
    } catch (e) { /* fall through */ }
    return false;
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
      console.warn('[Exodus Test] simulated send skipped: enter an amount greater than zero.');
      return true;
    }
    if (!data.assetName) {
      console.warn('[Exodus Test] simulated send skipped: could not determine which asset is being sent.');
      return true;
    }
    SIM.nativeSendPending = true;
    try {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    } catch (e) { /* ignore */ }
    // Native Send always spends from the currently active native portfolio.
    var sendAccount = activeWalletAccountId();
    var payload = {
      assetName: data.assetName,
      direction: 'out',
      amount: data.amount,
      walletAccount: sendAccount,
      note: data.note || 'Simulated send'
    };
    if (data.address) payload.to = data.address;
    // Show the real native "Sending <amount> <ticker> to <address>" screen
    // while the simulated transaction is being sent: dismiss the native
    // confirm overlay first, then TX_SEND_INIT switches the modal to its
    // sending screen for ~2 seconds before the native Sent! dialog.
    function dispatchTxSend(type) {
      try {
        if (window.store && typeof window.store.dispatch === 'function') {
          window.store.dispatch({ type: type });
        }
      } catch (e) { /* ignore */ }
    }
    function failNativeSend(message) {
      SIM.nativeSendPending = false;
      dispatchTxSend('TX_SEND_ACK');
      try {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
      } catch (e) { /* ignore */ }
      console.warn('[Exodus Test] simulated send failed:', message || 'Could not simulate the send.');
    }
    hideNativeSendConfirm(wrap);
    dispatchTxSend('TX_SEND_INIT');
    var SEND_SCREEN_MS = 2000;
    setTimeout(function () {
      payload.date = new Date().toISOString();
      simAction('addTx', payload).then(function (res) {
        if (!res || !res.ok) {
          failNativeSend((res && res.error) || 'Could not simulate the send.');
          return;
        }
        SIM.nativeSendPending = false;
        dispatchTxSend('TX_SEND_ACK');
        var recipient = res.recipient && typeof res.recipient === 'object' ? res.recipient : {};
        var peerInfo = res.peer && typeof res.peer === 'object' ? res.peer : {};
        var status = recipient.status || '';
        var delivery = recipient.delivery || peerInfo.delivery || '';
        var sentTicker = nativeSentTicker(data.assetName) || '';
        var sentAmount = formatNativeSentAmount(data.amount);
        if (status === 'unknown') {
          // The address is neither one of this computer's receive addresses nor
          // a registered Exodus Test peer. addTx saved it locally only, so warn
          // instead of showing the misleading "Sent!" dialog.
          closeNativeSendModal(wrap);
          showNativeSendWarning('Address not in Exodus Test People',
            'This address is not one of your own receive addresses and is not a registered Exodus Test peer, so ' +
            sentAmount + (sentTicker ? ' ' + sentTicker : '') +
            ' was only saved in this computer\u2019s local simulation. It was NOT delivered to another computer. ' +
            'On the receiving computer, open Tools \u2192 Exodus Test People, save its GitHub token, then click Refresh Now / Publish Now and try again.');
          return;
        }
        if (status === 'peer' && delivery === 'failed') {
          var peerName = recipient.peerName || peerInfo.name || 'the recipient';
          closeNativeSendModal(wrap);
          showNativeSendWarning('Not delivered to ' + peerName,
            sentAmount + (sentTicker ? ' ' + sentTicker : '') +
            ' was saved in your local simulation, but it could not be delivered to ' + peerName +
            (recipient.error ? ': ' + recipient.error + '.' : '.') +
            ' Check the GitHub token under Tools \u2192 Exodus Test People and click Publish Now / Refresh Now, then try again.');
          return;
        }
        playSimSound('send');
        closeNativeSendModal(wrap);
        showNativeSentDialog(data.amount, data.assetName);
      }, function (err) {
        failNativeSend(err && err.message ? err.message : 'Could not simulate the send.');
      });
    }, SEND_SCREEN_MS);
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

  // Some bundled fee monitors report legacy / testnet-inflated baselines
  // (e.g. 75 gwei ETH, 20 gwei BSC, 68 sat/vB BTC, 13.6 TRX token energy).
  // Normalize those baselines once so the live random walk moves around a
  // realistic current fee instead of an inflated one.
  var FEE_EVM_BASELINE = {
    ethereum: 0.06,
    bsc: 0.015,
    ethereumarbone: 0.2,
    rootstock: 0.25
  };
  var FEE_UTXO_BASELINE = {
    bitcoin: 0.08,
    bitcoinregtest: 0.08,
    bitcointestnet: 0.08
  };
  var FEE_EVM_FIELDS = ['gasPrice', 'baseFeePerGas', 'tipGasPrice', 'max', 'min', 'origin'];
  var FEE_UTXO_FIELDS = ['feePerKB', 'fastestFee', 'halfHourFee', 'hourFee', 'nextBlockMinimumFee', 'origin'];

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

  function normalizeFeeEntry(name, entry) {
    if (!entry || typeof entry !== 'object') return entry;
    var key = String(name || '').toLowerCase();
    var evmFactor = FEE_EVM_BASELINE[key];
    var utxoFactor = FEE_UTXO_BASELINE[key];
    if (!evmFactor && !utxoFactor && key !== 'tronmainnet') return entry;
    var out = Object.assign({}, entry);
    if (evmFactor) {
      FEE_EVM_FIELDS.forEach(function (k) {
        if (out[k] !== undefined && out[k] !== null) out[k] = scaleFeeValue(out[k], evmFactor);
      });
    }
    if (utxoFactor) {
      FEE_UTXO_FIELDS.forEach(function (k) {
        if (out[k] !== undefined && out[k] !== null) out[k] = scaleFeeValue(out[k], utxoFactor);
      });
    }
    if (key === 'tronmainnet' && out.energyPrice !== undefined && out.energyPrice !== null) {
      out.energyPrice = scaleFeeValue(out.energyPrice, 0.1);
    }
    return out;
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
        // Shallow copy keeps NumberUnit instances intact; the baseline table
        // only scales the known inflated chains.
        base[name] = normalizeFeeEntry(name, entry);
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
        return currency.parse('0.000001 ' + currency.defaultUnit.unitName);
      }
    } catch (e) { /* ignore */ }
    try { return currency ? currency.ZERO : null; } catch (e2) { return null; }
  }

  async function resolveCombinedFeeAsset(H, combined) {
    var list = Array.isArray(combined.combinedAssets) ? combined.combinedAssets.filter(Boolean) : [];
    if (!list.length && Array.isArray(combined.combinedAssetNames)) {
      for (var i = 0; i < combined.combinedAssetNames.length; i++) {
        try {
          var fetched = await withTimeout(H.assets.getAsset(combined.combinedAssetNames[i]), 1500, null);
          if (fetched) list.push(fetched);
        } catch (e) { /* try next */ }
      }
    }
    var real = [];
    for (var j = 0; j < list.length; j++) {
      var a = list[j];
      if (!a || a.isCombined || a.assetType === 'MULTI_NETWORK_ASSET') continue;
      var b = a.baseAsset || a;
      if (b && b.api && typeof b.api.getFee === 'function') real.push(a);
    }
    if (!real.length) return null;
    // Prefer the canonical Ethereum mainnet variant when present, else the
    // first candidate with a real fee estimator (e.g. WBTC -> wbtc on Ethereum).
    for (var k = 0; k < real.length; k++) {
      if (real[k].name === 'ethereum') return real[k];
    }
    for (var m = 0; m < real.length; m++) {
      if (real[m].baseAsset && real[m].baseAsset.name === 'ethereum') return real[m];
    }
    return real[0];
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
    // Combined multi-network assets have no api.getFee of their own; resolve
    // them to a real underlying network asset so fees stay live and unit-correct.
    if (asset.isCombined || asset.assetType === 'MULTI_NETWORK_ASSET' ||
        (!asset.api && (!asset.baseAsset || !asset.baseAsset.api))) {
      var resolvedAsset = await resolveCombinedFeeAsset(H, asset);
      if (resolvedAsset) asset = resolvedAsset;
    }
    var base = asset.baseAsset || asset;
    var feeAsset = asset.feeAsset || base;
    var feeKey = base.name || asset.name;
    var st = window.store.getState();
    var rawFd = null;
    var rawFdFromStore = false;
    try {
      rawFd = wr(220).default(st)(feeKey);
      rawFdFromStore = !!(rawFd && typeof rawFd === 'object');
    } catch (e) { rawFd = null; rawFdFromStore = false; }
    if (!rawFdFromStore) {
      try { rawFd = wr(5458).createPerAssetFeeData(base); } catch (e2) { rawFd = null; }
    }
    if (!cfg.base) cfg.base = {};
    if (!cfg.mult) cfg.mult = {};
    // Capture the normalized baseline before the first live tick; this also
    // normalizes the createPerAssetFeeData fallback and keeps inflated legacy
    // values from slipping back in if a native monitor rewrites state.feeData.
    if (rawFd && typeof rawFd === 'object' && Object.keys(rawFd).length && !(feeKey in cfg.base)) {
      cfg.base[feeKey] = normalizeFeeEntry(feeKey, rawFd);
    }
    if (!(feeKey in cfg.mult)) cfg.mult[feeKey] = 1;
    var mult = num(cfg.mult[feeKey], 1);
    var fd = null;
    var fdLive = false;
    if (cfg.base[feeKey]) {
      // Always rebuild from our normalized baseline with the current live
      // multiplier; state.feeData may still hold the raw pre-tick values.
      fd = buildLiveFeeEntry(cfg.base[feeKey], mult);
      fdLive = true;
    } else if (rawFd && typeof rawFd === 'object') {
      fd = rawFdFromStore ? rawFd : normalizeFeeEntry(feeKey, rawFd);
    }
    var postScale = !fd || !fdLive || !!FEE_POST_SCALE[feeKey];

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

  // Modified combos and F-keys still work while typing (like native app
  // shortcuts); bare keys such as Insert / F-keys? Only F-keys, and never
  // plain Insert while an input has focus so it keeps its text-editing role.
  function bindingAllowedInTyping(str) {
    var b = parseBinding(str);
    if (!b) return true;
    if (b.mods.length) return true;
    return /^F([1-9]|1[0-9]|2[0-4])$/.test(b.code);
  }

  function consumeEvent(e) {
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
  }

  window.addEventListener('keydown', function (e) {
    var kb = SIM.keybinds;

    // Keybind recorder: swallow every key so native Exodus shortcuts never
    // fire while the user is capturing a combo.
    if (kb.recording) {
      consumeEvent(e);
      if (!e.repeat) recordKeybindFromEvent(e);
      return;
    }
    if (e.isComposing || e.keyCode === 229) return;

    var typing = isTypingTarget(e.target);
    var eff = kb.effective || KEYBIND_DEFAULTS;
    var actions = ['toggleStudio', 'addCash', 'quickReceive', 'quickSend', 'confirmPending', 'openBalances', 'openOverview'];
    for (var i = 0; i < actions.length; i++) {
      var action = actions[i];
      var bind = eff[action];
      var matched = !!bind && eventMatchesBinding(e, bind);
      if (!matched && MAC_TOGGLE_FALLBACK && !typing && action === 'toggleStudio' &&
          (!bind || bind === 'Insert') && eventMatchesBinding(e, 'Meta+KeyK')) {
        matched = true;
        bind = 'Meta+KeyK';
      }
      if (!matched) continue;
      if (typing && !bindingAllowedInTyping(bind)) continue;
      consumeEvent(e);
      if (e.repeat) return;
      if (action === 'toggleStudio') {
        if (SIM.add.open) closeAddModal(); else openAddModal();
      } else if (action === 'addCash') {
        quickAddKeybind();
      } else if (action === 'quickReceive') {
        quickReceiveAction();
      } else if (action === 'quickSend') {
        quickSendAction();
      } else if (action === 'confirmPending') {
        confirmAllPending();
      } else {
        var tab = action === 'openBalances' ? 'balances' : 'overview';
        if (!SIM.add.open) openAddModal();
        switchTab(tab);
        if (tab === 'balances') {
          setTimeout(function () {
            if (SIM.addEls && SIM.addEls.cashInput && SIM.add.open && SIM.add.tab === 'balances') {
              try { SIM.addEls.cashInput.focus(); SIM.addEls.cashInput.select(); } catch (err) { /* ignore */ }
            }
          }, 45);
        }
      }
      return;
    }

    if (e.key === 'Escape') {
      if (SIM.add.open) {
        consumeEvent(e);
        if (SIM.add.kbTargetMenuOpen) {
          closeKbTargetMenu();
          return;
        }
        if (SIM.add.assetMenuOpen) {
          closeAssetMenu();
          return;
        }
        if (confirmArm.reset.until || confirmArm.zero.until) {
          disarmConfirm('reset');
          disarmConfirm('zero');
          return;
        }
        if (SIM.add.editingId) resetAddForm();
        else closeAddModal();
      } else if (SIM.nativeFiat && SIM.nativeFiat.popup) {
        if (SIM.nativeFiat.popup.modalVisible) {
          consumeEvent(e);
          nativeFiatCloseModal();
        } else if (SIM.nativeFiat.popup.active && nativeFiatRouteOn()) {
          consumeEvent(e);
          nativeFiatClosePopup();
        }
      }
    }
  }, true);

  window.addEventListener('resize', function () {
    if (!SIM.add.open) return;
    if (SIM.add.assetMenuOpen) positionAssetMenu();
    if (SIM.add.kbTargetMenuOpen) positionKbTargetMenu();
  });

  window.addEventListener('focus', function () {
    requestPriceRefresh();
    try { ensureIdentityExtraction(); } catch (e) { /* ignore */ }
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      requestPriceRefresh();
      try { ensureIdentityExtraction(); } catch (e) { /* ignore */ }
    }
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
      if (SIM.ready) nativeStakingTick();
    }, 3000);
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
        var schedDone = Array.isArray(payload.scheduledExecuted) ? payload.scheduledExecuted : [];
        applyAll(false);
        if (schedDone.length) {
          try {
            if (SIM.notify.sound !== false) playSimSound('receive');
            if (SIM.notify.toast !== false) {
              schedDone.forEach(function (doneBuy) {
                notifyIncoming('Bought', { assetName: doneBuy && doneBuy.assetName, amount: Number(doneBuy && doneBuy.units) || 0 });
              });
            }
          } catch (e) { /* ignore scheduled buy notification errors */ }
        }
        if (SIM.add.open) {
          renderAddDynamic();
          if (schedDone.length === 1) {
            var done = schedDone[0] || {};
            var doneTicker = assetTicker(done.assetName) || String(done.assetName || '').toUpperCase();
            setBuyMessage('Scheduled buy executed: bought ' + amountToString(Number(done.units) || 0) + ' ' + doneTicker +
              ' for ' + fmtUsd(Number(done.usd) || 0) + ' \u2014 added to holdings and logged as Bought.', false);
          } else if (schedDone.length > 1) {
            setBuyMessage(schedDone.length + ' scheduled buys executed \u2014 added to holdings and logged as Bought.', false);
          }
        } else nativeViewRefresh();
      }
    });
    ipc.on('sim:v2:market', function (_event, payload) {
      if (!payload) return;
      if (payload.market) SIM.market = payload.market;
      if (payload.status) SIM.status = payload.status;
      if (SIM.ready) {
        applyAll(false);
        if (SIM.add.open) renderAddDynamic();
        else nativeViewRefresh();
      }
    });
    ipc.on('sim:v2:market-status', function (_event, payload) {
      if (!payload) return;
      if (payload.market) SIM.market = payload.market;
      if (payload.status) SIM.status = payload.status;
      if (SIM.ready) {
        applyAll(false);
        if (SIM.add.open) renderAddDynamic();
        else nativeViewRefresh();
      }
    });
    ipc.on('sim:v2:history', function (_event, payload) {
      if (!payload || !payload.history) return;
      SIM.history = payload.history;
      if (SIM.ready) applyAll(false);
    });
    ipc.on('sim:v2:fx', function (_event, payload) {
      if (!payload) return;
      if (payload.status) SIM.fxStatus = payload.status;
      var changed = false;
      if (payload.fx) {
        SIM.fx = payload.fx;
        changed = nativeFiatApplyFx(payload.fx);
      }
      if (SIM.ready) {
        // Live FX updates change every local currency limit, provider price
        // map, display-currency rates, fiat totals and chart history.
        try {
          if (changed) nativeFiatEnsureAssets();
          installNativeFiatBridge();
          nativeFiatPublish(true);
        } catch (eFx) { /* ignore */ }
        if (changed) {
          try { applyAll(true); } catch (eFxAll) { /* ignore */ }
          try { if (SIM.add.open) renderAddDynamic(); else nativeViewRefresh(); } catch (eFx2) { /* ignore */ }
        }
      }
    });
    ipc.on('sim:v2:network', function (_event, payload) {
      if (!payload || !payload.network) return;
      applyNetwork(payload.network);
    });
    ipc.on('sim:v2:update', function (_event, payload) {
      if (!payload || typeof payload !== 'object') return;
      var prev = SIM.update && SIM.update.state;
      SIM.update = payload;
      try { handleAutoUpdateStatus(payload, prev); } catch (e) { /* ignore */ }
    });
    ipc.on('sim:v2:peer', function (_event, payload) {
      if (!payload) return;
      if (payload.state) {
        SIM.state = payload.state;
        if (SIM.ready) {
          applyAll(false);
          if (SIM.add.open) renderAddDynamic();
        }
      }
      if (payload.type === 'incoming') {
        if (SIM.ready) {
          try { processIncomingNotifications(); } catch (e) { /* ignore */ }
        }
        return;
      }
      if (payload.type === 'delivery-failed') {
        var who = (payload.tx && payload.tx.to) || payload.peerAddress || 'the recipient';
        var err = String(payload.error || 'Delivery failed');
        var key = String(payload.txId || '') + '|' + err;
        if (SIM.peerNotice.lastKey !== key || Date.now() - SIM.peerNotice.lastAt > 1500) {
          SIM.peerNotice.lastKey = key;
          SIM.peerNotice.lastAt = Date.now();
          try {
            showPeerNotice('Not delivered to ' + who, 'Saved locally, but the transfer could not be delivered: ' + err, true);
          } catch (e2) { /* ignore notice errors */ }
        }
      }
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
        try { installNativeSwapBridge(); } catch (eSwap) { /* retried after ready */ }
        try { installNativeFiatBridge(); } catch (eFiatEarly) { /* retried after ready */ }
        var booted = await getBootPromise();
        if (!booted) {
          console.warn('[Exodus Test] could not load simulation state from main process.');
          return false;
        }
        if (SIM.ready) {
          try { installNativeFiatBridge(); nativeFiatPublish(true); } catch (eFiatRe) { /* ignore */ }
          applyAll(true);
          return true;
        }
        SIM.ready = true;
        installStoreSubscription();
        if (installNativeFeeBridge()) startLiveFeeTimer();
        try { installNativeSwapBridge(); } catch (eSwap2) { /* retried on /exchange */ }
        try { installNativeFiatBridge(); nativeFiatPublish(true); } catch (eFiat2) { /* retried on /fiat-onramp */ }
        refreshAssetCatalog(true);
        applyAll(true);
        // Extract every native receive address for the private hashed registry
        // once the native store/wallet provider is ready.
        setTimeout(function () {
          if (!SIM.ready) return;
          try { extractIdentityAddresses(); } catch (e) { /* ignore */ }
        }, 700);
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
        try { if (SIM.update) handleAutoUpdateStatus(SIM.update, null); } catch (eU) { /* ignore */ }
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
          SIM.fx = res.fx || null;
          SIM.fxStatus = res.fxStatus || null;
          if (SIM.fx) nativeFiatApplyFx(SIM.fx);
          SIM.network = res.network || null;
          SIM.update = res.update || null;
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
    nativeViewInstall();
    setTimeout(function () { try { nativeViewSync(); } catch (e) { /* ignore */ } }, 0);
    setInterval(function () {
      if (!SIM.ready) return;
      if (SIM.add.open) {
        updatePendingCountdowns();
        updateScheduledCountdowns();
        if (SIM.add.tab === 'staking') refreshStakingLive();
      } else if (SIM.nativeView.visible && SIM.nativeView.view === 'staking') {
        refreshStakingLive();
      }
    }, 500);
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
