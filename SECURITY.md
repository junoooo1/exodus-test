# Security & Trust

## Short version

- **No RATs, no stealers, no keyloggers, no hidden payloads.**
- **This repository contains source code only** — no `.exe`, no installers, no prebuilt binaries.
- You build the isolated test app locally from **your own** official Exodus installation, so you can see exactly what gets patched.
- **Do not trust any prebuilt binary** of this project from a stranger. Build it from source yourself.

## What this project does with your computer

| Area | What happens |
| --- | --- |
| Original Exodus install | **Read-only.** `tools/extract-copy.js` hashes and copies the installed `app.asar`; it never edits or moves the original. |
| Original wallet data (`%APPDATA%\Exodus`) | **Never opened or touched.** The app refuses to start if `--datadir` points there. |
| Test profile | Stored separately in `%LOCALAPPDATA%\ExodusTest\userData` (simulation data in `exodus-sim\simulation.json`). |
| Real blockchain transactions | **None.** Renderer HTTP/HTTPS/WebSocket requests are cancelled and native Send is simulated in the UI layer. |
| Network requests from the simulation layer | Only public market-data endpoints: CoinGecko, CoinPaprika and Binance (prices, tickers, klines). See the URLs in `sim-source/src/app/main/sim-main.js`. |
| Accounts / telemetry | The simulation layer has no accounts, no analytics and no telemetry. It does not collect or send personal data. |

> The isolated copy runs the original Exodus desktop application code (unmodified apart from the
> small patches listed in `tools/patch-copy.js`). The original Exodus app has its own privacy
> policy and behaviour, which this project does not control. Check `tools/patch-copy.js` to see
> every change made to the copy.

## Audit it yourself

1. **Read the three added files** — they are plain, unminified JavaScript/CSS:
   - `sim-source/src/app/main/sim-main.js` — main-process simulation layer: state file, price
     fetching, network blocking, isolation guard (`assertIsolated`), IPC handlers.
   - `sim-source/src/static/sim/sim.js` — renderer UI: Add Transaction dialog, balances editor,
     USD conversion, state sync into the native store.
   - `sim-source/src/static/sim/sim.css` — styles for the dialog.
2. **Read the patcher** — `tools/patch-copy.js` prints every change it makes. The only edits to
   the copied Exodus files are:
   - prepend `require("./sim-main.js");` to `src/app/main/index.js`
   - expose the webpack require + pre-render hydration hook in the UI bundle
   - relax balance/fee checks in the simulated Send flow
   - add Litecoin to the network-badge list
   - load `sim/sim.css` and `sim/sim.js` in `src/static/exodus-prod.html`
   - rename the product to "Exodus Test" in `package.json`
3. **Search for network calls** in the simulation layer:
   ```powershell
   Select-String -Path sim-source\src\app\main\sim-main.js,sim-source\src\static\sim\sim.js -Pattern 'https?://'
   ```
   The only endpoints are `api.coingecko.com`, `api.coinpaprika.com` and `api.binance.com`
   (plus an SVG XML namespace).
4. **Verify the local copy** — after `npm run extract`, compare
   `install\resources\app` with your official Exodus `app.asar` (SHA-256 is printed by the
   extract script). `install\PATCHES.json` lists hashes of every patched file.

## If something looks wrong

- Do not run a binary someone else built from this repo. Build it yourself from source.
- Never disable antivirus or add exclusions to run a "tool", "cheat", "crack" or "RAT" someone
  sent you. Those are a common way to get your accounts and wallet stolen.
- If you find a real issue in this code, open a GitHub issue with details.

## Stop buying or installing RATs

A "RAT" (Remote Access Trojan) is malware. Buying, installing or spreading one is illegal and
dangerous — it can take over your PC, steal saved passwords, session cookies, Discord/Steam
accounts, crypto wallets and files. Nobody legitimate sells "RATs" or asks you to disable your
antivirus. If someone offered you a RAT or a "prebuilt" version of this project: don't install it,
delete it, and scan your machine. Use open source you can read and build yourself.
