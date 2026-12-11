'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEV_PRIVATE_KEY_PEM,
  DEV_KEYRING,
  validatePayload,
  encodeLicense,
  verifyLicense,
  evaluateLicense,
  hashMachineFingerprint,
  hashHostComponent,
  isJunkProductUuid,
  buildHostIdsV2,
  readHostIdsV2,
  parseHostIdsV2,
} = require('../src');

// Raw host values of the golden vector and their v2 component hashes (shared with the license portal).
const RAW_MACHINE_ID = '0123456789abcdef0123456789abcdef';
const RAW_PRODUCT_UUID = '4c4c4544-0042-3510-8051-b2c04f565432';
const RAW_GPU_UUID = 'GPU-8f3c1a2b-0000-1111-2222-333344445555';
const H_MACHINE_ID = '3d6a36951ed7cc93d32de7813470147abf4586f734cadbae891fd322938e864b';
const H_PRODUCT_UUID = 'aa63819dd6569d48ef320df6a6c85688404e7faa05194aa1560b8f1cf37362b8';
const H_GPU = '300e0a6b81c4a52d72ee252215330444cfc946bfd3cac9b361239ef091839854';

const GOLDEN_TOKEN =
  'mv1.eyJzY2hlbWFWZXJzaW9uIjoyLCJraWQiOiJtdi1kZXYtbG9jYWwiLCJ0eXBlIjoic3RhbmRhcmQiLCJsaWNlbnNlSWQiOiJsaWNfZ29sZGVuXzAwMDEiLCJjdXN0b21lciI6IkdvbGRlbiBUZXN0IEN1c3RvbWVyIiwic2l0ZUlkIjoidGFtYW4tc2FmYXJpIiwiaG9zdCI6eyJtaW5NYXRjaCI6MiwibWFjaGluZUlkIjoiM2Q2YTM2OTUxZWQ3Y2M5M2QzMmRlNzgxMzQ3MDE0N2FiZjQ1ODZmNzM0Y2FkYmFlODkxZmQzMjI5MzhlODY0YiIsInByb2R1Y3RVdWlkIjoiYWE2MzgxOWRkNjU2OWQ0OGVmMzIwZGY2YTZjODU2ODg0MDRlN2ZhYTA1MTk0YWExNTYwYjhmMWNmMzczNjJiOCIsImdwdXMiOlsiMzAwZTBhNmI4MWM0YTUyZDcyZWUyNTIyMTUzMzA0NDRjZmM5NDZiZmQzY2FjOWIzNjEyMzllZjA5MTgzOTg1NCJdfSwiaXNzdWVkQXQiOiIyMDI2LTEyLTE1VDAzOjEyOjQxLjAwMFoiLCJleHBpcmVzQXQiOiIyMDI3LTEyLTE1VDAzOjEyOjQxLjAwMFoiLCJncmFjZURheXMiOjE0LCJtYXhDYW1lcmFzIjo4LCJtYXhVc2VDYXNlc1BlckNhbWVyYSI6MiwidXNlQ2FzZXMiOnsidmVoaWNsZV9nYXRlIjo0LCJjYXNoaWVyX3ByZXNlbmNlIjoyfSwiZmVhdHVyZXMiOltdfQ.oOUphtbTSPocu3UN_Ks6FTQgGUjMTHTQCxvNIJ8q9XtoC2uq9Y95peRXxo_ggq99KIMXUTxYiZlAM_nWPTHQAg';

const NOW = new Date('2027-01-10T00:00:00Z');

function goldenPayload(overrides = {}) {
  return {
    schemaVersion: 2,
    kid: 'mv-dev-local',
    type: 'standard',
    licenseId: 'lic_golden_0001',
    customer: 'Golden Test Customer',
    siteId: 'taman-safari',
    host: {
      minMatch: 2,
      machineId: hashHostComponent('machine-id', RAW_MACHINE_ID),
      productUuid: hashHostComponent('product-uuid', RAW_PRODUCT_UUID),
      gpus: [hashHostComponent('gpu', RAW_GPU_UUID)],
    },
    issuedAt: '2026-12-15T03:12:41.000Z',
    expiresAt: '2027-12-15T03:12:41.000Z',
    graceDays: 14,
    maxCameras: 8,
    maxUseCasesPerCamera: 2,
    useCases: { vehicle_gate: 4, cashier_presence: 2 },
    features: [],
    ...overrides,
  };
}

function hex(seed) {
  return hashHostComponent('machine-id', `seed-${seed}`);
}

