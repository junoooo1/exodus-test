# Safety & Source Review Guide

> **Don't trust prebuilt binaries — not even ours.** This file tells you exactly what to read,
> what to run, and what to compare so you can decide for yourself whether Exodus Test is safe.

**Repository:** <https://github.com/junoooo1/exodus-test>  
**Release:** <https://github.com/junoooo1/exodus-test/releases/latest>  
**Built with AI assistance.** Expect rough edges or unknown bugs. No warranty. See
[Credits and disclaimer](README.md#credits-and-disclaimer).

---

## 1. What you can verify in under 5 minutes

| Check | Where | What you should see |
| --- | --- | --- |
| Release hash (Windows) | `Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256` | `698ba191342066d854b206a9319a8ba0c77d53b54e55ebf48bc6e70e3e31529f` (release `v1.3.4`) |
| Release hash (macOS) | `shasum -a 256 ExodusTest-arm64-mac.zip` | `aa60a1f2181b6b33bd4c4439ee296b51de2356bdf0280a22786e1946f845318d` (release `v1.3.4`) |
| Installer source | `installer/ExodusTestSetup.cs` | Plain C# WinForms bootstrapper; no network code, no downloader |
| Installer build | `installer/build.ps1` | Zips `install\` into `payload.zip`, compiles the C# with Windows' built-in `csc.exe` |
| Simulation layer | `sim-source/src/app/main/sim-main.js` | Main-process state, isolation guard, network blocking, price APIs, live fiat exchange rates |
| Renderer UI | `sim-source/src/static/sim/sim.js` + `sim.css` | Add Transaction dialog, balances, USD conversion, simulated Buy/Sell bridge, store hydration |
| Patch list | `tools/patch-copy.js` | Every edit made to the copied Exodus files, each with a marker comment |
| Full app source | `install/resources/app/` | The 803 public patched app source files that ship inside the installer (release artifacts add 2 gitignored encrypted token files, 805 total) |
| Hashes manifest | `installer/release-manifest.json` | Release size/hash, payload hash, base app hash, patched-file hashes, encrypted embedded-token metadata |
| macOS bundle verification | `tools/verify-release.ps1 -MacZip dist\ExodusTest-1.3.4-arm64-mac.zip` | Checks 1531 entries, 14 symlinks with mode 0120755, arm64 Mach-O exe, Info.plist, 4 helper CodeResources seals, 805 byte-identical app files, README-Mac.txt with Cmd+K notes |
| One-command check (Windows + macOS) | `tools/verify-release.ps1` | Checks a setup exe + its embedded payload against this repo without running it; also macOS zip checks; expected result: 48 `[PASS]` with 0 failed |
| Update feed and checksums | `dist\update-feed.json`, `dist\SHASUMS256.txt` | Three assets listed, all HTTPS URLs, version `1.3.4`, SHA-256s match manifest |

Quick hash check (PowerShell):

```powershell
# Windows
Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256
(Get-Item .\ExodusTest-Setup.exe).Length   # 190770688 bytes for v1.3.4

# macOS
shasum -a 256 ExodusTest-arm64-mac.zip
stat -f%z ExodusTest-arm64-mac.zip
```

Or run the bundled checker, which reads the exe as data without running it and compares it with
this repo (needs the cloned repo):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1
```

It checks the exe hash/size, the embedded `payload.zip` hash, all 803 public files in the payload
against `install/resources/app`, decrypts the two build-time encrypted token files (via
`tools/check-embedded-token.js`) to confirm the embedded token format without printing it, checks
the `sim-source/` files, RAT-style API names in the project code, the network hosts referenced in
the code, and scans public source/docs for token literals. With the current release it prints 48
`[PASS]` lines and exits with code 0. The script itself is about 800 lines of plain PowerShell, so
read it first if you like. It needs the cloned repo, because that's what it compares against.

If the hash or size does not match, **do not run it**. Download it again from the official
[Releases page](https://github.com/junoooo1/exodus-test/releases/latest), or use the
[manual source install](README.md#manual-install-from-source-nodejs-2212-and-npm).

---

## 2. What shippable code exists

### A. Project code written for this project (small, plain source)

| File | Lines / size | Purpose |
| --- | --- | --- |
| `sim-source/src/app/main/sim-main.js` | ~6,927 lines, 268.4 KB | Main-process simulation layer: state, prices, live fiat exchange rates, network blocking, IPC, GitHub token handling (including in-memory decryption of the build-time embedded token), private hashed peer registry, sealed peer transfers and deferred delivery, and pending staking-unbonding state/timers |
| `sim-source/src/app/main/sim-updater.js` | ~700 lines, 28.1 KB | Updater module: minute-interval feed checks with auto-download and auto-apply, download, SHA-256 verify, macOS update helper, `--updated` relaunch, `justUpdated` toast |
| `sim-source/src/static/sim/sim.js` | ~13,051 lines, 551.2 KB | Renderer UI, native Redux store hydration, 42-currency display conversion, fee bridge, simulated Buy/Sell fiat bridge (30 USD min / 29,850 USD max converted live, instant assets/limits/quotes), native Send bridge (sending screen, warning dialogs, Sent dialog), native Staking bridge (8 assets, simulated positions/rewards, pending unstaking, native History rows), notifications and peer card with token controls (tracked-users list hidden in v1.3.2 and newer) |
| `sim-source/src/static/sim/sim.css` | ~6,077 lines, 151.9 KB | Styles for the dialog/panel, peer card, token controls and native Send bridge |
| `installer/ExodusTestSetup.cs` | 412 lines, 17.5 KB | Standalone installer (`ExodusTest-Setup.exe`) |
| `installer/build.ps1` | 82 lines, 2.8 KB | Builds the standalone installer |
| `tools/extract-copy.js` | 115 lines, 4.2 KB | Read-only copy of your installed Exodus into `install\` |
| `tools/patch-copy.js` | 454 lines, 26.5 KB | Applies the small patches to the copied Exodus files and generates the encrypted build-time token files |
| `tools/check-embedded-token.js` | 103 lines, 3.9 KB | Decrypts/validates the embedded token in release artifacts for verification; never prints the token |
| `tools/verify-release.ps1` | 804 lines, 38.9 KB | Checks a setup exe + payload against this repo (includes macOS zip checks and embedded-token checks) |
| `tools/build-mac.js` | 519 lines, 23.7 KB | Cross-builds macOS arm64 bundle on Windows (Electron + rcodesign) |
| `tools/zip-util.js` | 308 lines, 12.2 KB | Custom ZIP reader/writer preserving Unix modes/symlinks |
| `tools/publish-update.js` | 349 lines, 14.1 KB | Multi-platform build/feed/SHASUMS/manifest/publish script |

`sim-source/` is the canonical copy; `install/resources/app/` contains identical copies of these
plus five added public files (verify with `Get-FileHash`). Release payloads and the macOS zip also
carry two build-time generated, gitignored files (`sim-embedded-token.dat` with AES-256-GCM
ciphertext and `sim-embedded-key.js` with XOR-split key shares), giving 805 app files in release
artifacts (803 public + 2 embedded). None of the public source is obfuscated or packed.

### B. Patched official Exodus application source (803 files, 76 MB)

`install/resources/app/` is the unpacked contents of Exodus Desktop **26.12.14**'s `app.asar`
(the original archive's SHA-256 is
`99118da7169a345f79cbff8c909181a1ab15b5e3af127daff754e47bed41d9df`, 76,170,746 bytes) with the
small patches below applied. Most of it is Exodus' own bundled/minified code and UI assets
(SVG/PNG/fonts/GIFs). It is committed so you can diff/audit everything that ships in the installer.

The only changed/added files are in `tools/patch-copy.js` and listed in section 4.

Patched and added public file hashes (v1.3.4 source and shipped copy; also recorded in
`installer/release-manifest.json`):

```text
src/app/main/index.js          d15f9402ce7403547cbf79b331bf2a7dda76c86246bfad17c320d61d35aaab5d
src/app/ui/index.js            c6aab1448ff930845d95f6f1b0b31863a74ad86297c5c1e013acbe9912846b4b
src/static/exodus-prod.html    a89ce748cf416b256589700e2d69ffe31478e1f7058a0d9a9b1be0cce6223b49
package.json                   c424e3519a7676020ced55beafc5577f8f1baec922b5e3a797736a204ff04932
src/app/main/sim-main.js       796c512f5dd7df4fe211d674d1f3e5926889f13c69f3e00211cb8a6152e578dd
src/app/main/sim-updater.js    af687509efb13e6e80113610606f1556e695ac81ecbd7592e44757df701f4cbd
src/static/sim/sim.js          197777796bcfe7b010bac1504dc3bc2cfa01ec32c769d77b5d7c7a05ea10b920
src/static/sim/sim.css         098979ea99552ba0764bbe623377a8287ec2e3bd2d09282af7e6024cbee74394
src/app/main/app-version.json  efb82793f5998969d84723cb29bb88d637b961875c3e0e8f54aa6470a3fb5bfc
```

The two embedded token files are generated fresh per build (random ciphertext/key shares), are
gitignored, and their bytes change from build to build; `tools/verify-release.ps1` checks the
payload copy and the macOS zip copy decrypt to the same valid token and match the local build copy
when present.

Check them:

```powershell
Get-FileHash install\resources\app\src\app\main\index.js,
             install\resources\app\src\app\ui\index.js,
             install\resources\app\src\static\exodus-prod.html,
             install\resources\app\package.json,
             install\resources\app\src\app\main\sim-main.js,
             install\resources\app\src\static\sim\sim.js,
             install\resources\app\src\static\sim\sim.css -Algorithm SHA256 | Format-Table Hash,Path -AutoSize
```

### C. Third-party Electron runtime (not in git, inside the release installer)

`ExodusTest.exe` (renamed from official `Exodus.exe`), Electron DLLs, `.pak` files, locales and
other runtime files are copied unmodified from the official Exodus Desktop 26.12.14 installation
by `tools/extract-copy.js`. They are **not committed to Git** (too large / third-party binaries)
but they are inside `ExodusTest-Setup.exe` so end users do not need Exodus installed. You can
obtain the same runtime files from your own official Exodus 26.12.14 install and compare them.

`ExodusTest.exe` in the test build was **223,170,984 bytes**. The installed app is about 400 MB.

---

## 3. Installer review (`installer/ExodusTestSetup.cs`)

What `ExodusTest-Setup.exe` does:

1. Parses optional flags: `/silent`, `/nolaunch`, `/dir=<path>`.
2. Default install folder: `%LOCALAPPDATA%\Programs\ExodusTest` (no admin rights, no UAC).
   Refuses drive roots and your user-profile root as install targets.
3. Refuses to continue if a process named `ExodusTest` is already running.
4. Extracts its embedded `payload.zip` resource (the compressed `install\` folder) to a temp file,
   unzips it into the install folder, deletes the temp zip.
5. Checks that `ExodusTest.exe` exists after extraction.
6. Creates `%LOCALAPPDATA%\ExodusTest\userData` and two shortcuts:
   - `%USERPROFILE%\Desktop\Exodus Test.lnk`
   - `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Exodus Test.lnk`
   Both point to `...\ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"`.
7. Launches `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"` (unless `/nolaunch`).

What it does **not** do:

- No HTTP/HTTPS/downloader/updater, no `WebClient`/`HttpClient`/`Invoke-WebRequest`.
- No shell commands, no PowerShell, no registry writes, no services, no scheduled tasks, no startup
  entries, no admin elevation.
- Does not read, copy, modify or delete `%APPDATA%\exodus`, `%LOCALAPPDATA%\exodus`, or any real
  wallet data.
- Does not install Node.js, npm, Git or anything else.
- The only URL in the whole installer is a clickable "Source code, checksums & safety review" link
  that opens `https://github.com/junoooo1/exodus-test` in your browser when you click it.

Verify the absence of network/process calls yourself:

```powershell
Select-String -Path installer\ExodusTestSetup.cs -Pattern 'HttpClient|WebClient|WebRequest|Download|Process\.Start|Registry|StartInfo|https?://'
```

You should only see the `Process.Start` calls for the launched app / the clicked GitHub link and
the GitHub URL itself.

**Signature:** the release installer is **unsigned** (`Get-AuthenticodeSignature` = `NotSigned`),
because there is no paid code-signing certificate. Windows SmartScreen may warn. That is why the
SHA-256 and full source are published, and why the manual source install exists.

---

## 4. Every change made to the copied Exodus app

`tools/patch-copy.js` is the authoritative list. In short:

| File | Change |
| --- | --- |
| `src/app/main/index.js` | Prepends `require("./sim-main.js");` |
| `src/app/ui/index.js` | Exposes `globalThis.__exodusWebpackRequire`; awaits `globalThis.__exodusTestHydrate()` before first React render; relaxes only balance/fee/validation checks in the native Send flow (marked `/*EXODUS_TEST_SEND_FREE:...*/`); adds `"litecoin"` to the network-badge icon list (`/*EXODUS_TEST_BADGE:LTC*/`); adds portfolio delete relaxation; forces simulated fiat Buy/Sell availability (`/*EXODUS_TEST_FIAT_AVAILABLE*/`), guards fiat store reducers against empty/location-blocked data (`/*EXODUS_TEST_FIAT_GUARD:ASSETS|CONFIG|COUNTRIES|ORDERS|USER*/`) and disables fiat atom observers (`/*EXODUS_TEST_FIAT_GUARD:NO_ATOM_OBSERVERS*/`); re-renders the allocation donut when dataset/assets/active wallet/balance/incoming state changes (`/*EXODUS_TEST_DONUT_UPDATE*/`); disables the native market-history currency-change observer so simulated converted history maps persist (`/*EXODUS_TEST_MARKETHISTORY_NO_CURRENCY*/`). Native Buy presets and limits are left untouched |
| `src/static/exodus-prod.html` | Loads `sim/sim.css` and `sim/sim.js` before `exodus-prod.js` |
| `package.json` | Renames product to "Exodus Test", updates description |
| Added by `patch-copy.js` (gitignored, generated per build) | `src/app/main/sim-embedded-token.dat` (AES-256-GCM ciphertext envelope) and `src/app/main/sim-embedded-key.js` (four XOR shares of the random data key). Never committed to the repo; generated only inside the app copy from `build-cache/embedded-github-token.txt` or `EXODUS_TEST_EMBEDDED_GITHUB_TOKEN`. |

Each relaxation in the Send flow is a narrow validity check; address validation, zero-amount
checks and fee loading stay intact, and the final send confirmation is intercepted by `sim.js`
and turned into a local simulated transaction. Renderer network requests are blocked, so no real
transaction can be broadcast.

Search for the patch markers in the UI bundle to confirm there are no others:

```powershell
Select-String -Path install\resources\app\src\app\ui\index.js -Pattern 'EXODUS_TEST_' -AllMatches | ForEach-Object { $_.Matches.Value } | Group-Object | Select-Object Count,Name
```

Patched file hashes (v1.3.4):

```text
src/app/main/index.js          d15f9402ce7403547cbf79b331bf2a7dda76c86246bfad17c320d61d35aaab5d
src/app/ui/index.js            c6aab1448ff930845d95f6f1b0b31863a74ad86297c5c1e013acbe9912846b4b
src/static/exodus-prod.html    a89ce748cf416b256589700e2d69ffe31478e1f7058a0d9a9b1be0cce6223b49
package.json                   c424e3519a7676020ced55beafc5577f8f1baec922b5e3a797736a204ff04932
src/app/main/sim-main.js       796c512f5dd7df4fe211d674d1f3e5926889f13c69f3e00211cb8a6152e578dd
src/app/main/sim-updater.js    af687509efb13e6e80113610606f1556e695ac81ecbd7592e44757df701f4cbd
src/static/sim/sim.js          197777796bcfe7b010bac1504dc3bc2cfa01ec32c769d77b5d7c7a05ea10b920
src/static/sim/sim.css         098979ea99552ba0764bbe623377a8287ec2e3bd2d09282af7e6024cbee74394
src/app/main/app-version.json  efb82793f5998969d84723cb29bb88d637b961875c3e0e8f54aa6470a3fb5bfc
```

Check them:

```powershell
Get-FileHash install\resources\app\src\app\main\index.js,
             install\resources\app\src\app\ui\index.js,
             install\resources\app\src\static\exodus-prod.html,
             install\resources\app\package.json,
             install\resources\app\src\app\main\sim-main.js,
             install\resources\app\src\app\main\sim-updater.js,
             install\resources\app\src\app\main\app-version.json,
             install\resources\app\src\static\sim\sim.js,
             install\resources\app\src\static\sim\sim.css -Algorithm SHA256 | Format-Table Hash,Path -AutoSize
```

---

## 5. Network activity

Everything this project sends over the network:

| Where | Target | Why |
| --- | --- | --- |
| `sim-main.js` (main process only) | `api.coingecko.com` — `/api/v3/coins/markets` | Primary spot prices / 24h change / sparklines |
| `sim-main.js` | `api.coinpaprika.com` — `/v1/tickers` | Fallback tickers |
| `sim-main.js` | `api.binance.com` — `/api/v3/ticker/24hr`, `/api/v3/klines` | Bulk tickers and real historical candles |
| `sim-main.js` | `open.er-api.com` — `/v6/latest/USD` | Live USD → local fiat exchange rates for simulated Buy/Sell limits; cached in `exodus-sim\fiat-fx.json`, refreshed on launch, focus and every 30 minutes (network only when older than 6 hours) |
| `sim-main.js` (only when GitHub peer sync is enabled) | `api.github.com` — `/repos/junoooo1/exodus-test-registry/contents/...` | Private hashed peer registry: publish hashed peer record, read tracked peers, deliver/clean up hashed transfer files (hashes, recipient proof and sealed sender-address ciphertext). Disable with `EXODUS_TEST_GITHUB_SYNC=0`. |
| `sim-updater.js` (main process) | `github.com`, `api.github.com` | Automatic update feed `releases/latest/download/update-feed.json` checked about every minute while running (and at startup/focus), plus platform asset downloads (HTTPS, size + SHA-256 verified before auto-apply) |
| Installer UI link (only if clicked) | `https://github.com/junoooo1/exodus-test` | Opens the repo in your browser |
| Simulated fiat bridge stubs | `fiat.a.exodus.io`, `sim.exodus.test/widget?orderId=` | Stub endpoints returned from bridge methods; renderer network requests are cancelled so they are never fetched |

- No accounts, analytics, telemetry, crash reporting, ads or remote control.
- Renderer requests (`http://`, `https://`, `ws://`, `wss://` in any Electron session) are
  cancelled by `blockNetwork()` via `session.webRequest.onBeforeRequest`.
- The IPC handlers reject calls whose sender URL is not `file:`.
- Cached responses live only in `<datadir>\exodus-sim\market-cache.json`, `history-cache.json`,
  `fiat-fx.json` (exchange rates) and `network-cache.json` (hashed peer records, remote self SHA,
  processed transfer IDs — no raw addresses).
- Peer sync also writes the same hashed peer record to the local relay folder and, if enabled, to
  the private registry repo. Transfer files carry only address hashes, a recipient proof and the
  AES-256-GCM-sealed sender address (decryptable only with the recipient's raw address); raw
  receive addresses stay in `<datadir>\exodus-sim\identity.json`. A GitHub token saved from the
  in-app token box stays in `<datadir>\exodus-sim\github-token.txt` and is never uploaded. In
  v1.3.2 and newer builds the built-in token is stored encrypted in the installed app
  (`resources\app\src\app\main\sim-embedded-token.dat` + `sim-embedded-key.js`, generated at build
  time and gitignored), decrypted only in memory in the main process, and never exposed to the
  renderer or written to `userData` in plaintext.

Find endpoints yourself:

```powershell
Select-String -Path sim-source\src\app\main\sim-main.js,sim-source\src\static\sim\sim.js,installer\ExodusTestSetup.cs -Pattern 'https?://|ws://|wss://' -AllMatches | ForEach-Object { $_.Matches.Value } | Sort-Object -Unique
```

---

## 6. Filesystem and privacy

| Path | What happens |
| --- | --- |
| `%LOCALAPPDATA%\Programs\ExodusTest\` | Installed app files (written by the installer), including the encrypted built-in token files under `resources\app\src\app\main\sim-embedded-*` |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\simulation.json` | Your simulated holdings/transactions |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\identity.json` | Your local peer identity, editable display name and raw receive addresses (kept local, never uploaded) |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\github-token.txt` | GitHub token saved from the in-app token box (local only, never logged/uploaded) |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\network-cache.json` | Cached hashed peer records, remote self SHA and processed transfer IDs |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\market-cache.json`, `history-cache.json`, `fiat-fx.json` | Cached public market data and live exchange rates |
| `%APPDATA%\ExodusTest\relay\` | Shared same-PC relay: hashed peer records and transfer inboxes (address hashes, recipient proof and sealed sender-address ciphertext; override with `EXODUS_TEST_RELAY_DIR`) |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus.wallet\` | The test copy's own dummy profile |
| `%APPDATA%\exodus` / `%LOCALAPPDATA%\exodus` | **Never opened or modified by Exodus Test.** The original installation is only read (hashed/copied) if you choose the manual source build, and you can see that in `tools/extract-copy.js` |
| Desktop + Start Menu `Exodus Test.lnk` | Created by the installer; delete them to uninstall |

Isolation guard (`assertIsolated()` in `sim-main.js`): the app exits with code 2 if `--datadir`
does not contain `ExodusTest` or if it resolves to the original Exodus data folder. The installed
app/shortcuts always pass `--datadir="%LOCALAPPDATA%\ExodusTest\userData"`.

Dev-only note: setting the environment variable `EXODUS_TEST_DEBUG_PORT` enables Electron remote
debugging on `127.0.0.1:<port>` for testing. It is off unless you set it yourself.

---

## 7. What was checked before publishing

- [x] Silent install test: `ExodusTest-Setup.exe /silent /nolaunch` → exit code 0; installed
      400.1 MB to the default path; both shortcuts created with target
      `ExodusTest.exe --datadir="...\ExodusTest\userData"`; test install removed afterwards.
- [x] Launch test: installed `ExodusTest.exe` started with a separate test `--datadir`; the window
      titled **EXODUS 26.12.14** appeared (first-run "Funds at Risk / Back up your wallet" screen,
      which is the original Exodus welcome screen). Process stopped and test data removed.
- [x] Zero-start test (rebuilt v1.0.0 asset): a brand-new `--datadir` started with 0 holdings and
      0 transactions (`exodus-sim/simulation.json`: `"holdings": {}`, `"transactions": []`), and
      pressing **Insert** opened the Add Transaction / Balances panel. The example screenshots in
      `docs/screenshots/` were taken from a separate seeded test profile, which was deleted
      afterwards. The rebuilt `v1.0.0` release asset replaced the earlier build in place.
- [x] Original `%APPDATA%\exodus` and `%LOCALAPPDATA%\exodus` untouched throughout.
- [x] Repository/app source scanned for personal paths, tokens, keys, seed files, logs, `.bak`
      leftovers and test profiles: none found. (Expected matches are normal minified crypto code
      inside the official Exodus bundle and the opt-in `EXODUS_TEST_DEBUG_PORT` variable.)
- [x] `sim-source/` files are byte-identical to the copies in `install/resources/app/`.
- [x] `installer/release-manifest.json` hashes match the built release exe, payload zip and
      patched files.
- [x] `tools/verify-release.ps1` passed all 48 checks against the rebuilt `v1.3.4` setup exe and `ExodusTest-1.3.4-arm64-mac.zip` (including AES-256-GCM decryption of the embedded token in both artifacts; value never printed).
- [x] v1.3.4 updater cadence check (temp data folder, mocked electron module and captured timers, read-only real feed fetch): `start()` scheduled the startup check at 5000 ms and the repeating check every 60000 ms (one minute, not 4 hours); focus checks were throttled 30 s after the last check and triggered a new check 61 s after it; auto-download and auto-apply env defaults were on and `scheduleApply()` is called once a download is ready (10/10 passed).
- [x] Simulated Buy/Sell (v1.3.1, temp instances): Buy/Sell exposes all 238 assets (196 crypto + 42 fiat); USD max Buy is 29,850.00 and converts in every local currency (e.g. SEK 313,821.17 at live SEK 10.513272, EUR 27,954.41, GBP 23,406.94); forced live FX refresh updates limits immediately and writes `fiat-fx.json`; the Buy page shows $100/$500/max ($29,850) with no "not available in your location" alert and no `#xt-fiat-close` pill.
- [x] GitHub token box and peer sending (v1.3.1, temp instance with GitHub sync disabled): saving a fake token writes `github-token.txt`, reports `GitHub token rejected` (HTTP 401), Test Token fails, Clear Token removes the file and resets status; unknown-recipient `addTx` statuses and the native warning dialog were verified in the test build.
- [x] v1.3.2 embedded-token probe (temp profile, no saved/env token, nonexistent test branch so the registry was not written): `testGithubAuth` returned `ok: true`, `canPush: true`, `authSource: "embedded"`, `login: "junoooo1"`; network snapshot showed `embeddedTokenPresent: true`, `tokenFilePresent: false`, `envTokenPresent: false`; diagnostics showed `built-in app token`. No token file or plaintext token was written.
- [x] v1.3.2 Insert panel check (same temp profile): opened Simulation Studio, switched to Tools & Backup, confirmed the Exodus Test People card, token box, sync pills and diagnostics are present, and `Tracked Exodus Test users`, `#xt-peer-list`, `#xt-peer-count` and `.xt-peer-person` are absent from the DOM.
- [x] v1.3.2 Buy UI check (fresh temp profile clones for USD, EUR, SEK): native Buy presets stay `$100 | $500 | MAX` for USD (first preset becomes `MIN` with the converted minimum when it exceeds 100 local units, e.g. SEK 315.40); simulating typed `30.00` (USD), `28.09` (EUR) and `315.40` (SEK) is accepted with a fee-adjusted quote, while below-minimum (`15.00`) and above-maximum (`30,148.50`, `28,233.95`, `316,959.38`) show the native validation errors and disable Continue; limits matched live FX (`30/29,850` USD, `28.09/27,954.41` EUR, `315.40/313,821.17` SEK).
- [x] v1.3.2 instant Buy load (fresh temp clone, captured at +1.5s/+3s/+5s): all 238 fiat assets were already loaded on first open, with `$100 | $500 | MAX` and a live quote (`1 BTC ≈ $47,192.30 USD (Includes fee)`) instead of fallback values or a delayed panel.
- [x] v1.3.2 display currency and donut check (temp profile): display-currency probe passed for all 42 fiat codes (converted simulated balances, prices, charts, history and Buy/Sell limits), and the Portfolio allocation donut rendered a colored allocation circle for real single-asset and small-value portfolios.
- [x] v1.3.3 native Staking check (fresh temp profile clones, stock `/earnRewards` UI only, no overlay): all 8 dashboard cards enabled with APYs (Aptos 6.80%, Cardano 2.80%, Cosmos 15.58%, Injective 11.84%, Kava 13.41%, Polygon 4.20%, Solana 7.40%, Tezos 5.20%); stake, claim reward (Cosmos/Injective/Kava/Polygon), auto-compound (Solana/Aptos), partial/full unstake, native auto-restake toggle (Cosmos/Injective/Kava), pending unbonding and maturity via state import, automatic release (Cosmos/Injective/Kava) or native Withdraw (Solana/Polygon/Aptos), immediate credit (Cardano/Tezos), balances, events and native History rows all verified end-to-end.
- [x] v1.3.3 Polygon staking History check: a 100 MATIC stake, tiny reward claim, 100 MATIC unstake and native Withdraw produced History rows `Staked 100MATIC`, `Received Rewards +0.00000073MATIC` (previously filtered as dust), `Unstaked 100MATIC` and `Unstaking Complete +100MATIC`, with final holdings `500.00000073 MATIC`, empty pending list and a `withdraw` staking event.
- [x] v1.3.3 native staking validation check: below-minimum amounts show the native inline message and open the native `Amount too low` dialog (0.5 SOL: `The minimum amount to stake is 1.003 SOL.`; 0.001 ATOM: `The minimum amount to stake is 0.01 ATOM.`), dismissed with OK; over-balance amounts (`9,999 SOL`, `99,999 ATOM`) show the native `Not Enough SOL/ATOM` message with the submit button disabled; with nothing staked the asset page shows only the Stake form (no Claim/Unstake tabs) and no errors; a valid amount (2 SOL, 100 ATOM) enables the button and opens the native confirm dialog.
- [x] v1.3.3 staking reload persistence check: after a renderer reload, pending Solana unbonding (2 SOL, ~2 days), Cosmos staking (100 ATOM, auto-restake on via localStorage, `Your ATOM is Restaking` claim tab), dashboard staking balance/APY, History rows and original state-file timestamps were preserved.
- [x] v1.3.3 staking backup check (temp profile, Studio Tools > Export Backup): the exported JSON (2,849 bytes) contained `staking` (60 ATOM), `unstaking` (Solana 2.00000002 `auto:false`, Cosmos 40 `auto:true`) and 5 `stakingEvents`; after Reset (empty holdings/staking/unstaking) and Import, both pending entries with their timestamps, Cosmos staked balance, active auto-restake (`Your ATOM is Restaking`) and Solana deactivating state were restored. Matured Cosmos import released 40 ATOM automatically (holdings 900 → 940, pending Cosmos removed); matured Solana import showed `READY TO CLAIM` and native Withdraw credited 2.00000002 SOL (holdings 10.5 → 12.50000002, `withdraw` event, empty pending); History showed `Unstaking Complete +2SOL`, `Unstaked 40ATOM`, `Staked 100ATOM` and related rows; a legacy backup without `unstaking`/`stakingEvents` imported cleanly (`holdings.bitcoin = 1`, normalized empty staking maps).
- [x] v1.3.3 Confirmed toast check (temp profile, pending peer BTC and own-address ETH transactions): the native top-right toasts showed `Receiving... 0.015 BTC` / `Receiving... 1.25 ETH` while pending and then `Confirmed 0.015 BTC` / `Confirmed 1.25 ETH`; no toast contained the raw sender address, holdings stayed `1.015 BTC` / `6.25 ETH` (no double credit), and expanding the History row showed `From bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh`.
- [x] v1.3.1/v1.3.2 live Mac ↔ Windows check: the Mac profile (`xt_f7d8363bec784114`, "exodus") published its hashed peer record to the private registry and its transfer landed on Windows with `peerDelivery: delivered`, `peerChannel: github`, processed into the pending transaction flow. macOS also ran the GUI successfully on a real Apple Silicon Mac.
- [x] macOS git auth path: `resolveGithubAuth` returns before any `/usr/bin/git` spawn on Darwin, so no Command Line Developer Tools prompt is triggered.
- [x] Installer signature checked: `NotSigned` (see below).
- [x] No code-signing certificate and no antivirus scan result are claimed. Windows Defender on
      the build machine was disabled (`AntivirusEnabled=False`), so **no AV scan was performed**.
      Use <https://www.virustotal.com> if you want a multi-engine opinion, and remember that
      unsigned/new/niche executables and bundled wallet apps often trigger heuristic warnings.
      The macOS app is ad-hoc signed and not notarized; macOS Gatekeeper will warn on first launch.

**Not tested / known caveats:**

- Only Windows 10/11 x64 was tested, with Exodus Desktop 26.12.14 as the base. Other Exodus
  versions are not supported by the source-build patch hooks.
- The UI bundle and most original Exodus code are minified third-party code; this project only
  reviews/diffs its own patches. Original Exodus behavior/privacy is outside this project's control.
- The bundled official Exodus files are proprietary to Exodus Movement / their licensors. This is
  an unofficial project, not affiliated with or endorsed by Exodus. If a rights holder asks for
  removal of bundled files, we will comply.
- Rebuilding from source will usually produce a different SHA-256 than the release (zip
  timestamps/compiler metadata differ). Compare behavior/source, not just hashes.
- AI-generated code can contain bugs or unknown issues. Use for simulation/education only.
- macOS Apple Silicon (arm64) is cross-built and statically verified on Windows (ZIP structure, Unix
  symlinks/modes, arm64 Mach-O, Info.plist, CodeResources seals, 805 byte-identical app files), and
  has been confirmed working on a real Apple Silicon Mac (GUI launch, registry peer publish and live
  Mac ↔ Windows transfer delivery). It stays ad-hoc signed and not notarized; users must right-click
  Open and strip quarantine on first launch.
- The built-in GitHub token in v1.3.2 and newer builds is encrypted at rest inside the app bundle, but because the
  app decrypts it unattended, the key shares ship inside the bundle as well. Treat this as
  protection against plaintext/casual extraction, not a guarantee against a determined reverse
  engineer; keep the PAT scoped to `junoooo1/exodus-test-registry` with Contents: Read and write.
- Staking in v1.3.3 and newer is simulated only: the native Staking UI reads and updates simulated balances, positions and History; nothing is signed, broadcast or staked on a real blockchain. Pending unbonding periods use simulated clock timestamps (2/4/14/21 days) and can be completed by waiting or by editing `simulation.json` and importing it. Auto-restake toggles are stored in renderer `localStorage`, so they are per-profile and are not included in Export Backup.
- v1.2.0's updater module never initialized; v1.2.0 users must install v1.3.0 or newer (e.g. v1.3.4) manually once. v1.3.0, v1.3.1, v1.3.2 and v1.3.3 clients auto-update to v1.3.4 on Windows and macOS; v1.3.4 and newer check the feed every minute and auto-apply verified updates (the app restarts itself while keeping data). The automatic update still requires the app to be running and, on macOS, installed in a writable folder such as `/Applications`.

---

## 8. Verify the release payload without running it

PowerShell can inspect the embedded `payload.zip` resource without executing the installer:

```powershell
# 1. Confirm the file hash and size
Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256
(Get-Item .\ExodusTest-Setup.exe).Length

# 2. List embedded resource names (payload.zip should be the embedded resource)
$asm = [System.Reflection.Assembly]::LoadFile((Resolve-Path .\ExodusTest-Setup.exe))
$asm.GetManifestResourceNames()
```

(Loading the assembly as a .NET assembly for reflection does not run `Main.`)

If you want to extract the payload yourself: use a tool such as 7-Zip or a small .NET/Python
script to dump the `payload.zip` resource, check its SHA-256 against
`embedded_payload_zip_sha256` in `installer/release-manifest.json`
(`312cb3bf4483073069ba973ce16acc9c5dbe18480c1ca4aa0a9f54f7945a2948` for v1.3.4), unzip it, and
compare its `resources\app` with `install/resources/app` in this repository. Release payloads also
contain the two gitignored build-time generated encrypted token files
(`src/app/main/sim-embedded-token.dat` and `src/app/main/sim-embedded-key.js`), verified without
printing the token by `node tools\check-embedded-token.js <dat> <key.js>`.

For macOS verification:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -MacZip .\dist\ExodusTest-1.3.4-arm64-mac.zip
```

This checks the macOS arm64 ZIP for: 1531 entries (1074 files, 443 dirs, 14 symlinks with mode 0120755),
arm64 Mach-O executable, Info.plist content (Exodus Test, ExodusTest, bundle ID,
version 1.3.4, minimum macOS 12.0, ElectronAsarIntegrity removed, default_app.asar removed), 4 helper
app CodeResources seals, 805 byte-identical app files in mode 0644 (803 public + 2 encrypted token
files), README-Mac.txt with Cmd+K, the encrypted token check, and the `update-feed.json` +
`SHASUMS256.txt` consistency.

---

## 9. If you don't trust prebuilt executables

Use the **manual install from source** in the README:
[Manual install from source (Node.js 22.12+ and npm)](README.md#manual-install-from-source-nodejs-2212-and-npm).

In short: install Node.js 22.12+ and official Exodus Desktop 26.12.14, then run:

```powershell
git clone https://github.com/junoooo1/exodus-test.git
cd exodus-test
npm install
npm run extract
npm run patch
npm run launch        # or: npm run installer  → builds your own dist\ExodusTest-Setup.exe
```

The extractor only reads/copies your official Exodus install; it never modifies it. Your real
wallet data (`%APPDATA%\exodus`) is never opened. You can read every file in this repo and every
patch in `tools/patch-copy.js` before running anything.

---

## 10. Reporting / responsible use

- Found a real security issue? Open a GitHub issue at
  <https://github.com/junoooo1/exodus-test/issues> with details (do not include real seeds/keys).
- Never enter a real seed phrase, recovery words or real password into Exodus Test.
- Do not use this project to scam, impersonate Exodus or fake payment proofs.
- **No RATs, no stealer, no keylogger.** Don't buy, install or spread RATs or prebuilt binaries
  from strangers. If someone sent you a modified copy, delete it and scan your PC. More in
  [SECURITY.md](SECURITY.md).