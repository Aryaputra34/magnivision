'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FINGERPRINT_DOMAIN = 'mv-machine-v1';
const HOST_ID_DOMAIN_V2 = 'mv-host-v2';
const HOST_COMPONENT_KINDS = Object.freeze(['machine-id', 'product-uuid', 'gpu']);
const MAX_HOST_GPUS = 16;
const HOST_HASH_RE = /^[0-9a-f]{64}$/;

// DMI product_uuid values that board vendors ship unset or as placeholders: not unique per host.
const JUNK_PRODUCT_UUID_TEXT = new Set([
  'not settable',
  'not specified',
  'not present',
  'not available',
  'default string',
  'to be filled by o.e.m.',
  'none',
]);
const JUNK_PRODUCT_UUIDS = new Set(['03000200-0400-0500-0006-000700080009']);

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

function normalizeComponent(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Host ID v2: hashes one host component on its own as
 * `sha256_hex("mv-host-v2\n" + kind + "\n" + value + "\n")`, value trimmed and lowercased.
 */
function hashHostComponent(kind, value) {
  if (!HOST_COMPONENT_KINDS.includes(kind)) {
    throw new Error(`Unknown host component kind "${String(kind)}"`);
  }
  const v = normalizeComponent(value);
  if (!v) {
    throw new Error(`Host component "${kind}" must not be empty`);
  }
  return crypto
    .createHash('sha256')
    .update(`${HOST_ID_DOMAIN_V2}\n${kind}\n${v}\n`, 'utf8')
    .digest('hex');
}

/** True when a DMI product_uuid is empty or a known placeholder, so it must not identify the host. */
function isJunkProductUuid(value) {
  const v = normalizeComponent(value);
  if (!v) return true;
  if (JUNK_PRODUCT_UUID_TEXT.has(v) || JUNK_PRODUCT_UUIDS.has(v)) return true;
  const compact = v.replace(/-/g, '');
  if (!compact) return true;
  // One repeated character covers all-zero and all-f UUIDs as well.
  return /^(.)\1*$/.test(compact);
}

/** Extracts the `GPU UUID:` value from an NVIDIA `/proc/driver/nvidia/gpus/<bus>/information` file. */
function parseNvidiaGpuUuid(text) {
  if (typeof text !== 'string') return '';
  const match = /^GPU UUID:\s*(\S+)\s*$/m.exec(text);
  return match ? match[1].toLowerCase() : '';
}

/** Reads the raw GPU UUIDs of every NVIDIA GPU below `gpusDir`; a missing directory gives `[]`. */
function readNvidiaGpuUuids(gpusDir) {
  let entries;
  try {
    entries = fs.readdirSync(gpusDir);
  } catch {
    return [];
  }
  const uuids = [];
  for (const entry of entries) {
    const uuid = parseNvidiaGpuUuid(readOptionalFile(path.join(gpusDir, entry, 'information')));
    if (uuid) uuids.push(uuid);
  }
  return uuids;
}

function normalizeGpuHashes(hashes) {
  return [...new Set(hashes)].sort().slice(0, MAX_HOST_GPUS);
}

/**
 * Builds the v2 host IDs object `{ v: 2, machineId?, productUuid?, gpus? }` from raw host values.
 * Junk product UUIDs and empty values are left out. Returns `null` when no component remains.
 */
function buildHostIdsV2({ machineId = '', productUuid = '', gpuUuids = [] } = {}) {
  const ids = { v: 2 };
  if (normalizeComponent(machineId)) {
    ids.machineId = hashHostComponent('machine-id', machineId);
  }
  if (!isJunkProductUuid(productUuid)) {
    ids.productUuid = hashHostComponent('product-uuid', productUuid);
  }
  const gpus = normalizeGpuHashes(
    (Array.isArray(gpuUuids) ? gpuUuids : [])
      .filter((g) => normalizeComponent(g))
      .map((g) => hashHostComponent('gpu', g)),
  );
  if (gpus.length > 0) ids.gpus = gpus;
  return ids.machineId || ids.productUuid || ids.gpus ? ids : null;
}

/**
 * Reads the host identity files and returns the v2 host IDs object, or `null` when none is usable.
 * Defaults are the paths inside the root `machine-id-init` container.
 */
function readHostIdsV2({
  machineIdPath = '/host/machine-id',
  productUuidPath = '/host/product-uuid',
  nvidiaGpusDir = '/host/proc-driver/nvidia/gpus',
} = {}) {
  return buildHostIdsV2({
    machineId: readOptionalFile(machineIdPath),
    productUuid: readOptionalFile(productUuidPath),
    gpuUuids: readNvidiaGpuUuids(nvidiaGpusDir),
  });
}

/**
 * Checks a parsed host-ids.json value. Returns the normalized `{ v: 2, ... }` object or `null`.
 */
function parseHostIdsV2(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || input.v !== 2) {
    return null;
  }
  const ids = { v: 2 };
  if (input.machineId !== undefined) {
    if (typeof input.machineId !== 'string' || !HOST_HASH_RE.test(input.machineId)) return null;
    ids.machineId = input.machineId;
  }
  if (input.productUuid !== undefined) {
    if (typeof input.productUuid !== 'string' || !HOST_HASH_RE.test(input.productUuid)) return null;
    ids.productUuid = input.productUuid;
  }
  if (input.gpus !== undefined) {
    if (
      !Array.isArray(input.gpus) ||
      input.gpus.length > MAX_HOST_GPUS ||
      !input.gpus.every((g) => typeof g === 'string' && HOST_HASH_RE.test(g))
    ) {
      return null;
    }
    const gpus = normalizeGpuHashes(input.gpus);
    if (gpus.length > 0) ids.gpus = gpus;
  }
  return ids.machineId || ids.productUuid || ids.gpus ? ids : null;
}

module.exports = {
  FINGERPRINT_DOMAIN,
  HOST_ID_DOMAIN_V2,
  HOST_COMPONENT_KINDS,
  MAX_HOST_GPUS,
  hashMachineFingerprint,
  readHostFingerprintFiles,
  hashHostComponent,
  isJunkProductUuid,
  parseNvidiaGpuUuid,
  readNvidiaGpuUuids,
  buildHostIdsV2,
  readHostIdsV2,
  parseHostIdsV2,
};
