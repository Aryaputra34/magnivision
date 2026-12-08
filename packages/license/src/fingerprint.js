'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

const FINGERPRINT_DOMAIN = 'mv-machine-v1';

/**
 * Computes a deterministic 64-char hex SHA-256 machine fingerprint from host identifiers.
 */
function hashMachineFingerprint({ machineId = '', productUuid = '' }) {
  const m = typeof machineId === 'string' ? machineId.trim().toLowerCase() : '';
  const u = typeof productUuid === 'string' ? productUuid.trim().toLowerCase() : '';
  if (!m && !u) {
    throw new Error('At least one host identifier (machineId or productUuid) is required');
  }
  return crypto
    .createHash('sha256')
    .update(`${FINGERPRINT_DOMAIN}\n${m}\n${u}\n`, 'utf8')
    .digest('hex');
}

function readOptionalFile(filePath) {
  if (!filePath) return '';
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Reads mounted Linux host identity files (intended for the root init container).
 * Returns `{ machineId, sources }` or `null` if neither file could be read.
 */
function readHostFingerprintFiles({
  machineIdPath = '/host/machine-id',
  productUuidPath = '/host/product-uuid',
} = {}) {
  const rawMachineId = readOptionalFile(machineIdPath);
  const rawProductUuid = readOptionalFile(productUuidPath);
  if (!rawMachineId && !rawProductUuid) return null;

  const sources = [];
  if (rawMachineId) sources.push('machine-id');
  if (rawProductUuid) sources.push('product-uuid');

  return {
    machineId: hashMachineFingerprint({
      machineId: rawMachineId,
      productUuid: rawProductUuid,
    }),
    sources,
  };
}

module.exports = {
  FINGERPRINT_DOMAIN,
  hashMachineFingerprint,
  readHostFingerprintFiles,
};
