'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEV_KID,
  DEV_PRIVATE_KEY_PEM,
  DEV_KEYRING,
  PROD_KEYRING,
  getKeyring,
  generateEd25519KeyPair,
  validatePayload,
  encodeLicense,
  parseLicense,
  verifyLicense,
  evaluateLicense,
  hashMachineFingerprint,
  readHostFingerprintFiles,
} = require('../src');

const MACHINE_A = hashMachineFingerprint({
  machineId: '11111111222222223333333344444444',
  productUuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
});
const MACHINE_B = hashMachineFingerprint({
  machineId: '99999999888888887777777766666666',
  productUuid: 'ffffffff-0000-1111-2222-333333333333',
});

function makePayload(overrides = {}) {
  return {
    schemaVersion: 1,
    kid: 'mv-prod-2026-01',
    type: 'standard',
    licenseId: 'lic_2026_tsi_001',
    customer: 'Taman Safari Indonesia',
    machineId: MACHINE_A,
    issuedAt: '2026-12-01T00:00:00Z',
    expiresAt: '2027-12-01T23:59:59Z',
    graceDays: 14,
    maxCameras: 16,
    maxUseCasesPerCamera: 4,
    useCases: {
      vehicle_gate: 4,
      cashier_presence: 4,
      restaurant_counter: 2,
      restaurant_table: 2,
    },
    features: ['webhooks', 'pdf_export'],
    ...overrides,
  };
}

test('encodeLicense and verifyLicense round-trip with Ed25519', () => {
  const kp = generateEd25519KeyPair();
  const keyring = { 'mv-prod-2026-01': kp.publicKey };
  const payload = makePayload();

  const token = encodeLicense(payload, kp.privateKey);
  assert.match(token, /^mv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  const parsed = parseLicense(token);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.prefix, 'mv1');

  const verified = verifyLicense(token, keyring);
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.payload, payload);
});

test('verifies raw signed bytes regardless of original JSON formatting', () => {
  const kp = generateEd25519KeyPair();
  const keyring = { 'mv-prod-2026-01': kp.publicKey };
  // Pretty-printed JSON with reversed key order signed directly as raw bytes
  const prettyJson = JSON.stringify(makePayload(), null, 2);
  const payloadB64 = Buffer.from(prettyJson, 'utf8').toString('base64url');
  const signingInput = `mv1.${payloadB64}`;
  const sigB64 = crypto.sign(null, Buffer.from(signingInput, 'ascii'), kp.privateKey).toString('base64url');
  const token = `${signingInput}.${sigB64}`;

  const verified = verifyLicense(token, keyring);
  assert.equal(verified.ok, true);
  assert.equal(verified.payload.licenseId, 'lic_2026_tsi_001');
});

test('rejects tampered payload or tampered signature', () => {
  const kp = generateEd25519KeyPair();
  const keyring = { 'mv-prod-2026-01': kp.publicKey };
  const token = encodeLicense(makePayload(), kp.privateKey);
  const [prefix, payloadB64, sigB64] = token.split('.');

  // Mutate payload (raise maxCameras from 16 to 99) without re-signing
  const modifiedPayload = makePayload({ maxCameras: 99 });
  const tamperedB64 = Buffer.from(JSON.stringify(modifiedPayload), 'utf8').toString('base64url');
  const tamperedToken = `${prefix}.${tamperedB64}.${sigB64}`;
  const res1 = verifyLicense(tamperedToken, keyring);
  assert.equal(res1.ok, false);
  assert.equal(res1.reason, 'invalid_signature');

  // Flip a character in signature
  const flippedSig = (sigB64[0] === 'A' ? 'B' : 'A') + sigB64.slice(1);
  const res2 = verifyLicense(`${prefix}.${payloadB64}.${flippedSig}`, keyring);
  assert.equal(res2.ok, false);
  assert.equal(res2.reason, 'invalid_signature');
});

