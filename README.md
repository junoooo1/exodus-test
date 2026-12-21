# Exodus Test — Isolated Exodus Wallet Simulation

> A local, isolated sandbox that adds a **simulation layer** on top of your own installed Exodus Desktop app — simulated balances, simulated transactions, live market prices, and a clean single-screen **“Add Transaction — Exodus”** editor.  
> **Simulation only — no real wallet, no real funds, no real transactions.**

**Repository:** <https://github.com/junoooo1/exodus-test>

![Made with AI](https://img.shields.io/badge/built%20with-AI%20assistance-blueviolet)
![Simulation only](https://img.shields.io/badge/use-simulation%20only-orange)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-lightgrey)
![No binaries](https://img.shields.io/badge/repo-source%20only-brightgreen)

---

## ⚠️ Read this first

- **Made with AI.** This project was built with the help of an AI coding assistant. AI can make
  mistakes — **there may be bugs, edge cases or unknown issues**. The code is provided **as-is**,
  without warranty of any kind. Use it at your own risk.
- **Simulation only.** It is meant for demos, UI testing, screenshots of a fake portfolio, learning
  and having fun. It must not be used to impersonate Exodus, scam people, fake payment proofs, or
  mislead anyone about real funds. You are responsible for how you use it.
- **Not affiliated with Exodus.** “Exodus” is a trademark of its respective owner. This is an
  unofficial community/educational project and is not connected to or endorsed by Exodus Movement.
- **Your real wallet stays untouched.** The test copy uses its own data directory and refuses to
  start if pointed at your real Exodus wallet data.
- **Never enter your real seed phrase or real passwords into a modified/test copy.** Keep real
  funds in the real, official Exodus app.
- **No RATs. No malware. Source only.** See [Security & “No RATs”](#-security--no-rats).

---

## Table of contents

1. [What is this?](#-what-is-this)
2. [Features](#-features)
3. [How it works](#-how-it-works)
4. [Repository layout](#-repository-layout)
5. [Requirements](#-requirements)
6. [Installation tutorial (step by step)](#-installation-tutorial-step-by-step)
7. [How to use](#-how-to-use)
8. [Where your data is stored](#-where-your-data-is-stored)
9. [Security & “No RATs”](#-security--no-rats)
10. [Audit the source yourself](#-audit-the-source-yourself)
11. [Removing everything / uninstall](#-removing-everything--uninstall)
12. [Troubleshooting](#-troubleshooting)
13. [Notes from the author](#-notes-from-the-author)
14. [Credits & disclaimer](#-credits--disclaimer)

---

## 🧩 What is this?

**Exodus Test** copies your locally installed Exodus Desktop app into an isolated folder
(`install/`), applies a small set of reversible patches, and adds a simulation layer:

- The **original Exodus installation and your real wallet are never modified or opened**.
- The test copy runs with its own separate data directory
  (`%LOCALAPPDATA%\ExodusTest\userData`) and its own dummy profile.
- The simulation layer keeps the native Exodus UI, but feeds it simulated holdings, simulated
  transactions, simulated fiat values and live market data from public APIs.
- The **real Exodus UI/layout is left untouched**; the only visible addition is the single-screen
  **“Add Transaction — Exodus”** dialog (open it with the **Insert** key) and its styling.
- Nothing is signed or broadcast to any blockchain. Network requests from the app renderer are
  blocked, and the native Send flow is simulated in the UI layer.

It was built against **Exodus Desktop 26.12.14** on Windows. Other Exodus versions will probably
need updated patch hooks and are **not** supported out of the box.

---

## ✨ Features

### Single-screen “Add Transaction — Exodus” dialog (Insert key)

- Opens with the **Insert** key (or programmatically via the dialog helpers) and closes with
  **Esc**, the **×** button, **Cancel**, or by clicking the backdrop.
- **Asset** picker populated from the native Exodus asset catalog (Ethereum Mainnet/Base get
  separate entries; a built-in fallback list covers BTC, ETH Mainnet/Base, SOL, LTC, DOGE, USDT,
  USDC, XRP, AVAX, BNB, ADA, ATOM, DOT, POL, MATIC and TRX).
- **Type:** Incoming (Received) / Outgoing (Sent).
- **Amount** in crypto, with live **USD Value**.
- **USD Value is editable:** type dollars and it auto-converts into the exact crypto **Amount**
  (8 decimals; 12 decimals when the result would otherwise round to zero). The hint line shows the
  live conversion, for example `$5.00 = 1.05621148 ETC`.
  - Typing in **Amount** switches back to updating USD.
  - Changing the asset or receiving a live price tick keeps the conversion in sync (every ~1.2 s).
  - The field accepts digits and a single decimal point; focus selects the current value.
- **Date**, **Transaction ID** (auto-generated per chain format, with a **Regenerate** button),
  **From** and **To** addresses (auto-generated per chain format and regenerated when the asset
  changes unless you edited them).
- **Save Transaction** adds the transaction and updates balances, or saves edits when editing an
  existing row.

### Editable balances grid

- Edit any simulated holding and press **Apply Balances**.
- Totals, individual balances, fiat values, tabs and charts update immediately.

### Simulated transactions list

- Every added transaction appears in the **Simulated Transactions** table with asset, direction,
  amount, USD value at current live price, date, and shortened TX ID.
- **Edit** and **Delete** buttons on each row.
- **Incoming** transactions are credited immediately and confirm automatically after about
  **60 seconds**; **outgoing** transactions clamp the holding at zero.
- **Reset Demo** wipes simulated balances/transactions and restores the built-in demo portfolio.
- **Quiet UI:** the success/info pop-up toasts and the incoming “Receiving…”, “Confirmed”, side
  notifications and notification sounds are disabled. Only error messages are shown.

### Live market data & charts

- The main process fetches public market data and pushes it to the renderer over IPC:
  - **CoinGecko** — primary spot prices / 24h change / sparklines
  - **CoinPaprika** — fallback tickers
  - **Binance** — bulk tickers and real historical klines where available
- Deterministic fallbacks and synthetic bridged candle series keep every asset populated when an
  API is rate-limited or offline; responses are cached on disk (`market-cache.json`,
  `history-cache.json`).

### Safe by design

- **Original installation untouched:** `tools/extract-copy.js` only hashes and copies the
  installed `app.asar`.
- **Isolation guard:** the app refuses to start if the data directory resolves to your original
  Exodus data folder, or if the path does not contain `ExodusTest`.
- **Renderer network blocked:** all `http://`, `https://`, `ws://` and `wss://` requests from app
  sessions are cancelled in `session.webRequest.onBeforeRequest`. Only the simulation main process
  talks to the public price APIs above.
- **Native Send simulated:** the copied UI bundle's balance/fee checks are relaxed for the
  simulated send flow; the final confirmation is intercepted by `sim.js` and turned into a local
  simulated transaction. No real transaction is ever signed or broadcast.
- **Dev-only debugging port** is only enabled when you explicitly set
  `EXODUS_TEST_DEBUG_PORT` (e.g. `9333`).

### Built-in demo portfolio (fresh state / Reset Demo)

| Asset | Default holding |
| --- | --- |
| Bitcoin (BTC) | 0.18 |
| Ethereum Mainnet (ETH) | 3.5 |
| Ethereum Base (ETH) | 1.7 |
| Solana (SOL) | 45 |
| Litecoin (LTC) | 18 |
| Dogecoin (DOGE) | 8,000 |
| Tether USD (USDT) | 1,200 |
| USD Coin (Avalanche) | 900 |
| XRP | 2,500 |

A matching set of demo transactions (with random TX IDs and addresses) is generated on reset.

---

## 🧠 How it works

```text
Your official Exodus install (%LOCALAPPDATA%\exodus\app-26.12.14)
        │  read-only hash + copy (npm run extract)
        ▼
exodus-test\install\            ← isolated copy (ExodusTest.exe + resources\app)
        │  small reversible patches + sim layer files (npm run patch)
        ▼
ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"
        │
        ├── sim-main.js  (main process): state file, isolation guard, price APIs,
        │                 network blocking, IPC
        └── sim.js/.css  (renderer): Add Transaction dialog, USD conversion,
                          balances editor, native store hydration
```

1. **Extract** — `tools/extract-copy.js` hashes the original `app.asar`, copies the Exodus runtime
   files into `install/`, renames `Exodus.exe` to `ExodusTest.exe`, and unpacks `app.asar` into
   `install/resources/app`.
2. **Patch** — `tools/patch-copy.js` copies `sim-source/` into the extracted app and applies
   narrow, idempotent patches to the copy only (see [Audit the source yourself](#-audit-the-source-yourself)).
3. **Run** — launch with a separate `--datadir`. `sim-main.js` initializes the state, market cache
   and history cache under `<datadir>\exodus-sim\`, blocks renderer network requests, and handles
   `sim:*` IPC. `sim.js` hydrates the native Redux store with simulated data before the first
   render and keeps it reconciled.
4. **Persist** — every add/edit/delete/balance/reset action is sent to the main process and written
   to `simulation.json` atomically.

---

## 📁 Repository layout

```text
exodus-test/
├─ sim-source/
│  └─ src/
│     ├─ app/main/sim-main.js     # main-process simulation layer
│     └─ static/sim/
│        ├─ sim.js                # renderer UI + native store hydration
│        └─ sim.css               # dialog styles
├─ tools/
│  ├─ extract-copy.js             # copies your installed Exodus (read-only)
│  ├─ patch-copy.js               # patches the isolated copy + copies sim layer
│  ├─ create-shortcut.ps1         # desktop shortcut "Exodus Test"
│  ├─ launch.ps1                  # launches with the isolated --datadir
│  ├─ capture-window-hwnd.ps1     # QA helper: screenshot a window
│  ├─ capture-side-by-side.ps1    # QA helper: compare real vs test window
│  ├─ compare-images.ps1          # QA helper: image diff
│  ├─ ocr-image.ps1               # QA helper: Windows OCR
│  ├─ list-ipc.js                 # QA helper: list IPC channel names
│  └─ snippet.js                  # QA helper: print code snippets
├─ package.json                   # npm scripts
├─ package-lock.json
├─ README.md
└─ SECURITY.md
```

> `install/` and `node_modules/` are created locally and are **not** part of the repository.
> `install/` contains your own copy of the Exodus application — never commit or redistribute it.

---

## ✅ Requirements

- **Windows 10 / 11** (development and testing were done on Windows).
- **Node.js 22.12 or newer** (tested with Node 26.x) and npm.
- **Exodus Desktop 26.12.14** installed from the official site (the extractor expects
  `%LOCALAPPDATA%\exodus\app-26.12.14\resources\app.asar` by default).
- **Git** (or download the ZIP from GitHub).
- About 500 MB of free disk space for the extracted isolated copy.
- Internet access for live prices (optional; cached/fallback data is used if offline).

---

## 🛠 Installation tutorial (step by step)

> Follow these steps on a fresh machine. Everything happens inside your own user profile; the
> original Exodus installation is never modified.

### Step 1 — Install the prerequisites

1. **Node.js (LTS, 22.12+)** — download the Windows installer from <https://nodejs.org> and run it.
   Verify in a new PowerShell window:
   ```powershell
   node --version
   npm --version
   ```
2. **Exodus Desktop 26.12.14** — install it from the official website <https://www.exodus.com>.
   Launch it once if you want (or don't — the extractor only reads the installed app files).
   The project expects this folder to exist:
   ```text
   %LOCALAPPDATA%\exodus\app-26.12.14\resources\app.asar
   ```
3. **Git** — install from <https://git-scm.com> (or use GitHub Desktop / “Download ZIP”).

### Step 2 — Get the project

```powershell
git clone https://github.com/junoooo1/exodus-test.git
cd exodus-test
```

(Or download the ZIP from the repository page, extract it, and open PowerShell in that folder.)

### Step 3 — Install the build dependency

```powershell
npm install
```

This only installs `@electron/asar`, used to unpack the official Exodus archive.

### Step 4 — Build the isolated copy

Run the two build steps (or a single `npm run rebuild` which also creates the shortcut):

```powershell
npm run extract
npm run patch
npm run shortcut   # optional: creates an "Exodus Test" desktop shortcut
```

- `npm run extract` copies your installed Exodus **read-only** into `install\`, hashes the
  original `app.asar`, unpacks it, and renames the executable to `ExodusTest.exe`.
- `npm run patch` copies the simulation layer into `install\resources\app` and applies the
  patches listed in `tools/patch-copy.js`.
- `npm run shortcut` creates a desktop shortcut named **Exodus Test** that launches with the
  isolated data directory.

If you keep Exodus somewhere other than `%LOCALAPPDATA%\exodus`, set `EXODUS_ORIGINAL` and/or
`EXODUS_VERSION_DIR` before extracting:

```powershell
$env:EXODUS_VERSION_DIR = 'D:\Apps\exodus\app-26.12.14'
npm run extract
```

### Step 5 — Launch

Double-click the **Exodus Test** desktop shortcut, or run:

```powershell
npm run launch
```

or directly:

```powershell
.\install\ExodusTest.exe --datadir="$env:LOCALAPPDATA\ExodusTest\userData"
```

The `--datadir` argument is **required**: the app refuses to start if the data directory does not
contain `ExodusTest` or if it points at your original Exodus data folder.

The first launch initializes a separate test profile inside
`%LOCALAPPDATA%\ExodusTest\userData`. Your real Exodus wallet (`%APPDATA%\exodus`) is not touched.

---

## 🎮 How to use

1. **Open the editor** — press **Insert** anywhere in the app (when you're not typing in an input).
   The **Add Transaction — Exodus** dialog opens over the wallet.
2. **Add a transaction**
   - Choose the **Asset** and **Type** (Incoming / Outgoing).
   - Type an **Amount** in crypto, **or type dollars in USD Value** — the crypto amount is filled
     in automatically using the live price. The hint line under the form shows the live price,
     simulated balance and current conversion.
   - Adjust **Date**, **Transaction ID** (or press **Regenerate**), **From** and **To** if you like.
   - Press **Save Transaction** (or **Cancel** / **Esc** to discard).
3. **Edit or delete** — use **Edit** / **Delete** on any row in **Simulated Transactions**.
   Incoming transactions show as pending for ~60 seconds before confirming; balances are credited
   immediately.
4. **Edit balances** — change values in the **Balances** panel and press **Apply Balances**.
5. **Start over** — press **Reset Demo** to wipe all simulated balances and transactions.
6. **Simulated Send** — the wallet's native **Send** flow still works visually; confirming a send
   is intercepted and recorded as a simulated outgoing transaction (no network broadcast).
7. **Charts** — live prices and candles feed the native price chart.

Keyboard shortcuts inside the dialog: **Esc** closes it (or cancels editing).

---

## 💾 Where your data is stored

Everything created by the test app lives in the isolated test profile:

```text
%LOCALAPPDATA%\ExodusTest\userData\
├─ exodus-sim\
│  ├─ simulation.json      # holdings + simulated transactions (your test state)
│  ├─ market-cache.json    # cached live prices
│  └─ history-cache.json   # cached/synthetic chart history
├─ exodus.wallet\          # the test copy's own dummy profile
└─ ...                     # Electron cache/storage for the test profile
```

- The **original** wallet remains in `%APPDATA%\exodus` and is never opened by Exodus Test.
- Back up or delete `simulation.json` whenever you want a fresh start. **Reset Demo** does the
  same from inside the app.

---

## 🔐 Security & “No RATs”

**There are no RATs, stealers, keyloggers, miners or hidden payloads in this repository.**

- **Source only.** The repo contains no `.exe`, `.dll`, installers or prebuilt binaries. You build
  the isolated copy locally from your own official Exodus installation, so you can verify every
  change.
- **Everything added by this project is readable source:** `sim-main.js`, `sim.js`, `sim.css` and
  the Node/PowerShell scripts in `tools/`. Nothing is obfuscated or packed.
- **No hidden data collection.** The simulation layer has no accounts, no analytics, no telemetry
  and no remote-control features. Its only outbound requests go to public market-data APIs
  (CoinGecko, CoinPaprika, Binance) to fetch prices and candles.
- **You stay in control of your real wallet.** The app refuses to run against your real Exodus data
  directory, and renderer network access is blocked.

### Please stop buying or installing RATs

A **RAT** (Remote Access Trojan) is malware, not a toy. Buying, installing or spreading one is
illegal and can cost you everything: saved browser passwords, session cookies, Discord/Steam
accounts, crypto wallets and personal files. People who sell “RATs”, “cheats” or prebuilt
“tools” often bundle exactly the malware they claim to sell — or simply steal from you.

- **Don't buy RATs. Don't install RATs. Don't run prebuilt binaries from strangers.**
- **Don't disable your antivirus** or add exclusions for a random “tool”.
- If someone sends you a modified version of this project as an `.exe` or archive, **don't run
  it** — clone this repo and build it yourself, or ask someone you trust to read the source.
- If you already installed something like that: disconnect from the network, run a full scan with
  Microsoft Defender (or another trusted antivirus), change your important passwords from a clean
  device, and move any real crypto funds to a fresh wallet created on a clean device.

More details and an audit checklist are in [SECURITY.md](SECURITY.md).

---

## 🔍 Audit the source yourself

1. **`sim-source/src/app/main/sim-main.js`** — the main-process layer:
   - `assertIsolated()` prevents using the real Exodus data folder.
   - `blockNetwork()` cancels renderer HTTP/HTTPS/WS requests.
   - Price fetching is limited to `api.coingecko.com`, `api.coinpaprika.com`, `api.binance.com`.
   - State actions: `addTx`, `updateTx`, `deleteTx`, `setBalances`, `confirmTx`,
     `confirmAllPending`, `importState`, `openData`, `reset`, `refresh`, `market`.
   - IPC handlers only accept requests from the local `file:` page.
2. **`sim-source/src/static/sim/sim.js`** — the renderer layer (dialog, USD conversion, balances,
   store hydration). No direct network calls.
3. **`tools/patch-copy.js`** — every edit made to the copied Exodus files, with clear markers:
   - prepends `require("./sim-main.js");` to the main bundle
   - exposes the webpack require + `__exodusTestHydrate` hook before React renders
   - relaxes only the balance/fee checks in the simulated Send flow
   - adds `"litecoin"` to the network-badge list
   - loads `sim/sim.css` and `sim/sim.js` in `exodus-prod.html`
   - renames the product in `package.json`
4. **`tools/extract-copy.js`** — read-only copy of the installed Exodus files; prints the
   SHA-256 of the original `app.asar`.
5. After extraction you can compare `install\resources\app` against your official Exodus
   `app.asar`; `install\PATCHES.json` records hashes of the patched files.

Search for endpoints yourself:

```powershell
Select-String -Path sim-source\src\app\main\sim-main.js,sim-source\src\static\sim\sim.js -Pattern 'https?://'
```

---

## 🧹 Removing everything / uninstall

1. Close Exodus Test.
2. Delete the desktop shortcut:
   ```powershell
   npm run shortcut:remove
   ```
3. Delete the generated isolated copy and test data:
   ```powershell
   Remove-Item -Recurse -Force .\install
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\ExodusTest"
   ```
4. Delete the cloned repository folder if you no longer need it.

Your original Exodus installation and real wallet data are not affected by any of this.

---

## 🩺 Troubleshooting

| Problem | Fix |
| --- | --- |
| `Original Exodus app.asar not found: ...app-26.12.14\resources\app.asar` | Install official Exodus Desktop **26.12.14**, or set `EXODUS_VERSION_DIR` / `EXODUS_ORIGINAL` to where your version is installed. |
| `UI bundle webpack bootstrap hook not found` / `renderApp hook not found` | You are using a different Exodus version than **26.12.14**. The patch hooks are version-specific. |
| `Refusing to start: --datadir must point at an ExodusTest directory.` | Launch via the desktop shortcut, `npm run launch`, or pass `--datadir="%LOCALAPPDATA%\ExodusTest\userData"` explicitly. |
| `Refusing to start: userData points at the original Exodus data folder.` | You passed the real Exodus data folder as `--datadir`. Use `%LOCALAPPDATA%\ExodusTest\userData` instead. |
| PowerShell says scripts are disabled | Use the npm scripts (they pass `-ExecutionPolicy Bypass`), or run:<br>`powershell -NoProfile -ExecutionPolicy Bypass -File tools\create-shortcut.ps1` |
| Window starts hidden/minimized or an “Enter Password” ghost window is focused | Click the **Exodus Test** taskbar button or run the shortcut again; the main window is titled **EXODUS 26.12.14**. |
| Prices show as stale/offline | CoinGecko/CoinPaprika/Binance may be rate-limited or blocked on your network. Cached prices and deterministic fallback data are used; try again later. |
| `npm install` fails on old Node.js | Update to **Node.js 22.12+** (`@electron/asar` requires it). |
| Port 9333/DevTools not reachable | Remote debugging is opt-in: set `$env:EXODUS_TEST_DEBUG_PORT = '9333'` before launching. Don't enable it unless you're debugging. |

---

## 📝 Notes from the author

These were the goals and requests that shaped this version:

- **Keep the original Exodus panel UI unchanged** — same single-screen layout: New Transaction
  form, editable **Balances** panel, **Simulated Transactions** list, and **Reset Demo**. No extra
  tabs, cash/keybind/overview/tool panels or “Add Money” sections.
- **Restore the pre-panel “Add Transaction — Exodus” dialog** and keep it as the one overlay editor.
- **Remove leftover test transactions and pop-up messages** — no “Transaction added” toasts, no
  “Receiving…” / “Confirmed” notifications, no side toasts or receive sounds. Errors are still
  shown so you know when something fails.
- **Make USD Value functional without changing the panel UI:** typing dollars converts into the
  exact crypto amount and shows a live conversion hint; typing an amount updates USD; live price
  changes keep the result accurate.
- **Keep real Exodus and real wallet data untouched** — only the isolated `ExodusTest` copy and its
  own profile are managed. The live simulation state was wiped before publishing this repository.
- **Publish clean, safe source** — no personal data, no seed phrases/keys, no logs, no binaries, no
  RATs. Everything is here for anyone to read, verify, build and improve.

---

## 📜 Credits & disclaimer

- Built with **AI assistance**; reviewed and directed by the project author. Expect rough edges and
  unknown bugs — test before relying on it for anything.
- **Not affiliated with Exodus Movement, Inc.** “Exodus” is used only to describe what the
  simulation runs inside. This project does not distribute Exodus binaries or source; you copy your
  own installed application locally.
- Market data belongs to **CoinGecko**, **CoinPaprika** and **Binance** and is subject to their
  respective terms and rate limits.
- **No warranty.** Provided “as is”, without warranty of any kind. Use for simulation, testing and
  education only — not for fraud, scams or misleading anyone.
- **No RATs. No malware. Stop buying/installing RATs.** Read [SECURITY.md](SECURITY.md).
