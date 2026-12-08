'use strict';

const fs = require('node:fs');
const path = require('node:path');
const prodKeys = require('./prod-keys.json');

const DEV_KID = 'mv-dev-local';

// Development & automated test keypair ONLY. Never trusted in production builds.
const DEV_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAIgNuawRJjO1YQTDQ30AazxCFuuStfLuHkdd9FnRK9qQ=',
  '-----END PUBLIC KEY-----',
  '',
].join('\n');

const DEV_PRIVATE_KEY_PEM = [
  '-----BEGIN PRIVATE KEY-----',
  'MC4CAQAwBQYDK2VwBCIEIEUlxzz/i04eEkCJbFnknx2m1ji8w0upWsLDqEip3NtZ',
  '-----END PRIVATE KEY-----',
  '',
].join('\n');

const DEV_KEYRING = Object.freeze({
  [DEV_KID]: DEV_PUBLIC_KEY_PEM,
});

const PROD_KEYRING = Object.freeze({ ...prodKeys });

/**
 * Build-time license mode baked into Docker release images via `src/build-mode.json`.
 * Defaults to `'dev'` when running from source; `'prod'` builds cannot be downgraded by env vars.
 */
function readBuildMode() {
  const file = path.join(__dirname, 'build-mode.json');
  if (!fs.existsSync(file)) return 'dev';
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed?.mode === 'prod' ? 'prod' : 'dev';
  } catch {
    return 'prod'; // fail-closed if build-mode.json is corrupted
  }
}

const BUILD_MODE = readBuildMode();

function getKeyring(mode) {
  if (mode === 'prod') return PROD_KEYRING;
  if (mode === 'dev') return DEV_KEYRING;
  throw new Error(`Unsupported license keyring mode: ${String(mode)}`);
}

module.exports = {
  BUILD_MODE,
  DEV_KID,
  DEV_PUBLIC_KEY_PEM,
  DEV_PRIVATE_KEY_PEM,
  DEV_KEYRING,
  PROD_KEYRING,
  getKeyring,
};