test('supports multi-key rotation via kid and rejects unknown or revoked kid', () => {
  const kp1 = generateEd25519KeyPair();
  const kp2 = generateEd25519KeyPair();
  const keyringBoth = {
    'mv-prod-2026-01': kp1.publicKey,
    'mv-prod-2027-01': kp2.publicKey,
  };

  const t1 = encodeLicense(makePayload({ kid: 'mv-prod-2026-01' }), kp1.privateKey);
  const t2 = encodeLicense(makePayload({ kid: 'mv-prod-2027-01' }), kp2.privateKey);

  assert.equal(verifyLicense(t1, keyringBoth).ok, true);
  assert.equal(verifyLicense(t2, keyringBoth).ok, true);

  // Revoke key 1: t2 still verifies, t1 fails with unknown_kid
  const keyringRotated = { 'mv-prod-2027-01': kp2.publicKey };
  const revoked = verifyLicense(t1, keyringRotated);
  assert.equal(revoked.ok, false);
  assert.equal(revoked.reason, 'unknown_kid');
  assert.equal(verifyLicense(t2, keyringRotated).ok, true);
});

test('dev keypair works in dev keyring and is rejected by prod keyring', () => {
  const token = encodeLicense(
    makePayload({
      kid: DEV_KID,
      type: 'trial',
      machineId: '*',
      issuedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2026-12-31T00:00:00Z',
    }),
    DEV_PRIVATE_KEY_PEM,
  );
  assert.equal(verifyLicense(token, DEV_KEYRING).ok, true);
  assert.equal(verifyLicense(token, getKeyring('dev')).ok, true);
  assert.equal(verifyLicense(token, PROD_KEYRING).ok, false);
  assert.equal(verifyLicense(token, getKeyring('prod')).ok, false);
});

test('validatePayload enforces trial wildcard hard cap (<= 35 days) and standard binding', () => {
  // Standard cannot use wildcard machineId
  const stdWildcard = validatePayload(makePayload({ type: 'standard', machineId: '*' }));
  assert.equal(stdWildcard.ok, false);

  // Trial 30 days with wildcard succeeds
  const trial30 = validatePayload(
    makePayload({
      type: 'trial',
      machineId: '*',
      issuedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2026-12-31T00:00:00Z',
    }),
  );
  assert.equal(trial30.ok, true);

  // Trial 35 days exact succeeds
  const trial35 = validatePayload(
    makePayload({
      type: 'trial',
      machineId: '*',
      issuedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-05T00:00:00Z',
    }),
  );
  assert.equal(trial35.ok, true);

  // Trial 36 days with wildcard rejected
  const trial36 = validatePayload(
    makePayload({
      type: 'trial',
      machineId: '*',
      issuedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-06T00:00:00Z',
    }),
  );
  assert.equal(trial36.ok, false);
  assert.ok(trial36.errors.some((e) => e.includes('35 days')));
});

