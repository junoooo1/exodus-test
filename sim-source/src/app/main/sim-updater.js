'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const electron = require('electron');

const { app } = electron;

const IS_MAC = process.platform === 'darwin';
const PLATFORM_KEY = IS_MAC ? ('darwin-' + process.arch) : ('win32-' + process.arch);

// Check the release feed every minute while running so a newly published
// version is downloaded and applied automatically within about a minute.
const UPDATE_CHECK_INTERVAL_MS = 60 * 1000;
const UPDATE_FOCUS_THROTTLE_MS = 60 * 1000;

// macOS self-update helper. Runs detached after the app has quit, swaps the
// .app bundle with rollback, strips Gatekeeper quarantine and relaunches the
// new version with the original arguments (including --datadir).
const MAC_UPDATE_HELPER = [
  '#!/bin/sh',
  '# Exodus Test macOS self-update helper (written by sim-updater.js).',
  'export PATH=/usr/bin:/bin:/usr/sbin:/sbin',
  'PID="$1"; APP="$2"; STAGED="$3"; BACKUP="$4"; LOG="$5"',
  'shift 5',
  'log() { printf \'[%s] %s\\n\' "$(date \'+%Y-%m-%d %H:%M:%S\')" "$*" >> "$LOG" 2>/dev/null; }',
  'rollback() {',
  '  log "Rolling back to previous app bundle"',
  '  rm -rf "$APP" >>"$LOG" 2>&1',
  '  if [ -d "$BACKUP" ]; then mv "$BACKUP" "$APP" >>"$LOG" 2>&1; fi',
  '  /usr/bin/xattr -dr com.apple.quarantine "$APP" >>"$LOG" 2>&1 || true',
  '  /usr/bin/open -n "$APP" --args "$@" >>"$LOG" 2>&1',
  '}',
  'log "Waiting for Exodus Test PID $PID to exit"',
  'i=0',
  'while kill -0 "$PID" 2>/dev/null; do',
  '  i=$((i+1))',
  '  if [ "$i" -ge 150 ]; then log "Timed out waiting for PID $PID"; exit 1; fi',
  '  sleep 1',
  'done',
  '# Give Electron helper processes a moment to exit before replacing the bundle.',
  'sleep 2',
  'log "Installing new app bundle: $STAGED -> $APP"',
  '/usr/bin/xattr -dr com.apple.quarantine "$STAGED" >>"$LOG" 2>&1 || true',
  'mkdir -p "$(dirname "$BACKUP")" >>"$LOG" 2>&1',
  'rm -rf "$BACKUP" >>"$LOG" 2>&1',
  'if ! mv "$APP" "$BACKUP" >>"$LOG" 2>&1; then',
  '  log "Failed to move current app bundle to backup"',
  '  if [ -d "$BACKUP" ] && [ ! -e "$APP" ]; then mv "$BACKUP" "$APP" >>"$LOG" 2>&1; fi',
  '  exit 1',
  'fi',
  'if ! mv "$STAGED" "$APP" >>"$LOG" 2>&1; then',
  '  log "Failed to move new app bundle into place"',
  '  rollback "$@"',
  '  exit 1',
  'fi',
  '/usr/bin/xattr -dr com.apple.quarantine "$APP" >>"$LOG" 2>&1 || true',
  'if [ ! -x "$APP/Contents/MacOS/ExodusTest" ]; then',
  '  log "New app bundle is missing Contents/MacOS/ExodusTest"',
  '  rollback "$@"',
  '  exit 1',
  'fi',
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" >>"$LOG" 2>&1 || true',
  'log "Launching updated Exodus Test"',
  'if ! /usr/bin/open -n "$APP" --args "$@" >>"$LOG" 2>&1; then',
  '  log "Failed to launch updated app; restoring previous version"',
  '  rollback "$@"',
  '  exit 1',
  'fi',
  'log "Update complete; previous app bundle kept at $BACKUP"',
  'exit 0',
  ''
].join('\n');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeVersion(v) {
  const s = String(v == null ? '' : v).trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!m) return null;
  return { raw: s, major: +m[1], minor: +m[2], patch: +m[3] };
}

