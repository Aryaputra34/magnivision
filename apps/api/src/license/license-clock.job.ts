import { randomBytes } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { MS_PER_DAY } from '@magnivision/license';
import { ENV, type Env } from '../config/env';
import { ContractsService } from '../contracts/contracts.service';
import { PrismaService } from '../prisma/prisma.service';
import { LicenseService } from './license.service';

const INTERVAL_NAME = 'license-clock-job';
const TICK_MS = 10 * 60_000; // every 10 minutes

/**
 * Monotonically advances `LicenseState.lastSeenAt` (anti clock-rollback high-water mark) and emits
 * `system.license_expiring` at most once per 24h when the active license is within 30 days of expiry
 * or inside its grace period.
 */
@Injectable()
export class LicenseClockJob implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(LicenseClockJob.name);
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly license: LicenseService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onModuleInit(): void {
    if (this.env.JOBS !== 'on') return;
    this.scheduler.addInterval(
      INTERVAL_NAME,
      setInterval(() => void this.tick(), TICK_MS),
    );
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.scheduler.doesExist('interval', INTERVAL_NAME)) {
      this.scheduler.deleteInterval(INTERVAL_NAME);
    }
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const evaluation = await this.license.refresh();
      const state = this.license.getDbState();

      // Advance high-water mark monotonically only when clock has not been rolled back.
      if (
        !evaluation.clockTampered &&
        (!state.lastSeenAt || now.getTime() > state.lastSeenAt.getTime())
      ) {
        await this.prisma.licenseState.update({
          where: { id: 1 },
          data: { lastSeenAt: now },
        });
      }

      // Emit system.license_expiring at most once per 24h when expiringSoon or GRACE
      if (
        evaluation.active &&
        evaluation.expiringSoon &&
        evaluation.payload &&
        !this.license.isDevFallback() &&
        (evaluation.status === 'ACTIVE' || evaluation.status === 'GRACE')
      ) {
        const lastWarnMs = state.lastExpiryWarningAt?.getTime() ?? 0;
        if (now.getTime() - lastWarnMs >= MS_PER_DAY) {
          const schemaVersion =
            this.contracts.registry.useCases.get('system')?.schemaVersion ?? 1;
          await this.prisma.event.create({
            data: {
              id: `evt_${randomBytes(16).toString('hex')}`,
              time: now,
              cameraId: null,
              useCase: 'system',
              type: 'license_expiring',
              severity: evaluation.status === 'GRACE' ? 'critical' : 'warning',
              configVersion: null,
              schemaVersion,
              data: {
                licenseId: evaluation.payload.licenseId,
                status: evaluation.status,
                expiresAt: evaluation.payload.expiresAt,
                daysRemaining: evaluation.daysRemaining ?? 0,
              },
            },
          });
          await this.prisma.licenseState.update({
            where: { id: 1 },
            data: { lastExpiryWarningAt: now },
          });
        }
      }

      await this.license.refresh();
    } catch (err) {
      this.log.warn(`license clock tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
