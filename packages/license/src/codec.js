'use strict';

const crypto = require('node:crypto');
const { validatePayload } = require('./validator');

const TOKEN_PREFIX = 'mv1';
const MAX_TOKEN_BYTES = 65536;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ED25519_SIG_BYTES = 64;

/** Generates an Ed25519 keypair encoded as SPKI/PKCS8 PEM strings. */
function generateEd25519KeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

/**
 * Validates and signs raw ASCII bytes of `mv1.<base64url(utf8(json))>` using Ed25519.
 * Never depends on canonical JSON re-serialization at verify time.
 */
function encodeLicense(payload, privateKeyPem) {
  const checked = validatePayload(payload);
  if (!checked.ok) {
    throw new Error(`Invalid license payload: ${checked.errors.join('; ')}`);
  }
  const payloadB64 = Buffer.from(JSON.stringify(checked.payload), 'utf8').toString('base64url');
  const signingInput = `${TOKEN_PREFIX}.${payloadB64}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'ascii'), privateKeyPem);
  return `${signingInput}.${sig.toString('base64url')}`;
}

/** Parses `mv1.<b64url(payload)>.<b64url(sig)>` without verifying the signature. */
function parseLicense(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'malformed_token' };
  }
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_TOKEN_BYTES) {
    return { ok: false, reason: 'malformed_token' };
  }
  const parts = trimmed.split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: 'malformed_token' };
  }
  const [prefix, payloadB64, sigB64] = parts;
  if (prefix !== TOKEN_PREFIX) {
    return { ok: false, reason: 'unsupported_version' };
  }
  if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) {
    return { ok: false, reason: 'malformed_encoding' };
  }
  const signature = Buffer.from(sigB64, 'base64url');
  if (signature.length !== ED25519_SIG_BYTES) {
    return { ok: false, reason: 'invalid_signature_length' };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  return {
    ok: true,
    raw: trimmed,
    prefix,
    payloadB64,
    sigB64,
    signingInput: `${prefix}.${payloadB64}`,
    signature,
    payload,
  };
}

/** Parses, validates payload schema, looks up `kid` in keyring, and verifies the Ed25519 signature. */
function verifyLicense(raw, keyring) {
  const parsed = parseLicense(raw);
  if (!parsed.ok) return parsed;

  const validated = validatePayload(parsed.payload);
  if (!validated.ok) {
    return { ok: false, reason: 'invalid_payload', errors: validated.errors };
  }

  const kid = validated.payload.kid;
  if (!keyring || typeof keyring !== 'object' || !Object.hasOwn(keyring, kid)) {
    return { ok: false, reason: 'unknown_kid', kid };
  }
  const publicKeyPem = keyring[kid];
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) {
    return { ok: false, reason: 'unknown_kid', kid };
  }

  let validSig = false;
  try {
    validSig = crypto.verify(
      null,
      Buffer.from(parsed.signingInput, 'ascii'),
      publicKeyPem,
      parsed.signature,
    );
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }

  if (!validSig) {
    return { ok: false, reason: 'invalid_signature' };
  }

  return {
    ok: true,
    raw: parsed.raw,
    payload: validated.payload,
  };
}

module.exports = {
  TOKEN_PREFIX,
  MAX_TOKEN_BYTES,
  generateEd25519KeyPair,
  encodeLicense,
  parseLicense,
  verifyLicense,
};
