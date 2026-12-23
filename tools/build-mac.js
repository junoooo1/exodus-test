'use strict';

/*
 * Builds the Apple Silicon (macOS arm64) Exodus Test app on Windows without
 * needing a Mac (uses the Windows rcodesign build for ad-hoc signing):
 *
 *   1. Downloads (once) and SHA-256 verifies Electron 41.0.3 darwin-arm64 from
 *      the official electron/electron GitHub release, plus rcodesign 0.29.0
 *      (apple-codesign) for ad-hoc signing.
 *   2. Extracts the Electron zip keeping the original Unix modes and symlink
 *      metadata (tools/zip-util.js), renames Electron.app -> ExodusTest.app,
 *      swaps in the patched app source (install/resources/app) and Exodus icon.
 *   3. Materializes the Electron symlinks as Windows junctions/hardlinks only
 *      for signing, signs the bundle ad-hoc with entitlements (JIT + library
 *      validation) and verifies the signatures/CodeResources.
 *   4. Walks the final signed bundle and writes dist/ExodusTest-<version>-arm64-mac.zip
 *      with real Unix symlink entries and executable mode bits, plus a short
 *      README-Mac.txt.
 *
 * The app is ad-hoc signed, NOT Developer ID signed or notarized (no Apple
 * certificate is available in this project). Users open it once via
 * right-click -> Open or strip the quarantine attribute.
 *
 * Usage: node tools/build-mac.js [--version 1.3.0] [--skip-patch]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawnSync } = require('child_process');
const { extractZip, writeZip } = require('./zip-util.js');

const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, 'build-cache');
const DIST = path.join(ROOT, 'dist');
const VERSION_FILE = path.join(ROOT, 'sim-source', 'src', 'app', 'main', 'app-version.json');
const PATCHED_APP = path.join(ROOT, 'install', 'resources', 'app');
const ICON_SRC = path.join(PATCHED_APP, 'src', 'static', 'icons', 'ICNS', 'exodus-icon.icns');

const ELECTRON_VERSION = '41.0.3';
const ELECTRON_ZIP_NAME = `electron-v${ELECTRON_VERSION}-darwin-arm64.zip`;
const ELECTRON_URL = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/${ELECTRON_ZIP_NAME}`;
const SHASUMS_NAME = `SHASUMS256-electron-v${ELECTRON_VERSION}.txt`;
const SHASUMS_URL = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/SHASUMS256.txt`;

const RCODESIGN_VERSION = '0.29.0';
const RCODESIGN_ZIP_NAME = `apple-codesign-${RCODESIGN_VERSION}-x86_64-pc-windows-msvc.zip`;
const RCODESIGN_URL = `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/${RCODESIGN_VERSION}/${RCODESIGN_ZIP_NAME}`;

const APP_NAME = 'ExodusTest.app';
const BUNDLE_ID = 'io.github.junoooo1.exodustest';
const PREFIX = 'Electron.app/';

// Files inside Electron.app that are renamed in ExodusTest.app.
const RENAMES = new Map([
  ['Contents/MacOS/Electron', 'Contents/MacOS/ExodusTest'],
  ['Contents/Resources/electron.icns', 'Contents/Resources/exodus.icns']
]);
const REMOVED = new Set(['Contents/Resources/default_app.asar']);

const ENTITLEMENTS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.allow-dyld-environment-variables</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
</dict>
</plist>
`;

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return null;
  return process.argv[i + 1] || null;
}
function has(name) { return process.argv.includes(name); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...(opts || {}) });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ' failed with exit status ' + r.status);
}

function downloadToFile(url, dest) {
  return new Promise((resolve, reject) => {
    const go = (u, redirects) => {
      let req;
      try {
        req = https.get(u, { headers: { 'user-agent': 'ExodusTest-MacBuilder/1.0' } }, res => {
          const code = res.statusCode || 0;
          if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
            res.resume();
            return go(new URL(res.headers.location, u).toString(), redirects - 1);
          }
          if (code !== 200) {
            res.resume();
            return reject(new Error('HTTP ' + code + ' for ' + u));
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const tmp = dest + '.download';
          const out = fs.createWriteStream(tmp);
          let received = 0;
          res.on('data', c => { received += c.length; });
          res.pipe(out);
          out.on('error', reject);
          res.on('error', reject);
          out.on('finish', () => out.close(err => {
            if (err) return reject(err);
            try {
              fs.rmSync(dest, { force: true });
              fs.renameSync(tmp, dest);
            } catch (e) { return reject(e); }
            console.log(`Downloaded ${path.basename(dest)} (${received} bytes)`);
            resolve();
          }));
        });
      } catch (err) {
        return reject(err);
      }
      req.on('error', reject);
    };
    go(url, 6);
  });
}

function findRcodesign() {
  const base = path.join(CACHE, 'rcodesign');
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    if (!fs.existsSync(dir)) continue;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) stack.push(p);
      else if (d.name.toLowerCase() === 'rcodesign.exe') return p;
    }
  }
  return null;
}

async function ensureInputs() {
  fs.mkdirSync(CACHE, { recursive: true });
  const electronZip = path.join(CACHE, ELECTRON_ZIP_NAME);
  const shasums = path.join(CACHE, SHASUMS_NAME);
  const rcZip = path.join(CACHE, RCODESIGN_ZIP_NAME);
  const rcSha = path.join(CACHE, RCODESIGN_ZIP_NAME + '.sha256');

  if (!fs.existsSync(shasums)) await downloadToFile(SHASUMS_URL, shasums);
  if (!fs.existsSync(electronZip)) await downloadToFile(ELECTRON_URL, electronZip);
  if (!fs.existsSync(rcZip)) await downloadToFile(RCODESIGN_URL, rcZip);
  if (!fs.existsSync(rcSha)) await downloadToFile(RCODESIGN_URL + '.sha256', rcSha);

  const electronExpected = (() => {
    for (const line of fs.readFileSync(shasums, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (m && m[2].trim() === ELECTRON_ZIP_NAME) return m[1].toLowerCase();
    }
    return null;
  })();
  if (!electronExpected) throw new Error('No SHA-256 entry for ' + ELECTRON_ZIP_NAME + ' in ' + shasums);
  const electronGot = sha256File(electronZip);
  if (electronGot !== electronExpected) {
    throw new Error(`Electron zip SHA-256 mismatch: expected ${electronExpected}, got ${electronGot}. Delete ${electronZip} and retry.`);
  }
  console.log('Electron zip verified:', ELECTRON_ZIP_NAME, electronGot);

  const rcExpected = (String(fs.readFileSync(rcSha, 'utf8')).match(/[0-9a-fA-F]{64}/) || [])[0];
  if (!rcExpected) throw new Error('No SHA-256 in ' + rcSha);
  const rcGot = sha256File(rcZip);
  if (rcGot !== rcExpected.toLowerCase()) {
    throw new Error(`rcodesign zip SHA-256 mismatch: expected ${rcExpected}, got ${rcGot}. Delete ${rcZip} and retry.`);
  }
  let rcodesign = findRcodesign();
  if (!rcodesign) {
    extractZip(rcZip, path.join(CACHE, 'rcodesign'));
    rcodesign = findRcodesign();
  }
  if (!rcodesign) throw new Error('rcodesign.exe not found after extracting ' + rcZip);
  console.log('rcodesign verified:', rcodesign);
  return { electronZip, rcodesign };
}

function setPlistString(plist, key, value) {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(<key>' + esc + '</key>\\s*<string>)([^<]*)(</string>)');
  if (!re.test(plist)) throw new Error('Info.plist key not found: ' + key);
  return plist.replace(re, (_, a, _old, c) => a + value + c);
}

function patchMainInfoPlist(appDir, version) {
  const file = path.join(appDir, 'Contents', 'Info.plist');
  let plist = fs.readFileSync(file, 'utf8');
  plist = setPlistString(plist, 'CFBundleDisplayName', 'Exodus Test');
  plist = setPlistString(plist, 'CFBundleExecutable', 'ExodusTest');
  plist = setPlistString(plist, 'CFBundleIdentifier', BUNDLE_ID);
  plist = setPlistString(plist, 'CFBundleName', 'Exodus Test');
  plist = setPlistString(plist, 'CFBundleShortVersionString', version);
  plist = setPlistString(plist, 'CFBundleVersion', version);
  plist = setPlistString(plist, 'CFBundleIconFile', 'exodus.icns');
  plist = plist.replace(/(<key>LSApplicationCategoryType<\/key>\s*<string>)[^<]*(<\/string>)/, '$1public.app-category.finance$2');
  if (!plist.includes('<string>public.app-category.finance</string>')) {
    throw new Error('Info.plist LSApplicationCategoryType not found');
  }
  // The integrity hash refers to Electron's default_app.asar, which we remove.
  plist = plist.replace(/\s*<key>ElectronAsarIntegrity<\/key>\s*<dict>[\s\S]*?<\/dict>\s*<\/dict>/, '');
  if (plist.includes('ElectronAsarIntegrity')) throw new Error('Failed to remove ElectronAsarIntegrity from Info.plist');
  fs.writeFileSync(file, plist, 'utf8');
  return plist;
}

function patchHelperInfoPlists(appDir) {
  const fwDir = path.join(appDir, 'Contents', 'Frameworks');
  const helpers = [];
  for (const name of fs.readdirSync(fwDir).sort()) {
    if (!name.endsWith('.app')) continue;
    const helperDir = path.join(fwDir, name);
    const plistPath = path.join(helperDir, 'Contents', 'Info.plist');
    const exeDir = path.join(helperDir, 'Contents', 'MacOS');
    const exes = fs.readdirSync(exeDir);
    if (exes.length !== 1) throw new Error('Expected one executable in ' + exeDir + ', found ' + exes.length);
    let plist = fs.readFileSync(plistPath, 'utf8');
    // Electron's helper Info.plists omit CFBundleExecutable. Adding it lets
    // rcodesign seal the helper .app bundle (with CodeResources), not just the
    // Mach-O executable.
    if (!plist.includes('<key>CFBundleExecutable</key>')) {
      if (!plist.includes('\t<key>CFBundleIdentifier</key>')) throw new Error('Unexpected helper Info.plist layout: ' + plistPath);
      plist = plist.replace('\t<key>CFBundleIdentifier</key>',
        '\t<key>CFBundleExecutable</key>\n\t<string>' + exes[0] + '</string>\n\t<key>CFBundleIdentifier</key>');
      fs.writeFileSync(plistPath, plist, 'utf8');
    }
    helpers.push(name);
  }
  return helpers;
}

function materializeSymlinks(appDir, links) {
  // link entries are relative to the app bundle (after Electron.app/).
  const pending = links.map(l => ({ rel: l.rel, target: l.linkTarget, mode: l.mode }));
  let guard = 0;
  while (pending.length) {
    if (++guard > 50) throw new Error('Could not materialize symlinks: ' + pending.map(l => l.rel).join(', '));
    let progress = false;
    for (let i = 0; i < pending.length; i++) {
      const l = pending[i];
      const linkAbs = path.join(appDir, ...l.rel.split('/'));
      const targetAbs = path.resolve(path.dirname(linkAbs), l.target);
      if (!fs.existsSync(targetAbs)) continue;
      fs.mkdirSync(path.dirname(linkAbs), { recursive: true });
      const st = fs.statSync(targetAbs);
      if (st.isDirectory()) fs.symlinkSync(targetAbs, linkAbs, 'junction');
      else fs.linkSync(targetAbs, linkAbs);
      pending.splice(i, 1);
      i--;
      progress = true;
    }
    if (!progress) throw new Error('Unresolved symlink targets: ' + pending.map(l => `${l.rel} -> ${l.target}`).join(', '));
  }
}

function signWithRcodesign(rcodesign, buildDir, appDir, helpers) {
  const entFile = path.join(CACHE, 'entitlements.plist');
  fs.writeFileSync(entFile, ENTITLEMENTS_XML, 'utf8');
  const entRel = path.relative(buildDir, entFile);
  if (!entRel || /^[a-zA-Z]:/.test(entRel)) throw new Error('Entitlements path must be relative to the build dir: ' + entRel);
  const args = ['sign', '-e', entRel];
  for (const name of helpers) {
    // rcodesign scopes use the OS path separator; scope each helper bundle so
    // its executable also receives the JIT/library-validation entitlements.
    args.push('-e', 'Contents\\Frameworks\\' + name + ':' + entRel);
  }
  args.push(APP_NAME);

  const r = spawnSync(rcodesign, args, { cwd: buildDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const logText = String(r.stdout || '') + String(r.stderr || '');
  fs.writeFileSync(path.join(CACHE, 'sign.log'), logText, 'utf8');
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error('rcodesign sign failed with exit status ' + r.status + ':\n' + logText.slice(-4000));
  }
  if (/could not find main executable/i.test(logText)) {
    throw new Error('rcodesign could not seal a nested helper bundle:\n' + logText.slice(-2000));
  }

  function sigInfo(file) {
    const p = spawnSync(rcodesign, ['print-signature-info', file], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (p.error) throw p.error;
    return String(p.stdout || '') + String(p.stderr || '');
  }
  const mainExe = path.join(appDir, 'Contents', 'MacOS', 'ExodusTest');
  const mainSig = sigInfo(mainExe);
  if (!/flags: CodeSignatureFlags\(ADHOC\)/.test(mainSig)) throw new Error('Main executable is not ad-hoc signed');
  if (!mainSig.includes('identifier: ' + BUNDLE_ID)) throw new Error('Main executable identifier mismatch');
  if (!mainSig.includes('slot: Entitlements (5)')) throw new Error('Main executable is missing entitlements');
  for (const name of helpers) {
    const helperExe = path.join(appDir, 'Contents', 'Frameworks', name, 'Contents', 'MacOS', name.replace(/\.app$/, ''));
    if (!fs.existsSync(helperExe)) throw new Error('Missing helper executable: ' + helperExe);
    const sig = sigInfo(helperExe);
    if (!/flags: CodeSignatureFlags\(ADHOC\)/.test(sig)) throw new Error('Helper is not ad-hoc signed: ' + name);
    if (!sig.includes('slot: Entitlements (5)')) throw new Error('Helper is missing entitlements: ' + name);
  }
  const seals = [
    path.join(appDir, 'Contents', '_CodeSignature', 'CodeResources'),
    ...helpers.map(n => path.join(appDir, 'Contents', 'Frameworks', n, 'Contents', '_CodeSignature', 'CodeResources')),
    ...fs.readdirSync(path.join(appDir, 'Contents', 'Frameworks'))
      .filter(n => n.endsWith('.framework'))
      .map(n => path.join(appDir, 'Contents', 'Frameworks', n, 'Versions', 'A', '_CodeSignature', 'CodeResources'))
  ];
  for (const seal of seals) {
    if (!fs.existsSync(seal)) throw new Error('Missing code signature seal: ' + seal);
  }
  console.log(`Signed ad-hoc with rcodesign: ${seals.length} CodeResources seals verified, entitlements on main + ${helpers.length} helpers`);
}

function readmeText(version) {
  return `Exodus Test ${version} for Apple Silicon (arm64)
========================================================

Simulation only: fake balances, fake transactions, no real wallet, no real
funds and no real transactions. Not affiliated with Exodus.

Install
-------
1. Unzip this archive.
2. Drag "ExodusTest.app" into your Applications folder (recommended).
3. First launch only: right-click (or Control-click) ExodusTest.app and choose
   Open, then confirm Open. If macOS still blocks it, run:

       xattr -dr com.apple.quarantine /Applications/ExodusTest.app

   This build is ad-hoc signed. It is not signed with an Apple Developer ID
   and not notarized by Apple, which is why Gatekeeper asks once. Do not
   disable Gatekeeper for the whole system.

Simulation Studio
-----------------
Press Insert to open or close the panel. MacBook keyboards have no Insert key,
so Cmd+K does the same while the Studio shortcut is left at its default
(Insert). Press Esc to close the panel.

Your data
---------
Simulation data lives in:
  ~/Library/Application Support/ExodusTest/userData
The real Exodus app and its data are never opened or modified. You can point
the app at another isolated folder with --datadir=/path/that/contains/ExodusTest.

Automatic updates
-----------------
Exodus Test checks https://github.com/junoooo1/exodus-test releases and updates
itself automatically. Keep ExodusTest.app in a normal writable folder such as
/Applications: macOS App Translocation blocks updates while the app runs from a
temporary location (for example straight from Downloads before it is moved).
Portfolio data stays in the folder above. Update logs are written to
  ~/Library/Application Support/ExodusTest/userData/updates/updater.log
and the previous app bundle is kept in
  ~/Library/Application Support/ExodusTest/userData/updates/backup/ExodusTest.app

Contents
--------
- ExodusTest.app: Electron ${ELECTRON_VERSION} (darwin-arm64) with the patched Exodus Test app.
- LICENSE and LICENSES.chromium.html: Electron / Chromium open-source notices.
`;
}

function collectZipItems(appDir, buildDir, version, orig, helpers) {
  const items = [];
  items.push({ name: APP_NAME + '/', type: 'dir', mode: 0o755 });
  const seen = new Set();

  function modeForFile(rel) {
    if (orig.files.has(rel)) return orig.files.get(rel) & 0o777;
    return 0o644;
  }
  function modeForDir(rel) {
    if (orig.dirs.has(rel)) return orig.dirs.get(rel) & 0o777;
    return 0o755;
  }

  function walk(absDir, relDir) {
    const names = fs.readdirSync(absDir).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const rel = relDir ? relDir + '/' + name : name;
      const abs = path.join(absDir, name);
      seen.add(rel);
      const link = orig.links.get(rel);
      if (link) {
        items.push({ name: APP_NAME + '/' + rel, type: 'symlink', target: link.target, mode: link.mode });
        continue;
      }
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error('Unrecorded symlink/junction in bundle: ' + rel);
      if (st.isDirectory()) {
        items.push({ name: APP_NAME + '/' + rel + '/', type: 'dir', mode: modeForDir(rel) });
        walk(abs, rel);
      } else if (st.isFile()) {
        items.push({ name: APP_NAME + '/' + rel, type: 'file', mode: modeForFile(rel), filePath: abs });
      } else {
        throw new Error('Unsupported filesystem entry in bundle: ' + rel);
      }
    }
  }
  walk(appDir, '');

  // Every regular file from the Electron zip should still be present (renamed
  // where applicable) and every recorded symlink should exist in the output.
  for (const rel of orig.files.keys()) {
    if (!seen.has(rel)) throw new Error('Expected Electron file missing from bundle: ' + rel);
  }
  for (const rel of orig.links.keys()) {
    if (!seen.has(rel)) throw new Error('Expected Electron symlink missing from bundle: ' + rel);
  }
  for (const name of helpers) {
    const rel = 'Contents/Frameworks/' + name + '/Contents/MacOS/' + name.replace(/\.app$/, '');
    if (!seen.has(rel)) throw new Error('Expected helper executable missing from bundle: ' + rel);
  }

  items.push({ name: 'README-Mac.txt', type: 'file', mode: 0o644, data: Buffer.from(readmeText(version), 'utf8') });
  for (const extra of ['LICENSE', 'LICENSES.chromium.html']) {
    const p = path.join(buildDir, extra);
    if (!fs.existsSync(p)) throw new Error('Missing Electron distribution file: ' + p);
    items.push({ name: extra, type: 'file', mode: 0o644, filePath: p });
  }
  return items;
}

async function main() {
  const appVersion = readJson(VERSION_FILE);
  const version = String(arg('--version') || appVersion.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid version: ' + version);
  if (!has('--skip-patch')) run(process.execPath, [path.join('tools', 'patch-copy.js')]);

  if (!fs.existsSync(path.join(PATCHED_APP, 'src', 'app', 'main', 'sim-updater.js')) ||
      !fs.existsSync(path.join(PATCHED_APP, 'src', 'app', 'main', 'index.js'))) {
    throw new Error('Patched app is missing. Run: node tools/patch-copy.js');
  }
  const appVerInApp = readJson(path.join(PATCHED_APP, 'src', 'app', 'main', 'app-version.json')).version;
  if (appVerInApp !== version) {
    throw new Error(`install/resources/app app-version.json is ${appVerInApp}, expected ${version}. Update sim-source app-version.json and run patch-copy first.`);
  }
  const mainIndex = fs.readFileSync(path.join(PATCHED_APP, 'src', 'app', 'main', 'index.js'), 'utf8');
  if (!mainIndex.startsWith('require("./sim-main.js");')) throw new Error('Patched main index.js is missing the sim-main.js require');
  if (!mainIndex.includes('"p","updated"]')) throw new Error('Patched main index.js does not whitelist --updated');

  const { electronZip, rcodesign } = await ensureInputs();

  const buildDir = path.join(CACHE, 'mac-arm64-build');
  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(buildDir, { recursive: true });
  console.log('Extracting Electron zip (preserving modes/symlink metadata)...');
  let t0 = Date.now();
  const entries = extractZip(electronZip, buildDir);
  console.log(`Extracted ${entries.length} entries in ${Date.now() - t0} ms`);

  const orig = { files: new Map(), dirs: new Map(), links: new Map() };
  for (const e of entries) {
    if (!e.rel.startsWith(PREFIX)) continue;
    let rel = e.rel.slice(PREFIX.length);
    if (RENAMES.has(rel)) rel = RENAMES.get(rel);
    if (REMOVED.has(rel)) continue;
    if (e.isSymlink) orig.links.set(rel, { target: e.linkTarget, mode: (e.mode & 0o777) || 0o777 });
    else if (e.isDir) orig.dirs.set(rel, e.mode);
    else orig.files.set(rel, e.mode);
  }

  const extractedApp = path.join(buildDir, 'Electron.app');
  const appDir = path.join(buildDir, APP_NAME);
  if (!fs.existsSync(extractedApp)) throw new Error('Electron.app missing after extraction');
  fs.renameSync(extractedApp, appDir);

  // Rename main executable and icon, remove Electron's default app.
  fs.renameSync(path.join(appDir, 'Contents', 'MacOS', 'Electron'), path.join(appDir, 'Contents', 'MacOS', 'ExodusTest'));
  fs.renameSync(path.join(appDir, 'Contents', 'Resources', 'electron.icns'), path.join(appDir, 'Contents', 'Resources', 'exodus.icns'));
  if (!fs.existsSync(ICON_SRC)) throw new Error('Missing Exodus icon: ' + ICON_SRC);
  fs.copyFileSync(ICON_SRC, path.join(appDir, 'Contents', 'Resources', 'exodus.icns'));
  fs.rmSync(path.join(appDir, 'Contents', 'Resources', 'default_app.asar'), { force: true });

  patchMainInfoPlist(appDir, version);
  const helpers = patchHelperInfoPlists(appDir);

  const appDst = path.join(appDir, 'Contents', 'Resources', 'app');
  fs.rmSync(appDst, { recursive: true, force: true });
  const tCopy = Date.now();
  fs.cpSync(PATCHED_APP, appDst, { recursive: true });
  console.log(`Copied patched app source in ${Date.now() - tCopy} ms`);

  materializeSymlinks(appDir, [...orig.links.entries()].map(([rel, l]) => ({ rel, linkTarget: l.target, mode: l.mode })));
  signWithRcodesign(rcodesign, buildDir, appDir, helpers);

  console.log('Writing macOS zip...');
  t0 = Date.now();
  const items = collectZipItems(appDir, buildDir, version, orig, helpers);
  const macZipName = `ExodusTest-${version}-arm64-mac.zip`;
  const macZip = path.join(DIST, macZipName);
  fs.mkdirSync(DIST, { recursive: true });
  fs.rmSync(macZip, { force: true });
  writeZip(macZip, items, { date: new Date() });
  const digest = sha256File(macZip);
  const size = fs.statSync(macZip).size;
  fs.writeFileSync(macZip + '.sha256', `${digest} *${macZipName}\n`, 'utf8');
  const fileCount = items.filter(i => i.type === 'file').length;
  const dirCount = items.filter(i => i.type === 'dir').length;
  const linkCount = items.filter(i => i.type === 'symlink').length;
  console.log(`Zipped ${items.length} entries (${fileCount} files, ${dirCount} dirs, ${linkCount} symlinks) in ${Date.now() - t0} ms`);
  console.log('Mac zip:', macZip);
  console.log('Size:', size);
  console.log('SHA256:', digest);
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
