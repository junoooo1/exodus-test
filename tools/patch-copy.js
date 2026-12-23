'use strict';

/*
 * Applies narrow, idempotent, reversible patches to the ISOLATED COPY only.
 * The original Exodus installation is never written to.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'install', 'resources', 'app');
const SIM_SOURCE = path.join(ROOT, 'sim-source');
const MAIN = path.join(APP, 'src', 'app', 'main', 'index.js');
const UI_BUNDLE = path.join(APP, 'src', 'app', 'ui', 'index.js');
const HTML = path.join(APP, 'src', 'static', 'exodus-prod.html');
const PKG = path.join(APP, 'package.json');

const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function copySimSources() {
  for (const entry of fs.readdirSync(SIM_SOURCE, { withFileTypes: true })) {
    const src = path.join(SIM_SOURCE, entry.name);
    const dst = path.join(APP, entry.name);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }
}

function patchMain() {
  let s = fs.readFileSync(MAIN, 'utf8');
  const marker = 'require("./sim-main.js");';
  if (!s.startsWith(marker)) {
    s = marker + '\n' + s;
    fs.writeFileSync(MAIN, s, 'utf8');
  }
}

function patchBundle() {
  let s = fs.readFileSync(UI_BUNDLE, 'utf8');
  let changed = false;

  // Exodus Test: allow deleting any non-original portfolio (original/exodus_0 stays locked).
  // Native build blocks deletion in this isolated test profile (e2eSync/profile gating / balance guards).
  const allowDeleteOtherPortfoliosNeedle = `t.default=Object(n.createSelector)(u.default.walletAccounts.get,l.default,s.default,o.getWalletAccountHasDustFiatTotalSelector,c.default,i.default,(e,t,r,n,s,o)=>i=>{const{source:c,index:l}=e(i),u="This cannot be undone.";if("trezor"===c)return{reason:"DISABLE",canDisable:!0,reasonText:u};if(0===l)return{reason:"DEFAULT_PORTFOLIO",canDisable:!1,reasonText:"The original portfolio cannot be deleted."};const d=t.some(({toWalletAccount:e})=>i===e),{canDisable:p,reasonText:f=u}=o(i);if(!1===p)return{reason:"IN_USE_BY_APP",canDisable:p,reasonText:f};const h=n(i);if(a.ENV_DEV&&!d&&h){return{reason:"FIAT_DUST",canDisable:!0,reasonText:\`Portfolio still holds \${s(i)}. This cannot be undone.\`}}return d||r(i)?{reason:"BALANCE",canDisable:!1,reasonText:"Only empty portfolios with zero balance can be deleted."}:{reason:"DISABLE",canDisable:!0,reasonText:u}})`;
  const allowDeleteOtherPortfoliosReplacement = `t.default=Object(n.createSelector)(u.default.walletAccounts.get,l.default,s.default,o.getWalletAccountHasDustFiatTotalSelector,c.default,i.default,(e,t,r,n,s,o)=>i=>{const{source:c,index:l}=e(i),u="This cannot be undone.";if(0===l)return{reason:"DEFAULT_PORTFOLIO",canDisable:!1,reasonText:"The original portfolio cannot be deleted."};return{reason:"DISABLE",canDisable:!0,reasonText:u}})`;
  if (s.includes(allowDeleteOtherPortfoliosNeedle)) {
    s = s.replace(allowDeleteOtherPortfoliosNeedle, allowDeleteOtherPortfoliosReplacement);
    changed = true;
  } else if (!s.includes(allowDeleteOtherPortfoliosReplacement)) {
    console.warn('[patch-copy] delete-portfolio selector hook not found (bundle may have changed)');
  }

  // Expose webpack's require() so the simulation layer can resolve the native
  // store/selectors immediately instead of waiting for a lazily evaluated
  // globals module.
  if (!s.includes('globalThis.__exodusWebpackRequire=r')) {
    const needle = 'r.p="",r(r.s=8108)';
    if (!s.includes(needle)) throw new Error('UI bundle webpack bootstrap hook not found');
    s = s.replace(needle, 'r.p="",globalThis.__exodusWebpackRequire=r,r(r.s=8108)');
    changed = true;
  }

  // Hydrate simulated holdings/transactions/prices before the first React
  // render so the app never paints an empty zero-balance portfolio on launch.
  if (!s.includes('globalThis.__exodusTestHydrate')) {
    const needle = 'l.a.beginEvent("ReactDOM.render"),o.a.render(a.a.createElement(p.default,null),document.querySelector("#app-container"))';
    if (!s.includes(needle)) throw new Error('UI bundle renderApp hook not found');
    s = s.replace(
      needle,
      'l.a.beginEvent("ReactDOM.render"),globalThis.__exodusTestHydrate&&await globalThis.__exodusTestHydrate(),o.a.render(a.a.createElement(p.default,null),document.querySelector("#app-container"))'
    );
    changed = true;
  }

  // Simulation-only: let the native Send flow work for every coin/network.
  // Native gating blocks sending when the wallet holds zero/low balance or
  // lacks the fee asset (BTC below fee, 0 ADA/BNB/DOT/TRX, tokens with no
  // gas coin, Vechain without VTHO, Polkadot reserve errors, ...). These
  // narrow patches relax ONLY the balance/fee validations and the balance
  // checks at the end of canSend(); address validation, zero-amount checks
  // and fee fetching stay intact. The final confirmation is still simulated
  // by sim.js (no real transaction is signed or broadcast).
  const sendRelaxations = [
    {
      name: 'remaining available balance clamp',
      marker: '/*EXODUS_TEST_SEND_FREE:REMAINING_BALANCE*/',
      find: 'o.default,e=>(t,r={},n)=>e(t,r).sub(n.clampLowerZero()))',
      replace: 'o.default,e=>(t,r={},n)=>e(t,r).sub(n.clampLowerZero()).clampLowerZero()/*EXODUS_TEST_SEND_FREE:REMAINING_BALANCE*/)'
    },
    {
      name: 'send modal canSend balance/fee checks',
      marker: '/*EXODUS_TEST_SEND_FREE:CAN_SEND*/',
      find: 'return a[e.feeAsset.name].lt(b)?(ne(a[e.feeAsset.name],e),!1):"vechainthor"!==e.name&&"VECHAIN_TOKEN"!==e.assetType||n(g)||!b.gt(a.vethor)?(A||o.canSend)&&!o.error:(ne(a.vethor,e),!1)}',
      replace: 'return A/*EXODUS_TEST_SEND_FREE:CAN_SEND*/}'
    },
    {
      name: 'NOT_ENOUGH_BALANCE validation',
      marker: '/*EXODUS_TEST_SEND_FREE:NOT_ENOUGH_BALANCE*/',
      find: 'isValid:async({asset:e,balances:t,fees:r,sendAmount:a})=>{if(!(null==t?void 0:t.spendable))return!0;const s=Object(n.resolveAvailableBalance)({asset:e,spendable:t.spendable,fees:r});return a.lte(s)}',
      replace: 'isValid:async()=>!0/*EXODUS_TEST_SEND_FREE:NOT_ENOUGH_BALANCE*/'
    },
    {
      name: 'INSUFFICIENT_FUNDS validation',
      marker: '/*EXODUS_TEST_SEND_FREE:INSUFFICIENT_FUNDS*/',
      find: 'isValid:({asset:e,balances:t,fees:r,sendAmount:a})=>{if(!(null==t?void 0:t.spendable))return!0;const s=Object(n.resolveAvailableBalance)({asset:e,spendable:t.spendable,fees:r});return!a||!s.isZero&&s.gte(a)}',
      replace: 'isValid:()=>!0/*EXODUS_TEST_SEND_FREE:INSUFFICIENT_FUNDS*/'
    },
    {
      name: 'INSUFFICIENT_FUNDS_UNTIL_SWAP_COMPLETED validation',
      marker: '/*EXODUS_TEST_SEND_FREE:INSUFFICIENT_FUNDS_SWAP*/',
      find: 'isValid:({asset:e,balances:t,fees:r,hasIncomingOrders:a})=>{if(!(null==t?void 0:t.spendable))return!0;return!(Object(n.resolveAvailableBalance)({asset:e,spendable:t.spendable,fees:r}).isZero&&a)}',
      replace: 'isValid:()=>!0/*EXODUS_TEST_SEND_FREE:INSUFFICIENT_FUNDS_SWAP*/'
    },
    {
      name: 'BASE_ASSET_INSUFFICIENT_FUNDS validation',
      marker: '/*EXODUS_TEST_SEND_FREE:BASE_ASSET_FUNDS*/',
      find: 'isValid:({isFeeAssetEnough:e})=>e',
      replace: 'isValid:()=>!0/*EXODUS_TEST_SEND_FREE:BASE_ASSET_FUNDS*/'
    },
    {
      name: 'FUEL_THRESHOLD warning',
      marker: '/*EXODUS_TEST_SEND_FREE:FUEL_THRESHOLD*/',
      find: 'isValid:({asset:e,balances:t,fees:r,sendAmount:a,fuelThreshold:s})=>{if(!(null==t?void 0:t.spendable))return!0;const o=Object(n.resolveAvailableBalance)({asset:e,spendable:t.spendable,fees:r});return(a?o.sub(a):o).clampLowerZero().gte(s)}',
      replace: 'isValid:()=>!0/*EXODUS_TEST_SEND_FREE:FUEL_THRESHOLD*/'
    },
    {
      name: 'HAS_ADDRESS_OPT_IN validation',
      marker: '/*EXODUS_TEST_SEND_FREE:ADDRESS_OPT_IN*/',
      find: 'validateAndGetMessage:async({asset:e,destinationAddress:t})=>{const r=e.name!==e.baseAsset.name,{features:a,tokens:s}=e.baseAsset.api;if(r&&(null==t?void 0:t.trim())&&a.tokensRequireOptIn&&"function"==typeof(null==s?void 0:s.isRecipientOptedIn))return await s.isRecipientOptedIn({destinationAddress:t,asset:e})?void 0:Object(n.t)("The receiving wallet must opt-in to receive this asset.")}',
      replace: 'validateAndGetMessage:async()=>{}/*EXODUS_TEST_SEND_FREE:ADDRESS_OPT_IN*/'
    },
    {
      // Hide the native "To start a transaction, you need X. Deposit at
      // least ..." / fee warning status when the simulated fee balance is
      // below the fee; the send is simulated, so it needs no deposit.
      name: 'send fee status message',
      marker: '/*EXODUS_TEST_SEND_FREE:NO_FEE_STATUS*/',
      find: 'if(m&&m.gt(l)&&!c(h)&&!i){',
      replace: 'if(!1/*EXODUS_TEST_SEND_FREE:NO_FEE_STATUS*/&&m&&m.gt(l)&&!c(h)&&!i){'
    },
    {
      // Polkadot's reserve mode locks the amount to "send all minus reserve"
      // and reports notEnoughFee when the balance is below reserve + fee.
      // Disable that special branch so DOT behaves like every other coin.
      name: 'polkadot send reserve branch',
      marker: '/*EXODUS_TEST_SEND_FREE:NO_RESERVE*/',
      find: 'if("polkadot"===o.name){',
      replace: 'if(!1/*EXODUS_TEST_SEND_FREE:NO_RESERVE*/&&"polkadot"===o.name){'
    },
    {
      // Async validations for some chains (XRP reserve rules, ...) never
      // settle in the isolated build, leaving sendValidationsRunning true
      // forever and the Send button disabled. Balance/minimum errors are
      // already relaxed above; address validity is still enforced through
      // addressInvalidError, fees still have to load, and amounts still have
      // to parse as positive numbers.
      name: 'skip async validation blocks in canSend',
      marker: '/*EXODUS_TEST_SEND_FREE:SKIP_VALIDATION_BLOCKS*/',
      find: 'if(y)return!1;if(this.state.sendValidationError)return!1;if(this.state.sendValidationsRunning)return!1;if(m)return!1;if(null!==u)return!1;',
      replace: 'if(y)return!1;if(!1/*EXODUS_TEST_SEND_FREE:SKIP_VALIDATION_BLOCKS*/&&this.state.sendValidationError)return!1;if(!1/*EXODUS_TEST_SEND_FREE:SKIP_VALIDATION_BLOCKS*/&&this.state.sendValidationsRunning)return!1;if(m)return!1;if(null!==u)return!1;'
    },
    {
      // Cardano's native 1 ADA minimum-output validation.
      name: 'cardano minimum output validation',
      marker: '/*EXODUS_TEST_SEND_FREE:ADA_MIN_OUTPUT*/',
      find: 'isValid:({sendAmount:e,asset:t})=>!e||e.isZero||e.gte(t.MIN_OUTPUT_AMOUNT)',
      replace: 'isValid:()=>!0/*EXODUS_TEST_SEND_FREE:ADA_MIN_OUTPUT*/'
    },
    {
      name: 'cardano remaining balance validation',
      marker: '/*EXODUS_TEST_SEND_FREE:ADA_REMAINING*/',
      find: 'return!(!t.isZero&&l.isPositive&&l.lt(e.baseAsset.MIN_OUTPUT_AMOUNT))',
      replace: 'return!0/*EXODUS_TEST_SEND_FREE:ADA_REMAINING*/'
    }
  ];
  for (const p of sendRelaxations) {
    if (s.includes(p.marker)) continue;
    const parts = s.split(p.find);
    if (parts.length !== 2) {
      throw new Error(`Send relaxation "${p.name}" target found ${parts.length - 1} times`);
    }
    s = parts.join(p.replace);
    changed = true;
  }

  // Real Exodus shows the small black circular asset icon on the LTC tab (as
  // well as the combined/token assets the native predicate already selects),
  // while BTC/ETH/USDT/USDC/SOL/TRX/DOGE/BCH etc. stay text-only. The copied
  // bundle's hard-coded list only has rootstock, so add litecoin and leave the
  // rest of the native isAssetWithNetworkIcon predicate untouched.
  if (!s.includes('/*EXODUS_TEST_BADGE:LTC*/')) {
    const find = 'const c=["rootstock"]';
    const parts = s.split(find);
    if (parts.length !== 2) throw new Error(`LTC icon patch target found ${parts.length - 1} times`);
    s = parts.join('const c=["rootstock","litecoin"]/*EXODUS_TEST_BADGE:LTC*/');
    changed = true;
  }

  if (changed) fs.writeFileSync(UI_BUNDLE, s, 'utf8');
}

