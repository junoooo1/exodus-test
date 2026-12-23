'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION_FILE = path.join(ROOT, 'sim-source', 'src', 'app', 'main', 'app-version.json');
const DIST = path.join(ROOT, 'dist');
const SETUP = path.join(DIST, 'ExodusTest-Setup.exe');
const FEED = path.join(DIST, 'update-feed.json');
const MANIFEST = path.join(ROOT, 'installer', 'release-manifest.json');

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}
function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, shell: false, ...(opts || {}) });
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

async function main() {
  const verFile = readJson(VERSION_FILE);
  const version = String(arg('--version') || verFile.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid version: ' + version);
  const tag = 'v' + version;
  const repo = String(verFile.repo || 'junoooo1/exodus-test');
  const notes = has('--notes') ? String(arg('--notes') || '') : '';

  if (!has('--skip-build')) {
    run('node', ['tools/patch-copy.js']);
    run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'installer\\build.ps1']);
  }
  if (!fs.existsSync(SETUP)) throw new Error('Missing setup: ' + SETUP);

  const stat = fs.statSync(SETUP);
  const digest = sha256(SETUP);
  const feed = {
    name: 'Exodus Test',
    version,
    tag,
    notes: notes ? [notes] : ['Exodus Test ' + tag],
    publishedAt: new Date().toISOString(),
    asset: {
      name: 'ExodusTest-Setup.exe',
      url: 'https://github.com/' + repo + '/releases/download/' + tag + '/ExodusTest-Setup.exe',
      sha256: digest,
      size: stat.size
    }
  };
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(FEED, JSON.stringify(feed, null, 2) + '\n');
  console.log('Feed written:', FEED);
  console.log('Version:', version);
  console.log('SHA256:', digest);
  console.log('Size:', stat.size);

  verFile.version = version;
  fs.writeFileSync(VERSION_FILE, JSON.stringify(verFile, null, 2) + '\n');
  if (fs.existsSync(MANIFEST)) {
    const manifest = readJson(MANIFEST);
    manifest.version = version;
    manifest.release_tag = tag;
    manifest.asset_size_bytes = stat.size;
    manifest.asset_sha256 = digest;
    fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  }

  if (!has('--publish')) {
    console.log('Dry run complete. Re-run with --publish to create/update GitHub release.');
    return;
  }

  const token = ghToken();
  const api = 'https://api.github.com/repos/' + repo;
  let release;
  try {
    release = (await httpsJson('GET', api + '/releases/tags/' + encodeURIComponent(tag), token)).json;
    console.log('Found existing release', tag);
  } catch (e) {
    if (e.status !== 404) throw e;
    release = (await httpsJson('POST', api + '/releases', token, {
      tag_name: tag,
      name: 'Exodus Test ' + tag,
      body: notes || ('Exodus Test ' + tag + '\n\nAutomatic in-app update.'),
      draft: false,
      prerelease: false
    })).json;
    console.log('Created release', tag);
  }

  const assets = (await httpsJson('GET', api + '/releases/' + release.id + '/assets?per_page=100', token)).json || [];
  for (const a of assets) {
    if (a.name === 'ExodusTest-Setup.exe' || a.name === 'update-feed.json') {
      await httpsJson('DELETE', api + '/releases/assets/' + a.id, token);
      console.log('Deleted old asset', a.name);
    }
  }
  console.log('Uploading ExodusTest-Setup.exe...');
  await uploadAsset(release.upload_url, token, SETUP, 'ExodusTest-Setup.exe', 'application/octet-stream');
  console.log('Uploading update-feed.json...');
  await uploadAsset(release.upload_url, token, FEED, 'update-feed.json', 'application/json');
  console.log('Published:', release.html_url);
}

main().catch(err => { console.error(err && err.stack || err); process.exit(1); });
