# Changelog

## Unreleased (after v1.1.0)

### Added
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