function evaluateV2(payload, hostIds, extra = {}) {
  return evaluateLicense({
    raw: encodeLicense(payload, DEV_PRIVATE_KEY_PEM),
    keyring: DEV_KEYRING,
    machineId: '',
    hostIds,
    now: NOW,
    ...extra,
  });
}

const GOLDEN_HOST = {
  v: 2,
  machineId: H_MACHINE_ID,
  productUuid: H_PRODUCT_UUID,
  gpus: [H_GPU],
};

test('hashHostComponent matches the recorded constants', () => {
  assert.equal(hashHostComponent('machine-id', RAW_MACHINE_ID), H_MACHINE_ID);
  assert.equal(hashHostComponent('product-uuid', RAW_PRODUCT_UUID), H_PRODUCT_UUID);
  assert.equal(hashHostComponent('gpu', RAW_GPU_UUID), H_GPU);
  // value is trimmed and lowercased before hashing
  assert.equal(hashHostComponent('gpu', `  ${RAW_GPU_UUID.toUpperCase()}\n`), H_GPU);
  assert.equal(hashHostComponent('product-uuid', RAW_PRODUCT_UUID.toUpperCase()), H_PRODUCT_UUID);
  assert.throws(() => hashHostComponent('cpu', 'x'), /Unknown host component kind/);
  assert.throws(() => hashHostComponent('gpu', '   '), /must not be empty/);
});

test('golden vector: v2 token bytes are stable and verify with DEV_KEYRING', () => {
  const token = encodeLicense(goldenPayload(), DEV_PRIVATE_KEY_PEM);
  assert.equal(token, GOLDEN_TOKEN);

  const verified = verifyLicense(GOLDEN_TOKEN, DEV_KEYRING);
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.payload, goldenPayload());
  assert.deepEqual(Object.keys(verified.payload), [
    'schemaVersion', 'kid', 'type', 'licenseId', 'customer', 'siteId', 'host',
    'issuedAt', 'expiresAt', 'graceDays', 'maxCameras', 'maxUseCasesPerCamera', 'useCases', 'features',
  ]);
  assert.deepEqual(Object.keys(verified.payload.host), ['minMatch', 'machineId', 'productUuid', 'gpus']);
});

test('validatePayload rebuilds v2 host in signed order with sorted unique gpus', () => {
  const g1 = hex(1);
  const g2 = hex(2);
  const [lo, hi] = [g1, g2].sort();
  const result = validatePayload(
    goldenPayload({ host: { gpus: [hi, lo, hi], productUuid: H_PRODUCT_UUID, minMatch: 1 } }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.payload.host), ['minMatch', 'productUuid', 'gpus']);
  assert.deepEqual(result.payload.host.gpus, [lo, hi]);
  assert.equal('machineId' in result.payload, false);
});

test('validatePayload rejects invalid v2 bindings', () => {
  const bad = (overrides) => validatePayload(goldenPayload(overrides));
  assert.equal(bad({ siteId: 'Taman-Safari' }).ok, false);
  assert.equal(bad({ siteId: 'a' }).ok, false);
  assert.equal(bad({ siteId: '-site' }).ok, false);
  assert.equal(bad({ siteId: undefined }).ok, false);
  assert.equal(bad({ host: undefined }).ok, false);
  assert.equal(bad({ host: { minMatch: 1 } }).ok, false);
  assert.equal(bad({ host: { minMatch: 1, machineId: 'ABC' } }).ok, false);
  assert.equal(bad({ host: { minMatch: 1, machineId: H_MACHINE_ID.toUpperCase() } }).ok, false);
  assert.equal(bad({ host: { minMatch: 1, gpus: [] } }).ok, false);
  assert.equal(
    bad({ host: { minMatch: 1, gpus: Array.from({ length: 17 }, (_, i) => hex(i)) } }).ok,
    false,
  );
  assert.equal(bad({ host: { minMatch: 0, machineId: H_MACHINE_ID } }).ok, false);
  assert.equal(bad({ host: { minMatch: 1.5, machineId: H_MACHINE_ID } }).ok, false);
  // gpus count as one kind: machineId + 2 gpus = 2 kinds
  assert.equal(
    bad({ host: { minMatch: 3, machineId: H_MACHINE_ID, gpus: [hex(1), hex(2)] } }).ok,
    false,
  );
  // no wildcard in v2, even for trials
  assert.equal(bad({ type: 'trial', host: '*' }).ok, false);
  assert.equal(bad({ schemaVersion: 3 }).ok, false);
});

