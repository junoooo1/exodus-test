# Changelog

## v1.3.4 - 2026-12-24

### Changed
- **Update checks every minute with automatic apply:** the updater now checks the GitHub Releases feed about 5 seconds after startup, every minute while the app is running, and on window focus at most once a minute (previously every 4 hours and on focus at most every 10 minutes). Auto-download and auto-apply remain on by default: a newer release is downloaded, its size and SHA-256 verified, then the app quits, swaps in the update (with backup/rollback on macOS) and relaunches with portfolios, settings and `--datadir` preserved, so new releases apply within about a minute without a manual check or restart.

### Notes
- **Updater/feed compatibility kept:** v1.3.0, v1.3.1, v1.3.2 and v1.3.3 clients on Windows and macOS auto-update to v1.3.4 (their existing startup/focus/4-hour check picks it up); v1.3.4 and newer check the feed every minute so later releases apply within about a minute. Everything from v1.3.3 is unchanged.

## v1.3.3 - 2026-12-24

### Added
- **Native Staking simulation for all 8 staking assets:** the stock Exodus Staking UI (`/earnRewards` dashboard and asset pages) now runs on the local simulation ledger for Aptos (APT), Cardano (ADA), Cosmos (ATOM), Injective (INJ), Kava (KAVA), Polygon (MATIC), Solana (SOL) and Tezos (XTZ). Every dashboard card is enabled with its APY and all-time earnings (Aptos 6.80%, Cardano 2.80%, Cosmos 15.58%, Injective 11.84%, Kava 13.41%, Polygon 4.20%, Solana 7.40%, Tezos 5.20%), and simulated rewards accrue continuously at that APY. No overlay or custom staking pane: the real native dashboard, asset overview, Stake, Unstake, Claim Reward, Withdraw and settings pages, validation messages, confirm dialogs and success dialogs are used.
- **Stake, claim rewards and automatic restaking:** the native forms create and update simulated staking positions and balances. Cosmos, Injective, Kava and Polygon rewards are claimable from the native Claim Reward page; Solana and Aptos auto-compound rewards and fold accrued rewards into the pending amount on a full unstake. Cosmos, Injective and Kava expose the native `Automatically restake ... rewards` toggle, persisted per portfolio and asset and restored on reload.
- **Per-chain pending unbonding:** unbonding chains move unstaked amounts into pending positions instead of crediting the spendable balance immediately: Solana ~2 days, Polygon ~4 days, Aptos ~14 days, Cosmos/Injective/Kava ~21 days. Solana, Polygon and Aptos positions first show as deactivating, become `READY TO CLAIM` / Withdrawable when matured, and credit the spendable balance after the native Withdraw confirmation. Cosmos, Injective and Kava release automatically when the unbonding period ends. Cardano and Tezos (`unbonding.kind: none`) credit principal and rewards immediately.
- **Native History staking rows:** History lists Staked, Unstaked, Unstaking Complete and Received Rewards rows for the simulated staking transactions. Polygon MATIC reward claims are now included even when their simulated value is under $0.01 (the native History dust filter now sees a staking marker).

### Changed
- **Incoming transfer confirmation toast:** incoming peer and own-address transfers show the native `Receiving...` toast while pending and then confirm with a `Confirmed` toast instead of `Received from <address>`. The raw sender address remains in History and transaction details.

### Fixed
- **Staking backups:** Export Backup / Import Backup include staking positions, pending unstaking entries and staking events, so pending unbonding round-trips through a backup; older backups without those fields import cleanly. Importing a backup normalizes staking state and restarts the automatic unbonding release timer.
- **Staking state persistence:** pending unstakes, staking positions, the auto-restake toggle and History rows survive a renderer reload; the state file keeps the original pending timestamps.
- **Native staking validation:** below-minimum, over-balance and nothing-to-claim / nothing-to-stake states are handled by the native forms and dialogs (inline messages, disabled buttons, native error modals) without crashing.

