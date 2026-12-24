'use strict';

/*
 * Builds and publishes a multi-platform Exodus Test release.
 *
 * Artifacts:
 *   dist/ExodusTest-Setup.exe                    Windows x64 installer (existing)
 *   dist/ExodusTest-<version>-arm64-mac.zip      Apple Silicon app bundle
 *   dist/update-feed.json                        Update feed for the in-app updater
 *   dist/SHASUMS256.txt                          Checksums for all published assets
 *
 * The feed keeps the top-level "asset" (Windows installer) so v1.2.0 clients
 * keep updating, and adds an "assets" map keyed by platform (win32-x64,
 * darwin-arm64).
 *
 * Usage:
 *   node tools/publish-update.js [--version 1.3.0] [--notes "text" | --notes-file NOTES.md]
 *                                [--skip-build] [--publish]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION_FILE = path.join(ROOT, 'sim-source', 'src', 'app', 'main', 'app-version.json');
const PACKAGE_FILE = path.join(ROOT, 'package.json');
const DIST = path.join(ROOT, 'dist');
const SETUP = path.join(DIST, 'ExodusTest-Setup.exe');
const FEED = path.join(DIST, 'update-feed.json');
const SHASUMS = path.join(DIST, 'SHASUMS256.txt');
const MANIFEST = path.join(ROOT, 'installer', 'release-manifest.json');
const PAYLOAD_ZIP = path.join(ROOT, 'installer', '.build', 'payload.zip');

const WINDOWS_ASSET_NAME = 'ExodusTest-Setup.exe';
const MAC_ASSET_NAME = 'ExodusTest-arm64-mac.zip';
const PUBLISHED_NAMES = [WINDOWS_ASSET_NAME, MAC_ASSET_NAME, 'update-feed.json', 'SHASUMS256.txt'];

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); }
function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}
function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, shell: false, ...(opts || {}) });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ' failed with ' + r.status);
}
function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return null;
  return process.argv[i + 1] || null;
}
function has(name) { return process.argv.includes(name); }

function ghToken() {
  if (process.env.EXODUS_TEST_GITHUB_TOKEN) return process.env.EXODUS_TEST_GITHUB_TOKEN.trim();
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim();
  const r = spawnSync('git', ['credential', 'fill'], { cwd: ROOT, input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8' });
  if (r.status === 0) {
    const m = String(r.stdout || '').match(/^password=(.+)$/m);
    if (m && m[1]) return m[1].trim();
  }
  throw new Error('No GitHub token found. Set GITHUB_TOKEN / EXODUS_TEST_GITHUB_TOKEN or configure git credentials.');
}

function httpsJson(method, url, token, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = https.request({
      method,
      hostname: u.hostname,
      path: u.pathname + u.search,
      headers: {
        'user-agent': 'ExodusTest-Updater/1.0',
        'accept': 'application/vnd.github+json',
        'authorization': 'Bearer ' + token,
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
        ...(headers || {})
      }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve({ status: res.statusCode, json, text, headers: res.headers });
        const err = new Error('GitHub API ' + method + ' ' + url + ' failed: ' + res.statusCode + ' ' + text.slice(0, 500));
        err.status = res.statusCode; err.body = json || text;
        reject(err);
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function uploadAsset(uploadUrl, token, filePath, name, contentType) {
  return new Promise((resolve, reject) => {
    const raw = fs.readFileSync(filePath);
    const base = uploadUrl.replace(/\{.*$/, '');
    const u = new URL(base);
    u.searchParams.set('name', name);
    const req = https.request({
      method: 'POST',
      hostname: u.hostname,
      path: u.pathname + u.search,
      headers: {
        'user-agent': 'ExodusTest-Updater/1.0',
        'accept': 'application/vnd.github+json',
        'authorization': 'Bearer ' + token,
        'content-type': contentType || 'application/octet-stream',
        'content-length': raw.length
      }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json);
        reject(new Error('Upload failed ' + res.statusCode + ': ' + text.slice(0, 500)));
      });
    });
    req.on('error', reject);
    req.write(raw);
    req.end();
  });
}

function verifyEmbeddedTokenForRelease() {
  const mainDir = path.join(ROOT, 'install', 'resources', 'app', 'src', 'app', 'main');
  const dat = path.join(mainDir, 'sim-embedded-token.dat');
  const key = path.join(mainDir, 'sim-embedded-key.js');
  const legacy = path.join(mainDir, 'sim-embedded-token.txt');
  const secretSrc = path.join(ROOT, 'build-cache', 'embedded-github-token.txt');
  if (!fs.existsSync(dat) || !fs.existsSync(key)) {
    throw new Error('Encrypted embedded GitHub token files are missing from the app copy; refusing to publish.');
  }
  if (fs.existsSync(legacy)) {
    throw new Error('Legacy plaintext sim-embedded-token.txt exists in the app copy; refusing to publish.');
  }
  const args = [path.join(ROOT, 'tools', 'check-embedded-token.js'), dat, key];
  let secret = '';
  if (fs.existsSync(secretSrc)) {
    secret = fs.readFileSync(secretSrc, 'utf8').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    secret = secret.replace(/^Bearer\s+/i, '').replace(/^token\s+/i, '').trim();
    args.push('--match', secretSrc);
  }
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
  let parsed = null;
  try { parsed = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).pop()); } catch (_) {}
  if (!parsed || !parsed.ok || parsed.matches === false) {
    throw new Error('Embedded GitHub token verification failed; refusing to publish. ' + (parsed && parsed.error ? parsed.error : ''));
  }
  if (secret) {
    for (const file of [dat, key]) {
      if (fs.readFileSync(file, 'utf8').includes(secret)) {
        throw new Error('Plaintext token literal found in ' + path.basename(file) + '; refusing to publish.');
      }
    }
  }
  console.log('[publish] Embedded GitHub token verified: AES-256-GCM, length ' + parsed.length + ', split key shares present, no plaintext literal.');
}

function noteBullets(text, fallback) {
  const lines = String(text || '').split(/\r?\n/);
  const bullets = [];
  for (const line of lines) {
    const m = line.trim().match(/^[-*]\s+(.+)$/);
    if (!m) continue;
    let s = m[1].replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
    if (!s) continue;
    if (s.length > 240) s = s.slice(0, 237) + '...';
    bullets.push(s);
    if (bullets.length >= 12) break;
  }
  return bullets.length ? bullets : [fallback];
}

async function main() {
  const verFile = readJson(VERSION_FILE);
  const version = String(arg('--version') || verFile.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid version: ' + version);
  const tag = 'v' + version;
  const repo = String(verFile.repo || 'junoooo1/exodus-test');

  const notesFile = arg('--notes-file');
  const notesArg = has('--notes') ? String(arg('--notes') || '') : '';
  let notesBody = notesArg;
  if (notesFile) {
    if (!fs.existsSync(notesFile)) throw new Error('Notes file not found: ' + notesFile);
    notesBody = fs.readFileSync(notesFile, 'utf8').trim();
  }
  if (!notesBody) notesBody = 'Exodus Test ' + tag;

  // Sync the version across the app metadata before building so the copied
  // app, Windows installer, mac bundle and manifest all agree.
  verFile.version = version;
  writeJson(VERSION_FILE, verFile);
  const pkg = readJson(PACKAGE_FILE);
  if (pkg.version !== version) { pkg.version = version; writeJson(PACKAGE_FILE, pkg); }

  const macZipName = `ExodusTest-${version}-arm64-mac.zip`;
  const macZip = path.join(DIST, macZipName);

  if (!has('--skip-build')) {
    run('node', ['tools/patch-copy.js']);
    run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'installer\\build.ps1']);
    run('node', ['tools/build-mac.js', '--version', version, '--skip-patch']);
  }
  if (!fs.existsSync(SETUP)) throw new Error('Missing Windows setup: ' + SETUP);
  if (!fs.existsSync(macZip)) throw new Error('Missing macOS zip: ' + macZip);

  // Every outgoing build must carry the encrypted build-time registry token
  // (AES-256-GCM ciphertext + per-build split key module, both gitignored).
  // Refuse to write a release feed or publish artifacts if that is not true.
  verifyEmbeddedTokenForRelease();

  const setupSize = fs.statSync(SETUP).size;
  const setupSha = sha256(SETUP);
  const macSize = fs.statSync(macZip).size;
  const macSha = sha256(macZip);

  const winAsset = {
    name: WINDOWS_ASSET_NAME,
    url: 'https://github.com/' + repo + '/releases/download/' + tag + '/' + WINDOWS_ASSET_NAME,
    sha256: setupSha,
    size: setupSize
  };
  const macAsset = {
    name: MAC_ASSET_NAME,
    url: 'https://github.com/' + repo + '/releases/download/' + tag + '/' + MAC_ASSET_NAME,
    sha256: macSha,
    size: macSize
  };
  const feed = {
    name: 'Exodus Test',
    version,
    tag,
    notes: noteBullets(notesBody, 'Exodus Test ' + tag),
    publishedAt: new Date().toISOString(),
    // Legacy single-asset field kept for v1.2.0 Windows clients.
    asset: winAsset,
    assets: {
      'win32-x64': winAsset,
      'darwin-arm64': macAsset
    }
  };
  fs.mkdirSync(DIST, { recursive: true });
  writeJson(FEED, feed);
  const feedSize = fs.statSync(FEED).size;
  const feedSha = sha256(FEED);

  const shasums = [
    `${setupSha} *${WINDOWS_ASSET_NAME}`,
    `${macSha} *${MAC_ASSET_NAME}`,
    `${feedSha} *update-feed.json`
  ].join('\n') + '\n';
  fs.writeFileSync(SHASUMS, shasums, 'utf8');

  console.log('Feed written:', FEED);
  console.log('Version:', version);
  console.log('Windows:', WINDOWS_ASSET_NAME, setupSize, setupSha);
  console.log('macOS:  ', MAC_ASSET_NAME, '<-', macZipName, macSize, macSha);
  console.log('Feed:   ', feedSize, feedSha);

  if (fs.existsSync(MANIFEST)) {
    const manifest = readJson(MANIFEST);
    manifest.version = version;
    manifest.release_tag = tag;
    manifest.asset = WINDOWS_ASSET_NAME;
    manifest.asset_size_bytes = setupSize;
    manifest.asset_sha256 = setupSha;
    manifest.macos_asset = MAC_ASSET_NAME;
    manifest.macos_source_zip = macZipName;
    manifest.macos_asset_size_bytes = macSize;
    manifest.macos_asset_sha256 = macSha;
    manifest.macos_runtime = 'Electron 41.0.3 darwin-arm64 (official release), ad-hoc signed with rcodesign 0.29.0, not notarized';
    if (fs.existsSync(PAYLOAD_ZIP)) {
      manifest.embedded_payload_zip_size_bytes = fs.statSync(PAYLOAD_ZIP).size;
      manifest.embedded_payload_zip_sha256 = sha256(PAYLOAD_ZIP);
    }
    writeJson(MANIFEST, manifest);
    console.log('Manifest updated:', MANIFEST);
  }

  // Verify the actual artifacts (Windows payload + macOS zip) contain the
  // encrypted build-time token and match the manifest/source before anything
  // is published. verify-release.ps1 decrypts the embedded token in both
  // artifacts without printing it and rejects plaintext token literals.
  console.log('[publish] Verifying release artifacts and embedded encrypted token...');
  run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'tools\\verify-release.ps1']);

  if (!has('--publish')) {
    console.log('Dry run complete. Re-run with --publish to create/update the GitHub release.');
    return;
  }

  const token = ghToken();
  const api = 'https://api.github.com/repos/' + repo;
  let release;
  try {
    release = (await httpsJson('GET', api + '/releases/tags/' + encodeURIComponent(tag), token)).json;
    console.log('Found existing release', tag);
    if (notesFile || notesArg) {
      release = (await httpsJson('PATCH', api + '/releases/' + release.id, token, { body: notesBody })).json;
      console.log('Updated existing release notes');
    }
  } catch (e) {
    if (e.status !== 404) throw e;
    release = (await httpsJson('POST', api + '/releases', token, {
      tag_name: tag,
      name: 'Exodus Test ' + tag,
      body: notesBody,
      draft: false,
      prerelease: false
    })).json;
    console.log('Created release', tag);
  }

  const assets = (await httpsJson('GET', api + '/releases/' + release.id + '/assets?per_page=100', token)).json || [];
  for (const a of assets) {
    if (PUBLISHED_NAMES.includes(a.name)) {
      await httpsJson('DELETE', api + '/releases/assets/' + a.id, token);
      console.log('Deleted old asset', a.name);
    }
  }
  console.log('Uploading ' + WINDOWS_ASSET_NAME + '...');
  await uploadAsset(release.upload_url, token, SETUP, WINDOWS_ASSET_NAME, 'application/octet-stream');
  console.log('Uploading ' + MAC_ASSET_NAME + '...');
  await uploadAsset(release.upload_url, token, macZip, MAC_ASSET_NAME, 'application/octet-stream');
  console.log('Uploading update-feed.json...');
  await uploadAsset(release.upload_url, token, FEED, 'update-feed.json', 'application/json');
  console.log('Uploading SHASUMS256.txt...');
  await uploadAsset(release.upload_url, token, SHASUMS, 'SHASUMS256.txt', 'text/plain');
  console.log('Published:', release.html_url);
}

main().catch(err => { console.error(err && err.stack || err); process.exit(1); });
