import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEV_KID,
  DEV_PRIVATE_KEY_PEM,
  encodeLicense,
  hashHostComponent,
  hashMachineFingerprint,
  type LicensePayloadV1,
} from '@magnivision/license';
import type Redis from 'ioredis';
import type { Actor } from '../auth/actor';
import type { Env } from '../config/env';
import type { ContractsService } from '../contracts/contracts.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { SiteSettingsService } from '../site-settings/site-settings.service';
import { LicenseService } from './license.service';
import { MachineIdService } from './machine-id.service';

const MACHINE_A = hashMachineFingerprint({
  machineId: 'aaaa1111bbbb2222cccc3333dddd4444',
});

const ADMIN: Actor = {
  type: 'user',
  id: 'u-admin',
  name: 'Admin',
  role: 'SUPERADMIN',
};

function makePayload(
  overrides: Partial<LicensePayloadV1> = {},
): LicensePayloadV1 {
  return {
    schemaVersion: 1,
    kid: DEV_KID,
    type: 'standard',
    licenseId: 'lic_test_001',
    customer: 'Test Client',
    machineId: MACHINE_A,
    issuedAt: '2026-01-01T00:00:00Z',
    expiresAt: '2027-01-01T00:00:00Z',
    graceDays: 14,
    maxCameras: 4,
    maxUseCasesPerCamera: 3,
    useCases: {
      vehicle_gate: 2,
      cashier_presence: 1,
    },
    features: ['webhooks'],
    ...overrides,
  };
}

