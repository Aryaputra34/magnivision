'use strict';

const LICENSE_SCHEMA_VERSION = 1;
const LICENSE_SCHEMA_VERSION_V2 = 2;
const LICENSE_SCHEMA_VERSIONS = Object.freeze([LICENSE_SCHEMA_VERSION, LICENSE_SCHEMA_VERSION_V2]);
const MAX_HOST_GPUS = 16;
const LICENSE_TYPES = Object.freeze(['standard', 'trial']);
const KNOWN_FEATURES = Object.freeze(['webhooks', 'pdf_export']);
const TRIAL_MAX_DURATION_DAYS = 35;
const MAX_GRACE_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const KID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const FEATURE_RE = /^[a-z0-9_]{1,64}$/;
const USE_CASE_RE = /^[a-z0-9_]{1,64}$/;
const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const HOST_HASH_RE = /^[0-9a-f]{64}$/;
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseIsoTimestamp(value) {
  if (typeof value !== 'string' || !ISO_TZ_RE.test(value)) return NaN;
  return Date.parse(value);
}

/**
 * Checks the v2 `host` binding and returns it rebuilt in the signed key order
 * (`minMatch, machineId, productUuid, gpus`; gpus sorted and unique), or `null` with errors pushed.
 */
function validateHost(host, errors) {
  if (!isPlainObject(host)) {
    errors.push('host must be an object');
    return null;
  }
  const before = errors.length;
  const out = { minMatch: host.minMatch };
  let kinds = 0;
  for (const key of ['machineId', 'productUuid']) {
    if (host[key] === undefined) continue;
    if (typeof host[key] !== 'string' || !HOST_HASH_RE.test(host[key])) {
      errors.push(`host.${key} must be a 64-char lowercase hex SHA-256`);
    } else {
      out[key] = host[key];
      kinds += 1;
    }
  }
  if (host.gpus !== undefined) {
    if (!Array.isArray(host.gpus) || host.gpus.length < 1 || host.gpus.length > MAX_HOST_GPUS) {
      errors.push(`host.gpus must be an array of 1-${MAX_HOST_GPUS} hashes`);
    } else if (!host.gpus.every((g) => typeof g === 'string' && HOST_HASH_RE.test(g))) {
      errors.push('host.gpus entries must be 64-char lowercase hex SHA-256');
    } else {
      out.gpus = [...new Set(host.gpus)].sort();
      kinds += 1;
    }
  }
  if (host.machineId === undefined && host.productUuid === undefined && host.gpus === undefined) {
    errors.push('host must contain at least one of machineId, productUuid, gpus');
  }
  if (!Number.isInteger(host.minMatch) || host.minMatch < 1 || (kinds > 0 && host.minMatch > kinds)) {
    errors.push('host.minMatch must be an integer between 1 and the number of host components');
  }
  return errors.length === before ? out : null;
}

/**
 * Validates the decoded license payload (schemaVersion 1 or 2). Returns `{ ok: true, payload }` or `{ ok: false, errors }`.
 */