function cmpVersion(a, b) {
  const va = normalizeVersion(a);
  const vb = normalizeVersion(b);
  if (!va || !vb) return 0;
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
  return 0;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('error', reject);
    s.on('data', chunk => h.update(chunk));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function fetchBuffer(url, opts) {
  opts = opts || {};
  const maxBytes = Number(opts.maxBytes || 20 * 1024 * 1024);
  const timeoutMs = Number(opts.timeoutMs || 20000);
  const maxRedirects = Number(opts.maxRedirects == null ? 5 : opts.maxRedirects);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      err ? reject(err) : resolve(value);
    };
    let req;
    try {
      req = https.get(url, {
        headers: {
          'user-agent': 'ExodusTest-Updater/1.0',
          'accept': 'application/json, application/octet-stream, */*',
          'cache-control': 'no-cache'
        }
      }, res => {
        const code = res.statusCode || 0;
        const loc = res.headers && res.headers.location;
        if (code >= 300 && code < 400 && loc && maxRedirects > 0) {
          res.resume();
          const next = new URL(loc, url).toString();
          return done(null, fetchBuffer(next, { maxBytes, timeoutMs, maxRedirects: maxRedirects - 1 }));
        }
        if (code < 200 || code >= 300) {
          res.resume();
          return done(new Error('HTTP ' + code + ' for ' + url));
        }
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > maxBytes) {
            try { req.destroy(new Error('Response too large')); } catch (_) {}
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => done(null, { statusCode: code, buffer: Buffer.concat(chunks), headers: res.headers || {} }));
        res.on('error', done);
      });
    } catch (err) {
      return done(err);
    }
    req.on('error', done);
    req.setTimeout(timeoutMs, () => {
      try { req.destroy(new Error('Request timed out')); } catch (_) {}
    });
  });
}

function downloadFile(url, dest, opts) {
  opts = opts || {};
  const timeoutMs = Number(opts.timeoutMs || 120000);
  const maxRedirects = Number(opts.maxRedirects == null ? 5 : opts.maxRedirects);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (err) => {
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (_) {}
      if (!settled) { settled = true; reject(err); }
    };
    let req;
    try {
      req = https.get(url, {
        headers: {
          'user-agent': 'ExodusTest-Updater/1.0',
          'accept': 'application/octet-stream, */*',
          'cache-control': 'no-cache'
        }
      }, res => {
        const code = res.statusCode || 0;
        const loc = res.headers && res.headers.location;
        if (code >= 300 && code < 400 && loc && maxRedirects > 0) {
          res.resume();
          const next = new URL(loc, url).toString();
          return resolve(downloadFile(next, dest, { timeoutMs, maxRedirects: maxRedirects - 1, onProgress }));
        }
        if (code < 200 || code >= 300) {
          res.resume();
          return cleanup(new Error('HTTP ' + code + ' for ' + url));
        }
        const total = Number(res.headers['content-length'] || 0) || 0;
        let received = 0;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const out = fs.createWriteStream(dest);
        res.on('data', chunk => {
          received += chunk.length;
          if (onProgress) onProgress({ received, total });
        });
        res.pipe(out);
        out.on('error', cleanup);
        out.on('finish', () => out.close(err => {
          if (err) return cleanup(err);
          if (settled) return;
          settled = true;
          resolve({ received, total });
        }));
        res.on('error', cleanup);
      });
    } catch (err) {
      return cleanup(err);
    }
    req.on('error', cleanup);
    req.setTimeout(timeoutMs, () => {
      try { req.destroy(new Error('Download timed out')); } catch (_) {}
    });
  });
}

function logLine(logFile, msg) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, '[' + new Date().toISOString() + '] ' + msg + '\n', 'utf8');
  } catch (_) {}
}