### Notes
- **Simulation only:** staking operations only change simulated balances and the local `simulation.json`; nothing is signed, broadcast or staked on a real blockchain.
- **Updater/feed compatibility kept:** v1.3.0, v1.3.1 and v1.3.2 clients on Windows and macOS auto-update to v1.3.3 with portfolios, settings and `--datadir` preserved.

## v1.3.2 - 2026-12-24

### Added
- **Built-in private registry token, encrypted at build time:** every distributed Windows and macOS build includes the fine-grained GitHub token for `junoooo1/exodus-test-registry` as an AES-256-GCM ciphertext (`sim-embedded-token.dat`) whose per-build random data key is XOR-split into shares (`sim-embedded-key.js`). Both generated files are gitignored and never committed to the public repo; the main process decrypts the token in memory only and never exposes it to the renderer. Publishing and Windows ↔ Mac peer sending now work without pasting a token on each machine; `EXODUS_TEST_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` and the saved in-app token still take precedence.
- **Token diagnostics:** the Exodus Test People card reports the built-in app token as an auth source (`built-in app token`) and adds `built-in app token available` to its token diagnostics line.
- **Buy minimum 30 USD converted per local currency:** Buy now enforces 30.00 USD minimum and 29,850.00 USD maximum in every one of the 42 local currencies using live FX (for example EUR 28.09 / 27,954.41, SEK 315.40 / 313,821.17, JPY 4,854.45 / 4,830,173.57). The native Buy presets keep the `$100 | $500 | MAX` layout: the first two are 100 and 500 local units and `MAX` is the converted 29,850 maximum; typing the converted minimum manually (for example `30` in USD, `28.09` in EUR) is accepted, while below-min/above-max amounts show the native validation errors. For currencies whose converted minimum exceeds 100 local units (JPY, VND, KRW, ...), the first preset shows `MIN` with the converted minimum instead of an invalid 100.

### Changed
- **Tracked Exodus Test users list hidden:** the Exodus Test People card in the Insert panel no longer renders the "Tracked Exodus Test users" heading, count pill or peer list. Your own display name, peer ID, receive-address picker, token controls, sync pills, Refresh Now and Publish Now remain, and peer publishing, matching and delivery continue to work unchanged.

### Fixed
- **Display currency conversion for all 42 currencies:** selecting any fiat display currency now converts simulated portfolio balances, asset prices, price charts, market history, Buy/Sell amounts and limits, history and the Portfolio allocation donut through the live display FX rate instead of leaving USD values or blank totals; FX updates republish all converted values. The native market-history monitor no longer overwrites the converted history maps with empty currency stubs.
- **Colored Portfolio allocation donut:** the native donut wrapper skipped re-renders whenever the fiat total had not changed (for example with an empty first-paint dataset), leaving a white ring. It now also updates when the dataset, asset count, active portfolio, balance-loaded state or incoming activity changes, so single-asset and small-value portfolios show their colored allocation circle.
- **Instant Buy/Sell loading and fee-adjusted quote limits:** simulated fiat assets, provider limits and quotes are published before the page opens and republished whenever prices, FX or asset signatures change, so the native Buy screen no longer sits on fallback `0/500/1500` values or appears seconds later. Crypto-side buy quote limits now match the fee-adjusted floor used by the published provider limits, so the exact converted minimum and maximum (e.g. $30.00 and $29,850.00) validate without one-satoshi failures.
- **macOS ↔ Windows delivery confirmed live:** the macOS arm64 build published its peer record to the private registry and its transfer was delivered and processed by Windows (verified end to end on a real Apple Silicon Mac and PC).

### Notes
- **Updater/feed compatibility kept:** v1.3.0 and v1.3.1 clients on Windows and macOS auto-update to v1.3.2 with data, settings and `--datadir` preserved. Staking is still pending.
- **Security caveat:** because distributed builds must decrypt the token unattended, the key shares ship inside the app bundle. Encryption keeps the token out of plaintext, casual inspection and the public repo, but a determined reverse engineer with the app package could still recover it. Keep the token limited to `junoooo1/exodus-test-registry` with Contents: Read and write, and rotate it if it is ever abused. Simulation only.

