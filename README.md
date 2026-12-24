# Exodus Test

A separate, sandboxed copy of the Exodus desktop wallet UI where everything is fake: balances, transactions and fiat values are simulated, while prices come from public market data. I use it for screenshots and UI testing. Maybe you'll find a use for it too.

**Simulation only.** No real wallet, no real funds, no real transactions. Not affiliated with Exodus.

**Menu key: press `Insert` on Windows, or `Cmd+K` on macOS** (MacBook keyboards have no Insert key), to open the panel (Add Transaction, Balances, Simulated Transactions). Press `Esc` to close it.

**Fresh profiles always start at $0.00** with no holdings and no simulated transactions.

[Windows download](https://github.com/junoooo1/exodus-test/releases/latest) · [macOS download](https://github.com/junoooo1/exodus-test/releases/latest) · [Screenshots](#screenshots) · [What's new](#whats-new) · [Is this a RAT?](#is-this-a-rat) · [Review guide](REVIEW.md) · [Security notes](SECURITY.md) · [Changelog](CHANGELOG.md)

---

## What's new (v1.3.4)

- **Checks for updates every minute and applies them automatically:** the app now checks the GitHub Releases feed about 5 seconds after startup, every minute while running, and on window focus (at most once a minute) instead of every 4 hours. When a newer version is published, it downloads that platform's asset, verifies its size and SHA-256, and applies it automatically — quitting, swapping in the update (with backup/rollback on macOS) and relaunching with your portfolios, settings and `--datadir` preserved — so new releases land within about a minute without a manual check or restart.
- **Updater/feed compatibility kept:** v1.3.0, v1.3.1, v1.3.2 and v1.3.3 clients on Windows and macOS auto-update to v1.3.4 with portfolios, settings and `--datadir` preserved. Everything from v1.3.3 (native simulated Staking for all 8 assets, pending unbonding, Confirmed toast) is unchanged.

## What's new (v1.3.3)

- **Native Staking now works with simulated balances:** the stock Exodus Staking UI (`/earnRewards` dashboard and asset pages) is used as-is — no overlay or custom staking pane. All eight staking cards are enabled — Aptos (APT) 6.80%, Cardano (ADA) 2.80%, Cosmos (ATOM) 15.58%, Injective (INJ) 11.84%, Kava (KAVA) 13.41%, Polygon (MATIC) 4.20%, Solana (SOL) 7.40% and Tezos (XTZ) 5.20% — and simulated rewards accrue continuously at the shown APY.
- **Stake, claim, auto-restake, unstake and withdraw in the native UI:** every asset page shows simulated balances, staking state, rewards and all-time earnings, and runs the native Stake / Unstake / Claim Reward / Withdraw forms, validation messages, confirm dialogs and success dialogs. Solana and Aptos auto-compound (rewards fold into the position and into a full unstake); Cosmos, Injective and Kava expose the native `Automatically restake ... rewards` toggle; Cosmos, Injective, Kava and Polygon keep rewards claimable on the Claim Reward page. Nothing is signed or broadcast.
- **Per-chain pending unbonding:** unbonding assets move unstaked amounts into native pending positions for their chain's period — Solana ~2 days, Polygon ~4 days, Aptos ~14 days, Cosmos/Injective/Kava ~21 days. Solana, Polygon and Aptos show the amount deactivating, then `READY TO CLAIM` in the native Withdraw tab once matured, and credit the spendable balance after the native Withdraw confirmation; Cosmos, Injective and Kava credit the spendable balance automatically when the unbonding period ends. Cardano and Tezos (no unbonding period) credit immediately.
- **Native History staking rows:** History lists Staked, Unstaked, Unstaking Complete and Received Rewards entries for the simulated staking transactions, including small Polygon MATIC reward claims that the native History dust filter previously hid.
- **Pending unstakes in backups and reloads:** Export Backup / Import Backup now include staking positions, pending unstaking entries and staking events (older v1.3.2-and-earlier backups without those fields still import cleanly), auto-restake toggles persist in the profile, and pending unstakes, staking positions and History survive a renderer reload.
- **Incoming transfer toast says `Confirmed`:** incoming peer and own-address transfers still show the native `Receiving...` toast while pending, then confirm with a `Confirmed` toast instead of `Received from <address>`. The raw sender address stays in History and transaction details.
- **Validation handled natively:** below-minimum, over-balance and nothing-to-claim/unstake states show the stock validation messages and dialogs without crashing.
- **Updater/feed compatibility kept:** v1.3.0, v1.3.1 and v1.3.2 clients on Windows and macOS auto-update to v1.3.3 with portfolios, settings and `--datadir` preserved.

## What's new (v1.3.2)

- **Built-in registry access in every distributed build (encrypted at rest):** each v1.3.2 Windows and macOS build carries the fine-grained GitHub token for `junoooo1/exodus-test-registry`, encrypted with AES-256-GCM under a per-build random key split into shares. Both generated files are gitignored and never committed to this public repo; the app decrypts the token only in memory in the main process, so publishing and Windows ↔ Mac peer sending work without pasting a token on each machine. A saved in-app token or `EXODUS_TEST_GITHUB_TOKEN` still takes precedence. See [Sending to another Exodus Test user](#sending-to-another-exodus-test-user).
- **Tracked Exodus Test users list hidden:** the **Exodus Test People** card in the `Insert` panel no longer shows the "Tracked Exodus Test users" count or peer list. Your own display name, peer ID, receive-address picker, token controls, sync status, **Refresh Now** and **Publish Now** remain, and peer publishing, matching and delivery still work as before.
- **Token diagnostics updated:** the People card names the built-in app token as an auth source and diagnostics line, next to the existing status pills (`GitHub connected`, `GitHub token rejected`, etc.).
- **Display currency now converts everything:** selecting any of the 42 fiat display currencies converts simulated balances, prices, charts, history, Buy/Sell values, limits and the Portfolio allocation donut instead of showing USD values or blank totals.
- **Colored Portfolio allocation donut:** real portfolios, including single-asset and small-value ones, render the colored allocation circle instead of an empty white ring; price, FX and portfolio changes refresh it even when the fiat total is unchanged.
- **Buy minimum $30 / maximum $29,850, converted per local currency:** the simulator publishes 30 USD and 29,850 USD limits converted with live FX (EUR 28.09, SEK 315.40, JPY 4,854.45, ...). The native Buy presets keep the `$100 | $500 | MAX` layout (`$100`/`$500` in local units, `MAX` = converted 29,850), typing the converted minimum (e.g. `30` in USD) is accepted, and below-min/above-max amounts show the native validation errors. When the converted minimum exceeds 100 local units, the first preset shows `MIN` with the converted amount because 100 would be below the minimum.
- **Buy page loads instantly and validates reliably:** simulated fiat assets, provider limits and quotes are published before the page opens, so it no longer sits on fallback values or appears seconds later; crypto-side quote limits are fee-adjusted to match the fiat limits so the exact minimum/maximum do not fail by one satoshi. Market-history currency stubs are no longer pushed over the simulation's converted history.
- **Updater/feed compatibility kept:** v1.3.0 and v1.3.1 clients on Windows and macOS auto-update to v1.3.2 with portfolios, settings and `--datadir` preserved.
- **Confirmed working on a real Mac:** the macOS arm64 build published its peer record to the registry and delivered live transfers to Windows (in addition to the static bundle checks). It remains ad-hoc signed and not notarized.
- **Still pending:** staking is not fixed in this release. Full history is in [CHANGELOG.md](CHANGELOG.md).

## What's new (v1.3.1)

- **Buy max is 29,850.00 USD, converted into every local currency:** every Buy/Sell fiat currency (42 codes such as EUR, GBP, SEK, JPY, INR, VND and NGN) gets the converted limit from live exchange rates fetched from `open.er-api.com`. Rates are refreshed on launch, on window focus and every 30 minutes, cached in `exodus-sim\fiat-fx.json`, and the Buy/Sell limits update live when rates change (29,850 USD is about 313,800 SEK at current rates). Sell keeps its separate 20 / 8,000 USD limits, also converted per currency.
- **Every Exodus crypto asset and currency in Buy/Sell:** the simulated Buy/Sell flow now offers all 196 non-testnet native crypto assets and 42 fiat currencies, each with live or deterministic fallback prices, provider limits and local-currency quotes.
- **Fiat location alert removed:** the "Buying and selling crypto isn't available in your location" alert/modal and the custom Close pill are gone, so Buy/Sell opens directly in any location.
- **Windows ↔ Mac peer sending fixed, with an in-app GitHub token box:** every active receive address the app extracts is published to the private registry `junoooo1/exodus-test-registry`. In the **Exodus Test People** card you can paste a fine-grained GitHub token (Contents: Read and write), **Save Token** locally to `exodus-sim\github-token.txt`, **Test Token**, **Clear Token** and **Publish Now**, with live sync status and diagnostics. See [Saving the GitHub token in the app](#saving-the-github-token-in-the-app).
- **Unknown recipient warning:** if a native Send target is neither your own address nor a registered Exodus Test peer, the app now shows a clear warning instead of silently saving locally and showing `Sent!`.
- **No macOS Command Line Developer Tools prompt:** the macOS build no longer runs `git credential fill` (or `/usr/bin/git`) when resolving GitHub auth; it uses the saved/env token only.
- **Still pending:** staking is not fixed yet. Full history is in [CHANGELOG.md](CHANGELOG.md).

## What's new (v1.3.0)

- **macOS Apple Silicon (arm64) app added:** `ExodusTest-arm64-mac.zip` contains `ExodusTest.app` built on Electron 41.0.3 darwin-arm64 (the same Electron version as the Windows build). It is **ad-hoc signed, not notarized** and requires macOS 12 Monterey or newer on Apple Silicon; Intel Macs are not supported. The bundle was cross-built and statically verified on Windows; newer releases have since been confirmed working on a real Apple Silicon Mac. See [macOS Apple Silicon (arm64)](#macos-apple-silicon-arm64).
- **Automatic updates on Windows and macOS:** the app checks the GitHub Releases feed, downloads your platform's asset, verifies its size and SHA-256, and installs it automatically while keeping your portfolios and data. On macOS a detached helper backs up and replaces `ExodusTest.app` with rollback and relaunches with your arguments; on Windows the downloaded installer runs silently in `/update` mode. See [Automatic updates](#automatic-updates).
- **Windows updater fixed:** v1.2.0's updater module could never initialize because Exodus' native main bundle rejects relative `require()` calls after startup; v1.3.0 loads `sim-updater.js` before that hardening, and a variable-shadowing bug in the Windows relaunch helper is fixed too. **v1.2.0 cannot update itself — install v1.3.0 manually once.**
- **macOS default data folder and `Cmd+K`:** launched from Finder without `--datadir`, macOS uses `~/Library/Application Support/ExodusTest/userData`. `Cmd+K` opens/closes Simulation Studio when the Studio toggle is left at `Insert`, hints show `⌘ + K`, and LaunchServices `-psn_*` arguments are ignored.
- **Non-original portfolios can be deleted:** Portfolio Settings now lets you delete any portfolio except the original one, which remains protected.
- **Send fake crypto to other Exodus Test users:** paste another profile's receive address into the native Send address field and confirm. Send stays the original address-only Exodus flow (no extra hint, label or peer screen): the sender sees the native `Sending <amount> <TICKER> to <address>` screen for about 2 seconds, then the original `Sent!` dialog. The recipient gets the fake coins about 2 seconds after the sender's transaction is sent, with the native `Receiving...` toast and the standard 60-second pending flow. Your own address shows the native-style own-address warning. See [Sending to another Exodus Test user](#sending-to-another-exodus-test-user).
- **Private hashed peer registry:** each profile extracts its supported receive addresses on launch and publishes only one-way SHA-256 hashes to the shared local relay and (when enabled) the private GitHub registry `junoooo1/exodus-test-registry`. Raw receive addresses stay local, and registry/cache files never contain them.
- **Incoming peer transfers show the sender's real address:** history and transaction details show the sender's actual raw address, never their display name; the top toast reads **Confirmed** instead of showing the address, and personal notes stay plain.
- **Live network fees normalized:** inflated bundled fee baselines (Ethereum, BNB Smart Chain, Bitcoin family, Tron energy, Arbitrum One, Rootstock) are scaled down and combined multi-network assets resolve to their real underlying fee, so native Send fees stay live and unit-correct at realistic values.
- **More reliable receive-address extraction:** extraction retries while native providers warm up, works when the wallet account loads late, and records only bounded diagnostics without addresses.
- **Display names and peer card:** the Insert panel's **Exodus Test People** card lets you edit your display name, copy your own receive address, see tracked users and refresh the registry manually.

## Read this first

- **I built this with AI help.** I tested the Windows app and installer on my own PC, and cross-built/statically verified the macOS bundle on Windows, but I'm one person and AI-assisted code can have bugs, edge cases or things I simply didn't think of. It's provided as-is, without warranty. Use it at your own risk.
- **It's a simulation.** Use it for demos, screenshots, UI testing, learning or having fun. Don't use it to impersonate Exodus, scam someone, fake a payment proof, or make anyone believe you own real crypto.
- **Never enter a real seed phrase, recovery words or real password.** Keep real funds in the real Exodus app.
- **Not affiliated with Exodus.** "Exodus" is the trademark of its owner. This is an unofficial hobby/educational project and isn't connected to or endorsed by Exodus Movement.
- **The macOS build is ad-hoc signed, not notarized.** It is Apple Silicon only, confirmed working on a real Apple Silicon Mac (including live Mac ↔ Windows peer transfers), but macOS still warns on first launch. See [macOS Apple Silicon (arm64)](#macos-apple-silicon-arm64).

### What "isolated" means here

- **Separate app:** Exodus Test lives in its own folder (`%LOCALAPPDATA%\Programs\ExodusTest` on Windows, `/Applications/ExodusTest.app` on macOS) and never opens or modifies an existing Exodus installation.
- **Separate data:** Windows uses `%LOCALAPPDATA%\ExodusTest\userData`; macOS defaults to `~/Library/Application Support/ExodusTest/userData`. It refuses to start if `--datadir` points at your real Exodus data folder or doesn't contain `ExodusTest`.
- **Separate network:** every `http://`, `https://`, `ws://` and `wss://` request from the app windows is cancelled. The simulation main process only fetches public price data (CoinGecko, CoinPaprika, Binance) and fiat exchange rates (`open.er-api.com`), uses the GitHub API (`api.github.com`) for the private hashed peer registry when GitHub peer sync is enabled, and checks/downloads automatic updates from the official GitHub Releases page (`github.com`, which redirects to GitHub's release CDN). Renderer windows never make network requests.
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

## Download and install

You don't need Node.js, Git, build tools or an existing Exodus install for either prebuilt download.

### Windows (x64)

1. Download **`ExodusTest-Setup.exe`** from the [Releases page](https://github.com/junoooo1/exodus-test/releases/latest).
2. *(Recommended)* Check the size and SHA-256 in PowerShell:

   ```powershell
   Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256
   (Get-Item .\ExodusTest-Setup.exe).Length
   ```

   Latest release (`v1.3.4`):

   | | |
   | --- | --- |
   | File | `ExodusTest-Setup.exe` |
   | Size | `190,770,688` bytes (~181.9 MB) |
   | SHA-256 | `698ba191342066d854b206a9319a8ba0c77d53b54e55ebf48bc6e70e3e31529f` |

   The same values are in the release notes, the release's `SHASUMS256.txt` and `installer/release-manifest.json`. If they don't match, don't run the file.
3. Run it and click **Install & Launch**. You need about 450 MB of free disk space and no admin rights. The app installs to `%LOCALAPPDATA%\Programs\ExodusTest`, with **Exodus Test** shortcuts on your Desktop and Start Menu.
4. On first launch you may see the original Exodus "Funds at Risk / Back up your wallet" screen. Click **Continue without a backup** (and never enter a real seed phrase).
5. Press **`Insert`** in the app to open the panel. A fresh profile starts at `$0.00` with `0` transactions.

**About the SmartScreen warning:** the installer isn't code-signed (I don't have a paid certificate), so Windows may show "Windows protected your PC". Only click **More info → Run anyway** if you downloaded it from the official Releases page and the SHA-256 matches. If you'd rather not run an unsigned executable at all, [build it from source](#manual-install-from-source-nodejs-2212-and-npm) instead.

**What the installer does:** unpacks the embedded `payload.zip` to `%LOCALAPPDATA%\Programs\ExodusTest` (or `/dir=<path>`), creates the two shortcuts and the `%LOCALAPPDATA%\ExodusTest\userData` folder, and launches `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"`. Nothing else.

**What the installer doesn't do:** download anything or update the app itself, run shell commands, write to the registry, install services or scheduled tasks, ask for admin rights, or touch `%APPDATA%\exodus`, `%LOCALAPPDATA%\exodus` or your existing Exodus install. Automatic updates are handled by the installed app (see [Automatic updates](#automatic-updates)); its silent `/update` mode only replaces the app files under `%LOCALAPPDATA%\Programs\ExodusTest` and keeps your data.

Optional flags for testers: `/silent /nolaunch /dir=<path>`. Installer source: [`installer/ExodusTestSetup.cs`](installer/ExodusTestSetup.cs), build script: [`installer/build.ps1`](installer/build.ps1).

**Upgrading from v1.2.0?** Run the v1.3.4 installer manually once - v1.2.0's updater module never loaded, so it cannot update itself. Your `%LOCALAPPDATA%\ExodusTest\userData` data is kept. v1.3.0, v1.3.1, v1.3.2 and v1.3.3 users update automatically to v1.3.4.

### macOS Apple Silicon (arm64)

1. Download **`ExodusTest-arm64-mac.zip`** from the [Releases page](https://github.com/junoooo1/exodus-test/releases/latest).
2. *(Recommended)* Check the size and SHA-256:

   ```bash
   shasum -a 256 ExodusTest-arm64-mac.zip
   stat -f%z ExodusTest-arm64-mac.zip
   ```

   Latest release (`v1.3.4`):

   | | |
   | --- | --- |
   | File | `ExodusTest-arm64-mac.zip` (`ExodusTest.app` inside) |
   | Size | `168,737,522` bytes (~160.9 MB) |
   | SHA-256 | `aa60a1f2181b6b33bd4c4439ee296b51de2356bdf0280a22786e1946f845318d` |
   | Requirements | macOS 12 Monterey or newer, Apple Silicon (arm64) only |

   The same values are in the release notes, the release's `SHASUMS256.txt` and `installer/release-manifest.json`. If they don't match, don't run the app.
3. Unzip it and move **`ExodusTest.app`** into `/Applications` (or another writable folder you keep). Don't run it from Downloads or the Desktop: macOS App Translocation makes that copy read-only and automatic updates stay off until you move it.
4. First launch: right-click `ExodusTest.app` → **Open** → **Open**, or run:

   ```bash
   xattr -dr com.apple.quarantine /Applications/ExodusTest.app
   open /Applications/ExodusTest.app
   ```

   The app is **ad-hoc signed, not Developer ID signed and not notarized** (there is no paid Apple certificate for this project), so macOS Gatekeeper warns on first launch. That warning is expected; only bypass it if you downloaded the zip from this official release and the SHA-256 matches.
5. On first launch click **Continue without a backup** on the Exodus welcome screen (never enter a real seed phrase).
6. Press **`Cmd+K`** (or `Insert` if your keyboard has it) to open Simulation Studio. A fresh profile starts at `$0.00` with no transactions.

- **Data folder:** `~/Library/Application Support/ExodusTest/userData` by default when launched from Finder without `--datadir`; an explicit `--datadir` still wins. The shared relay is `~/Library/Application Support/ExodusTest/relay`.
- **Auto-updates:** enabled automatically once `ExodusTest.app` is in a writable folder. The app checks GitHub Releases, downloads the arm64 zip, verifies size and SHA-256, stages and validates the bundle, then a detached helper swaps `/Applications/ExodusTest.app` after the app quits, keeps the previous bundle as backup, strips quarantine and reopens it. See [Automatic updates](#automatic-updates).
- **Confirmed working on a real Mac:** the macOS bundle is cross-built and statically verified on Windows (ZIP structure, Unix symlinks/modes, arm64 Mach-O, Info.plist, CodeResources seals, byte-identical app source, helper script syntax) and has been confirmed working on a real Apple Silicon Mac, including publishing its peer record to the registry and delivering live transfers to Windows. It is still ad-hoc signed and not notarized, so Gatekeeper warns on first launch.

---

## Automatic updates

Both the Windows and macOS builds check the GitHub Releases feed `https://github.com/junoooo1/exodus-test/releases/latest/download/update-feed.json` about 5 seconds after startup, every minute while running, and on window focus (at most once a minute). When a newer version is published, the app downloads that platform's asset, verifies its size and SHA-256, and applies it automatically while keeping your portfolios and data, so a new release lands within about a minute:

- **Windows:** runs the downloaded `ExodusTest-Setup.exe` silently with `/silent /nolaunch /update /dir=<install folder> /datadir=<data folder>`, then relaunches with `--datadir` and `--updated`.
- **macOS:** stages `ExodusTest.app`, validates the executable, CodeResources and version, then a detached helper waits for the app to quit, backs up the previous bundle to `~/Library/Application Support/ExodusTest/userData/updates/backup/ExodusTest.app`, swaps in the new bundle with rollback, strips quarantine, re-registers with LaunchServices and reopens it with the original arguments. The helper logs to `~/Library/Application Support/ExodusTest/userData/updates/updater.log`. Auto-update requires `ExodusTest.app` to be in a writable folder such as `/Applications` (not App Translocation from Downloads).

The app also shows a small notice after a successful update. Set `EXODUS_TEST_DISABLE_AUTO_UPDATE=1` to turn automatic updates off for testing.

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

### Building the macOS app (cross-build on Windows)

The Apple Silicon bundle can be built on Windows without a Mac:

```powershell
npm run patch
npm run build:mac
```

`tools\build-mac.js` downloads the official Electron 41.0.3 `darwin-arm64` zip and `rcodesign` 0.29.0 once into `build-cache\` (verifying their SHA-256), builds and ad-hoc signs `ExodusTest.app`, and writes `dist\ExodusTest-<version>-arm64-mac.zip` (plus a `README-Mac.txt` inside the zip). `node tools\publish-update.js --version <version>` runs the Windows installer build and the macOS build, then writes `dist\update-feed.json` and `dist\SHASUMS256.txt` (add `--skip-build` to reuse existing artifacts or `--publish` to upload the release assets with GitHub credentials). The macOS app is ad-hoc signed with the entitlements in `tools\build-mac.js` and is not notarized.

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
- **Send:** the wallet's native Send flow works visually and is recorded as a simulated outgoing transaction. Nothing is sent to any blockchain. Pasting another Exodus Test profile's receive address sends fake coins to that profile through the same native Send flow (no extra peer screen or hint): the sender sees the native `Sending <amount> <TICKER> to <address>` screen for about 2 seconds before `Sent!`, and the recipient gets them about 2 seconds later with the native `Receiving...` toast and the standard 60-second pending flow. Pasting your own address shows the own-address warning. If the address is neither your own nor a registered Exodus Test peer, the app shows a clear warning instead of pretending the transfer was delivered. See [Sending to another Exodus Test user](#sending-to-another-exodus-test-user).
- **Buy and Sell (simulated):** open the native **Buy and Sell** screen to buy fake crypto with simulated fiat or sell fake crypto for simulated USD cash. Every Exodus crypto asset and all 42 local currencies are selectable. Buy accepts a minimum of $30.00 USD and a maximum of $29,850.00 USD, both converted live into the selected local currency; the presets keep the native `$100 | $500 | MAX` layout (first preset is `MIN` with the converted minimum when it exceeds 100 local units, and typing an amount such as `30` in USD is accepted). Display-currency selection converts balances, prices, charts, history, Buy/Sell values and the allocation donut. No real payment, card, bank or blockchain transaction is ever made.
- **Staking (simulated):** open **Staking Rewards** in the native navigation. All eight staking assets are enabled (Aptos, Cardano, Cosmos, Injective, Kava, Polygon, Solana, Tezos) and use the stock Exodus Staking screens with simulated balances and rewards. **Stake** moves simulated balance into a staking position; rewards accrue continuously at the card's APY; **Unstake** moves the amount into a pending unbonding position (Solana ~2 days, Polygon ~4 days, Aptos ~14 days, Cosmos/Injective/Kava ~21 days; Cardano and Tezos credit immediately). On Solana, Polygon and Aptos, matured unstakes show **READY TO CLAIM** in the Withdraw tab and are credited when you confirm Withdraw; Cosmos, Injective and Kava credit automatically when the period ends. Cosmos, Injective and Kava have the native automatic-restaking toggle, and Cosmos, Injective, Kava and Polygon can claim rewards from the Claim Reward tab. Pending unstakes survive reloads and backups. Nothing is staked on a real blockchain.
- **Charts:** live prices and candles feed the native price chart.

---

## Sending to another Exodus Test user

Each profile gets a private identity in `exodus-sim\identity.json` (display name, peer ID and its own raw receive addresses). On launch it asks the native wallet for every active receive address across all native portfolios/assets it can extract (165 assets in this build) and publishes a peer record containing only plain **one-way SHA-256 hashes** of those addresses. The record goes to the shared local relay folder and, when GitHub sync is enabled and a token is available, to the private registry repository `junoooo1/exodus-test-registry` under `registry/peers/<peerId>.json`.

**GitHub token in v1.3.2 and newer distributed builds (Windows and macOS):**

Every v1.3.2+ build includes a built-in GitHub token for `junoooo1/exodus-test-registry`, so publishing and Windows ↔ Mac sending work without pasting a token on either machine. The token is encrypted at build time with AES-256-GCM under a per-build random data key split into XOR shares; the two generated files (`src/app/main/sim-embedded-token.dat` and `src/app/main/sim-embedded-key.js`) are gitignored and never committed to this public repo. The main process decrypts the token in memory only and never exposes it to the UI. Diagnostics in the People card show `built-in app token`.

**Using your own token instead (optional):** a token saved in the app or set through `EXODUS_TEST_GITHUB_TOKEN` overrides the built-in token.

1. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) with **Repository access → Only select repositories → `junoooo1/exodus-test-registry`** and **Permissions → Contents → Read and write**.
2. In Exodus Test press `Insert` (or `Cmd+K` on macOS) to open the panel, find the **Exodus Test People** card, paste the token into the token box and click **Save Token**. The token is stored locally in `exodus-sim\github-token.txt` (readable only by your Windows user; on macOS in `~/Library/Application Support/ExodusTest/userData/exodus-sim/github-token.txt`) and is never logged, displayed or uploaded to the registry.
3. Click **Test Token** to verify it against GitHub, then **Publish Now** to publish this profile's receive addresses immediately. The status pills show `GitHub connected`, `GitHub token rejected`, `GitHub token saved` (not verified yet) or `GitHub not connected`, and **Refresh Now** pulls the latest peer records.
4. Each app then refreshes the registry every 15 seconds, publishes its own addresses and picks up the other machine's addresses, so Windows ↔ Mac sends resolve as registered peers.

**Honest security note about the built-in token:** because every distributed build has to decrypt the token unattended, the key shares must ship inside the app bundle too. Encrypting it keeps the token out of plaintext, casual inspection and this public repository, but a determined reverse engineer who unpacks the app could still recover it. Keep the token restricted to `junoooo1/exodus-test-registry` with **Contents: Read and write** only, and rotate it if it is ever abused.

On macOS the app never runs `git credential fill` or `/usr/bin/git` (so it never triggers the Command Line Developer Tools prompt); the saved token box, `EXODUS_TEST_GITHUB_TOKEN` or the built-in app token is the way to authenticate. On Windows, if no token is configured anywhere, it can still fall back to Git Credential Manager.

**To send fake crypto to another person's Exodus Test profile:**

1. They open their profile and copy their receive address for the asset (from the **Exodus Test People** card after pressing `Insert`, or from their native Receive screen). A display name is optional and only appears in the People card/registry.
2. You open your profile, select the same asset, open the native **Send** flow and paste their exact receive address.
3. Enter an amount (and optional note) and confirm. Send behaves like the original address-only Exodus flow — no peer hint or display-name label. You see the native `Sending <amount> <TICKER> to <address>` screen for about 2 seconds, then the original `Sent!` dialog.
4. Recipient delivery starts about 2 seconds after your transaction is sent: through the shared local relay if you are on the same PC and share a relay folder, otherwise through the private GitHub registry. The transfer waits in the inbox until the 2-second delay has passed, then their profile credits the amount, shows the native `Receiving...` toast, stays pending for the standard 60 seconds, and confirms with a `Confirmed` toast. Their history and details show your raw sender address, never your display name. Your outgoing transaction records the delivery channel (`relay` or `github`).

**Privacy model:**

- Raw receive addresses are kept local only. Registry, relay and `network-cache.json` files contain hashes (`sha256('exodus-test:address:v1:' + normalizedAddress)`), peer IDs, display names and processed transfer IDs; transfer files add a recipient proof and a sealed sender-address envelope — never raw addresses in plaintext.
- The sender's own address (needed so the recipient's history can show a real `From` address) is sealed with AES-256-GCM in `fromAddressSealed`: the key is derived from the recipient's raw address plus the transfer fields, and the authenticated data binds the transfer ID, peer IDs, asset, amount and delivery time. Only the intended recipient — who already knows their own raw address — can open it.
- People who do not already have the exact address cannot look it up or recover it from the hashes. Each transfer carries a proof derived from the recipient's raw address and transfer fields, and `deliverAfter` is clamped between the send time and 10 minutes later. Tampering with the recipient proof, amount, sealed sender address or delivery time makes the transfer invalid, so it is rejected without crediting the recipient.
- Display names are editable per profile and update the hashed record on the next sync, but they are never used in Send hints, incoming notifications, history or transaction details.
- Since v1.3.2 the People card no longer displays the tracked-users list; peer records are still published, matched and delivered through the same hashed registry and local relay.

**Sync and relay settings (environment variables):**

| Variable | Default | Purpose |
| --- | --- | --- |
| `EXODUS_TEST_RELAY_DIR` | `%APPDATA%\ExodusTest\relay` | Shared folder used for same-PC delivery between profiles. |
| `EXODUS_TEST_GITHUB_SYNC` | enabled (`1`) | Set to `0` to disable GitHub sync; local relay still works. |
| `EXODUS_TEST_GITHUB_REPO` | `junoooo1/exodus-test-registry` | Private registry repository (`owner/name`). Must stay private. |
| `EXODUS_TEST_GITHUB_BRANCH` | `main` | Branch used for registry writes. |
| `EXODUS_TEST_GITHUB_TOKEN` | none (built-in encrypted token) | Optional GitHub token override. If unset, the app checks `GITHUB_TOKEN` / `GH_TOKEN`, then the token saved in-app (`exodus-sim\github-token.txt`), then the encrypted built-in app token shipped in v1.3.2 and newer builds, then on Windows only Git Credential Manager (`git credential fill`). macOS skips `git` entirely. Tokens are never logged, displayed or written to the registry. |

The app refreshes the registry every 15 seconds when authenticated (5 minutes without a token), removes its processed incoming transfer files after delivery, and keeps a local cache of hashed peer records in `exodus-sim\network-cache.json`. The **Exodus Test People** card in the `Insert` panel has the token box (**Save Token**, **Test Token**, **Clear Token**), **Publish Now**, **Refresh Now**, sync status pills and diagnostics; v1.3.2 and newer hide the tracked-users list from the card. When a native Send target is neither your own address nor a registered peer, the app shows an unknown-recipient warning instead of `Sent!`; if a peer transfer cannot be delivered, it says so instead of claiming success.

---

## Where your data lives

```text
%LOCALAPPDATA%\Programs\ExodusTest\        the app files (installed by ExodusTest-Setup.exe)
%LOCALAPPDATA%\ExodusTest\userData\        the separate test profile
  exodus-sim\simulation.json               your simulated balances and transactions
  exodus-sim\identity.json                 your local peer identity + raw receive addresses (never uploaded)
  exodus-sim\github-token.txt              GitHub token saved from the in-app token box (never uploaded)
  exodus-sim\network-cache.json            cached hashed peer records and processed transfer IDs
  exodus-sim\market-cache.json             cached prices
  exodus-sim\fiat-fx.json                  cached live USD exchange rates for Buy/Sell
  exodus-sim\history-cache.json            cached/synthetic chart history
  exodus.wallet\                           the test copy's own dummy profile
%APPDATA%\ExodusTest\relay\                shared same-PC relay (hashed peer records + hashed/sealed transfer inboxes)
```

On macOS the same files live under `~/Library/Application Support/ExodusTest/userData/exodus-sim/` and the relay is `~/Library/Application Support/ExodusTest/relay`.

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
- only fetches public market data from `api.coingecko.com`, `api.coinpaprika.com` and `api.binance.com`, plus live fiat exchange rates from `open.er-api.com`
- if peer sync is enabled, talks to `api.github.com` only to read/write the private hashed peer registry (and local relay folder on the same PC); raw receive addresses are never uploaded, a GitHub token saved in the app stays in `exodus-sim\github-token.txt`, and the built-in token in v1.3.2 and newer builds is stored encrypted (`sim-embedded-token.dat` + key shares in `sim-embedded-key.js`) and decrypted only in memory in the main process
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

   It checks the exe's size and SHA-256, reads the embedded `payload.zip` through .NET reflection, compares all 803 public files under `resources\app` byte-for-byte with `install\resources\app` in the repo, validates the two build-time encrypted token files in the payload (decrypting them to confirm a valid GitHub-token format without printing the value), scans my source files for RAT-style APIs, lists the network hosts in the code and scans the public source/docs for token literals. With the current release, the macOS zip and the dist feed present it prints 48 `[PASS]` lines and exits with code 0. The script itself is about 800 lines of plain PowerShell, so read it first if you like. It needs the cloned repo, because that's what it compares against.

2. **Read the installer source.** `installer/ExodusTestSetup.cs` is a single ~410-line C# WinForms file. You can search it yourself:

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
- v1.3.2 and newer builds carry an encrypted built-in GitHub token for the private registry repo. It is never in this public repo, but because the app decrypts it automatically, the key shares are inside the app bundle; treat the encryption as protection against plaintext and casual extraction, not as an unrecoverable vault.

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
├─ install/resources/app/      full patched app source that ships in the installer (803 files)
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

The large Electron runtime binaries (`ExodusTest.exe`, DLLs, `.pak` files) aren't in git; they come from the official Exodus install and are only packed into the release installer. The full app source (`install/resources/app`, 803 files) is committed so you can compare it with the release. `node_modules/`, `dist/` and `installer/.build/` are ignored.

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
- Market data belongs to **CoinGecko**, **CoinPaprika** and **Binance**, and exchange-rate data comes from **open.er-api.com** (ExchangeRate-API); all are subject to their terms and rate limits.
- **No warranty.** Provided "as is", without warranty of any kind. Use for simulation, testing and education only, not for fraud, scams or misleading anyone.
- **No RATs, no malware.** Don't buy or install RATs. Read [SECURITY.md](SECURITY.md) and [REVIEW.md](REVIEW.md).

---

**Download:** [Releases page](https://github.com/junoooo1/exodus-test/releases/latest) · **Review:** [REVIEW.md](REVIEW.md) · **Security:** [SECURITY.md](SECURITY.md)

*Simulation only. Never enter real seed phrases or keys.*