function createUpdater(opts) {
  const getStateDir = opts.getStateDir;
  const getDataDir = opts.getDataDir;
  const broadcast = opts.broadcast;
  const getStatusExtra = opts.getStatusExtra || (() => ({}));

  const metaPath = path.join(__dirname, 'app-version.json');
  const meta = readJson(metaPath) || {};
  const version = String(meta.version || process.env.EXODUS_TEST_APP_VERSION || '1.1.0');
  const repo = String(meta.repo || 'junoooo1/exodus-test');
  const defaultFeed = String(meta.feedUrl || ('https://github.com/' + repo + '/releases/latest/download/update-feed.json'));
  const feedUrl = String(process.env.EXODUS_TEST_UPDATE_FEED_URL || defaultFeed).trim();
  const autoApply = String(process.env.EXODUS_TEST_AUTO_UPDATE_APPLY || '1') !== '0';
  const autoDownload = String(process.env.EXODUS_TEST_AUTO_UPDATE_DOWNLOAD || '1') !== '0';
  const allowDev = String(process.env.EXODUS_TEST_ALLOW_DEV_UPDATE || '') === '1';

  let timer = null;
  let checking = null;
  let downloading = null;
  let applying = false;
  let lastCheckAt = 0;
  let justUpdated = false;
  let status = {
    enabled: true,
    version,
    repo,
    feedUrl,
    state: 'idle',
    latestVersion: '',
    notes: [],
    assetName: '',
    assetUrl: '',
    sha256: '',
    size: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    downloadedFile: '',
    checkedAt: 0,
    error: '',
    applied: false
  };

  function updatesDir() {
    return path.join(getDataDir(), 'updates');
  }
  function statusFile() { return path.join(updatesDir(), 'status.json'); }
  function logFile() { return path.join(updatesDir(), 'updater.log'); }
  function lastRunFile() { return path.join(updatesDir(), 'last-run.json'); }

  function persistStatus() {
    try { writeJson(statusFile(), { ...status, savedAt: new Date().toISOString() }); } catch (_) {}
  }

  function publish(patch) {
    status = { ...status, ...(patch || {}), version, repo, feedUrl, enabled: true };
    persistStatus();
    try { broadcast('sim:v2:update', getPublicStatus()); } catch (_) {}
    return getPublicStatus();
  }

  function getPublicStatus() {
    const out = { ...status, ...getStatusExtra() };
    if (justUpdated) {
      out.justUpdated = true;
      out.justUpdatedVersion = version;
    }
    delete out._lastProgressAt;
    return out;
  }

  // Records that an update was applied so the relaunched app can show a
  // one-time "updated" notice, even if the --updated flag was lost.
  function markPendingNotice() {
    try {
      const prev = readJson(lastRunFile()) || {};
      writeJson(lastRunFile(), { ...prev, pendingNoticeVersion: String(status.latestVersion || '') });
    } catch (_) {}
  }

  function initRunInfo() {
    const flagUpdated = process.argv.slice(1).some(a => String(a) === '--updated');
    const prev = readJson(lastRunFile()) || {};
    const pending = String(prev.pendingNoticeVersion || '');
    justUpdated = flagUpdated || (!!pending && cmpVersion(pending, version) === 0);
    try {
      writeJson(lastRunFile(), {
        version,
        platform: process.platform,
        arch: process.arch,
        updated: justUpdated,
        previousVersion: justUpdated ? String(prev.version || '') : '',
        startedAt: new Date().toISOString()
      });
    } catch (_) {}
    if (justUpdated) logLine(logFile(), 'Started after update; now running version ' + version);
  }

  function isAppTranslocated() {
    try {
      return (app.getPath('exe') || '').replace(/\\/g, '/').includes('/AppTranslocation/');
    } catch (_) {
      return false;
    }
  }

  function isInstalledLike() {
    try {
      const exe = String(app.getPath('exe') || '');
      if (!exe) return false;
      if (IS_MAC) {
        // Only the bundled app (ExodusTest.app/Contents/MacOS/ExodusTest) may
        // update itself. App Translocation paths are read-only temp mounts.
        if (isAppTranslocated()) return false;
        const norm = exe.replace(/\\/g, '/');
        const m = norm.match(/(?:^|\/)([^/]+)\.app\/Contents\/MacOS\/([^/]+)$/);
        if (!m) return false;
        return m[1].toLowerCase() === 'exodustest' && m[2].toLowerCase() === 'exodustest';
      }
      const name = path.basename(exe).toLowerCase();
      if (name !== 'exodustest.exe') return false;
      return !exe.toLowerCase().includes('electron.exe');
    } catch (_) {
      return false;
    }
  }

  function canRun() {
    if (String(process.env.EXODUS_TEST_DISABLE_AUTO_UPDATE || '') === '1') return false;
    if (!feedUrl) return false;
    if (allowDev) return true;
    return isInstalledLike();
  }

  function loadReadyState() {
    const s = readJson(statusFile());
    if (!s || typeof s !== 'object') return;
    const dl = String(s.downloadedFile || '');
    if (s.state === 'ready' && dl && fs.existsSync(dl) && s.latestVersion && cmpVersion(s.latestVersion, version) > 0) {
      status = { ...status, ...s, state: 'ready', error: '' };
      logLine(logFile(), 'Resumed ready update ' + status.latestVersion + ' from ' + dl);
    }
  }

  async function checkForUpdates(reason) {
    if (!canRun()) {
      return publish({ state: 'disabled', error: '', checkedAt: Date.now() });
    }
    if (checking) return checking;
    if (status.state === 'downloading' || status.state === 'applying' || status.state === 'ready') return getPublicStatus();
    checking = (async () => {
      publish({ state: 'checking', error: '', checkedAt: Date.now() });
      logLine(logFile(), 'Checking updates (' + (reason || 'manual') + ') from ' + feedUrl);
      let res;
      try {
        res = await fetchBuffer(feedUrl, { maxBytes: 1024 * 1024, timeoutMs: 20000 });
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        if (/HTTP 404/.test(msg)) {
          logLine(logFile(), 'No update feed published yet (' + msg + ')');
          return publish({ state: 'up-to-date', latestVersion: version, checkedAt: Date.now(), error: '' });
        }
        throw err;
      }
      let feed;
      try { feed = JSON.parse(res.buffer.toString('utf8')); } catch (_) { throw new Error('Update feed is not valid JSON'); }
      const latestVersion = String(feed.version || feed.latestVersion || feed.tag_name || '').trim().replace(/^v/i, '');
      const nv = normalizeVersion(latestVersion);
      if (!nv) throw new Error('Update feed has no valid version');
      // Multi-platform feed: assets maps platform keys (win32-x64,
      // darwin-arm64) to their files. Older feeds only have the top-level
      // Windows asset, which is still used on Windows for compatibility.
      const assetsMap = feed && feed.assets && typeof feed.assets === 'object' ? feed.assets : null;
      let asset = assetsMap && assetsMap[PLATFORM_KEY] && typeof assetsMap[PLATFORM_KEY] === 'object'
        ? assetsMap[PLATFORM_KEY]
        : null;
      if (!asset) {
        if (IS_MAC) throw new Error('Update feed has no ' + PLATFORM_KEY + ' asset');
        asset = feed.asset || feed.setup || feed.installer || {};
      }
      const assetName = String(asset.name || (IS_MAC ? '' : feed.assetName) || (IS_MAC ? 'ExodusTest-arm64-mac.zip' : 'ExodusTest-Setup.exe'));
      if (IS_MAC && !/\.zip$/i.test(assetName)) throw new Error('macOS update asset must be a .zip archive');
      let assetUrl = String(asset.url || feed.assetUrl || '').trim();
      if (!assetUrl && feed.assetPath) assetUrl = new URL(String(feed.assetPath), feedUrl).toString();
      if (!assetUrl) {
        assetUrl = 'https://github.com/' + repo + '/releases/download/v' + nv.raw + '/' + assetName;
      }
      if (!/^https:\/\//i.test(assetUrl)) throw new Error('Update asset URL must use HTTPS');
      const sha256 = String(asset.sha256 || feed.sha256 || '').trim().toLowerCase();
      const size = Number(asset.size || feed.size || 0) || 0;
      const notes = Array.isArray(feed.notes) ? feed.notes.map(x => String(x)) : (typeof feed.notes === 'string' && feed.notes.trim() ? [feed.notes.trim()] : []);
      lastCheckAt = Date.now();
      if (cmpVersion(nv.raw, version) <= 0) {
        logLine(logFile(), 'Up to date (' + version + ', latest ' + nv.raw + ')');
        return publish({ state: 'up-to-date', latestVersion: nv.raw, notes, assetName, assetUrl, sha256, size, checkedAt: lastCheckAt, error: '' });
      }
      publish({ state: 'available', latestVersion: nv.raw, notes, assetName, assetUrl, sha256, size, checkedAt: lastCheckAt, error: '', downloadedBytes: 0, totalBytes: size || 0 });
      logLine(logFile(), 'Update available: ' + version + ' -> ' + nv.raw);
      if (autoDownload) {
        await downloadUpdate();
      }
      return getPublicStatus();
    })().catch(err => {
      const msg = String(err && err.message ? err.message : err);
      logLine(logFile(), 'Check failed: ' + msg);
      return publish({ state: 'error', error: msg, checkedAt: Date.now() });
    }).finally(() => { checking = null; });
    return checking;
  }

  async function downloadUpdate() {
    if (!canRun()) return getPublicStatus();
    if (downloading) return downloading;
    if (status.state === 'ready' && status.downloadedFile && fs.existsSync(status.downloadedFile)) {
      if (autoApply) scheduleApply();
      return getPublicStatus();
    }
    const latestVersion = normalizeVersion(status.latestVersion);
    if (!latestVersion) return publish({ state: 'error', error: 'No update version to download' });
    if (!status.assetUrl) return publish({ state: 'error', error: 'No update asset URL' });

    downloading = (async () => {
      const dir = path.join(updatesDir(), latestVersion.raw);
      const file = path.join(dir, status.assetName || 'ExodusTest-Setup.exe');
      const partial = file + '.partial';
      try { if (fs.existsSync(partial)) fs.unlinkSync(partial); } catch (_) {}
      fs.mkdirSync(dir, { recursive: true });
      publish({ state: 'downloading', error: '', downloadedBytes: 0, totalBytes: status.size || 0, downloadedFile: '' });
      logLine(logFile(), 'Downloading ' + status.assetUrl + ' -> ' + partial);
      const downloaded = await downloadFile(status.assetUrl, partial, {
        timeoutMs: 10 * 60 * 1000,
        onProgress: ({ received, total }) => {
          const now = Date.now();
          if (!status._lastProgressAt || now - status._lastProgressAt > 350 || (total && received >= total)) {
            status._lastProgressAt = now;
            publish({ state: 'downloading', downloadedBytes: received, totalBytes: total || status.size || 0 });
          }
        }
      });
      if (status.size && downloaded && downloaded.received !== status.size) {
        try { fs.unlinkSync(partial); } catch (_) {}
        throw new Error('Size mismatch (expected ' + status.size + ', got ' + downloaded.received + ')');
      }
      if (status.sha256) {
        publish({ state: 'verifying' });
        const got = await sha256File(partial);
        if (got.toLowerCase() !== status.sha256.toLowerCase()) {
          try { fs.unlinkSync(partial); } catch (_) {}
          throw new Error('SHA-256 mismatch (expected ' + status.sha256 + ', got ' + got + ')');
        }
        logLine(logFile(), 'SHA-256 verified: ' + got);
      } else {
        logLine(logFile(), 'No SHA-256 in feed; skipping checksum verification');
      }
      try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
      fs.renameSync(partial, file);
      publish({ state: 'ready', downloadedFile: file, downloadedBytes: status.totalBytes || status.downloadedBytes || 0, error: '' });
      logLine(logFile(), 'Update ready: ' + file);
      if (autoApply) scheduleApply();
      return getPublicStatus();
    })().catch(err => {
      const msg = String(err && err.message ? err.message : err);
      logLine(logFile(), 'Download failed: ' + msg);
      return publish({ state: 'error', error: msg });
    }).finally(() => { downloading = null; });
    return downloading;
  }

  function scheduleApply() {
    if (applying) return;
    if (!status.downloadedFile || !fs.existsSync(status.downloadedFile)) return;
    applying = true;
    publish({ state: 'applying', error: '' });
    const delayMs = Math.max(3000, Number(process.env.EXODUS_TEST_UPDATE_APPLY_DELAY_MS || 8000));
    logLine(logFile(), 'Applying update in ' + delayMs + 'ms');
    setTimeout(() => {
      try { applyUpdateNow(); } catch (err) {
        applying = false;
        publish({ state: 'error', error: String(err && err.message ? err.message : err) });
      }
    }, delayMs);
  }

  function relaunchArgs(dataDir) {
    const args = process.argv.slice(1).map(a => String(a || '')).filter(a => {
      if (!a) return false;
      if (a === '--updated') return false;
      // macOS LaunchServices sometimes appends -psn_0_<pid> when started from Finder.
      if (/^-psn_[0-9_]+$/.test(a)) return false;
      return true;
    });
    const hasDataDir = args.some(a => a.toLowerCase().startsWith('--datadir='));
    if (!hasDataDir) args.push('--datadir=' + dataDir);
    if (!args.includes('--updated')) args.push('--updated');
    return args;
  }

  function applyUpdateMac() {
    const zip = status.downloadedFile;
    if (!zip || !fs.existsSync(zip)) throw new Error('Downloaded update archive not found');
    if (!/\.zip$/i.test(zip)) throw new Error('macOS update must be a .zip archive');
    if (isAppTranslocated()) {
      throw new Error('ExodusTest.app is running from a temporary App Translocation folder. Move it to /Applications and restart to enable automatic updates.');
    }
    const exe = path.resolve(app.getPath('exe') || '');
    const appBundle = path.resolve(path.dirname(exe), '..', '..');
    if (path.basename(appBundle).toLowerCase() !== 'exodustest.app' ||
        exe !== path.join(appBundle, 'Contents', 'MacOS', 'ExodusTest')) {
      throw new Error('Automatic updates only work from ExodusTest.app (current app: ' + appBundle + ')');
    }
    const parentDir = path.dirname(appBundle);
    try {
      fs.accessSync(parentDir, fs.constants.W_OK);
    } catch (_) {
      throw new Error('No write permission for ' + parentDir + '. Move ExodusTest.app to /Applications or your home folder to enable automatic updates.');
    }
    const targetVersion = normalizeVersion(status.latestVersion);
    if (!targetVersion) throw new Error('No update version to apply');
    const log = logFile();
    const updateDir = path.dirname(zip);
    const stagingDir = path.join(updateDir, 'staging');
    const backupApp = path.join(updatesDir(), 'backup', 'ExodusTest.app');

    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    fs.mkdirSync(stagingDir, { recursive: true });
    logLine(log, 'Extracting macOS update with ditto: ' + zip + ' -> ' + stagingDir);
    const ditto = spawnSync('/usr/bin/ditto', ['-x', '-k', zip, stagingDir], { encoding: 'utf8', timeout: 10 * 60 * 1000 });
    if (ditto.error || ditto.status !== 0) {
      const detail = ditto.error ? ditto.error.message : String(ditto.stderr || ditto.stdout || ('ditto exit ' + ditto.status)).trim();
      throw new Error('Could not extract update archive: ' + detail);
    }
    const stagedApp = path.join(stagingDir, 'ExodusTest.app');
    const stagedExe = path.join(stagedApp, 'Contents', 'MacOS', 'ExodusTest');
    if (!fs.existsSync(stagedExe)) throw new Error('Update archive does not contain ExodusTest.app/Contents/MacOS/ExodusTest');
    if (!fs.existsSync(path.join(stagedApp, 'Contents', '_CodeSignature', 'CodeResources'))) {
      throw new Error('Update archive app is not signed (missing CodeResources)');
    }
    const stagedPlist = path.join(stagedApp, 'Contents', 'Info.plist');
    let stagedVersion = '';
    const pb = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', stagedPlist], { encoding: 'utf8', timeout: 30000 });
    if (pb.status === 0) stagedVersion = String(pb.stdout || '').trim();
    if (!stagedVersion) {
      try {
        const text = fs.readFileSync(stagedPlist, 'utf8');
        const m = text.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
        if (m) stagedVersion = m[1].trim();
      } catch (_) {}
    }
    if (!stagedVersion || cmpVersion(stagedVersion, targetVersion.raw) !== 0) {
      throw new Error('Update archive version mismatch (expected ' + targetVersion.raw + ', got ' + (stagedVersion || 'unknown') + ')');
    }

    const args = relaunchArgs(getDataDir());
    const script = path.join(updateDir, 'apply-update-mac.sh');
    fs.writeFileSync(script, MAC_UPDATE_HELPER, { encoding: 'utf8', mode: 0o755 });
    try { fs.chmodSync(script, 0o755); } catch (_) {}
    markPendingNotice();
    logLine(log, 'Launching macOS update helper: ' + script);
    logLine(log, 'Replacing ' + appBundle + ' with ' + stagedApp + ' (backup: ' + backupApp + ')');
    const child = spawn('/bin/sh', [script, String(process.pid), appBundle, stagedApp, backupApp, log].concat(args), {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    publish({ state: 'applying' });
    setTimeout(() => {
      try { app.quit(); } catch (_) {}
    }, 1200);
  }

  function applyUpdateNow() {
    if (IS_MAC) return applyUpdateMac();
    const setup = status.downloadedFile;
    if (!setup || !fs.existsSync(setup)) throw new Error('Downloaded update installer not found');
    const installDir = path.dirname(app.getPath('exe'));
    const exe = app.getPath('exe');
    const dataDir = getDataDir();
    const args = relaunchArgs(dataDir);

    const script = path.join(path.dirname(setup), 'apply-update.cmd');
    const log = logFile();
    const pid = process.pid;
    const quoted = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const relaunchArgLine = args.map(a => {
      const s = String(a);
      if (/[\s"]/.test(s)) return quoted(s);
      return s;
    }).join(' ');

    const content = [
      '@echo off',
      'setlocal enableextensions',
      'set LOG=' + quoted(log),
      'echo [%date% %time%] Waiting for Exodus Test PID ' + pid + '>> %LOG%',
      ':waitloop',
      'tasklist /FI "PID eq ' + pid + '" | findstr /I /C:"' + pid + '" >nul',
      'if not errorlevel 1 (',
      '  timeout /t 1 /nobreak >nul',
      '  goto waitloop',
      ')',
      'echo [%date% %time%] Running installer>> %LOG%',
      quoted(setup) + ' /silent /nolaunch /update /dir=' + quoted(installDir) + ' /datadir=' + quoted(dataDir) + ' >> %LOG% 2>&1',
      'if errorlevel 1 (',
      '  echo [%date% %time%] Installer failed with %errorlevel%>> %LOG%',
      '  exit /b %errorlevel%',
      ')',
      'echo [%date% %time%] Relaunching>> %LOG%',
      'start "" ' + quoted(exe) + ' ' + relaunchArgLine,
      'echo [%date% %time%] Done>> %LOG%',
      'endlocal'
    ].join('\r\n');

    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, content, 'utf8');
    markPendingNotice();
    logLine(log, 'Launching update helper: ' + script);
    const child = spawn('cmd.exe', ['/d', '/s', '/c', quoted(script)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    publish({ state: 'applying' });
    setTimeout(() => {
      try { app.quit(); } catch (_) {}
    }, 1200);
  }

  function start() {
    initRunInfo();
    if (IS_MAC && isAppTranslocated()) {
      logLine(logFile(), 'Running from an App Translocation path; automatic updates stay off until ExodusTest.app is moved (for example to /Applications).');
    }
    loadReadyState();
    if (status.state === 'ready' && autoApply) {
      scheduleApply();
      return getPublicStatus();
    }
    setTimeout(() => { checkForUpdates('startup').catch(() => {}); }, 5000);
    timer = setInterval(() => { checkForUpdates('interval').catch(() => {}); }, UPDATE_CHECK_INTERVAL_MS);
    return getPublicStatus();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function onFocus() {
    const now = Date.now();
    if (now - lastCheckAt < UPDATE_FOCUS_THROTTLE_MS) return;
    checkForUpdates('focus').catch(() => {});
  }

  return {
    start,
    stop,
    onFocus,
    checkForUpdates,
    downloadUpdate,
    getPublicStatus,
    version
  };
}

module.exports = { createUpdater };