## v1.3.1 - 2026-12-24

### Added
- **Buy max 29,850.00 USD with live converted local limits:** every Buy/Sell fiat currency (42 codes) uses the converted limit from live USD rates (for example EUR ~27,954, GBP ~23,407, SEK ~313,821 at current rates). Rates come from `open.er-api.com`, are cached in `exodus-sim/fiat-fx.json`, refresh on launch, on focus and every 30 minutes, and push a live update that recalculates and republishes the fiat assets and limits. Sell keeps converted 20 / 8,000 USD limits.
- **Every Exodus asset and currency in simulated Buy/Sell:** all 196 non-testnet native crypto assets and 42 fiat currencies are offered with live or deterministic fallback prices, provider limits and local-currency quotes.
- **In-app GitHub token box:** the Exodus Test People card can save a fine-grained token locally (`exodus-sim/github-token.txt`), test it, clear it and publish immediately, with live sync pills (`GitHub connected`, `GitHub token rejected`, `GitHub token saved`, `GitHub not connected`) and diagnostics (auth source, token file, address count, registry copy).
- **Unknown-recipient warning:** native Send now warns when the target address is neither your own nor a registered Exodus Test peer, instead of silently saving locally and showing `Sent!`; failed peer delivery is also reported instead of claimed as sent.

### Fixed
- **Windows ↔ Mac peer sending:** all extracted receive addresses are published to the private registry `junoooo1/exodus-test-registry` (when a token is available) and the registry is refreshed on launch, focus and timers, so a Windows profile and a Mac profile resolve each other as registered peers and deliver transfers.
- **macOS Command Line Developer Tools prompt:** the macOS build no longer calls `git credential fill` or `/usr/bin/git` when resolving GitHub auth; it uses the saved/env token only.
- **Fiat location alert removed:** the "Buying and selling crypto isn't available in your location" alert/modal and the custom Close pill (`#xt-fiat-close`) are gone; Buy/Sell opens directly in any location.
- **More reliable peer publishing:** token saves probe GitHub auth, publish errors surface cleanly, and an update with newly extracted addresses auto-publishes once a token is saved.

### Changed
- **Simulated Buy/Sell model:** Buy credits the simulated crypto holding; Sell removes simulated crypto and credits simulated USD cash. Nothing is signed, broadcast or paid for real.
- **Updater/feed compatibility kept:** v1.3.0 clients on Windows and macOS auto-update to v1.3.1 with data, settings and `--datadir` preserved. Staking is still pending.

### Notes
- Simulation only. Never enter a real seed phrase, recovery words or real password; never reuse a high-privilege GitHub token (use a fine-grained token limited to `junoooo1/exodus-test-registry` with Contents: Read and write).

## v1.3.0 - 2026-12-24

