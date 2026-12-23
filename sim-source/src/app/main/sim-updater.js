'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const electron = require('electron');

const { app } = electron;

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
    delete out._lastProgressAt;
    return out;
  }

  function isInstalledLike() {
    try {
      const exe = (app.getPath('exe') || '').toLowerCase();
      const name = path.basename(exe);
      if (name !== 'exodustest.exe') return false;
      return !!exe && !exe.includes('electron.exe');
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
      const asset = feed.asset || feed.setup || feed.installer || {};
      const assetName = String(asset.name || feed.assetName || 'ExodusTest-Setup.exe');
      let assetUrl = String(asset.url || feed.assetUrl || '').trim();
      if (!assetUrl && feed.assetPath) assetUrl = new URL(String(feed.assetPath), feedUrl).toString();
      if (!assetUrl) {
        assetUrl = 'https://github.com/' + repo + '/releases/download/v' + nv.raw + '/' + assetName;
      }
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
      await downloadFile(status.assetUrl, partial, {
        timeoutMs: 10 * 60 * 1000,
        onProgress: ({ received, total }) => {
          const now = Date.now();
          if (!status._lastProgressAt || now - status._lastProgressAt > 350 || (total && received >= total)) {
            status._lastProgressAt = now;
            publish({ state: 'downloading', downloadedBytes: received, totalBytes: total || status.size || 0 });
          }
        }
      });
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

  function applyUpdateNow() {
    const setup = status.downloadedFile;
    if (!setup || !fs.existsSync(setup)) throw new Error('Downloaded update installer not found');
    const installDir = path.dirname(app.getPath('exe'));
    const exe = app.getPath('exe');
    const dataDir = getDataDir();
    const args = process.argv.slice(1).filter(a => {
      const s = String(a || '');
      if (!s) return false;
      if (s === '--updated') return false;
      return true;
    });
    const hasDataDir = args.some(a => String(a).toLowerCase().startsWith('--datadir='));
    if (!hasDataDir) args.push('--datadir=' + dataDir);
    if (!args.includes('--updated')) args.push('--updated');

    const script = path.join(path.dirname(setup), 'apply-update.cmd');
    const log = logFile();
    const pid = process.pid;
    const quoted = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const relaunchArgs = args.map(a => {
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
      'start "" ' + quoted(exe) + ' ' + relaunchArgs,
      'echo [%date% %time%] Done>> %LOG%',
      'endlocal'
    ].join('\r\n');

    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, content, 'utf8');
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
    loadReadyState();
    if (status.state === 'ready' && autoApply) {
      scheduleApply();
      return getPublicStatus();
    }
    setTimeout(() => { checkForUpdates('startup').catch(() => {}); }, 5000);
    timer = setInterval(() => { checkForUpdates('interval').catch(() => {}); }, 4 * 60 * 60 * 1000);
    return getPublicStatus();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function onFocus() {
    const now = Date.now();
    if (now - lastCheckAt < 10 * 60 * 1000) return;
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
