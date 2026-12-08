import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Env } from '../config/env';
import type { ContractsService } from '../contracts/contracts.service';
import type { PrismaService } from '../prisma/prisma.service';
import { LicenseClockJob } from './license-clock.job';
import type { LicenseService } from './license.service';

describe('LicenseClockJob', () => {
  const env = { JOBS: 'on' } as Env;
  const contracts = {
    registry: { useCases: new Map([['system', { schemaVersion: 1 }]]) },
  } as unknown as ContractsService;
  const scheduler = {
    addInterval: jest.fn(),
    doesExist: jest.fn().mockReturnValue(false),
    deleteInterval: jest.fn(),
  } as unknown as SchedulerRegistry;

  it('advances lastSeenAt monotonically and emits system.license_expiring once per 24h', async () => {
    const t0 = new Date('2026-12-10T00:00:00Z');
    const state = {
      lastSeenAt: new Date('2026-12-09T00:00:00Z'),
      lastExpiryWarningAt: null as Date | null,
    };

    const updateState = jest.fn().mockImplementation(({ data }) => {
      Object.assign(state, data);
      return Promise.resolve(state);
    });
    const createEvent = jest.fn().mockResolvedValue({});
    const prisma = {
      licenseState: { update: updateState },
      event: { create: createEvent },
    } as unknown as PrismaService;

    const license = {
      refresh: jest.fn().mockResolvedValue({
        status: 'ACTIVE',
        active: true,
        clockTampered: false,
        expiringSoon: true,
        daysRemaining: 15,
        payload: {
          licenseId: 'lic_exp_001',
          expiresAt: '2026-12-25T00:00:00Z',
        },
      }),
      getDbState: () => state,
      isDevFallback: () => false,
    } as unknown as LicenseService;

    const job = new LicenseClockJob(env, prisma, contracts, license, scheduler);
    await job.tick(t0);

    expect(updateState).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { lastSeenAt: t0 },
    });
    expect(createEvent).toHaveBeenCalledTimes(1);
    const [firstCall] = createEvent.mock.calls as [
      [
        {
          data: {
            useCase: string;
            type: string;
            severity: string;
            data: Record<string, unknown>;
          };
        },
      ],
    ];
    expect(firstCall[0].data).toMatchObject({
      useCase: 'system',
      type: 'license_expiring',
      severity: 'warning',
      data: {
        licenseId: 'lic_exp_001',
        status: 'ACTIVE',
        expiresAt: '2026-12-25T00:00:00Z',
        daysRemaining: 15,
      },
    });

    // Second tick 1 hour later: advances lastSeenAt, does NOT emit duplicate event
    createEvent.mockClear();
    await job.tick(new Date('2026-12-10T01:00:00Z'));
    expect(createEvent).not.toHaveBeenCalled();
  });

  it('does not move lastSeenAt backwards when clock is tampered', async () => {
    const updateState = jest.fn();
    const createEvent = jest.fn();
    const prisma = {
      licenseState: { update: updateState },
      event: { create: createEvent },
    } as unknown as PrismaService;

    const license = {
      refresh: jest.fn().mockResolvedValue({
        status: 'CLOCK_TAMPERED',
        active: false,
        clockTampered: true,
        expiringSoon: false,
        daysRemaining: 100,
        payload: null,
      }),
      getDbState: () => ({
        lastSeenAt: new Date('2026-12-10T00:00:00Z'),
        lastExpiryWarningAt: null,
      }),
      isDevFallback: () => false,
    } as unknown as LicenseService;

    const job = new LicenseClockJob(env, prisma, contracts, license, scheduler);
    await job.tick(new Date('2026-12-01T00:00:00Z'));

    expect(updateState).not.toHaveBeenCalled();
    expect(createEvent).not.toHaveBeenCalled();
  });
});