- **macOS Apple Silicon (arm64) build added:** macOS arm64 app on Electron 41.0.3; ad-hoc signed, not notarized; requires macOS 12+. Data paths default to `~/Library/Application Support/ExodusTest/userData`. `Cmd+K` opens Studio on macOS. Automatic cross-platform updates (Windows + macOS) download, verify SHA-256, install and keep your data.
- **Windows updater fixed:** sim-updater.js now loaded eagerly in sim-main.js before native Module._resolveFilename hardening (v1.2.0's lazy require never initialized). `relaunchArgs` variable-shadowing bug fixed. `--updated` flag added to native whitelist.
- **macOS default data folder and Cmd+K:** Finder-launched macOS uses `~/Library/Application Support/ExodusTest/userData`. Cmd+K opens Studio when toggleStudio is left at Insert; hints show `⌘ + K`. LaunchServices `-psn_*` args are ignored.
- **Non-original portfolio deletion:** Portfolio Settings now let you delete any non-original portfolio; the original stays protected.
- **Send fake crypto to other users:** paste a profile's receive address into the native Send flow; the sender sees `Sending <amount> <TICKER> to <address>` for ~2 seconds, then `Sent!`. The recipient gets fake coins ~2 seconds later with the native `Receiving...` toast and 60-second pending flow. Same address shows the own-address warning.
- **Private hashed peer registry:** each profile publishes one-way SHA-256 hashes of supported receive addresses to the shared local relay and (when enabled) the private GitHub registry `junoooo1/exodus-test-registry`; raw addresses stay in local `identity.json` and are never uploaded.
- **Incoming peer transfers show sender's real address:** notifications, history and transaction details show the sender's raw address, never the display name; personal notes stay plain.
- **Live network fees normalized:** inflated bundled fee baselines (Ethereum ×0.06, BNB Smart Chain ×0.015, Arbitrum One ×0.2, Rootstock ×0.25, Bitcoin family ×0.08, Tron energy ×0.1) are scaled once; combined multi-network assets resolve to a real underlying fee estimator; fallback fee is `0.000001` of the fee currency.
- **More reliable receive-address extraction:** extraction retries while native providers warm up, works with late-loading wallet accounts; bounded diagnostics only, no addresses recorded.
- **Exodus Test People card:** edit your display name, copy your own receive address, see tracked users with channel/badges, refresh the registry manually and manually.
- **Simulation-only:** staking is still pending and was not fixed in this release.

### Notes
- v1.2.0 users: v1.2.0's updater module never initialized, so it cannot auto-update to v1.3.0. Download and run the v1.3.0 `ExodusTest-Setup.exe` once; your existing data is kept. After that, automatic updates work normally.

## v1.2.0 - 2026-12-23

### Added
- **Automatic updater added:** Exodus Test now checks for updates automatically, downloads the new version, and installs it automatically (no update button). Your portfolios, balances, history, and local data are preserved during updates.
- **Portfolio / delete fixes:** non-original portfolios can now be deleted from Portfolio Settings as requested; the original Exodus portfolio remains protected and cannot be deleted.
- **Existing fixes kept intact:** native send/receive flow, portfolio/history behavior, and local simulation data remain intact.
- **Private hashed peer registry:** each profile publishes one-way SHA-256 address hashes to the shared local relay and the private GitHub registry; raw addresses stay in `identity.json` and are never uploaded.
- **Peer sends inside the native Send flow:** paste another Exodus Test profile's receive address into the native Send address field and confirm; the fake coins are delivered to that profile. Send stays the original address-only Exodus flow — no separate peer/send screen and no custom hint.
- **Native sending screen + realistic timing:** confirming a simulated send shows the real native `Sending <amount> <TICKER> to <address>` screen (spinner, confirm overlay dismissed) for about 2 seconds before the original `Sent!` dialog. Recipient delivery starts about 2 seconds after the sender's transaction is sent, with deferred delivery timers for both the local relay and the private GitHub registry.
- **Exodus Test People card (Insert panel):** edit your display name, copy your peer ID and own receive address, see tracked users with their channel/badges, view sync status and refresh the registry manually.
- **Private hashed peer registry:** each profile publishes a peer record containing only one-way SHA-256 address hashes to the shared local relay folder and (when enabled) the private GitHub registry `junoooo1/exodus-test-registry`. Transfers carry hashes plus proof of the recipient's raw address; tampered or unproven transfers are rejected. Raw receive addresses stay local (`identity.json`) and never appear in plaintext in relay, GitHub or `network-cache.json` files.
- **Sealed sender address:** transfer files carry `fromAddressSealed` (AES-256-GCM; key derived from the recipient's raw address plus transfer fields, authenticated data binds transfer ID, peer IDs, asset, amount and delivery time) so the recipient's history can show the sender's real `From` address without exposing it in the registry or relay. `deliverAfter` is validated and clamped between send time and 10 minutes; tampering with it, the sealed address, amount or recipient proof invalidates the transfer.
- **GitHub sync auth resolution:** `EXODUS_TEST_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` → `exodus-sim/github-token.txt` → Git Credential Manager (`git credential fill`). Tokens are never logged or stored. Sync can be disabled with `EXODUS_TEST_GITHUB_SYNC=0`; repo/branch/relay paths are configurable.
- **On-open receive address extraction:** extracts all supported receive addresses on launch and updates the hashed registry record, with retry/backoff while native providers warm up and bounded diagnostics that contain no addresses.
- **Native peer transfer notifications:** incoming peer transfers arrive about 2 seconds after the sender's transaction is sent, credit immediately, show the native `Receiving...` toast with coin icon/progress bar, stay pending for the standard 60 seconds, then confirm with a `Received from <sender raw address>` toast.

### Changed
- **Native-style own-address warning:** the Send address-field hint now reads `Warning: You are sending to your own address.` in the native orange warning style while the amount is empty, then steps aside once the native warning appears (no duplicate warnings).
- **Native Send stays address-only:** removed the custom `Sending to <name>` peer hint and name-bearing Sent dialogs/notifications; the native Send flow shows only the real address and amount.
- **Incoming peer history and details:** peer transfers show the sender's actual raw address as the counterparty (never their display name) and keep personal notes plain; `peerName` metadata is no longer stored.
- **Pending peer flow:** incoming peer transfers follow the standard incoming flow (credited immediately, pending ~60 seconds, then confirmed) instead of confirming on arrival.
- **Network fees normalized:** inflated bundled fee baselines are scaled once before the live random walk (Ethereum ×0.06, BNB Smart Chain ×0.015, Arbitrum One ×0.2, Rootstock ×0.25, Bitcoin family ×0.08, Tron energy ×0.1). Combined multi-network assets resolve to a real underlying network fee estimator, and the fallback fee is `0.000001` of the fee currency.

### Fixed
- **Address extraction stuck on late-loading wallet accounts:** fixed the wallet account selector check that left extraction stuck at `wallet account not ready` on some launches; startups now reliably extract all 165 supported addresses.
- **Inflated Send fees for some coins:** fixed high fees for Ethereum/ERC-20, combined ETH/WBTC-style assets, BNB Smart Chain, Bitcoin-family, Tron and other affected assets so native Send shows realistic live fees with correct units.
- **Duplicate/verbose own-address hint:** removed the old own-address description and peer verbose text; the native warning is shown exactly once.
- **Combined asset fees:** combined multi-network tokens no longer fail or show wrong fee units; they use the underlying network's live fee.

### Notes
- Simulation only. Peer transfers only move fake balances between Exodus Test profiles; nothing is signed or broadcast to a blockchain.
- The private registry repository must stay private. Raw receive addresses are never written there in plaintext; transfers carry hashes, a recipient proof and the sealed sender-address envelope.
- Not affiliated with Exodus.
- The installer is unsigned (SmartScreen may warn). Verify SHA-256 from the release/manifest before running.

## v1.1.0 - 2026-12-22

### Fixed
- **Add Money receive feedback:** immediate Add Money buys now play the receive sound and show a Bought notification (when enabled by notification toggles).
- **Scheduled buy feedback:** scheduled/auto-executed Add Money buys now play the receive sound and show a Bought notification, including when Simulation Studio is closed. The Studio buy message updates when the scheduled buy executes.
- **Notification settings copy:** clarified that incoming receives and Add Money/Buy completions can trigger sound/toast; sent transactions stay silent.

### Changed
- **Simulation Studio admin-panel polish:** redesigned the Studio panel with a cleaner admin-dashboard layout (top admin/KPI header, structured tab bar, dashboard card grid, refined controls and status surfaces) while keeping Exodus Test branding and existing functionality/IDs.

### Notes
- Simulation only. No real wallet, no real funds, no blockchain transactions.
- Not affiliated with Exodus.
- The installer is unsigned (SmartScreen may warn). Verify SHA-256 from the release/manifest before running.

## v1.0.0 - 2026-12-21

- Initial public release: isolated Exodus Test simulation app, standalone installer, zero-start fresh profiles, and safety/review documentation.