describe('LicenseService', () => {
  let dir: string;
  let licenseFile: string;
  let machineIdFile: string;
  let hostIdsFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mv-lic-svc-'));
    licenseFile = join(dir, 'license.lic');
    machineIdFile = join(dir, 'machine-id');
    hostIdsFile = join(dir, 'host-ids.json');
    writeFileSync(machineIdFile, `${MACHINE_A}\n`);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function buildService(opts?: {
    mode?: 'dev' | 'prod';
    siteMaxUseCases?: number;
    lastSeenAt?: Date | null;
    now?: Date;
  }) {
    const mode = opts?.mode ?? 'dev';
    const env = {
      LICENSE_FILE: licenseFile,
      MACHINE_ID_FILE: machineIdFile,
      HOST_IDS_FILE: hostIdsFile,
      LICENSE_MODE: mode,
    } as Env;

    const stateRow = {
      id: 1,
      lastSeenAt: opts?.lastSeenAt ?? new Date('2026-06-01T00:00:00Z'),
      lastLicenseId: null as string | null,
      installedAt: null as Date | null,
      installedBy: null as string | null,
      lastExpiryWarningAt: null as Date | null,
      updatedAt: new Date('2026-06-01T00:00:00Z'),
    };

    const prisma = {
      licenseState: {
        findUnique: jest
          .fn()
          .mockImplementation(() => Promise.resolve(stateRow)),
        update: jest.fn().mockImplementation(({ data }) => {
          Object.assign(stateRow, data);
          return Promise.resolve(stateRow);
        }),
      },
      camera: {
        count: jest.fn().mockResolvedValue(0),
      },
      cameraUseCase: {
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaService;

    const contracts = {
      validator: {
        assignableUseCases: () => [
          'cashier_presence',
          'horse_riding',
          'restaurant_counter',
          'restaurant_table',
          'vehicle_gate',
        ],
      },
    } as unknown as ContractsService;

    const siteSettings = {
      current: { maxUseCasesPerCamera: opts?.siteMaxUseCases ?? 4 },
    } as unknown as SiteSettingsService;

    const publish = jest.fn().mockResolvedValue(1);
    const redis = { publish } as unknown as Redis;

    const machineId = new MachineIdService(env);
    const service = new LicenseService(
      env,
      prisma,
      contracts,
      siteSettings,
      machineId,
      redis,
    );
    service.setClock(() => opts?.now ?? new Date('2026-06-01T12:00:00Z'));

    return { service, prisma, publish, stateRow };
  }

  it('auto-synthesizes dev trial when file is missing in dev mode, but stays UNLICENSED in prod mode', async () => {
    const dev = buildService({ mode: 'dev' });
    await dev.service.refresh();
    expect(dev.service.isActive()).toBe(true);
    expect(dev.service.isDevFallback()).toBe(true);
    expect(dev.service.hasFeature('webhooks')).toBe(true);
    expect(dev.service.hasFeature('pdf_export')).toBe(true);

    const prod = buildService({ mode: 'prod' });
    await prod.service.refresh();
    expect(prod.service.isActive()).toBe(false);
    expect(prod.service.isDevFallback()).toBe(false);
    expect(prod.service.evaluateCurrent().status).toBe('UNLICENSED');
  });

  it('installs a valid license atomically, broadcasts cfg:changed, and enforces features', async () => {
    const { service, publish } = buildService({ mode: 'dev' });
    const token = encodeLicense(makePayload(), DEV_PRIVATE_KEY_PEM);

    const { view, auditAfter } = await service.install(token, ADMIN);
    expect(view.status).toBe('ACTIVE');
    expect(view.devFallback).toBe(false);
    expect(view.machineId).toBe(MACHINE_A);
    expect(view.licenseId).toBe('lic_test_001');
    expect(auditAfter).not.toHaveProperty('license');
    expect(readFileSync(licenseFile, 'utf8').trim()).toBe(token);
    expect(publish).toHaveBeenCalledWith(
      'cfg:changed',
      JSON.stringify({ cameraId: '*', version: null }),
    );

    expect(() => service.assertFeature('webhooks')).not.toThrow();
    expect(() => service.assertFeature('pdf_export')).toThrow(
      /not enabled by the active license/,
    );

    // MANAGER sees machineId and install metadata; USER does not
    const managerView = await service.getView('MANAGER');
    expect(managerView.machineId).toBe(MACHINE_A);
    expect(managerView.licenseId).toBe('lic_test_001');

    const userView = await service.getView('USER');
    expect(userView.machineId).toBeUndefined();
    expect(userView.licenseId).toBeUndefined();
  });

  it('installs a v2 host-bound license with 2 of 3 host components and shows hostIds to MANAGER+', async () => {
    const hostIds = {
      v: 2 as const,
      machineId: hashHostComponent('machine-id', 'reinstalled-os'),
      productUuid: hashHostComponent('product-uuid', 'uuid-board-1'),
      gpus: [hashHostComponent('gpu', 'gpu-card-1')],
    };
    writeFileSync(hostIdsFile, `${JSON.stringify(hostIds)}\n`);
    const { service } = buildService({ mode: 'dev' });
    const v1 = makePayload();
    const v2 = {
      schemaVersion: 2 as const,
      kid: v1.kid,
      type: v1.type,
      licenseId: v1.licenseId,
      customer: v1.customer,
      siteId: 'test-site',
      host: {
        minMatch: 2,
        machineId: hashHostComponent('machine-id', 'original-os'),
        productUuid: hostIds.productUuid,
        gpus: hostIds.gpus,
      },
      issuedAt: v1.issuedAt,
      expiresAt: v1.expiresAt,
      graceDays: v1.graceDays,
      maxCameras: v1.maxCameras,
      maxUseCasesPerCamera: v1.maxUseCasesPerCamera,
      useCases: v1.useCases,
      features: v1.features,
    };

    const { view } = await service.install(
      encodeLicense(v2, DEV_PRIVATE_KEY_PEM),
      ADMIN,
    );
    expect(view.status).toBe('ACTIVE');
    expect(view.hostIds).toEqual(hostIds);
    expect((await service.getView('USER')).hostIds).toBeUndefined();

    const moved = encodeLicense(
      {
        ...v2,
        host: { ...v2.host, gpus: [hashHostComponent('gpu', 'other-card')] },
      },
      DEV_PRIVATE_KEY_PEM,
    );
    await expect(service.install(moved, ADMIN)).rejects.toThrow(
      /MACHINE_MISMATCH: host_mismatch/,
    );
  });

  it('rejects tampered or mismatched license uploads without writing LICENSE_FILE', async () => {
    const { service } = buildService({ mode: 'dev' });
    const wrongMachine = encodeLicense(
      makePayload({ machineId: 'bbbb2222cccc3333dddd4444eeee5555' }),
      DEV_PRIVATE_KEY_PEM,
    );

    await expect(service.install(wrongMachine, ADMIN)).rejects.toThrow(
      /MACHINE_MISMATCH/,
    );
    await expect(service.install('mv1.bad.token', ADMIN)).rejects.toThrow(
      /INVALID/,
    );
  });

  it('enforces maxCameras, useCase license/quota, and effectiveMax = min(license, siteSettings)', async () => {
    const { service, prisma } = buildService({
      mode: 'dev',
      siteMaxUseCases: 2,
    });
    const token = encodeLicense(
      makePayload({
        maxCameras: 2,
        maxUseCasesPerCamera: 4,
        useCases: { vehicle_gate: 1, cashier_presence: 2 },
      }),
      DEV_PRIVATE_KEY_PEM,
    );
    writeFileSync(licenseFile, token);
    await service.refresh();

    // effectiveMax = min(4, 2) = 2
    expect(service.effectiveMaxUseCasesPerCamera()).toBe(2);

    // Camera limit check
    (prisma.camera.count as jest.Mock).mockResolvedValue(2);
    await expect(service.assertCanEnableCameras(1)).rejects.toThrow(
      /Camera limit reached/,
    );

    // Unlicensed use case
    (prisma.cameraUseCase.count as jest.Mock).mockResolvedValue(0);
    await expect(
      service.assertCanEnableUseCases('cam1', ['horse_riding']),
    ).rejects.toThrow(/not included in the active license/);

    // Global useCase quota exceeded
    (prisma.cameraUseCase.groupBy as jest.Mock).mockResolvedValue([
      { useCase: 'vehicle_gate', _count: { _all: 1 } },
    ]);
    await expect(
      service.assertCanEnableUseCases('cam2', ['vehicle_gate']),
    ).rejects.toThrow(/License quota exceeded/);

    // Per-camera effectiveMax exceeded
    (prisma.cameraUseCase.count as jest.Mock).mockResolvedValue(2);
    await expect(
      service.assertCanEnableUseCases('cam1', ['cashier_presence']),
    ).rejects.toThrow(/already has 2 enabled use cases/);
  });

  it('capEngineSnapshot deterministically caps cameras, per-camera count, and per-use-case quota on soft downgrade', async () => {
    const { service } = buildService({ mode: 'dev', siteMaxUseCases: 4 });
    const token = encodeLicense(
      makePayload({
        maxCameras: 2,
        maxUseCasesPerCamera: 1,
        useCases: { vehicle_gate: 1, cashier_presence: 2 },
      }),
      DEV_PRIVATE_KEY_PEM,
    );
    writeFileSync(licenseFile, token);
    await service.refresh();

    const cameras = [
      {
        id: 'cam_c',
        createdAt: new Date('2026-01-03T00:00:00Z'), // 3rd camera -> dropped by maxCameras=2
        useCases: [
          {
            useCase: 'cashier_presence',
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ],
      },
      {
        id: 'cam_b',
        createdAt: new Date('2026-01-02T00:00:00Z'),
        useCases: [
          {
            useCase: 'vehicle_gate',
            createdAt: new Date('2026-01-02T10:00:00Z'), // newer vehicle_gate -> dropped by quota=1
          },
          {
            useCase: 'cashier_presence',
            createdAt: new Date('2026-01-02T11:00:00Z'), // kept (cam_b has 0 accepted so far)
          },
          {
            useCase: 'horse_riding',
            createdAt: new Date('2026-01-01T00:00:00Z'), // unlicensed -> dropped
          },
        ],
      },
      {
        id: 'cam_a',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        useCases: [
          {
            useCase: 'vehicle_gate',
            createdAt: new Date('2026-01-01T09:00:00Z'), // oldest vehicle_gate -> kept
          },
          {
            useCase: 'cashier_presence',
            createdAt: new Date('2026-01-01T10:00:00Z'), // dropped by maxUseCasesPerCamera=1
          },
        ],
      },
    ];

    const capped = service.capEngineSnapshot(cameras);
    expect(capped.map((c) => c.id)).toEqual(['cam_a', 'cam_b']);
    expect(capped[0].useCases.map((u) => u.useCase)).toEqual(['vehicle_gate']);
    expect(capped[1].useCases.map((u) => u.useCase)).toEqual([
      'cashier_presence',
    ]);
  });

  it('capEngineSnapshot returns empty array when clock is rolled back > 24h', async () => {
    const { service } = buildService({
      mode: 'dev',
      lastSeenAt: new Date('2026-06-10T12:00:00Z'),
      now: new Date('2026-06-08T00:00:00Z'), // > 24h behind lastSeenAt
    });
    writeFileSync(
      licenseFile,
      encodeLicense(makePayload(), DEV_PRIVATE_KEY_PEM),
    );
    await service.refresh();

    expect(service.evaluateCurrent().status).toBe('CLOCK_TAMPERED');
    expect(
      service.capEngineSnapshot([
        {
          id: 'cam_a',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          useCases: [
            {
              useCase: 'vehicle_gate',
              createdAt: new Date('2026-01-01T00:00:00Z'),
            },
          ],
        },
      ]),
    ).toEqual([]);
  });
});