function validatePayload(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['payload must be a JSON object'] };
  }

  if (!LICENSE_SCHEMA_VERSIONS.includes(input.schemaVersion)) {
    errors.push(`schemaVersion must be one of: ${LICENSE_SCHEMA_VERSIONS.join(', ')}`);
  }
  const isV2 = input.schemaVersion === LICENSE_SCHEMA_VERSION_V2;
  if (typeof input.kid !== 'string' || !KID_RE.test(input.kid)) {
    errors.push('kid must be 1-64 characters matching [A-Za-z0-9._-]');
  }
  if (!LICENSE_TYPES.includes(input.type)) {
    errors.push(`type must be one of: ${LICENSE_TYPES.join(', ')}`);
  }
  if (typeof input.licenseId !== 'string' || input.licenseId.trim().length === 0 || input.licenseId.length > 128) {
    errors.push('licenseId must be a non-empty string (max 128 chars)');
  }
  if (typeof input.customer !== 'string' || input.customer.trim().length === 0 || input.customer.length > 200) {
    errors.push('customer must be a non-empty string (max 200 chars)');
  }

  let host = null;
  if (isV2) {
    if (typeof input.siteId !== 'string' || !SITE_ID_RE.test(input.siteId)) {
      errors.push('siteId must match ^[a-z0-9][a-z0-9-]{1,62}$');
    }
    host = validateHost(input.host, errors);
  } else if (typeof input.machineId !== 'string') {
    errors.push('machineId must be a string');
  } else if (input.machineId === '*') {
    if (input.type !== 'trial') {
      errors.push('machineId "*" is only allowed for trial licenses');
    }
  } else if (!MACHINE_ID_RE.test(input.machineId)) {
    errors.push('machineId must be 8-128 characters matching [A-Za-z0-9._:-]');
  }

  const issuedMs = parseIsoTimestamp(input.issuedAt);
  const expiresMs = parseIsoTimestamp(input.expiresAt);
  if (!Number.isFinite(issuedMs)) {
    errors.push('issuedAt must be an ISO-8601 timestamp with timezone');
  }
  if (!Number.isFinite(expiresMs)) {
    errors.push('expiresAt must be an ISO-8601 timestamp with timezone');
  }
  if (Number.isFinite(issuedMs) && Number.isFinite(expiresMs)) {
    if (expiresMs <= issuedMs) {
      errors.push('expiresAt must be strictly after issuedAt');
    } else if (!isV2 && input.machineId === '*') {
      const durationMs = expiresMs - issuedMs;
      if (durationMs > TRIAL_MAX_DURATION_DAYS * MS_PER_DAY) {
        errors.push(`wildcard trial license duration cannot exceed ${TRIAL_MAX_DURATION_DAYS} days`);
      }
    }
  }

  if (!Number.isInteger(input.graceDays) || input.graceDays < 0 || input.graceDays > MAX_GRACE_DAYS) {
    errors.push(`graceDays must be an integer between 0 and ${MAX_GRACE_DAYS}`);
  }
  if (!Number.isInteger(input.maxCameras) || input.maxCameras < 0 || input.maxCameras > 10000) {
    errors.push('maxCameras must be an integer between 0 and 10000');
  }
  if (
    !Number.isInteger(input.maxUseCasesPerCamera) ||
    input.maxUseCasesPerCamera < 1 ||
    input.maxUseCasesPerCamera > 100
  ) {
    errors.push('maxUseCasesPerCamera must be an integer between 1 and 100');
  }

  if (!isPlainObject(input.useCases)) {
    errors.push('useCases must be an object mapping useCase id to integer quota');
  } else {
    for (const [uc, quota] of Object.entries(input.useCases)) {
      if (!USE_CASE_RE.test(uc)) {
        errors.push(`invalid useCase key "${uc}"`);
      }
      if (!Number.isInteger(quota) || quota < 0 || quota > 10000) {
        errors.push(`useCases["${uc}"] must be an integer between 0 and 10000`);
      }
    }
  }

  if (!Array.isArray(input.features)) {
    errors.push('features must be an array of strings');
  } else {
    const seen = new Set();
    for (const feature of input.features) {
      if (typeof feature !== 'string' || !FEATURE_RE.test(feature)) {
        errors.push(`invalid feature "${String(feature)}"`);
      } else if (seen.has(feature)) {
        errors.push(`duplicate feature "${feature}"`);
      } else {
        seen.add(feature);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const common = {
    schemaVersion: input.schemaVersion,
    kid: input.kid,
    type: input.type,
    licenseId: input.licenseId.trim(),
    customer: input.customer.trim(),
  };
  const binding = isV2 ? { siteId: input.siteId, host } : { machineId: input.machineId };

  return {
    ok: true,
    payload: {
      ...common,
      ...binding,
      issuedAt: input.issuedAt,
      expiresAt: input.expiresAt,
      graceDays: input.graceDays,
      maxCameras: input.maxCameras,
      maxUseCasesPerCamera: input.maxUseCasesPerCamera,
      useCases: { ...input.useCases },
      features: [...input.features],
    },
  };
}

module.exports = {
  LICENSE_SCHEMA_VERSION,
  LICENSE_SCHEMA_VERSION_V2,
  LICENSE_SCHEMA_VERSIONS,
  LICENSE_TYPES,
  KNOWN_FEATURES,
  TRIAL_MAX_DURATION_DAYS,
  MAX_GRACE_DAYS,
  MS_PER_DAY,
  validatePayload,
};