test('evaluateLicense handles ACTIVE, expiringSoon, GRACE, EXPIRED, UNLICENSED, MACHINE_MISMATCH', () => {
  const kp = generateEd25519KeyPair();
  const keyring = { 'mv-prod-2026-01': kp.publicKey };
  const token = encodeLicense(
    makePayload({
      issuedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2026-12-31T00:00:00Z',
      graceDays: 14,
    }),
    kp.privateKey,
  );

  // Missing
  const missing = evaluateLicense({ raw: null, keyring, machineId: MACHINE_A, now: '2026-06-01T00:00:00Z' });
  assert.equal(missing.status, 'UNLICENSED');
  assert.equal(missing.active, false);

  // Active, not expiring soon (> 30 days)
  const active = evaluateLicense({ raw: token, keyring, machineId: MACHINE_A, now: '2026-06-01T00:00:00Z' });
  assert.equal(active.status, 'ACTIVE');
  assert.equal(active.active, true);
  assert.equal(active.expiringSoon, false);

  // Active, expiring soon (<= 30 days)
  const expiring = evaluateLicense({ raw: token, keyring, machineId: MACHINE_A, now: '2026-12-10T00:00:00Z' });
  assert.equal(expiring.status, 'ACTIVE');
  assert.equal(expiring.active, true);
  assert.equal(expiring.expiringSoon, true);
  assert.equal(expiring.daysRemaining, 21);

  // Grace period (day 5 after expiry)
  const grace = evaluateLicense({ raw: token, keyring, machineId: MACHINE_A, now: '2027-01-05T00:00:00Z' });
  assert.equal(grace.status, 'GRACE');
  assert.equal(grace.active, true);
  assert.equal(grace.expiringSoon, true);

  // Expired past grace (day 15 after expiry)
  const expired = evaluateLicense({ raw: token, keyring, machineId: MACHINE_A, now: '2027-01-15T00:00:00Z' });
  assert.equal(expired.status, 'EXPIRED');
  assert.equal(expired.active, false);

  // Machine mismatch
  const mismatch = evaluateLicense({ raw: token, keyring, machineId: MACHINE_B, now: '2026-06-01T00:00:00Z' });
  assert.equal(mismatch.status, 'MACHINE_MISMATCH');
  assert.equal(mismatch.active, false);
});

test('evaluateLicense detects clock rollback > 24h as CLOCK_TAMPERED and tolerates <= 24h', () => {
  const kp = generateEd25519KeyPair();
  const keyring = { 'mv-prod-2026-01': kp.publicKey };
  const token = encodeLicense(
    makePayload({
      issuedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
    }),
    kp.privateKey,
  );

  // 12 hours behind lastSeenAt -> tolerated
  const okDrift = evaluateLicense({
    raw: token,
    keyring,
    machineId: MACHINE_A,
    now: '2026-06-10T00:00:00Z',
    lastSeenAt: '2026-06-10T12:00:00Z',
  });
  assert.equal(okDrift.status, 'ACTIVE');
  assert.equal(okDrift.clockTampered, false);

  // 25 hours behind lastSeenAt -> CLOCK_TAMPERED
  const tampered = evaluateLicense({
    raw: token,
    keyring,
    machineId: MACHINE_A,
    now: '2026-06-09T11:00:00Z',
    lastSeenAt: '2026-06-10T12:00:00Z',
  });
  assert.equal(tampered.status, 'CLOCK_TAMPERED');
  assert.equal(tampered.active, false);
  assert.equal(tampered.clockTampered, true);
  assert.equal(tampered.payload.licenseId, 'lic_2026_tsi_001');
});

test('fingerprint hashes host files deterministically and normalizes case/whitespace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-fp-'));
  try {
    const midFile = path.join(dir, 'machine-id');
    const uuidFile = path.join(dir, 'product-uuid');
    fs.writeFileSync(midFile, '  ABCD1234  \n');
    fs.writeFileSync(uuidFile, '550E8400-E29B-41D4-A716-446655440000\n');

    const res1 = readHostFingerprintFiles({ machineIdPath: midFile, productUuidPath: uuidFile });
    assert.ok(res1);
    assert.deepEqual(res1.sources, ['machine-id', 'product-uuid']);
    assert.match(res1.machineId, /^[0-9a-f]{64}$/);
    assert.equal(
      res1.machineId,
      hashMachineFingerprint({
        machineId: 'abcd1234',
        productUuid: '550e8400-e29b-41d4-a716-446655440000',
      }),
    );

    // Only machine-id present still succeeds
    fs.unlinkSync(uuidFile);
    const res2 = readHostFingerprintFiles({ machineIdPath: midFile, productUuidPath: uuidFile });
    assert.ok(res2);
    assert.deepEqual(res2.sources, ['machine-id']);
    assert.notEqual(res2.machineId, res1.machineId);

    // Neither file present returns null
    fs.unlinkSync(midFile);
    const res3 = readHostFingerprintFiles({ machineIdPath: midFile, productUuidPath: uuidFile });
    assert.equal(res3, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
