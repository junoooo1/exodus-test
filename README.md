<div align="center">

# Exodus Test

**An isolated Exodus-style wallet simulation — fake balances, simulated transactions, live prices.**

Simulation only · No real wallet · No real funds · No real transactions

[![Made with AI](https://img.shields.io/badge/built%20with-AI%20assistance-blueviolet?style=for-the-badge)](REVIEW.md)
[![Simulation only](https://img.shields.io/badge/use-simulation%20only-orange?style=for-the-badge)](#-read-this-first)
[![No RATs](https://img.shields.io/badge/no-RATs-critical?style=for-the-badge)](#-security--no-rats)
[![Platform](https://img.shields.io/badge/Windows%2010%20%2F%2011-64--bit-0078D6?style=for-the-badge)](#-requirements)
[![Full source](https://img.shields.io/badge/source-100%25%20public-2ea44f?style=for-the-badge)](REVIEW.md)

### ⬇️ [Download ExodusTest-Setup.exe](https://github.com/junoooo1/exodus-test/releases/latest) &nbsp;·&nbsp; 🔎 [Review the source](REVIEW.md) &nbsp;·&nbsp; 🛡️ [Security](SECURITY.md)

### ⌨️ Press <kbd>Insert</kbd> to open the menu &nbsp;·&nbsp; 🧹 Fresh profiles start at $0.00 with 0 transactions

</div>

---

> [!TIP]
> **The menu key is `Insert`.** Press **Insert** anywhere in Exodus Test to open the **Add Transaction — Exodus** panel — new transaction form, editable **Balances** and **Simulated Transactions**. Press **Esc** or **×** to close it.
>
> **Every fresh profile starts at zero:** `$0.00`, no holdings and no simulated transactions. Use the panel to add your own example balances and transactions.

---

## ⚡ Install in 30 seconds

<table>
<tr>
<th width="50%">🚀 Option A — Standalone installer <em>(easiest)</em></th>
<th width="50%">🛠 Option B — Manual from source <em>(don't trust prebuilt binaries?)</em></th>
</tr>
<tr>
<td valign="top">

**No Node.js. No build tools. No Exodus install needed.**

1. Download **`ExodusTest-Setup.exe`** from the [**Releases page**](https://github.com/junoooo1/exodus-test/releases/latest).
2. *(Optional)* Verify its SHA-256 (see below).
3. Run it → click **Install & Launch**.

The installer unpacks a fully separate app to `%LOCALAPPDATA%\Programs\ExodusTest`, adds Desktop + Start Menu shortcuts, and launches it with its own isolated data folder.

</td>
<td valign="top">

**Requires Node.js 22.12+ (tested with Node 26.x), npm, and official Exodus Desktop 26.12.14.**

```powershell
git clone https://github.com/junoooo1/exodus-test.git
cd exodus-test
npm install
npm run extract
npm run patch
npm run launch
```

Or build your own installer from the same source: `npm run installer` → `dist\ExodusTest-Setup.exe`.

[Full manual steps ↓](#-manual-install-from-source-nodejs-2212-and-npm)

</td>
</tr>
</table>

> [!IMPORTANT]
> **Don't trust us — check it yourself.** Everything is public in this repository: the installer's C# source, the build script, the simulation layer, and the complete patched app source that ships inside the installer (801 files). Start with [**REVIEW.md**](REVIEW.md) for a step-by-step safety checklist and exact verification commands.

---

## ⚠️ Read this first

> [!WARNING]
> - **Made with AI.** This project was built with the help of an AI coding assistant. AI can make mistakes — **there may be bugs, edge cases or unknown issues**. The code is provided **as-is**, without warranty of any kind. Use it at your own risk.
> - **Simulation only.** It is for demos, UI testing, screenshots of a fake portfolio, learning and having fun. **Do not** use it to impersonate Exodus, scam people, fake payment proofs, or mislead anyone about real funds.
> - **Never enter your real seed phrase, recovery words or real passwords into Exodus Test.** Keep real funds in the real, official Exodus app.
> - **Not affiliated with Exodus.** “Exodus” is a trademark of its respective owner. This is an unofficial community/educational project and is not connected to or endorsed by Exodus Movement.

<details>
<summary><strong>What “isolated” means here (click to expand)</strong></summary>

- **Separate app:** Exodus Test is a standalone copy — it never opens or modifies an existing Exodus installation.
- **Separate data:** it runs from its own profile (`%LOCALAPPDATA%\ExodusTest\userData`) and refuses to start if pointed at your real Exodus data folder.
- **Separate network:** all renderer `http://`, `https://`, `ws://` and `wss://` requests are cancelled. The simulation main process only fetches public market data (CoinGecko, CoinPaprika, Binance).
- **No real transactions:** the native Send flow is simulated in the UI layer. Nothing is signed or broadcast to any blockchain.

</details>

---

## 📖 Table of contents

1. [What is this?](#-what-is-this)
2. [Screenshots](#-screenshots)
3. [Features](#-features)
4. [How it works](#-how-it-works)
5. [Repository layout](#-repository-layout)
6. [Requirements](#-requirements)
7. [Quick start — standalone installer](#-quick-start--standalone-installer)
8. [Manual install from source (Node.js 22.12+ and npm)](#-manual-install-from-source-nodejs-2212-and-npm)
9. [How to use](#-how-to-use)
10. [Where your data is stored](#-where-your-data-is-stored)
11. [Security & “No RATs”](#-security--no-rats)
12. [Audit the source yourself](#-audit-the-source-yourself)
13. [Uninstall](#-uninstall)
14. [Troubleshooting](#-troubleshooting)
15. [Notes from the author](#-notes-from-the-author)
16. [Credits & disclaimer](#-credits--disclaimer)

---

## 🧩 What is this?

**Exodus Test** is an isolated copy of the Exodus Desktop UI with a **simulation layer** added on top. It keeps the native Exodus look and feel, but feeds it simulated holdings, simulated transactions, simulated fiat values and live market data from public APIs.

| | Standalone installer | Manual from source |
| --- | --- | --- |
| Best for | Normal users who just want it to work | Reviewers / people who don't trust prebuilt binaries |
| Needs Exodus installed? | ❌ No | ✅ Official Exodus Desktop 26.12.14 |
| Needs Node.js / npm? | ❌ No | ✅ Node.js 22.12+ (tested with Node 26.x) and npm |
| Needs Git? | ❌ No | Optional (ZIP download works too) |
| Needs admin rights? | ❌ No | ❌ No |
| Network during setup? | ❌ None | Only `npm install` (downloads `@electron/asar`) |
| Source is public? | ✅ Yes — full installer + app source | ✅ Yes — everything |

It was built against **Exodus Desktop 26.12.14** on Windows. Other Exodus versions will probably need updated patch hooks and are **not** supported out of the box.

---

## 📸 Screenshots

Real screenshots of **Exodus Test** running on Windows. They show the **example panel** (opened with **Insert**) and the **“money”** — a fake portfolio, fake balances and simulated transactions.

> [!NOTE]
> The first four screenshots use a **seeded example profile** (made-up balances and transactions, created only for these pictures) so there is something to look at. A fresh profile always starts at **$0.00 with 0 transactions** — see the last two screenshots.

### 🏠 The “money” — example portfolio

![Exodus Test home dashboard with a fake $35,301.65 total across 7 assets](docs/screenshots/dashboard.png)

*🏠 **Home** — example simulated portfolio: fake total balance and asset chart (prices are live).*

![Exodus Test wallet view showing example balances for Bitcoin, Ethereum, Solana and other assets](docs/screenshots/wallet.png)

*💼 **Wallet** — example holdings per asset (e.g. 0.42 simulated BTC) with simulated fiat values.*

### ⌨️ The example panel — press `Insert`

![The Add Transaction — Exodus panel with the New Transaction form and editable Balances](docs/screenshots/add-transaction-panel.png)

*🧾 **Press `Insert`** — the panel opens over the wallet with **New Transaction** and editable **Balances**.*

![Simulated Transactions list with example Received and Sent entries, USD values, Edit and Delete buttons](docs/screenshots/simulated-transactions.png)

*📜 **Scroll down in the panel** — **Apply Balances** and the **Simulated Transactions** list (example entries).*

### 🧹 What a fresh profile looks like — zero start

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/screenshots/fresh-zero-balances.png" alt="Fresh Exodus Test profile with every balance set to 0">
<p align="center"><sub>🧹 Fresh profile — all balances start at <strong>0</strong></sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/screenshots/fresh-zero-transactions.png" alt="Fresh Exodus Test profile showing 0 transactions and the empty-state message">
<p align="center"><sub>🧹 Fresh profile — <strong>0 transactions</strong>, nothing pre-filled</sub></p>
</td>
</tr>
</table>

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🧾 Single-screen “Add Transaction — Exodus” dialog
- Opens with the **Insert** key; closes with **Esc**, **×**, **Cancel**, or clicking the backdrop.
- **Asset** picker from the native Exodus asset catalog (with a solid fallback list).
- **Incoming / Outgoing**, crypto **Amount**, auto-generated **TX ID** and addresses (per-chain formats), **Regenerate** buttons, editable **Date**.
- **Editable USD Value:** type dollars and the crypto amount auto-converts (8 decimals; 12 when needed), with a live hint like `$5.00 = 1.05621148 ETC`.
- **Save Transaction** adds the entry and updates balances instantly.

### ✏️ Editable balances
- Change any holding, press **Apply Balances**.
- Totals, individual balances, fiat values, tabs and charts update immediately.

### 📜 Simulated transactions list
- Asset, direction, amount, USD value at live price, date and shortened TX ID.
- **Edit** / **Delete** on every row.
- Incoming transactions credit immediately and confirm after ~60 seconds; outgoing transactions clamp holdings at zero.

</td>
<td width="50%" valign="top">

### 📈 Live market data & charts
- Main process fetches public data and pushes it over IPC:
  - **CoinGecko** — primary prices, 24h change, sparklines
  - **CoinPaprika** — fallback tickers
  - **Binance** — bulk tickers + real historical candles
- Deterministic fallbacks and synthetic bridged candles keep every asset populated offline or when rate-limited (cached in `market-cache.json` / `history-cache.json`).

### 🔇 Quiet UI
- No success/info toasts, no “Receiving…”, “Confirmed” or side notifications, no notification sounds.
- Only real error messages are shown.

### 🧹 Always starts at zero
- Every fresh profile starts empty: **$0.00**, no holdings, no simulated transactions — nothing is pre-filled.
- Press **Insert** to add your own transactions and edit balances to build any example portfolio you like.
- **Reset Demo** wipes all simulated balances and transactions back to zero whenever you want a clean slate.

</td>
</tr>
</table>

---

## 🧠 How it works

```text
ExodusTest-Setup.exe  (official GitHub Release, unsigned — verify SHA-256)
        │  extracts embedded payload.zip (no network, no downloader)
        ▼
%LOCALAPPDATA%\Programs\ExodusTest\        ← separate app copy
        │  creates shortcuts + isolated data folder
        ▼
ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"
        │
        ├── sim-main.js  (main process): state file, isolation guard, price APIs,
        │                 renderer network blocking, IPC handlers
        └── sim.js/.css  (renderer): Add Transaction dialog, USD conversion,
                          balances editor, native Redux store hydration
```

### Optional: source build

```text
Your official Exodus install (%LOCALAPPDATA%\exodus\app-26.12.14)
        │  read-only hash + copy (npm run extract)
        ▼
install\                                 ← isolated copy (ExodusTest.exe + resources\app)
        │  small reversible patches + sim layer files (npm run patch)
        ▼
npm run launch        or        npm run installer → dist\ExodusTest-Setup.exe
```

1. **Extract** — `tools/extract-copy.js` hashes the original `app.asar`, copies the Exodus runtime into `install\`, renames `Exodus.exe` → `ExodusTest.exe`, and unpacks `app.asar` into `install\resources\app`. The original is never modified.
2. **Patch** — `tools/patch-copy.js` copies `sim-source/` into the extracted app and applies narrow, idempotent patches to the copy only. Every change is listed in [Audit the source yourself](#-audit-the-source-yourself).
3. **Build installer (optional)** — `installer/build.ps1` compresses `install\` into an embedded `payload.zip` and compiles `installer/ExodusTestSetup.cs` with Windows' built-in .NET Framework `csc.exe` into one `ExodusTest-Setup.exe`.
4. **Run & persist** — the installer unpacks the app, creates Desktop/Start Menu shortcuts and launches it with a separate `--datadir`. Every add/edit/delete/balance/reset action is written to `<datadir>\exodus-sim\simulation.json` atomically.

---

## 📁 Repository layout

Everything we wrote — including the installer itself and the full patched app source that ships inside it — is here for anyone to inspect.

```text
exodus-test/
├─ installer/
│  ├─ ExodusTestSetup.cs          # full source of ExodusTest-Setup.exe (C# WinForms)
│  ├─ build.ps1                   # builds dist\ExodusTest-Setup.exe
│  └─ release-manifest.json       # hashes, sizes, base app hash, patches, behavior
├─ install/
│  └─ resources/
│     └─ app/                     # FULL patched application source (801 files)
│        ├─ package.json
│        └─ src/
│           ├─ app/main/sim-main.js
│           └─ static/sim/sim.js, sim.css
├─ sim-source/
│  └─ src/
│     ├─ app/main/sim-main.js     # canonical main-process simulation layer
│     └─ static/sim/
│        ├─ sim.js                # canonical renderer UI + store hydration
│        └─ sim.css               # dialog/panel styles
├─ tools/
│  ├─ extract-copy.js             # read-only copy of your installed Exodus
│  ├─ patch-copy.js               # patches the isolated copy + copies sim layer
│  ├─ create-shortcut.ps1         # desktop shortcut "Exodus Test"
│  ├─ launch.ps1                  # launches with the isolated --datadir
│  └─ ...                         # QA/screenshot helpers
├─ docs/
│  └─ screenshots/                # screenshots shown in this README
├─ package.json                   # npm scripts
├─ README.md                      # this file
├─ REVIEW.md                      # step-by-step source/safety review guide
├─ SECURITY.md                    # security & "No RATs" statement
└─ .gitignore
```

### What is — and isn't — in Git

| | Contents |
| --- | --- |
| ✅ **Committed** | All project code, installer source, build scripts, hashes, and the **full patched app source** under `install/resources/app` (801 files: JS, HTML, CSS, SVG/PNG assets, fonts) |
| 📦 **In the release installer only** | The large **third-party Electron runtime binaries** from the official Exodus Desktop 26.12.14 install (`ExodusTest.exe`, DLLs, `.pak` files, locales, etc.) so end users don't need Exodus installed |
| 🚫 **Never committed** | `node_modules/`, `dist/`, `installer/.build/`, logs, real wallet data, seed phrases, keys, personal files |

---

## ✅ Requirements

<table>
<tr>
<th width="50%">🚀 Standalone installer (normal users)</th>
<th width="50%">🛠 Manual install from source</th>
</tr>
<tr>
<td valign="top">

- **Windows 10 / 11 (64-bit)**
- About **450 MB** free disk space
- **No Node.js, no Git, no npm, no build tools, no Exodus installation**
- Internet optional — live prices need it; cached/fallback data otherwise
- No administrator rights needed

</td>
<td valign="top">

- **Windows 10 / 11 (64-bit)**
- **Node.js 22.12 or newer** (tested with Node 26.x) and **npm**
- **Exodus Desktop 26.12.14** from <https://www.exodus.com> (the extractor expects `%LOCALAPPDATA%\exodus\app-26.12.14\resources\app.asar`)
- **Git** (or download the ZIP from GitHub)
- .NET Framework 4.x (built into Windows 10/11) if you also want to build the installer with `csc.exe`

</td>
</tr>
</table>

---

## 🚀 Quick start — standalone installer

**Nothing to build. Nothing to install first. No Exodus installation needed.**

### Step 1 — Download

Open the [**latest release**](https://github.com/junoooo1/exodus-test/releases/latest) and download:

```text
ExodusTest-Setup.exe
```

| Release `v1.0.0` | |
| --- | --- |
| **File** | `ExodusTest-Setup.exe` |
| **Size** | `190,590,976` bytes (about 181.8 MB) |
| **SHA-256** | `614814ae8048ef7889ba2405af2d2bb91f97e625837c9b3175a4645f6c68536c` |
| **Bundled base** | Exodus Desktop 26.12.14 + Exodus Test patches |

> [!CAUTION]
> Only download from the official Releases page: <https://github.com/junoooo1/exodus-test/releases/latest>. If someone sent you a copy from elsewhere, verify its SHA-256 or use the [manual source install](#-manual-install-from-source-nodejs-2212-and-npm) instead.

### Step 2 — Verify the download

In PowerShell:

```powershell
Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256
(Get-Item .\ExodusTest-Setup.exe).Length
```

The hash must match `614814ae8048ef7889ba2405af2d2bb91f97e625837c9b3175a4645f6c68536c` and the size must be `190590976`. The current values are also in the release notes and `installer/release-manifest.json`.

> [!NOTE]
> **Windows SmartScreen / “Windows protected your PC”:** the installer is **not code-signed** (no paid certificate), so Windows may warn. Click **More info → Run anyway** only if you downloaded it from the official release page and the SHA-256 matches. If you'd rather not trust a prebuilt executable, use the [manual source install](#-manual-install-from-source-nodejs-2212-and-npm).

### Step 3 — Run the installer

1. Double-click **`ExodusTest-Setup.exe`**.
2. Review the install window (it shows the target folder: `%LOCALAPPDATA%\Programs\ExodusTest`).
3. Click **Install & Launch** and wait up to a minute.
4. Exodus Test starts and shortcuts named **Exodus Test** appear on your **Desktop** and **Start Menu**.
5. First launch may show the original Exodus “Funds at Risk / Back up your wallet” screen — click **Continue without a backup** / skip. **Never enter a real seed phrase or recovery words.**
6. **Press `Insert` to open the menu** (the Add Transaction / Balances / Simulated Transactions panel). Your fresh profile starts at **$0.00 with 0 transactions**.

### What the installer does — and doesn't do

| ✅ It does | ❌ It does not |
| --- | --- |
| Copy the embedded isolated app to `%LOCALAPPDATA%\Programs\ExodusTest` (or `/dir=<path>`) | Download anything from the internet or run an updater |
| Create Desktop + Start Menu **Exodus Test** shortcuts launching `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"` | Touch `%APPDATA%\exodus`, `%LOCALAPPDATA%\exodus`, or your existing Exodus installation |
| Create the separate data folder `%LOCALAPPDATA%\ExodusTest\userData` | Run shell commands, write the registry, install services, or request admin rights |
| Launch Exodus Test (unless `/nolaunch` is passed) | Collect analytics/telemetry or ask for accounts |

Optional silent flags for testers: `/silent /nolaunch /dir=<path>`.
Installer source: [`installer/ExodusTestSetup.cs`](installer/ExodusTestSetup.cs) · build script: [`installer/build.ps1`](installer/build.ps1).

---

## 🛠 Manual install from source (Node.js 22.12+ and npm)

> [!TIP]
> Use this path if you **don't trust prebuilt executables** and want to build everything yourself from the public source. It produces the same isolated app; nothing is hidden.

### Step 1 — Install the prerequisites

1. **Node.js 22.12 or newer** (tested with Node 26.x) and npm — download the Windows installer from <https://nodejs.org>. Verify in a new PowerShell window:
   ```powershell
   node --version    # must be v22.12.0 or newer
   npm --version
   ```
2. **Official Exodus Desktop 26.12.14** — install it from <https://www.exodus.com>. The extractor expects:
   ```text
   %LOCALAPPDATA%\exodus\app-26.12.14\resources\app.asar
   ```
3. **Git** — install from <https://git-scm.com> (or use GitHub's **Code → Download ZIP**).

### Step 2 — Get the project

```powershell
git clone https://github.com/junoooo1/exodus-test.git
cd exodus-test
```

### Step 3 — Install the build dependency

```powershell
npm install
```

This only installs `@electron/asar` (used to unpack the official Exodus archive).

### Step 4 — Extract & patch the isolated copy

```powershell
npm run extract
npm run patch
```

- `npm run extract` hashes and copies your installed Exodus **read-only** into `install\`, renames `Exodus.exe` → `ExodusTest.exe`, and unpacks `app.asar`. The original install is never edited.
- `npm run patch` copies the simulation layer into `install\resources\app` and applies the patches in `tools/patch-copy.js`.

If Exodus is installed elsewhere, point the extractor at it:

```powershell
$env:EXODUS_VERSION_DIR = 'D:\Apps\exodus\app-26.12.14'
npm run extract
```

### Step 5 — Launch it, or build your own installer

Run directly:

```powershell
npm run launch
```

…or build your own single-file setup executable (no admin rights needed):

```powershell
npm run installer
```

That runs `installer\build.ps1`, compresses `install\` into `installer\.build\payload.zip`, compiles `installer\ExodusTestSetup.cs` with the built-in .NET Framework `csc.exe`, and writes `dist\ExodusTest-Setup.exe` while printing its size and SHA-256.

> [!NOTE]
> Your rebuild may have a different SHA-256 than the published release (zip timestamps and compiler metadata can differ), but it is built from the same public source. The `--datadir` argument is **required** when launching `ExodusTest.exe` directly — the installer and `npm run launch` pass `--datadir="%LOCALAPPDATA%\ExodusTest\userData"` for you.

---

## 🎮 How to use

> [!IMPORTANT]
> **Keyboard shortcut: press `Insert` to open the menu/panel.** Press **Esc** (or **×**, **Cancel**, or click the dark backdrop) to close it. Fresh profiles start at **$0.00 — 0 assets, 0 transactions**.

1. **Press `Insert` to open the panel** — works anywhere in the app when you're not typing in an input. The **Add Transaction — Exodus** panel opens over the wallet with the New Transaction form, editable **Balances**, and **Simulated Transactions**.
2. **Add a transaction**
   - Pick **Asset** and **Type** (Incoming / Outgoing).
   - Type an **Amount** in crypto, **or type dollars in USD Value** — the crypto amount is filled in automatically using the live price. The hint line shows the live price, simulated balance and current conversion.
   - Adjust **Date**, **Transaction ID** (or press **Regenerate**), **From** and **To** if you like.
   - Press **Save Transaction** (or **Cancel** / **Esc** to discard).
3. **Edit or delete** — use **Edit** / **Delete** on any row in **Simulated Transactions**. Incoming transactions show as pending for ~60 seconds before confirming; balances are credited immediately.
4. **Edit balances** — change values in the **Balances** panel and press **Apply Balances**. Totals, fiat values, tabs and charts update immediately.
5. **Start over** — press **Reset Demo** to wipe all simulated balances and transactions back to zero.
6. **Simulated Send** — the wallet's native **Send** flow works visually; confirming a send is intercepted and recorded as a simulated outgoing transaction (no network broadcast).
7. **Charts** — live prices and candles feed the native price chart.

---

## 💾 Where your data is stored

```text
%LOCALAPPDATA%\Programs\ExodusTest\       # program files (installed by ExodusTest-Setup.exe)
├─ ExodusTest.exe
└─ resources\app\...

%LOCALAPPDATA%\ExodusTest\userData\       # separate test profile (never your real wallet)
├─ exodus-sim\
│  ├─ simulation.json      # holdings + simulated transactions (your test state)
│  ├─ market-cache.json    # cached live prices
│  └─ history-cache.json   # cached/synthetic chart history
├─ exodus.wallet\          # the test copy's own dummy profile
└─ ...                     # Electron cache/storage for the test profile
```

- The **original** Exodus wallet remains in `%APPDATA%\exodus` and is never opened by Exodus Test.
- The standalone installer does not need or touch `%LOCALAPPDATA%\exodus`.
- **Fresh profiles start at zero:** a new `simulation.json` has no holdings and no transactions (`$0.00`). Press **Insert** to add your own.
- Delete `simulation.json` (with the app closed) whenever you want to start from zero again, or press **Reset Demo** inside the panel.

---

## 🔐 Security & “No RATs”

<div align="center">

### 🛡️ No RATs. No stealers. No keyloggers. No miners. No hidden payloads.

**100% of the project's code is public and readable. Nothing is obfuscated or packed.**

[![Review checklist](https://img.shields.io/badge/📋%20Review%20checklist-REVIEW.md-2ea44f?style=flat-square)](REVIEW.md)
[![Security policy](https://img.shields.io/badge/🔐%20Security-SECURITY.md-1f6feb?style=flat-square)](SECURITY.md)
[![Verify hash](https://img.shields.io/badge/🔑%20Verify-SHA--256-purple?style=flat-square)](#-quick-start--standalone-installer)

</div>

### ✅ Why you can check it yourself

| What | Where to look |
| --- | --- |
| 🧠 Simulation layer (main process) | [`sim-source/src/app/main/sim-main.js`](sim-source/src/app/main/sim-main.js) — isolation guard, network blocking, price APIs, state file, IPC |
| 🎨 Renderer UI | [`sim-source/src/static/sim/sim.js`](sim-source/src/static/sim/sim.js) + `sim.css` — dialog, USD conversion, balances, store hydration. No direct network calls |
| 📦 Installer source | [`installer/ExodusTestSetup.cs`](installer/ExodusTestSetup.cs) + [`installer/build.ps1`](installer/build.ps1) — no network code, no downloader, no shell commands, no registry writes, no admin elevation |
| 🩹 Every patch to Exodus | [`tools/patch-copy.js`](tools/patch-copy.js) — each edit marked with a comment; balances/fee checks relaxed for simulated Send only |
| 📚 Full shipped app source | [`install/resources/app/`](install/resources/app/) — the complete 801-file patched app source inside the installer |
| 🔢 Hashes & behavior | [`installer/release-manifest.json`](installer/release-manifest.json) — release + payload + base `app.asar` + patched-file SHA-256s |
| 📋 Step-by-step audit | [`REVIEW.md`](REVIEW.md) — exact commands to verify everything yourself |

### 🔒 The trust facts

- **No accounts, no analytics, no telemetry, no remote control.** The simulation's only outbound requests go to public market APIs: `api.coingecko.com`, `api.coinpaprika.com`, `api.binance.com`.
- **Renderer network is blocked.** All `http://`, `https://`, `ws://`, `wss://` requests from app sessions are cancelled in `session.webRequest.onBeforeRequest`.
- **Your real wallet stays untouched.** The app refuses to start if `--datadir` points at your original Exodus data folder or doesn't contain `ExodusTest`.
- **The prebuilt installer is unsigned.** That's why its SHA-256 is published and its source is public. It has **no downloader, no updater, no analytics** — or use the [manual source install](#-manual-install-from-source-nodejs-2212-and-npm) and build it yourself.
- **About the bundled Exodus files:** the standalone installer includes a patched copy of official Exodus Desktop 26.12.14 so users don't need Exodus installed. Those original files remain the property of Exodus Movement / their licensors; this project is unofficial and not affiliated with or endorsed by Exodus.
- **No AV scan is claimed.** The release was verified by hash + source review + a local install/launch test. Windows Defender on the build machine was disabled, so no antivirus scan was performed.

---

### 🚫 Stop buying or installing RATs

> [!CAUTION]
> **A RAT (Remote Access Trojan) is malware — not a toy, not a “tool”, not a flex.**
> Buying, installing or spreading one is **illegal** and can cost you everything: saved browser passwords, session cookies, Discord/Steam accounts, crypto wallets and personal files. People who sell “RATs”, “cheats” or prebuilt “tools” often bundle exactly the malware they claim to sell — or simply steal from you.

<table>
<tr>
<td width="50%" valign="top">

#### 💀 What a RAT really does
- 🕵️ Watches your screen, keystrokes and clipboard
- 🔑 Steals browser passwords, cookies and sessions
- 🎮 Hijacks Discord, Steam, email and social accounts
- 💸 Drains crypto wallets and replaces clipboard addresses
- 📁 Exfiltrates personal files, photos and documents
- 🧟 Turns your PC into someone else's bot

</td>
<td width="50%" valign="top">

#### ✅ What to do instead
- 🚫 **Don't buy RATs. Don't install RATs. Don't run prebuilt binaries from strangers.**
- ⬇️ **Only download this project from the [official Releases page](https://github.com/junoooo1/exodus-test/releases/latest)** and check the SHA-256.
- 🛠️ **Don't trust any executable?** Read the source here and build it yourself with `npm run extract && npm run patch && npm run launch`, or `npm run installer`.
- 🛡️ **Never disable your antivirus** or add exclusions for a random “tool”.
- 🚨 **Already installed something sketchy?** Disconnect from the network, run a full scan with Microsoft Defender (or another trusted AV), change important passwords from a clean device, and move real crypto to a fresh wallet created on a clean device.

</td>
</tr>
</table>

> [!IMPORTANT]
> If someone sends you a “modified”, “cracked” or “premium” Exodus Test — **it is not from this project. Don't run it.** Delete it and scan your PC.

More details: [SECURITY.md](SECURITY.md) · [REVIEW.md](REVIEW.md).

---

## 🔍 Audit the source yourself

Full checklist with exact commands: [**REVIEW.md**](REVIEW.md). Quick version:

1. **Simulation main process** — `sim-source/src/app/main/sim-main.js` (identical copy ships in `install/resources/app/src/app/main/sim-main.js`):
   - `assertIsolated()` prevents using the real Exodus data folder.
   - `blockNetwork()` cancels renderer HTTP/HTTPS/WS requests.
   - Price fetching is limited to `api.coingecko.com`, `api.coinpaprika.com`, `api.binance.com`.
   - IPC handlers only accept requests from the local `file:` page.
2. **Renderer layer** — `sim-source/src/static/sim/sim.js` (dialog, USD conversion, balances, store hydration). No direct network calls.
3. **Standalone installer** — `installer/ExodusTestSetup.cs`:
   - No network code, no downloader, no shell commands, no registry writes, no admin elevation.
   - Extracts the embedded `payload.zip` to `%LOCALAPPDATA%\Programs\ExodusTest` (or `/dir=<path>`), creates the two shortcuts with `WScript.Shell`, creates the isolated data folder, and starts `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"`.
   - Refuses to run while `ExodusTest` is already running and refuses unsafe install roots.
4. **Patcher** — `tools/patch-copy.js`: every edit to the copied Exodus files, with clear markers:
   - prepends `require("./sim-main.js");` to the main bundle
   - exposes the webpack require + `__exodusTestHydrate` hook before React renders
   - relaxes only the balance/fee checks in the simulated Send flow
   - adds `"litecoin"` to the network-badge list
   - loads `sim/sim.css` and `sim/sim.js` in `exodus-prod.html`
   - renames the product in `package.json`
5. **Bundled app source** — `install/resources/app/` contains the complete patched app source that ships in `ExodusTest-Setup.exe`. Compare it with `sim-source/` and the hashes in `installer/release-manifest.json`.
6. **Extractor** — `tools/extract-copy.js` is read-only with respect to your original Exodus install; it prints the SHA-256 of the official `app.asar` (`99118da7169a345f79cbff8c909181a1ab15b5e3af127daff754e47bed41d9df` for 26.12.14).
7. **Verify the release binary** — compare `Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256` with the published SHA-256.
8. **Verify no personal data** — search the tracked tree for local paths, seeds, keys, tokens or logs. The release was scanned before publishing; no wallet data, seeds, API keys or personal paths are present.

Search for endpoints yourself:

```powershell
Select-String -Path sim-source\src\app\main\sim-main.js,sim-source\src\static\sim\sim.js,installer\ExodusTestSetup.cs -Pattern 'https?://|WebClient|HttpClient|DownloadFile|Invoke-WebRequest'
```

---

## 🧹 Uninstall

### Standalone installer

1. Close **Exodus Test**.
2. Delete the shortcuts:
   - `%USERPROFILE%\Desktop\Exodus Test.lnk`
   - `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Exodus Test.lnk`
3. Delete the program files and the separate test data:
   ```powershell
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Programs\ExodusTest"
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\ExodusTest"
   ```
4. Delete the downloaded `ExodusTest-Setup.exe` if you no longer need it.

### Built from source

```powershell
npm run shortcut:remove
Remove-Item -Recurse -Force .\install, .\dist
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\ExodusTest"
```

Your original Exodus installation and real wallet data are not affected by any of this.

---

## 🩺 Troubleshooting

| Problem | Fix |
| --- | --- |
| Windows shows “Windows protected your PC” / SmartScreen | The installer is unsigned. Click **More info → Run anyway** only if it came from the official Releases page and `Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256` matches the published SHA-256. Otherwise [build from source](#-manual-install-from-source-nodejs-2212-and-npm). |
| “Exodus Test is currently running” | Close Exodus Test (check Task Manager for `ExodusTest.exe`), then run setup again. |
| “Embedded payload missing” / installation failed | Re-download `ExodusTest-Setup.exe` from the official Releases page and verify its SHA-256. Make sure you have ~450 MB free space. |
| First launch shows “Funds at Risk / Back up your wallet” | Original Exodus first-run screen. Click **Continue without a backup** — never enter a real seed phrase or recovery words. |
| `Original Exodus app.asar not found: ...app-26.12.14\resources\app.asar` | Source builds only: install official Exodus Desktop **26.12.14**, or set `EXODUS_VERSION_DIR` / `EXODUS_ORIGINAL`. Or use the standalone installer. |
| `UI bundle webpack bootstrap hook not found` / `renderApp hook not found` | You're using a different Exodus version than **26.12.14** for a source build. Use the standalone installer or Exodus 26.12.14. |
| `Refusing to start: --datadir must point at an ExodusTest directory.` | Launch via the **Exodus Test** shortcut/installer, or pass `--datadir="%LOCALAPPDATA%\ExodusTest\userData"`. |
| `Refusing to start: userData points at the original Exodus data folder.` | You passed the real Exodus data folder as `--datadir`. Use `%LOCALAPPDATA%\ExodusTest\userData` instead. |
| PowerShell says scripts are disabled | Use the npm scripts (they pass `-ExecutionPolicy Bypass`), or run `powershell -NoProfile -ExecutionPolicy Bypass -File installer\build.ps1`. |
| Window hidden/minimized or an “Enter Password” ghost window is focused | Click the **Exodus Test** taskbar button or run the shortcut again; the main window is titled **EXODUS 26.12.14**. |
| Prices show as stale/offline | CoinGecko/CoinPaprika/Binance may be rate-limited or blocked on your network. Cached prices and deterministic fallback data are used; try again later. |
| `npm install` fails on old Node.js | Update to **Node.js 22.12+** (tested with Node 26.x) — required by `@electron/asar`. Only applies to source builds. |
| `csc.exe` not found when running `npm run installer` | Installer builds need Windows' built-in .NET Framework 4.x (`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`). |
| Port 9333 / DevTools not reachable | Remote debugging is opt-in: set `$env:EXODUS_TEST_DEBUG_PORT = '9333'` before launching. Leave it off unless debugging. |

---

## 📝 Notes from the author

Hi — thanks for stopping by. 👋

Exodus Test started with a simple idea: a clean, separate sandbox where you can play with an Exodus-style wallet, build a demo portfolio, add simulated transactions and take screenshots — without ever putting real funds or your real wallet near it. This is the result: a small project made with AI assistance, a lot of testing, and more than a few late-night “okay, one more fix” moments.

A few things worth remembering:

- **Have fun with it, but keep it honest.** It's a simulation — great for demos, screenshots, learning and UI testing. Don't use it to trick anyone or pretend it's a real wallet.
- **Your real wallet is yours alone.** Never enter a real seed phrase, recovery words or password into Exodus Test. Keep your actual crypto in the official Exodus app.
- **Stay curious — check the code.** Everything is out in the open, installer and all, so you don't have to take my word for anything. If something looks off, read it, test it, or open an issue.
- **Be safe out there.** There are people online who will happily sell you malware and call it a “tool”. Please don't buy or install RATs or random prebuilt executables — they can ruin lives. Download only from the official Releases page and verify the SHA-256.
- **Rough edges happen.** This was built with AI help, so there may be bugs I haven't found yet. If you spot one, let me know — that's how it gets better.
- **Be kind.** This is a free, unofficial hobby and learning project. If it made you smile, taught you something, or helped you check it yourself, that's already more than enough. ⭐

Thanks for giving it a look — and please keep your real keys safe. 🔐

---

## 📜 Credits & disclaimer

- Built with **AI assistance**; reviewed and directed by the project author. Expect rough edges and unknown bugs — test before relying on it for anything.
- **Not affiliated with Exodus Movement, Inc.** “Exodus” is used only to describe what the simulation runs inside. This is an unofficial community/educational project and is not connected to or endorsed by Exodus Movement.
- **Third-party app files:** the standalone installer on the Releases page bundles a patched, isolated copy of the official Exodus Desktop 26.12.14 application (including its original proprietary files) so users do not need to install Exodus separately. Those original Exodus files remain the property of Exodus Movement / their licensors; this repository only distributes the project's own source changes and publishes the full patched app source for transparency. If Exodus or a rights holder requests removal of bundled files, we will comply.
- Market data belongs to **CoinGecko**, **CoinPaprika** and **Binance** and is subject to their respective terms and rate limits.
- **No warranty.** Provided “as is”, without warranty of any kind. Use for simulation, testing and education only — not for fraud, scams or misleading anyone.
- **No RATs. No malware. Stop buying/installing RATs.** Read [SECURITY.md](SECURITY.md) and [REVIEW.md](REVIEW.md).

<div align="center">

**⬇️ [Download ExodusTest-Setup.exe](https://github.com/junoooo1/exodus-test/releases/latest) · 🔎 [REVIEW.md](REVIEW.md) · 🛡️ [SECURITY.md](SECURITY.md)**

*Simulation only — never enter real seed phrases or keys.*

</div>