test('isJunkProductUuid filters placeholder DMI values', () => {
  for (const junk of [
    '',
    '   ',
    '00000000-0000-0000-0000-000000000000',
    'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
    '03000200-0400-0500-0006-000700080009',
    '11111111-1111-1111-1111-111111111111',
    'Not Settable',
    'Not Specified',
    'Default string',
    'To Be Filled By O.E.M.',
    'None',
    undefined,
  ]) {
    assert.equal(isJunkProductUuid(junk), true, `expected junk: ${String(junk)}`);
  }
  assert.equal(isJunkProductUuid(RAW_PRODUCT_UUID), false);
  assert.equal(isJunkProductUuid(RAW_PRODUCT_UUID.toUpperCase()), false);

  const ids = buildHostIdsV2({ machineId: RAW_MACHINE_ID, productUuid: 'To Be Filled By O.E.M.' });
  assert.deepEqual(ids, { v: 2, machineId: H_MACHINE_ID });
  assert.equal(buildHostIdsV2({ productUuid: '00000000-0000-0000-0000-000000000000' }), null);
});

test('readHostIdsV2 reads machine-id, product_uuid and NVIDIA GPU UUIDs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-host-v2-'));
  try {
    fs.writeFileSync(path.join(dir, 'machine-id'), `${RAW_MACHINE_ID}\n`);
    fs.writeFileSync(path.join(dir, 'product_uuid'), `${RAW_PRODUCT_UUID.toUpperCase()}\n`);
    const gpusDir = path.join(dir, 'gpus');
    const second = 'GPU-00000000-aaaa-bbbb-cccc-dddddddddddd';
    // real bus directories look like 0000:01:00.0; colons are not allowed in Windows paths
    for (const [bus, uuid] of [['0000-01-00.0', RAW_GPU_UUID], ['0000-02-00.0', second], ['0000-03-00.0', RAW_GPU_UUID]]) {
      fs.mkdirSync(path.join(gpusDir, bus), { recursive: true });
      fs.writeFileSync(
        path.join(gpusDir, bus, 'information'),
        `Model: \t\t NVIDIA RTX A4000\nIRQ:   \t\t 140\nGPU UUID: \t ${uuid}\nVideo BIOS: \t 94.04.55.00.01\n`,
      );
    }

    const ids = readHostIdsV2({
      machineIdPath: path.join(dir, 'machine-id'),
      productUuidPath: path.join(dir, 'product_uuid'),
      nvidiaGpusDir: gpusDir,
    });
    assert.deepEqual(ids, {
      v: 2,
      machineId: H_MACHINE_ID,
      productUuid: H_PRODUCT_UUID,
      gpus: [H_GPU, hashHostComponent('gpu', second)].sort(),
    });
    assert.deepEqual(parseHostIdsV2(JSON.parse(JSON.stringify(ids))), ids);

    // no NVIDIA driver directory: gpus omitted
    const noGpu = readHostIdsV2({
      machineIdPath: path.join(dir, 'machine-id'),
      productUuidPath: path.join(dir, 'missing'),
      nvidiaGpusDir: path.join(dir, 'missing-gpus'),
    });
    assert.deepEqual(noGpu, { v: 2, machineId: H_MACHINE_ID });

    assert.equal(
      readHostIdsV2({
        machineIdPath: path.join(dir, 'missing'),
        productUuidPath: path.join(dir, 'missing'),
        nvidiaGpusDir: path.join(dir, 'missing'),
      }),
      null,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseHostIdsV2 rejects malformed host-ids.json content', () => {
  assert.equal(parseHostIdsV2(null), null);
  assert.equal(parseHostIdsV2({ v: 1, machineId: H_MACHINE_ID }), null);
  assert.equal(parseHostIdsV2({ v: 2 }), null);
  assert.equal(parseHostIdsV2({ v: 2, machineId: 'nothex' }), null);
  assert.equal(parseHostIdsV2({ v: 2, gpus: 'x' }), null);
});

test('2-of-3 matching: exact host is ACTIVE', () => {
  const result = evaluateV2(goldenPayload(), GOLDEN_HOST, { siteId: 'taman-safari' });
  assert.equal(result.status, 'ACTIVE');
  assert.equal(result.active, true);
});

test('2-of-3 matching: OS reinstall (new machine-id) stays ACTIVE', () => {
  const result = evaluateV2(goldenPayload(), { ...GOLDEN_HOST, machineId: hex('reinstalled') });
  assert.equal(result.status, 'ACTIVE');
});

test('2-of-3 matching: GPU swap stays ACTIVE', () => {
  const result = evaluateV2(goldenPayload(), { ...GOLDEN_HOST, gpus: [hashHostComponent('gpu', 'GPU-new-card')] });
  assert.equal(result.status, 'ACTIVE');
});

