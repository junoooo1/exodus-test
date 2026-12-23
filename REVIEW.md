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
| Release hash | `Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256` | `614814ae8048ef7889ba2405af2d2bb91f97e625837c9b3175a4645f6c68536c` (release `v1.0.0`) |
| Installer source | `installer/ExodusTestSetup.cs` | Plain C# WinForms bootstrapper; no network code, no downloader |
| Installer build | `installer/build.ps1` | Zips `install\` into `payload.zip`, compiles the C# with Windows' built-in `csc.exe` |
| Simulation layer | `sim-source/src/app/main/sim-main.js` | Main-process state, isolation guard, network blocking, price APIs |
| Renderer UI | `sim-source/src/static/sim/sim.js` + `sim.css` | Add Transaction dialog, balances, USD conversion, store hydration |
| Patch list | `tools/patch-copy.js` | Every edit made to the copied Exodus files, each with a marker comment |
| Full app source | `install/resources/app/` | The complete 801-file patched app source that ships inside the installer |
| Hashes manifest | `installer/release-manifest.json` | Release size/hash, payload hash, base `app.asar` hash, patched-file hashes |
| One-command check | `tools/verify-release.ps1` | Checks a setup exe + its embedded payload against this repo without running it |

Quick hash check (PowerShell):

```powershell
Get-FileHash .\ExodusTest-Setup.exe -Algorithm SHA256 | Format-List
(Get-Item .\ExodusTest-Setup.exe).Length   # 190590976 bytes for v1.0.0
```

If the hash or size does not match, **do not run it**. Download it again from the official
[Releases page](https://github.com/junoooo1/exodus-test/releases/latest), or use the
[manual source install](README.md#manual-install-from-source-nodejs-2212-and-npm).

Or run the bundled checker, which reads the exe as data without running it and compares it with
this repo (needs the cloned repo):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -Setup .\ExodusTest-Setup.exe
```

It checks the exe hash/size, the embedded `payload.zip` hash, all 801 files in the payload against
`install/resources/app`, the three `sim-source/` files, RAT-style API names in the project code and
the network hosts referenced in the code. Expected result: 14 `[PASS]` lines and exit code 0.

---

## 2. What shippable code exists

Exodus Test is built from three kinds of files:

### A. Project code written for this project (small, plain source)

