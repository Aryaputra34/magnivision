import { randomBytes } from 'node:crypto';
import type Redis from 'ioredis';
import { UrlCipher } from '../cameras/url-cipher';
import { loadEnv } from '../config/env';
import { ContractsService } from '../contracts/contracts.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { WebhookDeliveryClient } from './webhook-delivery.client';
import type { WebhookDispatcherService } from './webhook-dispatcher.service';
import { WebhooksService } from './webhooks.service';

describe('WebhooksService catalog filter validation', () => {
  const makeService = () => {
    const key = randomBytes(32);
    const env = loadEnv({
      DATABASE_URL: 'postgresql://mv_api:x@127.0.0.1:1/magnivision',
      REDIS_URL: 'redis://127.0.0.1:1',
      CAMERA_URL_KEY: key.toString('base64'),
      ENGINE_TOKEN: 'e'.repeat(32),
    });
    const contracts = new ContractsService();
    const create = jest.fn().mockImplementation(({ data }) =>
      Promise.resolve({
        id: '00000000-0000-0000-0000-000000000001',
        createdAt: new Date('2026-12-03T00:00:00.000Z'),
        updatedAt: new Date('2026-12-03T00:00:00.000Z'),
        ...data,
      }),
    );
    const findUnique = jest.fn().mockResolvedValue({
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Existing',
      url: 'https://hooks.example.com/v1',
      secretEnc: 'enc',
      enabled: true,
      cameraIds: [],
      useCases: [],
      eventTypes: [],
      minSeverity: 'info',
      timeoutMs: 5000,
      createdAt: new Date('2026-12-03T00:00:00.000Z'),
      updatedAt: new Date('2026-12-03T00:00:00.000Z'),
    });
    const update = jest.fn().mockImplementation(({ data }) =>
      Promise.resolve({
        id: '00000000-0000-0000-0000-000000000001',
        name: 'Existing',
        url: 'https://hooks.example.com/v1',
        secretEnc: 'enc',
        enabled: true,
        cameraIds: [],
        useCases: [],
        eventTypes: [],
        minSeverity: 'info',
        timeoutMs: 5000,
        createdAt: new Date('2026-12-03T00:00:00.000Z'),
        updatedAt: new Date('2026-12-03T00:00:00.000Z'),
        ...data,
      }),
    );
    const prisma = {
      webhookEndpoint: { create, findUnique, update },
    } as unknown as PrismaService;
    const redis = {
      publish: jest.fn().mockResolvedValue(1),
    } as unknown as Redis;
    const dispatcher = {
      invalidateCache: jest.fn(),
    } as unknown as WebhookDispatcherService;

    const service = new WebhooksService(
      env,
      redis,
      prisma,
      contracts,
      new UrlCipher(key),
      {} as WebhookDeliveryClient,
      dispatcher,
    );
    return { service, create, update };
  };

  it('accepts valid catalog useCases (including system) and qualified <useCase>.<type> eventTypes with deduplication', async () => {
    const { service, create } = makeService();
    const { created } = await service.create({
      name: 'ERP Hook',
      url: 'https://hooks.example.com/v1',
      useCases: ['vehicle_gate', 'system', 'vehicle_gate'],
      eventTypes: [
        'vehicle_gate.vehicle_crossing',
        'system.engine_started',
        'vehicle_gate.vehicle_crossing',
      ],
    });

    expect(created.useCases).toEqual(['vehicle_gate', 'system']);
    expect(created.eventTypes).toEqual([
      'vehicle_gate.vehicle_crossing',
      'system.engine_started',
    ]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown useCases, unqualified eventTypes, and unknown event types with 400 VALIDATION_FAILED', async () => {
    const { service, create } = makeService();
    let caught: unknown;
    try {
      await service.create({
        name: 'Typo Hook',
        url: 'https://hooks.example.com/v1',
        useCases: ['vehicle_gat'],
        eventTypes: [
          'vehicle_crossing',
          'vehicle_gate.does_not_exist',
          'unknown_uc.vehicle_crossing',
        ],
      });
    } catch (err) {
      caught = err;
    }

    expect(create).not.toHaveBeenCalled();
    const body = (
      caught as {
        getResponse: () => {
          statusCode: number;
          code: string;
          errors: { path: string }[];
        };
      }
    ).getResponse();
    expect(body.statusCode).toBe(400);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.errors.map((e) => e.path)).toEqual([
      '/useCases/0',
      '/eventTypes/0',
      '/eventTypes/1',
      '/eventTypes/2',
    ]);
  });

  it('rejects unqualified eventTypes on update as well', async () => {
    const { service, update } = makeService();
    await expect(
      service.update('00000000-0000-0000-0000-000000000001', {
        eventTypes: ['vehicle_crossing'],
      }),
    ).rejects.toThrow(/Request validation failed/);
    expect(update).not.toHaveBeenCalled();
  });
});