function patchHtml() {
  let s = fs.readFileSync(HTML, 'utf8');
  const css = '    <link href="sim/sim.css" rel="stylesheet" media="screen">\n';
  const simTag = '    <script src="./sim/sim.js"></script>\n';
  const bundleTag = '    <script src="./exodus-prod.js"></script>\n';
  if (!s.includes('sim/sim.css')) {
    s = s.replace('    <link href="css/print.css" rel="stylesheet" media="print">\n',
      '    <link href="css/print.css" rel="stylesheet" media="print">\n' + css);
  }
  // sim.js must run before the native bundle: it registers the pre-render
  // hydration hook the bundle awaits.
  if (s.includes(simTag)) s = s.replace(simTag, '');
  if (!s.includes(bundleTag)) throw new Error('HTML bundle script tag not found');
  s = s.replace(bundleTag, simTag + bundleTag);
  fs.writeFileSync(HTML, s, 'utf8');
}

function patchPackage() {
  const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
  pkg.productName = 'Exodus Test';
  pkg.description = 'Isolated Exodus desktop simulation. No real wallet, no network, no real transactions.';
  fs.writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n');
}

function notes() {
  const text = `EXODUS TEST — ISOLATED COPY\n` +
    `============================\n\n` +
    `Launch with the separate data directory (required):\n` +
    `  ExodusTest.exe --datadir="%LOCALAPPDATA%\\ExodusTest\\userData"\n\n` +
    `The original Exodus installation and its %APPDATA%\\Exodus wallet are never opened.\n` +
    `Network requests are blocked in this copy, so no real transaction can be broadcast.\n\n` +
    `Simulation data: <datadir>\\exodus-sim\\simulation.json\n` +
    `Rebuild: npm run extract && npm run patch && npm run shortcut\n`;
  fs.writeFileSync(path.join(ROOT, 'install', 'LAUNCH-NOTES.txt'), text);
}

function main() {
  for (const file of [MAIN, HTML, PKG]) {
    if (!fs.existsSync(file)) throw new Error(`Missing copied file: ${file}`);
  }
  copySimSources();
  patchMain();
  patchBundle();
  patchHtml();
  patchPackage();
  notes();
  const manifest = {
    patchedAt: new Date().toISOString(),
    files: {
      'src/app/main/index.js': { sha256: hash(MAIN), change: 'prepends sim-main.js require' },
      'src/static/exodus-prod.html': { sha256: hash(HTML), change: 'loads sim.css and sim.js' },
      'package.json': { sha256: hash(PKG), change: 'renames product to Exodus Test' }
    },
    added: [
      'src/app/main/sim-main.js',
      'src/static/sim/sim.css',
      'src/static/sim/sim.js'
    ]
  };
  fs.writeFileSync(path.join(ROOT, 'install', 'PATCHES.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log('Patched isolated copy. Original installation untouched.');
}

main();