| File | Lines / size | Purpose |
| --- | --- | --- |
| `sim-source/src/app/main/sim-main.js` | ~5,022 lines, 192 KB | Main-process simulation layer: state, prices, network blocking, IPC, private hashed peer registry, sealed peer transfers and deferred delivery |
| `sim-source/src/static/sim/sim.js` | ~11,220 lines, 470 KB | Renderer UI, native Redux store hydration, fee bridge, native Send bridge (sending screen, Sent dialog), notifications and peer card |
| `sim-source/src/static/sim/sim.css` | ~6,083 lines, 152 KB | Styles for the dialog/panel, peer card and native Send bridge |
| `installer/ExodusTestSetup.cs` | 346 lines, 14 KB | Standalone installer (`ExodusTest-Setup.exe`) |
| `installer/build.ps1` | 80 lines, 3 KB | Builds the standalone installer |
| `tools/extract-copy.js` | 114 lines, 4 KB | Read-only copy of your installed Exodus into `install\` |
| `tools/patch-copy.js` | 255 lines, 12 KB | Applies the small patches to the isolated copy |
| `tools/verify-release.ps1` | 263 lines, 11 KB | Checks a setup exe + payload against this repo without running it |
| `tools/*.ps1`, `tools/*.js` | small helpers | Shortcut, launch and QA/screenshot helpers |

`sim-source/` is the canonical copy; `install/resources/app/` contains identical copies of these
three added files (verify with `Get-FileHash`). None of this code is obfuscated or packed.

### B. Patched official Exodus application source (760+ files, 76 MB)

`install/resources/app/` is the unpacked contents of Exodus Desktop **26.12.14**'s `app.asar`
(the original archive's SHA-256 is
`99118da7169a345f79cbff8c909181a1ab15b5e3af127daff754e47bed41d9df`, 76,170,746 bytes) with the
small patches below applied. Most of it is Exodus' own bundled/minified code and UI assets
(SVG/PNG/fonts/GIFs). It is committed so you can diff/audit everything that ships in the installer.

The only changed/added files are in `tools/patch-copy.js` and listed in section 4.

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
2. Refuses to continue if a process named `ExodusTest` is already running.
3. Extracts its embedded `payload.zip` resource (the compressed `install\` folder) to a temp file,
   unzips it into the install folder, deletes the temp zip.
4. Checks that `ExodusTest.exe` exists after extraction.
5. Creates `%LOCALAPPDATA%\ExodusTest\userData` and two shortcuts:
   - `%USERPROFILE%\Desktop\Exodus Test.lnk`
   - `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Exodus Test.lnk`
   Both point to `...\ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"`.
6. Launches `ExodusTest.exe --datadir="%LOCALAPPDATA%\ExodusTest\userData"` (unless `/nolaunch`).

What it does **not** do:

- No HTTP/HTTPS/downloader/updater, no `WebClient`/`HttpClient`/`Invoke-WebRequest`.
- No shell commands, no PowerShell, no registry writes, no services, no scheduled tasks, no startup
  entries, no admin elevation.
- Does not read, copy, modify or delete `%APPDATA%\exodus`, `%LOCALAPPDATA%\exodus`, or any real
  wallet data.
- Does not install Node.js, npm, Git or anything else.
- The only URL in the whole installer is a clickable “Source code, checksums & safety review” link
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
| `src/static/exodus-prod.html` | Loads `sim/sim.css` and `sim/sim.js` before `exodus-prod.js` |
| `src/app/ui/index.js` | Exposes `globalThis.__exodusWebpackRequire`; awaits `globalThis.__exodusTestHydrate()` before first React render; relaxes **only** balance/fee/validation checks in the native Send flow (marked `/*EXODUS_TEST_SEND_FREE:...*/`); adds `"litecoin"` to the network-badge icon list (`/*EXODUS_TEST_BADGE:LTC*/`) |
| `package.json` | Renames product to “Exodus Test”, updates description |
| added | `src/app/main/sim-main.js`, `src/static/sim/sim.js`, `src/static/sim/sim.css` |

Each relaxation in the Send flow is a narrow validity check; address validation, zero-amount
checks and fee loading stay intact, and the final send confirmation is intercepted by `sim.js`
and turned into a local simulated transaction. Renderer network requests are blocked, so no real
transaction can be broadcast.

Search for the patch markers in the UI bundle to confirm there are no others:

```powershell
Select-String -Path install\resources\app\src\app\ui\index.js -Pattern 'EXODUS_TEST_' -AllMatches | ForEach-Object { $_.Matches.Value } | Group-Object | Select-Object Count,Name
```

Patched file hashes (current source; the shipped v1.1.0 release hashes are recorded in
`installer/release-manifest.json` and will change with the next installer build):

```text
src/app/main/index.js          92d90cbd4e32ec8bfd76b57b0083059f8bd2831b3c69b3a25d4011909d8dec0e
src/static/exodus-prod.html    a89ce748cf416b256589700e2d69ffe31478e1f7058a0d9a9b1be0cce6223b49
package.json                   c424e3519a7676020ced55beafc5577f8f1baec922b5e3a797736a204ff04932
src/app/main/sim-main.js       3bf5e559309d5de9cb501e604d5a1ef5a88c03ffe33849db0d632aff16b17e33
src/static/sim/sim.js          b3f561b39eba307d75741ca56de941c5a088410840b4b663f367a93e80cf2394
src/static/sim/sim.css         f9a67f9fb4adb3f592100a9b40ac604acea296ad5904f034de40cce908833a35
```

Check them:

```powershell
Get-FileHash install\resources\app\src\app\main\index.js,
             install\resources\app\src\static\exodus-prod.html,
             install\resources\app\package.json,
             install\resources\app\src\app\main\sim-main.js,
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
| `sim-main.js` (only when GitHub peer sync is enabled) | `api.github.com` — `/repos/junoooo1/exodus-test-registry/contents/...` | Private hashed peer registry: publish hashed peer record, read tracked peers, deliver/clean up hashed transfer files (hashes, recipient proof and sealed sender-address ciphertext). Disable with `EXODUS_TEST_GITHUB_SYNC=0`. |
| Installer UI link (only if clicked) | `https://github.com/junoooo1/exodus-test` | Opens the repo in your browser |

