'use strict';

/*
 * Creates the isolated Exodus Test application directory from the installed
 * Exodus Desktop application. This is READ-ONLY with respect to the original:
 * the original app.asar is hashed and extracted, never edited or moved.
 *
 * The extracted application is written as an unpacked Electron app folder
 * (resources/app), so no asar patching is needed and every change is reversible.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const asar = require('@electron/asar');

const ORIGINAL_ROOT = process.env.EXODUS_ORIGINAL ||
  path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE, 'AppData', 'Local'), 'exodus');
const ORIGINAL_VERSION_DIR = process.env.EXODUS_VERSION_DIR ||
  path.join(ORIGINAL_ROOT, 'app-26.12.14');
const ORIGINAL_ASAR = path.join(ORIGINAL_VERSION_DIR, 'resources', 'app.asar');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const INSTALL_DIR = path.join(PROJECT_ROOT, 'install');
const APP_DIR = path.join(INSTALL_DIR, 'resources', 'app');

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('error', reject);
    s.on('data', chunk => h.update(chunk));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function copyRuntimeFiles() {
  const skip = new Set([
    path.join('resources', 'app.asar'),
    path.join('resources', 'app.asar.unpacked')
  ]);

  fs.mkdirSync(INSTALL_DIR, { recursive: true });
  for (const entry of fs.readdirSync(ORIGINAL_VERSION_DIR, { withFileTypes: true })) {
    if (entry.name === 'resources') continue;
    const src = path.join(ORIGINAL_VERSION_DIR, entry.name);
    const dst = path.join(INSTALL_DIR, entry.name);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }

  const srcResources = path.join(ORIGINAL_VERSION_DIR, 'resources');
  const dstResources = path.join(INSTALL_DIR, 'resources');
  fs.mkdirSync(dstResources, { recursive: true });
  for (const entry of fs.readdirSync(srcResources, { withFileTypes: true })) {
    if (skip.has(path.join('resources', entry.name))) continue;
    fs.cpSync(path.join(srcResources, entry.name), path.join(dstResources, entry.name), {
      recursive: true,
      force: true
    });
  }

  // The versioned Exodus.exe becomes our independently launchable exe.
  const exe = path.join(INSTALL_DIR, 'Exodus.exe');
  const testExe = path.join(INSTALL_DIR, 'ExodusTest.exe');
  if (fs.existsSync(exe)) fs.renameSync(exe, testExe);
}

function copyAppIcon() {
  // Use Exodus' real rounded-square app icon (the original app.ico is a
  // transparent raw logo and looks wrong on shortcuts). The bundled ICO is
  // the same icon embedded in Exodus.exe.
  const icon = path.join(APP_DIR, 'src', 'static', 'icons', 'ICO', 'exodus-icon.ico');
  if (fs.existsSync(icon)) fs.copyFileSync(icon, path.join(INSTALL_DIR, 'app.ico'));
}

async function main() {
  if (!fs.existsSync(ORIGINAL_ASAR)) {
    throw new Error(`Original Exodus app.asar not found: ${ORIGINAL_ASAR}`);
  }

  console.log('Original app.asar:', ORIGINAL_ASAR);
  const originalHash = await hashFile(ORIGINAL_ASAR);
  console.log('Original SHA-256 :', originalHash);

  if (fs.existsSync(APP_DIR)) {
    fs.rmSync(APP_DIR, { recursive: true, force: true });
  }
  copyRuntimeFiles();

  fs.mkdirSync(APP_DIR, { recursive: true });
  asar.extractAll(ORIGINAL_ASAR, APP_DIR);
  copyAppIcon();
  console.log('Extracted app to :', APP_DIR);

  const manifest = {
    sourceInstallation: ORIGINAL_ROOT,
    sourceAsar: ORIGINAL_ASAR,
    sourceAsarSha256: originalHash,
    extractedAt: new Date().toISOString(),
    note: 'Read-only copy. Original wallet data was never opened, copied or modified.',
    launch: path.join(INSTALL_DIR, 'ExodusTest.exe'),
    userData: path.join(process.env.LOCALAPPDATA || '', 'ExodusTest', 'userData')
  };
  fs.writeFileSync(path.join(INSTALL_DIR, 'ISOLATED-COPY.json'),
    JSON.stringify(manifest, null, 2) + '\n');

  const top = fs.readdirSync(APP_DIR).filter(n => !n.startsWith('.'));
  console.log('Top-level files  :', top.slice(0, 40).join(', '));
}

main().catch(err => {
  console.error(err.stack || err);
  process.exit(1);
});
