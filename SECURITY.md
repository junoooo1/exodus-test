# Security & Trust

**There are no RATs, stealers, keyloggers, miners or hidden payloads in this project.**

## Short version

- **Full source is public.** Every line of project code, the standalone installer source, the build scripts and the full patched application source that ships in the installer are in this repository. Nothing we wrote is obfuscated or packed. The only build-time generated files are the encrypted GitHub token envelope (AES-256-GCM, `src/app/main/sim-embedded-token.dat`) and its XOR-split key shares (`src/app/main/sim-embedded-key.js`); both are gitignored, not in the public repo, and shipped only inside release artifacts. Because a distributed build must decrypt the token unattended, the key shares ship inside the bundle too: this keeps the token out of plaintext and casual extraction, not out of reach of a determined reverse engineer. The token is a fine-grained PAT limited to `junoooo1/exodus-test-registry` with Contents: Read and write.
- **Two ways to get it:**
  1. **Standalone installer (easy):** download `ExodusTest-Setup.exe` from the official [Releases page](https://github.com/junoooo1/exodus-test/releases/latest). It needs no build tools, no Node.js and no Exodus installation. It is **unsigned**, so verify its SHA-256 and/or review the source before running it.
  2. **Manual install from source (if you don't trust prebuilt binaries):** install Node.js 22.12+ and official Exodus Desktop 26.12.14, then build and launch it yourself with `npm run extract`, `npm run patch` and `npm run launch` (or build your own installer with `npm run installer`).
- **Do not trust a copy from anywhere else.** Only download from the official Releases page. If someone sends you an `.exe`, ZIP or "modified" build, don't run it.

## What the standalone installer does

Source: `installer/ExodusTestSetup.cs` · build: `installer/build.ps1` · manifest: `installer/release-manifest.json`

- Extracts its embedded `payload.zip` (the isolated app) to `%LOCALAPPDATA%\Programs\ExodusTest` (or `/dir=<path>`), without administrator rights.
- Creates `Exodus Test` shortcuts on the Desktop and Start Menu that launch `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"`.
- Creates `%LOCALAPPDATA%\ExodusTest\userData` for simulation data.
- Launches the app unless `/nolaunch` is passed.
- **Does not:** download anything, run shell commands, write the registry, install services, request admin rights, touch `%APPDATA%\exodus` or `%LOCALAPPDATA%\exodus`, or modify an existing Exodus installation.
- The installer contains a patched copy of the official Exodus Desktop 26.12.14 app so you do not need Exodus installed. The original files are proprietary to Exodus Movement / their licensors; this is an unofficial project, not affiliated with or endorsed by Exodus.

## What this project does with your computer

| Area | What happens |
| --- | --- |
| Original Exodus install | **Not touched by the standalone installer.** Only the optional source build reads it (hashes and copies it) via `tools/extract-copy.js`; it never edits or moves the original. |
| Original wallet data (`%APPDATA%\exodus`, `%LOCALAPPDATA%\exodus`) | **Never opened or touched.** The app refuses to start if `--datadir` points there or does not contain `ExodusTest`. |
| Test profile | Stored separately in `%LOCALAPPDATA%\ExodusTest\userData` (simulation data in `exodus-sim\simulation.json`). |
| Real blockchain transactions | **None.** Renderer HTTP/HTTPS/WebSocket requests are cancelled and native Send is simulated in the UI layer. Peer transfers only move fake balances between Exodus Test profiles. |
| Network requests from the simulation layer | Public market-data endpoints: CoinGecko, CoinPaprika and Binance (prices, tickers, klines), plus live fiat exchange rates from `open.er-api.com` (`/v6/latest/USD`, cached in `exodus-sim/fiat-fx.json`). In addition, if GitHub peer sync is enabled, the main process talks to `api.github.com` for the private hashed peer registry (`junoooo1/exodus-test-registry`, override with `EXODUS_TEST_GITHUB_REPO`), and checks GitHub Releases for automatic updates. See the URLs in `sim-source/src/app/main/sim-main.js` and `sim-updater.js`. |
| Peer registry privacy | Only one-way SHA-256 hashes of receive addresses, display names, peer IDs, proof-of-address transfers and a sealed sender-address envelope (AES-256-GCM, key derived from the recipient's raw address plus transfer fields) are published to the local relay folder and private GitHub repo. Raw receive addresses stay in local `exodus-sim/identity.json`; registry, relay and cache files never contain them in plaintext. A GitHub token saved from the in-app token box stays in local `exodus-sim/github-token.txt` and is never logged, displayed or uploaded. v1.3.2 and newer builds also carry a built-in token encrypted at rest (AES-256-GCM with per-build key shares, gitignored and never in the public repo); the main process decrypts it in memory only, and an env/saved token overrides it. The People card no longer displays the tracked-users list, but hashed peer matching and delivery still run. Set `EXODUS_TEST_GITHUB_SYNC=0` to disable GitHub sync. |
| Accounts / telemetry | None. No analytics, no accounts, no remote control, no personal data collection. |

> The isolated copy runs the original Exodus desktop application code (unmodified apart from the
> small patches listed in `tools/patch-copy.js`). The original Exodus app has its own code,
> privacy policy and behavior, which this project does not control. Check `tools/patch-copy.js`
> and the full patched source in `install/resources/app/` to see every change made to the copy.

## About the prebuilt installer

- **Unsigned:** there is no paid code-signing certificate, so `Get-AuthenticodeSignature` reports
  `NotSigned` and Windows SmartScreen may show "Windows protected your PC". Only click
  **More info → Run anyway** if you downloaded it from the official Releases page and the SHA-256
  matches.
- **Verify the hash (v1.3.4 release):**

  ```powershell
  Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256
  # 698ba191342066d854b206a9319a8ba0c77d53b54e55ebf48bc6e70e3e31529f

  (Get-Item .\ExodusTest-Setup.exe).Length
  # 190770688 bytes
  ```

  macOS arm64 zip (`ExodusTest-arm64-mac.zip`): 168,737,522 bytes, SHA-256
  `aa60a1f2181b6b33bd4c4439ee296b51de2356bdf0280a22786e1946f845318d`.

  The current hashes/sizes are also in the release notes and
  `installer/release-manifest.json`. If they differ, **do not run it**.
- **No downloader or updater:** the installer embeds the app as a compressed resource and
  extracts it locally. Its only URL is a clickable link to this GitHub repository.
- **No AV scan is claimed.** The release was checked with hash/source review and a local
  install/launch test; Windows Defender on the build machine was disabled, so no antivirus scan
  was performed. Use VirusTotal or your own scanner if you want one.
- **Prefer not to run prebuilt binaries?** Use the
  [manual install from source](README.md#manual-install-from-source-nodejs-2212-and-npm) with
  Node.js 22.12+ and npm, or rebuild the installer yourself with `npm run installer`.
- **v1.2.0 users:** the updater module never loaded, so v1.2.0 cannot self-update. Install v1.3.4
  (or any v1.3.0+) manually once; your data folder is kept, and after that automatic updates work.
  v1.3.0, v1.3.1, v1.3.2 and v1.3.3 clients auto-update to v1.3.4 on Windows and macOS; v1.3.4 and
  newer check the feed about every minute while running and auto-apply verified updates.

## Audit it yourself

Full checklist with exact commands: [REVIEW.md](REVIEW.md).

1. **Read the added files** — plain, unminified JavaScript/CSS:
   - `sim-source/src/app/main/sim-main.js` — main-process simulation layer: state file, price
     fetching, live fiat exchange rates, network blocking, isolation guard (`assertIsolated`), IPC
     handlers, private hashed peer registry, GitHub token handling and sealed peer transfers.
   - `sim-source/src/app/main/sim-updater.js` — automatic updater for Windows and macOS (checks the release feed about every minute while running, downloads, verifies size + SHA-256 and auto-applies).
   - `sim-source/src/static/sim/sim.js` — renderer UI: Add Transaction dialog, balances editor,
     USD conversion, simulated Buy/Sell fiat bridge, state sync into the native store, native Send
     bridge, native Staking bridge (8 assets, simulated positions/rewards, pending unbonding, native
     History rows), notifications and Exodus Test People card with token controls.
   - `sim-source/src/static/sim/sim.css` — styles for the dialog, peer card and native Send bridge.
2. **Read the installer** — `installer/ExodusTestSetup.cs` and `installer/build.ps1`. No network
   or download calls; extraction + two shortcuts + optional launch.
3. **Read the patcher** — `tools/patch-copy.js` prints every change it makes. The only edits to
   the copied Exodus files are:
   - prepend `require("./sim-main.js");` to `src/app/main/index.js` (and allow `--updated`)
   - expose the webpack require + pre-render hydration hook in the UI bundle
   - relax balance/fee checks in the simulated Send flow
   - add Litecoin to the network-badge list
   - allow deleting non-original portfolios while protecting the original one
   - force simulated fiat Buy/Sell availability and guard fiat store reducers against empty or
     location-blocked responses (removes the fiat location alert)
   - load `sim/sim.css` and `sim/sim.js` in `src/static/exodus-prod.html`
   - rename the product to "Exodus Test" in `package.json`
4. **Verify the shipped app source** — `install/resources/app/` is the complete patched app source
   inside the installer; its patched-file hashes are in `installer/release-manifest.json`. Compare
   it with the canonical files in `sim-source/`. The build-time embedded token files
   (`sim-embedded-token.dat` and `sim-embedded-key.js`) are gitignored/generated and absent from a
   fresh clone; they exist only in build copies and release payloads, and can be checked with
   `node tools/check-embedded-token.js <dat> <key.js>` (never prints the token).
5. **Search for network calls** in the simulation layer:
   ```powershell
   Select-String -Path sim-source\src\app\main\sim-main.js,sim-source\src\static\sim\sim.js,installer\ExodusTestSetup.cs -Pattern 'https?://'
   ```
   The only endpoints are `api.coingecko.com`, `api.coinpaprika.com`, `api.binance.com`,
   `open.er-api.com` (fiat exchange rates), `api.github.com` (private hashed peer registry when
   sync is enabled), `github.com` (automatic updates), the installer's GitHub link, and an SVG XML
   namespace.
6. **Or build from source** — after `npm run extract`, compare `install/resources/app` with your
   official Exodus `app.asar` (SHA-256 printed by the extract script; base hash
   `99118da7169a345f79cbff8c909181a1ab15b5e3af127daff754e47bed41d9df`).
   For v1.3.4 the embedded payload hash (`312cb3bf4483073069ba973ce16acc9c5dbe18480c1ca4aa0a9f54f7945a2948`,
   190,391,432 bytes) and sizes also match `release-manifest.json`. The payload contains 803 public
   app source files plus the two gitignored encrypted token files, checked by
   `tools/check-embedded-token.js` without printing the token value.

## If something looks wrong

- Delete any copy not downloaded from the official
  [Releases page](https://github.com/junoooo1/exodus-test/releases/latest), or any build whose
  SHA-256 does not match.
- Never disable antivirus or add exclusions to run a "tool", "cheat", "crack" or "RAT" someone
  sent you. Those are a common way to get your accounts and wallet stolen.
- Never enter a real seed phrase, recovery words or real password into Exodus Test.
- If you find a real issue in this code, open a GitHub issue with details (never include real
  seeds/keys): <https://github.com/junoooo1/exodus-test/issues>.

## Stop buying or installing RATs

A **RAT** (Remote Access Trojan) is malware, not a toy. Buying, installing or spreading one is
illegal and dangerous — it can take over your PC and steal saved browser passwords, session
cookies, Discord/Steam accounts, crypto wallets and personal files. People who sell "RATs",
"cheats" or prebuilt "tools" often bundle exactly the malware they claim to sell — or simply steal
from you.

- **Don't buy RATs. Don't install RATs. Don't run prebuilt binaries from strangers.**
- **Only download this project from the official Releases page** and verify the SHA-256. If
  someone sends you a "modified" or "cracked" Exodus Test, it is not from this project — don't run
  it.
- If you don't trust any prebuilt executable, read the source in this repo and use the manual
  source install (`npm run extract && npm run patch && npm run launch`), or build your own
  installer.
- **Don't disable your antivirus** or add exclusions for a random "tool".
- If you already installed something sketchy: disconnect from the network, run a full scan with
  Microsoft Defender (or another trusted antivirus), change important passwords from a clean
  device, and move real crypto funds to a fresh wallet created on a clean device.