test('2-of-3 matching: one GPU in common among several counts as a gpu match', () => {
  const result = evaluateV2(goldenPayload(), {
    v: 2,
    productUuid: H_PRODUCT_UUID,
    gpus: [hex('other-gpu'), H_GPU].sort(),
  });
  assert.equal(result.status, 'ACTIVE');
});

test('2-of-3 matching: license copied to another host is MACHINE_MISMATCH', () => {
  const other = buildHostIdsV2({
    machineId: 'ffffeeeeddddccccbbbbaaaa99998888',
    productUuid: '4c4c4544-0000-0000-0000-000000000001',
    gpuUuids: ['GPU-11111111-2222-3333-4444-555555555555'],
  });
  const result = evaluateV2(goldenPayload(), other);
  assert.equal(result.status, 'MACHINE_MISMATCH');
  assert.equal(result.reason, 'host_mismatch');
  assert.equal(result.active, false);

  // only one of three left (machine-id kept, board and GPU changed) is still a mismatch
  const oneLeft = evaluateV2(goldenPayload(), { v: 2, machineId: H_MACHINE_ID });
  assert.equal(oneLeft.status, 'MACHINE_MISMATCH');

  const missing = evaluateV2(goldenPayload(), undefined);
  assert.equal(missing.status, 'MACHINE_MISMATCH');
  assert.equal(missing.reason, 'host_mismatch');
});

test('no-GPU host with minMatch 2 of 2', () => {
  const payload = goldenPayload({
    host: { minMatch: 2, machineId: H_MACHINE_ID, productUuid: H_PRODUCT_UUID },
  });
  const host = { v: 2, machineId: H_MACHINE_ID, productUuid: H_PRODUCT_UUID };
  assert.equal(evaluateV2(payload, host).status, 'ACTIVE');
  assert.equal(evaluateV2(payload, { ...host, machineId: hex('reinstalled') }).status, 'MACHINE_MISMATCH');
  assert.equal(
    validatePayload(goldenPayload({ host: { minMatch: 3, machineId: H_MACHINE_ID, productUuid: H_PRODUCT_UUID } })).ok,
    false,
  );
});

test('siteId mismatch is INVALID / site_mismatch; omitted siteId skips the check', () => {
  const mismatch = evaluateV2(goldenPayload(), GOLDEN_HOST, { siteId: 'other-site' });
  assert.equal(mismatch.status, 'INVALID');
  assert.equal(mismatch.reason, 'site_mismatch');
  assert.equal(mismatch.active, false);

  assert.equal(evaluateV2(goldenPayload(), GOLDEN_HOST, { siteId: undefined }).status, 'ACTIVE');
  assert.equal(evaluateV2(goldenPayload(), GOLDEN_HOST, { siteId: '' }).status, 'ACTIVE');
});

test('v1 licenses keep working alongside v2', () => {
  const machineId = hashMachineFingerprint({ machineId: RAW_MACHINE_ID, productUuid: RAW_PRODUCT_UUID });
  const v1 = {
    schemaVersion: 1,
    kid: 'mv-dev-local',
    type: 'standard',
    licenseId: 'lic_v1_0001',
    customer: 'V1 Customer',
    machineId,
    issuedAt: '2026-12-15T03:12:41.000Z',
    expiresAt: '2027-12-15T03:12:41.000Z',
    graceDays: 14,
    maxCameras: 8,
    maxUseCasesPerCamera: 2,
    useCases: { vehicle_gate: 4 },
    features: [],
  };
  const validated = validatePayload(v1);
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.payload, v1);

  const raw = encodeLicense(v1, DEV_PRIVATE_KEY_PEM);
  const base = { raw, keyring: DEV_KEYRING, now: NOW };
  // host IDs and siteId are ignored for v1
  assert.equal(
    evaluateLicense({ ...base, machineId, hostIds: { v: 2, machineId: hex('x') }, siteId: 'other-site' }).status,
    'ACTIVE',
  );
  const wrong = evaluateLicense({ ...base, machineId: hex('other'), hostIds: GOLDEN_HOST });
  assert.equal(wrong.status, 'MACHINE_MISMATCH');
  assert.equal(wrong.reason, 'machine_id_mismatch');

  // v1 wildcard trial still accepted
  const trial = encodeLicense(
    { ...v1, type: 'trial', machineId: '*', expiresAt: '2027-01-15T03:12:41.000Z' },
    DEV_PRIVATE_KEY_PEM,
  );
  assert.equal(evaluateLicense({ raw: trial, keyring: DEV_KEYRING, machineId: '', now: NOW }).status, 'ACTIVE');
});
