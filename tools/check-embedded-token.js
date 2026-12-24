'use strict';

// Verifies the build-time encrypted GitHub token shipped in a release artifact.
// Usage: node tools/check-embedded-token.js <sim-embedded-token.dat> <sim-embedded-key.js> [--match <token-source-file>]
// Prints one JSON line { ok, length, kind, matches }. It never prints the token.
// This helper contains no secret: the key shares only exist inside the shipped
// app bundle (sim-embedded-key.js), which is generated at build time.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INFO = 'exodus-test embedded registry token v1';
const TOKEN_RE = /^(github_pat_|ghp_)[A-Za-z0-9_]+$/;

function result(ok, length, kind, matches, error) {
  return { ok: !!ok, length: Number(length) || 0, kind: kind || 'unknown', matches: matches === undefined ? null : matches, error: error || '' };
}

function tokenKind(token) {
  const s = String(token || '');
  if (s.startsWith('github_pat_')) return 'github_pat_';
  if (s.startsWith('ghp_')) return 'ghp_';
  return 'unknown';
}

function readKey(keyFile) {
  let mod = null;
  try { mod = require(path.resolve(keyFile)); } catch (err) { return null; }
  if (!mod || !Array.isArray(mod.shares) || mod.shares.length < 2) return null;
  const parts = mod.shares.map(s => Buffer.from(String(s || ''), 'base64'));
  const len = parts[0].length;
  if (len !== 32) return null;
  for (const part of parts) if (part.length !== len) return null;
  const key = Buffer.alloc(len);
  for (const part of parts) {
    for (let i = 0; i < len; i++) key[i] ^= part[i];
    part.fill(0);
  }
  return key;
}

function decrypt(datFile, keyFile) {
  const dataKey = readKey(keyFile);
  if (!dataKey) return { ok: false, error: 'key shares missing or invalid' };
  let encKey = null;
  try {
    const env = JSON.parse(fs.readFileSync(datFile, 'utf8'));
    if (!env || env.v !== 1 || env.alg !== 'aes-256-gcm' || env.kdf !== 'hkdf-sha256') {
      return { ok: false, error: 'unsupported envelope' };
    }
    const salt = Buffer.from(String(env.salt || ''), 'base64');
    encKey = Buffer.from(crypto.hkdfSync('sha256', dataKey, salt, Buffer.from(INFO, 'utf8'), 32));
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, Buffer.from(String(env.iv || ''), 'base64'));
    decipher.setAuthTag(Buffer.from(String(env.tag || ''), 'base64'));
    const raw = Buffer.concat([
      decipher.update(Buffer.from(String(env.ct || ''), 'base64')),
      decipher.final()
    ]).toString('utf8');
    const line = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    const token = line.replace(/^Bearer\s+/i, '').replace(/^token\s+/i, '').trim();
    const valid = token.length >= 20 && token.length <= 255 && !/\s/.test(token) && TOKEN_RE.test(token);
    if (!valid) return { ok: false, error: 'decrypted value is not a GitHub token' };
    return { ok: true, token, length: token.length, kind: tokenKind(token) };
  } catch (err) {
    return { ok: false, error: 'decryption failed' };
  } finally {
    dataKey.fill(0);
    if (encKey) encKey.fill(0);
  }
}

const args = process.argv.slice(2);
const datFile = args[0];
const keyFile = args[1];
const matchIdx = args.indexOf('--match');
const matchFile = matchIdx !== -1 ? args[matchIdx + 1] : '';

if (!datFile || !keyFile) {
  console.log(JSON.stringify(result(false, 0, 'unknown', null, 'usage: check-embedded-token.js <dat> <key.js> [--match <file>]')));
  process.exit(0);
}

const dec = decrypt(datFile, keyFile);
if (!dec.ok) {
  console.log(JSON.stringify(result(false, 0, 'unknown', null, dec.error)));
  process.exit(0);
}

let matches = null;
if (matchFile) {
  try {
    const raw = fs.readFileSync(matchFile, 'utf8');
    const line = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    const expected = line.replace(/^Bearer\s+/i, '').replace(/^token\s+/i, '').trim();
    matches = expected === dec.token;
  } catch (err) {
    matches = false;
  }
}

console.log(JSON.stringify(result(true, dec.length, dec.kind, matches, '')));