- No accounts, analytics, telemetry, crash reporting, ads or remote control.
- Renderer requests (`http://`, `https://`, `ws://`, `wss://` in any Electron session) are
  cancelled by `blockNetwork()` via `session.webRequest.onBeforeRequest`.
- The IPC handlers reject calls whose sender URL is not `file:`.
- Cached responses live only in `<datadir>\exodus-sim\market-cache.json`, `history-cache.json` and
  `network-cache.json` (hashed peer records, remote self SHA, processed transfer IDs — no raw addresses).
- Peer sync also writes the same hashed peer record to the local relay folder and, if enabled, to
  the private registry repo. Transfer files carry only address hashes, a recipient proof and the
  AES-256-GCM-sealed sender address (decryptable only with the recipient's raw address); raw
  receive addresses stay in `<datadir>\exodus-sim\identity.json`.
- The original Exodus app code inside the copy may still contain its own dormant update/network
  code, but its renderer network is blocked and the simulation does not invoke Exodus' network
  services. Everything loaded at startup is in `sim-main.js` / `sim.js`.

Find endpoints yourself:

```powershell
Select-String -Path sim-source\src\app\main\sim-main.js,sim-source\src\static\sim\sim.js,installer\ExodusTestSetup.cs -Pattern 'https?://|ws://|wss://' -AllMatches | ForEach-Object { $_.Matches.Value } | Sort-Object -Unique
```

---

## 6. Filesystem and privacy

| Path | What happens |
| --- | --- |
| `%LOCALAPPDATA%\Programs\ExodusTest\` | Installed app files (written by the installer) |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\simulation.json` | Your simulated holdings/transactions |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\identity.json` | Your local peer identity, editable display name and raw receive addresses (kept local, never uploaded) |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\network-cache.json` | Cached hashed peer records, remote self SHA and processed transfer IDs |
| `%LOCALAPPDATA%\ExodusTest\userData\exodus-sim\market-cache.json`, `history-cache.json` | Cached public market data |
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
      titled **EXODUS 26.12.14** appeared (first-run “Funds at Risk / Back up your wallet” screen,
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
- [x] `tools/verify-release.ps1` passed all 14 checks against the rebuilt `v1.0.0` setup exe
      (installed size/hash, payload hash, 801/801 byte-identical app files, source scans).
- [x] Installer signature checked: `NotSigned` (see below).
- [x] No code-signing certificate and no antivirus scan result are claimed. Windows Defender on
      the build machine was disabled (`AntivirusEnabled=False`), so **no AV scan was performed**.
      Use <https://www.virustotal.com> if you want a multi-engine opinion, and remember that
      unsigned/new/niche executables and bundled wallet apps often trigger heuristic warnings.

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

(Loading the assembly as a .NET assembly for reflection does not run `Main`.)

If you want to extract the payload yourself: use a tool such as 7-Zip or a small .NET/Python
script to dump the `payload.zip` resource, check its SHA-256 against
`embedded_payload_zip_sha256` in `installer/release-manifest.json`
(`039d7bdc3c97a1dbec4254bd0a2ebe292dfc7c848649038b7707816336dc3b93` for v1.0.0), unzip it, and
compare its `resources\app` with `install/resources/app` in this repository.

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
