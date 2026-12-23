# Exodus Test

A separate, sandboxed copy of the Exodus desktop wallet UI where everything is fake: balances, transactions and fiat values are simulated, while prices come from public market data. I use it for screenshots and UI testing. Maybe you'll find a use for it too.

**Simulation only.** No real wallet, no real funds, no real transactions. Not affiliated with Exodus.

**Menu key: press `Insert`** to open the panel (Add Transaction, Balances, Simulated Transactions). Press `Esc` to close it.

**Fresh profiles always start at $0.00** with no holdings and no simulated transactions.

[Download `ExodusTest-Setup.exe`](https://github.com/junoooo1/exodus-test/releases/latest) ? [Screenshots](#screenshots) ? [What's new](#whats-new) ? [Is this a RAT?](#is-this-a-rat) ? [Review guide](REVIEW.md) ? [Security notes](SECURITY.md) ? [Changelog](CHANGELOG.md)

---

## What's new (unreleased, after v1.1.0)

- **Send fake crypto to other Exodus Test users:** paste another profile's receive address into the native Send address field and confirm. Send stays the original address-only Exodus flow (no extra hint, label or peer screen): the sender sees the native `Sending <amount> <TICKER> to <address>` screen for about 2 seconds, then the original `Sent!` dialog. The recipient gets the fake coins about 2 seconds after the sender's transaction is sent, with the native `Receiving...` toast and the standard 60-second pending flow. Your own address shows the native-style own-address warning. See [Sending to another Exodus Test user](#sending-to-another-exodus-test-user).
- **Private hashed peer registry:** each profile extracts its supported receive addresses on launch and publishes only one-way SHA-256 hashes to the shared local relay and (when enabled) the private GitHub registry `junoooo1/exodus-test-registry`. Raw receive addresses stay local, and registry/cache files never contain them.
- **Incoming peer transfers show the sender's real address:** notifications, history and transaction details show the sender's actual raw address (e.g. `Received from <address>`), never their display name; personal notes stay plain.
- **Live network fees normalized:** inflated bundled fee baselines (Ethereum, BNB Smart Chain, Bitcoin family, Tron energy, Arbitrum One, Rootstock) are scaled down and combined multi-network assets resolve to their real underlying fee, so native Send fees stay live and unit-correct at realistic values.
- **More reliable receive-address extraction:** extraction retries while native providers warm up, works when the wallet account loads late, and records only bounded diagnostics without addresses.
- **Display names and peer card:** the Insert panel's new **Exodus Test People** card lets you edit your display name, copy your own receive address, see tracked users and refresh the registry manually.

The download below is still v1.1.0; these changes are in the repository source for the next release. See [CHANGELOG.md](CHANGELOG.md) for details.

## Read this first

- **I built this with AI help.** I tested the app and the installer on my own PC, but I'm one person and AI-assisted code can have bugs, edge cases or things I simply didn't think of. It's provided as-is, without warranty. Use it at your own risk.
- **It's a simulation.** Use it for demos, screenshots, UI testing, learning or having fun. Don't use it to impersonate Exodus, scam someone, fake a payment proof, or make anyone believe you own real crypto.
- **Never enter a real seed phrase, recovery words or real password.** Keep real funds in the real Exodus app.
- **Not affiliated with Exodus.** "Exodus" is the trademark of its owner. This is an unofficial hobby/educational project and isn't connected to or endorsed by Exodus Movement.

### What "isolated" means here

- **Separate app:** Exodus Test lives in its own folder and never opens or modifies an existing Exodus installation.
- **Separate data:** it uses `%LOCALAPPDATA%\ExodusTest\userData` and refuses to start if `--datadir` points at your real Exodus data folder or doesn't contain `ExodusTest`.
- **Separate network:** every `http://`, `https://`, `ws://` and `wss://` request from the app windows is cancelled. The simulation main process only fetches public price data (CoinGecko, CoinPaprika, Binance) and, when GitHub peer sync is enabled, uses the GitHub API (`api.github.com`) for the private hashed peer registry. Renderer windows never make network requests.
- **No real transactions:** sending is simulated in the UI layer. Nothing is signed or broadcast to a blockchain. Peer transfers only move fake balances between Exodus Test profiles.

---

## Screenshots

Real screenshots from the app. For the first four I loaded a pretend portfolio into a test profile so there's something to look at. **A new profile starts empty**, as the last two show.

**Home / dashboard with the example portfolio**

![Exodus Test home dashboard showing an example fake portfolio: $35,301.65 across 7 assets](docs/screenshots/dashboard.png)

**Wallet view**

![Exodus Test wallet view showing example holdings: 0.42 BTC, 3.25 ETH, 70 SOL, 30 LTC and others](docs/screenshots/wallet.png)

**The panel (press `Insert`)**

![The Add Transaction — Exodus panel with the New Transaction form and editable Balances](docs/screenshots/add-transaction-panel.png)

**Simulated transactions (scroll down in the panel)**

![Simulated Transactions list with example Received and Sent entries, USD values, Edit and Delete buttons](docs/screenshots/simulated-transactions.png)

**What a fresh profile actually looks like**

| Fresh profile: balances | Fresh profile: transactions |
| --- | --- |
| ![Fresh profile with every balance at 0](docs/screenshots/fresh-zero-balances.png) | ![Fresh profile with 0 simulated transactions](docs/screenshots/fresh-zero-transactions.png) |
| Every balance starts at `0` | `0 transactions`, nothing pre-filled |

---

## Download and install (standalone installer)

You don't need Node.js, Git, build tools or an existing Exodus install for this route.

1. Download **`ExodusTest-Setup.exe`** from the [Releases page](https://github.com/junoooo1/exodus-test/releases/latest).
2. *(Recommended)* Check the size and SHA-256 in PowerShell:

   ```powershell
   Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256
   (Get-Item .\ExodusTest-Setup.exe).Length
   ```

   Latest release (`v1.1.0`):

   | | |
   | --- | --- |
   | File | `ExodusTest-Setup.exe` |
   | Size | `190,697,472` bytes (~181.9 MB) |
   | SHA-256 | `34f200e7023c6fe46d05334fcc9a75205bd08e195361156b483b08a3579fd95d` |

   The same values are in the release notes and `installer/release-manifest.json`. If they don't match, don't run the file.
3. Run it and click **Install & Launch**. You need about 450 MB of free disk space and no admin rights. The app installs to `%LOCALAPPDATA%\Programs\ExodusTest`, with **Exodus Test** shortcuts on your Desktop and Start Menu.
4. On first launch you may see the original Exodus "Funds at Risk / Back up your wallet" screen. Click **Continue without a backup** (and never enter a real seed phrase).
5. Press **`Insert`** in the app to open the panel. A fresh profile starts at `$0.00` with `0` transactions.

**About the SmartScreen warning:** the installer isn't code-signed (I don't have a paid certificate), so Windows may show "Windows protected your PC". Only click **More info → Run anyway** if you downloaded it from the official Releases page and the SHA-256 matches. If you'd rather not run an unsigned executable at all, [build it from source](#manual-install-from-source-nodejs-2212-and-npm) instead.

**What the installer does:** unpacks the embedded `payload.zip` to `%LOCALAPPDATA%\Programs\ExodusTest` (or `/dir=<path>`), creates the two shortcuts and the `%LOCALAPPDATA%\ExodusTest\userData` folder, and launches `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"`. Nothing else.

**What it doesn't do:** download anything, run an updater, run shell commands, write to the registry, install services or scheduled tasks, ask for admin rights, or touch `%APPDATA%\exodus`, `%LOCALAPPDATA%\exodus` or your existing Exodus install.

Optional flags for testers: `/silent /nolaunch /dir=<path>`. Installer source: [`installer/ExodusTestSetup.cs`](installer/ExodusTestSetup.cs), build script: [`installer/build.ps1`](installer/build.ps1).

---

## Manual install from source (Node.js 22.12+ and npm)

If you don't trust a prebuilt executable, this builds the same isolated app yourself from the public source.

**Requirements:**

- Windows 10 / 11 (64-bit)
- **Node.js 22.12 or newer** (tested with Node 26.x) and npm
- **Official Exodus Desktop 26.12.14**, installed from <https://www.exodus.com>. The extractor looks for `%LOCALAPPDATA%\exodus\app-26.12.14\resources\app.asar`.
- Git (or download the ZIP from GitHub)
- .NET Framework 4.x (already included in Windows 10/11) only if you also want to build the installer with `csc.exe`

```powershell
git clone https://github.com/junoooo1/exodus-test.git
cd exodus-test
npm install
npm run extract
npm run patch
npm run launch
```

What each step does:

- `npm install` installs only `@electron/asar`, used to unpack the official Exodus archive.
- `npm run extract` hashes your installed Exodus, copies its runtime into `install\`, renames `Exodus.exe` to `ExodusTest.exe` and unpacks `app.asar`. Your original installation is only read, never modified.
- `npm run patch` copies `sim-source\` into the isolated copy and applies the small patches in `tools/patch-copy.js`.
- `npm run launch` starts Exodus Test with its own `--datadir="%LOCALAPPDATA%\ExodusTest\userData"`.

To build your own single-file installer instead of launching directly:

```powershell
npm run installer
```

That runs `installer\build.ps1`, compresses `install\` into `installer\.build\payload.zip`, compiles `installer\ExodusTestSetup.cs` with Windows' built-in `csc.exe` and writes `dist\ExodusTest-Setup.exe` while printing its size and SHA-256. Your rebuild will probably have a different SHA-256 than the release (zip timestamps and compiler metadata differ), which is normal.

If Exodus is installed somewhere else, point the extractor at its `app-26.12.14` folder:

```powershell
$env:EXODUS_VERSION_DIR = 'D:\Apps\exodus\app-26.12.14'
npm run extract
```

The patches are written for Exodus Desktop 26.12.14. Other Exodus versions probably won't work without updating the hooks in `tools/patch-copy.js`. The `--datadir` argument is required when launching `ExodusTest.exe` directly; the installer and `npm run launch` pass it for you.

---

## How to use it

**Press `Insert` to open the panel.** It won't trigger while you're typing in a text field. Press `Esc`, `×`, `Cancel`, or click the dark backdrop to close it.

- **Add a transaction:** pick the asset and type (Incoming or Outgoing), enter an amount in crypto or type dollars in **USD Value** (the crypto amount fills in from the live price), adjust the date, TX ID, from/to if you want, then click **Save Transaction**.
- **Edit balances:** change any value in the **Balances** panel and click **Apply Balances**. Totals, fiat values, tabs and charts update immediately.
- **Simulated transactions:** each row shows the asset, direction, amount, USD value, date and a shortened TX ID. Use **Edit** or **Delete** on any row. Incoming transactions show as pending for about 60 seconds before confirming, while balances are credited right away. Outgoing transactions won't push a balance below zero.
- **Start over:** **Reset Demo** wipes all simulated balances and transactions back to zero.
- **Send:** the wallet's native Send flow works visually and is recorded as a simulated outgoing transaction. Nothing is sent to any blockchain. Pasting another Exodus Test profile's receive address sends fake coins to that profile through the same native Send flow (no extra peer screen or hint): the sender sees the native `Sending <amount> <TICKER> to <address>` screen for about 2 seconds before `Sent!`, and the recipient gets them about 2 seconds later with the native `Receiving...` toast and the standard 60-second pending flow. Pasting your own address shows the own-address warning. See [Sending to another Exodus Test user](#sending-to-another-exodus-test-user).
- **Charts:** live prices and candles feed the native price chart.

---

## Sending to another Exodus Test user

Each profile gets a private identity in `exodus-sim\identity.json` (display name, peer ID and its own raw receive addresses). On launch it asks the native wallet for every supported receive address it can extract (165 assets in this build) and publishes a peer record containing only plain **one-way SHA-256 hashes** of those addresses. The record goes to the shared local relay folder and, when GitHub sync is enabled, to the private registry repository `junoooo1/exodus-test-registry` under `registry/peers/<peerId>.json`.

**To send fake crypto to another person's Exodus Test profile:**

1. They open their profile and copy their receive address for the asset (from the **Exodus Test People** card after pressing `Insert`, or from their native Receive screen). A display name is optional and only appears in the People card/registry.
2. You open your profile, select the same asset, open the native **Send** flow and paste their exact receive address.
3. Enter an amount (and optional note) and confirm. Send behaves like the original address-only Exodus flow — no peer hint or display-name label. You see the native `Sending <amount> <TICKER> to <address>` screen for about 2 seconds, then the original `Sent!` dialog.
4. Recipient delivery starts about 2 seconds after your transaction is sent: through the shared local relay if you are on the same PC and share a relay folder, otherwise through the private GitHub registry. The transfer waits in the inbox until the 2-second delay has passed, then their profile credits the amount, shows the native `Receiving...` toast, stays pending for the standard 60 seconds, and confirms with `Received from <your raw address>`. Their history and details show your raw sender address, never your display name. Your outgoing transaction records the delivery channel (`relay` or `github`).

**Privacy model:**

- Raw receive addresses are kept local only. Registry, relay and `network-cache.json` files contain hashes (`sha256('exodus-test:address:v1:' + normalizedAddress)`), peer IDs, display names and processed transfer IDs; transfer files add a recipient proof and a sealed sender-address envelope — never raw addresses in plaintext.
- The sender's own address (needed so the recipient's history can show a real `From` address) is sealed with AES-256-GCM in `fromAddressSealed`: the key is derived from the recipient's raw address plus the transfer fields, and the authenticated data binds the transfer ID, peer IDs, asset, amount and delivery time. Only the intended recipient — who already knows their own raw address — can open it.
- People who do not already have the exact address cannot look it up or recover it from the hashes. Each transfer carries a proof derived from the recipient's raw address and transfer fields, and `deliverAfter` is clamped between the send time and 10 minutes later. Tampering with the recipient proof, amount, sealed sender address or delivery time makes the transfer invalid, so it is rejected without crediting the recipient.
- Display names are editable per profile and update the hashed record on the next sync, but they are never used in Send hints, incoming notifications, history or transaction details.

**Sync and relay settings (environment variables):**

| Variable | Default | Purpose |
| --- | --- | --- |
| `EXODUS_TEST_RELAY_DIR` | `%APPDATA%\ExodusTest\relay` | Shared folder used for same-PC delivery between profiles. |
| `EXODUS_TEST_GITHUB_SYNC` | enabled (`1`) | Set to `0` to disable GitHub sync; local relay still works. |
| `EXODUS_TEST_GITHUB_REPO` | `junoooo1/exodus-test-registry` | Private registry repository (`owner/name`). Must stay private. |
| `EXODUS_TEST_GITHUB_BRANCH` | `main` | Branch used for registry writes. |
| `EXODUS_TEST_GITHUB_TOKEN` | none | Optional GitHub token. If unset, the app checks `GITHUB_TOKEN` / `GH_TOKEN`, then a one-line `exodus-sim\github-token.txt`, then Git Credential Manager (`git credential fill`). Tokens are never logged, displayed or written to the registry. |

The app refreshes the registry every 15 seconds when authenticated (5 minutes without a token), removes its processed incoming transfer files after delivery, and keeps a local cache of hashed peer records in `exodus-sim\network-cache.json`. The **Exodus Test People** card in the `Insert` panel also has a **Refresh Now** button and shows sync status.

---

## Where your data lives

```text
%LOCALAPPDATA%\Programs\ExodusTest\        the app files (installed by ExodusTest-Setup.exe)
%LOCALAPPDATA%\ExodusTest\userData\        the separate test profile
  exodus-sim\simulation.json               your simulated balances and transactions
  exodus-sim\identity.json                 your local peer identity + raw receive addresses (never uploaded)
  exodus-sim\network-cache.json            cached hashed peer records and processed transfer IDs
  exodus-sim\market-cache.json             cached prices
  exodus-sim\history-cache.json            cached/synthetic chart history
  exodus.wallet\                           the test copy's own dummy profile
%APPDATA%\ExodusTest\relay\                shared same-PC relay (hashed peer records + hashed/sealed transfer inboxes)
```

- A fresh `simulation.json` has `"holdings": {}` and `"transactions": []`. That's the zero start.
- To reset, press **Reset Demo** in the panel, or close the app and delete `exodus-sim\simulation.json` (or the whole `%LOCALAPPDATA%\ExodusTest` folder).
- Your real Exodus wallet data in `%APPDATA%\exodus` and `%LOCALAPPDATA%\exodus` is never opened or modified by Exodus Test.
- Peer identities are per profile. Deleting `identity.json` creates a new peer ID on the next launch; old peer records no longer match the profile, so share your receive address again so peers pick up the new hashed record.

---

## Is this a RAT?

No. But I get why you'd ask. Running a random `.exe` from GitHub is exactly how people get infected, so don't take my word for it. Here's what the project actually does and how you can check it yourself.

**The installer (`installer/ExodusTestSetup.cs`, compiled into `ExodusTest-Setup.exe`):**

- unpacks its embedded `payload.zip` into `%LOCALAPPDATA%\Programs\ExodusTest` (or `/dir=<path>`), no admin rights needed
- creates the **Exodus Test** Desktop and Start Menu shortcuts and the folder `%LOCALAPPDATA%\ExodusTest\userData`
- launches `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"` unless `/nolaunch` is passed
- has no network code, no downloader, no updater, no shell commands, no registry writes, no services, no scheduled tasks
- contains one URL, a clickable "Source code, checksums & safety review" link that opens this GitHub repo in your browser

**The app:**

- cancels every `http://`, `https://`, `ws://` and `wss://` request coming from its windows (Electron `webRequest.onBeforeRequest`)
- only fetches public market data from `api.coingecko.com`, `api.coinpaprika.com` and `api.binance.com`
- if peer sync is enabled, talks to `api.github.com` only to read/write the private hashed peer registry (and local relay folder on the same PC); raw receive addresses are never uploaded
- refuses to start if `--datadir` doesn't contain `ExodusTest` or points at the real Exodus data folder
- has no accounts, analytics, telemetry, ads or remote control, and writes only inside its own data folder, the local relay folder and (when enabled) the configured private registry repo

**What's not in my code:** no keyboard hooks (`GetAsyncKeyState`, `SetWindowsHookEx`, etc.), no clipboard reading, no browser cookie/password files ("Login Data", "Local State", "Cookies"), no webcam or screen-capture code, no registry run keys, services or scheduled tasks. A static scan isn't mathematical proof of anything, but the project code is small and readable.

**How to check it yourself (about a minute):**

1. **Run the verification script.** It reads `ExodusTest-Setup.exe` as data (it never runs it) and checks it against the public source in this repo:

   ```powershell
   git clone https://github.com/junoooo1/exodus-test.git
   cd exodus-test
   powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -Setup "$env:USERPROFILE\Downloads\ExodusTest-Setup.exe"
   ```

   It checks the exe's size and SHA-256, reads the embedded `payload.zip` through .NET reflection, compares all 801 files under `resources\app` byte-for-byte with `install\resources\app` in the repo, scans my source files for RAT-style APIs and lists the network hosts that appear in the code. With the current release it prints 14 `[PASS]` lines and exits with code 0. The script itself is about 260 lines of plain PowerShell, so read it first if you like. It needs the cloned repo, because that's what it compares against.

2. **Read the installer source.** `installer/ExodusTestSetup.cs` is a single ~345-line C# WinForms file. You can search it yourself:

   ```powershell
   Select-String -Path installer\ExodusTestSetup.cs -Pattern 'HttpClient|WebClient|WebRequest|Download|Registry|Process\.Start|https?://'
   ```

   You'll only find `Process.Start` for launching the app, `Process.Start` for opening the repo link when clicked, and the repo URL itself.

3. **Read my code.** `sim-source/src/app/main/sim-main.js` and `sim-source/src/static/sim/sim.js` are plain, unminified JavaScript. `tools/patch-copy.js` lists every edit made to the copied Exodus files. [REVIEW.md](REVIEW.md) walks through all of it with commands.

4. **Build it yourself.** If you don't trust my exe at all, use the [source install](#manual-install-from-source-nodejs-2212-and-npm). Nothing is hidden.

**Honest caveats:**

- Most of the files under `install/resources/app/` are Exodus' own app files from version 26.12.14, not mine. I only changed a handful of them (`tools/patch-copy.js`) and added the simulation layer. I can't personally vouch for Exodus' own code line-by-line, same as with the official app.
- The release executable is **unsigned** (`NotSigned`), so Windows SmartScreen may warn.
- I didn't run an antivirus scan. Windows Defender was disabled on the machine I built this on, so I'm **not** claiming "0 detections". If you want an AV opinion, upload the exe to VirusTotal yourself. Unsigned, niche Electron apps often get heuristic flags, so a couple of warnings wouldn't shock me. That's why the source and the verification script are here.
- AI assisted with the code. I reviewed and tested it, but there can still be bugs I don't know about.

---

## Please don't buy or install RATs

This isn't really about the project, but it needs saying. A RAT (Remote Access Trojan) is malware, not a toy or a flex. If someone sells you a "RAT", "stealer", "cheat" or some prebuilt "tool", there's a solid chance it's going to steal from you too: saved browser passwords, session cookies, Discord and Steam accounts, wallet files, crypto, personal files. Using one on someone else is illegal and can ruin your life as fast as theirs. Don't buy them, don't install them, don't disable your antivirus for random executables from strangers.

- Only download Exodus Test from the [official Releases page](https://github.com/junoooo1/exodus-test/releases/latest), and check the SHA-256. If someone sends you a "modified", "cracked" or "premium" copy, it's not from me. Delete it and scan your PC.
- If you don't trust executables at all, run the verification script, read the source, or build it yourself.
- If you already installed something sketchy: disconnect from the internet, run a full scan with Microsoft Defender (or another real antivirus), change important passwords from a clean device, and move real crypto to a fresh wallet created on a clean device.

---

## What's in the repo

```text
exodus-test/
├─ installer/
│  ├─ ExodusTestSetup.cs       standalone installer source (C# WinForms)
│  ├─ build.ps1                builds dist\ExodusTest-Setup.exe
│  └─ release-manifest.json    sizes, hashes, base app hash, behavior
├─ sim-source/                 my simulation layer (canonical copy)
│  └─ src/
│     ├─ app/main/sim-main.js  state file, isolation guard, prices, network blocking, IPC, private hashed peer registry, sealed peer transfers
│     └─ static/sim/sim.js     panel, USD conversion, balances, transactions, store sync, native Send bridge/fee bridge, peer card
│        + sim.css             styles for the panel, peer card and native Send bridge
├─ install/resources/app/      full patched app source that ships in the installer (801 files)
├─ tools/
│  ├─ verify-release.ps1       one-command check of the release exe against this repo
│  ├─ extract-copy.js          read-only copy of your installed Exodus
│  ├─ patch-copy.js            every change made to the copied Exodus files
│  └─ ...                      shortcut, launch and screenshot helpers
├─ docs/screenshots/           the images used in this README
├─ REVIEW.md                   step-by-step review and verification guide
├─ SECURITY.md                 security notes
└─ package.json
```

The large Electron runtime binaries (`ExodusTest.exe`, DLLs, `.pak` files) aren't in git; they come from the official Exodus install and are only packed into the release installer. The full app source (`install/resources/app`, 801 files) is committed so you can compare it with the release. `node_modules/`, `dist/` and `installer/.build/` are ignored.

---

## Uninstall

1. Close Exodus Test.
2. Delete the shortcuts (standalone installer):
   - `%USERPROFILE%\Desktop\Exodus Test.lnk`
   - `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Exodus Test.lnk`
3. Delete the folders:

   ```powershell
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Programs\ExodusTest"
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\ExodusTest"
   ```

   If you built from source, also delete `install` and `dist` inside the repo folder.

Your real Exodus installation and wallet aren't affected by any of this.

---

## If something goes wrong

- **SmartScreen says "Windows protected your PC":** expected for an unsigned exe. Click *More info → Run anyway* only if you downloaded it from the Releases page and the SHA-256 matches. Otherwise build from source.
- **"Exodus Test is currently running":** close it first (check Task Manager for `ExodusTest.exe`) and run setup again.
- **First screen says "Funds at Risk / Back up your wallet":** that's the original Exodus welcome screen. Click *Continue without a backup*. Never enter a real seed phrase.
- **Refusing to start / datadir error:** launch through the shortcut or pass `--datadir="%LOCALAPPDATA%\ExodusTest\userData"`. It refuses to use the real Exodus folder on purpose.
- **Source build: `Original Exodus app.asar not found`:** you need official Exodus Desktop 26.12.14, or set `EXODUS_VERSION_DIR` to its `app-26.12.14` folder.
- **Source build: `UI bundle webpack bootstrap hook not found` or `renderApp hook not found`:** you're using an Exodus version other than 26.12.14. The patches are written for 26.12.14.
- **PowerShell says scripts are disabled:** use the npm scripts (they pass `-ExecutionPolicy Bypass`), or run `powershell -NoProfile -ExecutionPolicy Bypass -File ...`.
- **Prices are stale or offline:** CoinGecko, CoinPaprika or Binance may be rate-limiting or blocked on your network. Cached and fallback data is used; try again later.
- **`npm install` fails on an old Node.js:** update to Node.js 22.12+ (tested with Node 26.x); `@electron/asar` requires it.
- **`csc.exe` not found:** building the installer needs the .NET Framework 4.x that ships with Windows 10/11.
- **Window minimized or an "Enter Password" ghost window is focused:** click the Exodus Test taskbar button or run the shortcut again. The main window is titled `EXODUS 26.12.14`.
- **Port 9333 / DevTools:** remote debugging is opt-in through the `EXODUS_TEST_DEBUG_PORT` environment variable. Leave it unset for normal use.

---

## A few notes from me

Hi, I'm junoooo. I made Exodus Test because I wanted a clean, separate sandbox where I could mess around with an Exodus-style wallet, put together a pretend portfolio, add fake transactions and take screenshots without going anywhere near my real wallet or funds. It started as a personal project, I built it with a lot of help from AI, tested it on my own PC, and decided to share it in case someone else finds it useful.

A few things I'd ask:

- Have fun with it, but keep it honest. It's a simulation for demos, screenshots and learning. Don't use it to trick anyone or pretend it's a real wallet.
- Keep your real seed phrase, recovery words and passwords far away from it (and from any test copy of any wallet, honestly).
- If something's broken or looks off, open an issue and tell me. I'm not a professional developer, AI can miss things, and so can I. Feedback genuinely helps.
- Please don't buy or install RATs or random prebuilt executables from strangers. It's not worth what it can cost you.
- Be kind. This is a free, unofficial hobby project. If it made you smile, taught you something, or helped you check the code yourself, that's already enough. A star is nice too.

Thanks for taking a look, and keep your real keys safe.

---

## Credits and disclaimer

- Built with **AI assistance**, reviewed and tested by me. Expect rough edges and unknown bugs. Test before relying on it for anything.
- **Not affiliated with Exodus Movement, Inc.** "Exodus" is used only to describe the wallet UI this simulation runs inside. This is an unofficial community/educational project and is not connected to or endorsed by Exodus.
- **Third-party files:** the installer on the Releases page includes a patched, isolated copy of the official Exodus Desktop 26.12.14 app (including its original proprietary files) so users don't have to install Exodus first. Those original files remain the property of Exodus Movement and their licensors. This repository only distributes my own source changes and the full patched app source for transparency. If Exodus or a rights holder asks for removal of the bundled files, I'll comply.
- Market data belongs to **CoinGecko**, **CoinPaprika** and **Binance** and is subject to their terms and rate limits.
- **No warranty.** Provided "as is", without warranty of any kind. Use for simulation, testing and education only, not for fraud, scams or misleading anyone.
- **No RATs, no malware.** Don't buy or install RATs. Read [SECURITY.md](SECURITY.md) and [REVIEW.md](REVIEW.md).

---

**Download:** [Releases page](https://github.com/junoooo1/exodus-test/releases/latest) · **Review:** [REVIEW.md](REVIEW.md) · **Security:** [SECURITY.md](SECURITY.md)

*Simulation only. Never enter real seed phrases or keys.*
