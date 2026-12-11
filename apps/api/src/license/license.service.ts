import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  DEV_KID,
  DEV_PRIVATE_KEY_PEM,
  encodeLicense,
  evaluateLicense,
  getKeyring,
  MS_PER_DAY,
  type LicenseEvaluation,
  type LicenseFeature,
} from '@magnivision/license';
import type Redis from 'ioredis';
import type { Actor } from '../auth/actor';
import { CFG_CHANGED_CHANNEL } from '../cameras/config-notifier';
import { apiError } from '../common/errors';
import { ENV, type Env } from '../config/env';
import { ContractsService } from '../contracts/contracts.service';
import type { Prisma, Role } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.module';
import { SiteSettingsService } from '../site-settings/site-settings.service';
import type {
  LicenseOverQuotaDto,
  LicenseUsageDto,
  LicenseViewDto,
} from './dto/license.dto';
import { MachineIdService } from './machine-id.service';

type TxOrPrisma = Prisma.TransactionClient | PrismaService;

export type CappableCameraUseCase = {
  useCase: string;
  createdAt: Date;
};

export type CappableCamera<
  TUc extends CappableCameraUseCase = CappableCameraUseCase,
> = {
  id: string;
  createdAt: Date;
  useCases: TUc[];
};

type CachedLicenseState = {
  lastSeenAt: Date | null;
  lastLicenseId: string | null;
  installedAt: Date | null;
  installedBy: string | null;
  lastExpiryWarningAt: Date | null;
};

const DEFAULT_STATE: CachedLicenseState = {
  lastSeenAt: null,
  lastLicenseId: null,
  installedAt: null,
  installedBy: null,
  lastExpiryWarningAt: null,
};

export type InstallLicenseResult = {
  view: LicenseViewDto;
  auditAfter: Record<string, unknown>;
};

@Injectable()
export class LicenseService implements OnModuleInit {
  private readonly logger = new Logger(LicenseService.name);
  private dbState: CachedLicenseState = { ...DEFAULT_STATE };
  private cachedMtimeMs: number | null = null;
  private cachedRaw: string | null = null;
  private devAutoToken: string | null = null;
  private clock: () => Date = () => new Date();

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly siteSettings: SiteSettingsService,
    private readonly machineId: MachineIdService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** Test seam to control time deterministically in unit/E2E tests. */
  setClock(fn: () => Date): void {
    this.clock = fn;
  }

  async onModuleInit(): Promise<void> {
    await this.refresh();
  }

  /** Reloads license file and DB anti-rollback state. Never throws on startup DB outage. */
  async refresh(): Promise<LicenseEvaluation> {
    this.readLicenseFile(true);
    try {
      const row = await this.prisma.licenseState.findUnique({
        where: { id: 1 },
      });
      if (row) {
        this.dbState = {
          lastSeenAt: row.lastSeenAt,
          lastLicenseId: row.lastLicenseId,
          installedAt: row.installedAt,
          installedBy: row.installedBy,
          lastExpiryWarningAt: row.lastExpiryWarningAt,
        };
      }
    } catch (err) {
      this.logger.warn(
        `LicenseState not loaded (database unreachable): ${(err as Error).message}`,
      );
    }
    return this.evaluateCurrent();
  }

  /** Evaluates the current license file (re-reading if mtime changed) against cached DB clock state. */
  evaluateCurrent(): LicenseEvaluation {
    const { raw } = this.readLicenseFile(false);
    return evaluateLicense({
      raw,
      keyring: getKeyring(this.env.LICENSE_MODE),
      machineId: this.machineId.getMachineId(),
      hostIds: this.machineId.getHostIds(),
      siteId: this.env.MV_SITE_ID,
      now: this.clock(),
      lastSeenAt: this.dbState.lastSeenAt,
    });
  }

  /** True when the license file does not exist and we are synthesizing a dev trial license. */
  isDevFallback(): boolean {
    return this.readLicenseFile(false).devFallback;
  }

  isActive(): boolean {
    return this.evaluateCurrent().active;
  }

  assertActive(): LicenseEvaluation {
    const evalResult = this.evaluateCurrent();
    if (!evalResult.active) {
      throw apiError(
        403,
        'LICENSE_INACTIVE',
        `Action blocked: license status is ${evalResult.status}`,
      );
    }
    return evalResult;
  }

  effectiveMaxUseCasesPerCamera(): number {
    const evalResult = this.evaluateCurrent();
    if (!evalResult.active || !evalResult.payload) return 0;
    return Math.min(
      evalResult.payload.maxUseCasesPerCamera,
      this.siteSettings.current.maxUseCasesPerCamera,
    );
  }

  useCaseQuota(useCaseId: string): number {
    const evalResult = this.evaluateCurrent();
    if (!evalResult.active || !evalResult.payload) return 0;
    const quota = evalResult.payload.useCases[useCaseId];
    return typeof quota === 'number' && quota > 0 ? quota : 0;
  }

  hasFeature(feature: LicenseFeature): boolean {
    const evalResult = this.evaluateCurrent();
    if (!evalResult.active || !evalResult.payload) return false;
    return evalResult.payload.features.includes(feature);
  }

  assertFeature(feature: LicenseFeature): void {
    const evalResult = this.assertActive();
    if (!evalResult.payload?.features.includes(feature)) {
      throw apiError(
        403,
        'LICENSE_FEATURE_DISABLED',
        `Feature '${feature}' is not enabled by the active license`,
      );
    }
  }

  async assertCanEnableCameras(
    additionalEnabled: number,
    tx: TxOrPrisma = this.prisma,
  ): Promise<void> {
    const evalResult = this.assertActive();
    const maxCameras = evalResult.payload!.maxCameras;
    if (additionalEnabled <= 0) return;

    const current = await tx.camera.count({ where: { enabled: true } });
    if (current + additionalEnabled > maxCameras) {
      throw apiError(
        403,
        'LICENSE_QUOTA_EXCEEDED',
        `Camera limit reached: ${current}/${maxCameras} enabled cameras allowed by license`,
      );
    }
  }

  /**
   * Validates attaching or enabling one or more use cases on a camera (either existing `cameraId`
   * or a brand-new camera with `cameraId = null`).
   */
  async assertCanEnableUseCases(
    cameraId: string | null,
    useCasesToEnable: string[],
    tx: TxOrPrisma = this.prisma,
  ): Promise<void> {
    const evalResult = this.assertActive();
    const payload = evalResult.payload!;
    if (useCasesToEnable.length === 0) return;

    // 1. Check per-camera effective limit = min(license.maxUseCasesPerCamera, siteSettings.maxUseCasesPerCamera)
    const effectiveMax = Math.min(
      payload.maxUseCasesPerCamera,
      this.siteSettings.current.maxUseCasesPerCamera,
    );
    const currentOnCamera = cameraId
      ? await tx.cameraUseCase.count({ where: { cameraId, enabled: true } })
      : 0;
    if (currentOnCamera + useCasesToEnable.length > effectiveMax) {
      throw apiError(
        409,
        'MAX_USE_CASES_REACHED',
        cameraId
          ? `Camera '${cameraId}' already has ${currentOnCamera} enabled use cases (limit: ${effectiveMax})`
          : `At most ${effectiveMax} enabled use cases are allowed per camera`,
      );
    }

    // 2. Check each use case is licensed (> 0) and within global quota across all enabled CameraUseCase rows
    const countsInBatch = new Map<string, number>();
    for (const uc of useCasesToEnable) {
      const quota = payload.useCases[uc] ?? 0;
      if (quota <= 0) {
        throw apiError(
          403,
          'LICENSE_USE_CASE_NOT_LICENSED',
          `Use case '${uc}' is not included in the active license`,
        );
      }
      countsInBatch.set(uc, (countsInBatch.get(uc) ?? 0) + 1);
    }

    const ucIds = [...countsInBatch.keys()];
    const existingCounts = await tx.cameraUseCase.groupBy({
      by: ['useCase'],
      where: { enabled: true, useCase: { in: ucIds } },
      _count: { _all: true },
    });
    const usedByUc = new Map(
      existingCounts.map((c) => [c.useCase, c._count._all]),
    );

    for (const [uc, addCount] of countsInBatch) {
      const quota = payload.useCases[uc] ?? 0;
      const used = usedByUc.get(uc) ?? 0;
      if (used + addCount > quota) {
        throw apiError(
          403,
          'LICENSE_QUOTA_EXCEEDED',
          `License quota exceeded for use case '${uc}': ${used}/${quota} active`,
        );
      }
    }
  }

  /**
   * Deterministic soft-downgrade cap for `/internal/engine/cameras`:
   * - Inactive license -> returns `[]`.
   * - Active/Grace -> keeps oldest `maxCameras` (`createdAt ASC, id ASC`), then selects oldest
   *   enabled `(camera, useCase)` pairs (`createdAt ASC, cameraId ASC, useCase ASC`) up to both
   *   `effectiveMaxUseCasesPerCamera` and global `license.useCases[uc]`.
   */
  capEngineSnapshot<
    TUc extends CappableCameraUseCase,
    TCam extends CappableCamera<TUc>,
  >(cameras: TCam[]): TCam[] {
    const evalResult = this.evaluateCurrent();
    if (!evalResult.active || !evalResult.payload) return [];

    const payload = evalResult.payload;
    if (payload.maxCameras <= 0) return [];

    const perCamLimit = Math.min(
      payload.maxUseCasesPerCamera,
      this.siteSettings.current.maxUseCasesPerCamera,
    );

    const allowedCameras = [...cameras]
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      )
      .slice(0, payload.maxCameras);

    type Entry = { cameraId: string; uc: TUc };
    const candidates: Entry[] = [];
    for (const cam of allowedCameras) {
      for (const uc of cam.useCases) {
        if ((payload.useCases[uc.useCase] ?? 0) > 0) {
          candidates.push({ cameraId: cam.id, uc });
        }
      }
    }

    candidates.sort(
      (a, b) =>
        a.uc.createdAt.getTime() - b.uc.createdAt.getTime() ||
        a.cameraId.localeCompare(b.cameraId) ||
        a.uc.useCase.localeCompare(b.uc.useCase),
    );

    const acceptedByCam = new Map<string, TUc[]>();
    const usedByUc = new Map<string, number>();

    for (const { cameraId, uc } of candidates) {
      const camList = acceptedByCam.get(cameraId) ?? [];
      if (camList.length >= perCamLimit) continue;

      const ucUsed = usedByUc.get(uc.useCase) ?? 0;
      const ucQuota = payload.useCases[uc.useCase] ?? 0;
      if (ucUsed >= ucQuota) continue;

      camList.push(uc);
      acceptedByCam.set(cameraId, camList);
      usedByUc.set(uc.useCase, ucUsed + 1);
    }

    return allowedCameras
      .map((cam) => ({
        ...cam,
        useCases: (acceptedByCam.get(cam.id) ?? []).sort((a, b) =>
          a.useCase.localeCompare(b.useCase),
        ),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Verifies and atomically installs a new license token. Allows soft-downgrade renewals. */
  async install(rawToken: string, actor: Actor): Promise<InstallLicenseResult> {
    await this.refresh();
    const trimmed = rawToken.trim();
    const now = this.clock();
    const candidate = evaluateLicense({
      raw: trimmed,
      keyring: getKeyring(this.env.LICENSE_MODE),
      machineId: this.machineId.getMachineId(),
      hostIds: this.machineId.getHostIds(),
      siteId: this.env.MV_SITE_ID,
      now,
      lastSeenAt: this.dbState.lastSeenAt,
    });

    if (!candidate.active || !candidate.payload) {
      const detail = candidate.errors?.length
        ? `${candidate.reason}: ${candidate.errors.join('; ')}`
        : (candidate.reason ?? candidate.status);
      throw apiError(
        400,
        'LICENSE_INVALID',
        `License rejected (${candidate.status}: ${detail})`,
      );
    }

    // Atomic write to LICENSE_FILE
    const filePath = this.env.LICENSE_FILE;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${trimmed}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);

    // Update DB state (do not reset lastSeenAt backwards)
    const nextLastSeen =
      this.dbState.lastSeenAt && this.dbState.lastSeenAt > now
        ? this.dbState.lastSeenAt
        : now;
    const updated = await this.prisma.licenseState.update({
      where: { id: 1 },
      data: {
        lastSeenAt: nextLastSeen,
        lastLicenseId: candidate.payload.licenseId,
        installedAt: now,
        installedBy: actor.name,
        lastExpiryWarningAt: null,
      },
    });
    this.dbState = {
      lastSeenAt: updated.lastSeenAt,
      lastLicenseId: updated.lastLicenseId,
      installedAt: updated.installedAt,
      installedBy: updated.installedBy,
      lastExpiryWarningAt: updated.lastExpiryWarningAt,
    };
    this.readLicenseFile(true);

    // Notify all engines to resync immediately
    try {
      await this.redis.publish(
        CFG_CHANGED_CHANNEL,
        JSON.stringify({ cameraId: '*', version: null }),
      );
    } catch (err) {
      this.logger.warn(
        `cfg:changed broadcast after license install failed: ${(err as Error).message}`,
      );
    }

    const view = await this.getView(actor.role);
    return {
      view,
      auditAfter: {
        licenseId: candidate.payload.licenseId,
        customer: candidate.payload.customer,
        type: candidate.payload.type,
        kid: candidate.payload.kid,
        expiresAt: candidate.payload.expiresAt,
        maxCameras: candidate.payload.maxCameras,
        maxUseCasesPerCamera: candidate.payload.maxUseCasesPerCamera,
        useCases: candidate.payload.useCases,
        features: candidate.payload.features,
      },
    };
  }

  /** Builds the REST response view, redacting machine/install metadata below MANAGER. */
  async getView(role: Role): Promise<LicenseViewDto> {
    const evalResult = await this.refresh();
    const payload = evalResult.payload;
    const devFallback = this.isDevFallback();
    const { usage, overQuota } =
      await this.computeUsageAndOverQuota(evalResult);

    const effectiveMax =
      evalResult.active && payload
        ? Math.min(
            payload.maxUseCasesPerCamera,
            this.siteSettings.current.maxUseCasesPerCamera,
          )
        : 0;

    const warnings: string[] = [];
    if (evalResult.status === 'CLOCK_TAMPERED') {
      warnings.push(
        'System clock moved backwards by more than 24 hours; restore host time to re-enable analytics.',
      );
    } else if (evalResult.status === 'GRACE') {
      warnings.push(
        `License expired; operating in grace period until ${evalResult.graceEndsAt}.`,
      );
    } else if (evalResult.status === 'ACTIVE' && evalResult.expiringSoon) {
      warnings.push(
        `License expires in ${evalResult.daysRemaining} day(s) (${payload?.expiresAt}).`,
      );
    } else if (!evalResult.active) {
      warnings.push(
        `Analytics paused (${evalResult.status}); upload a valid license to resume.`,
      );
    }

    if (
      overQuota.cameras > 0 ||
      overQuota.perCamera.length > 0 ||
      Object.keys(overQuota.useCases).length > 0
    ) {
      warnings.push(
        'OVER_QUOTA: active cameras or use cases exceed current license limits; excess instances are capped until disabled.',
      );
    }

    const base: LicenseViewDto = {
      status: evalResult.status,
      mode: this.env.LICENSE_MODE,
      active: evalResult.active,
      devFallback,
      clockTampered: evalResult.clockTampered,
      expiringSoon: evalResult.expiringSoon,
      customer: payload?.customer ?? null,
      type: payload?.type ?? null,
      issuedAt: payload?.issuedAt ?? null,
      expiresAt: payload?.expiresAt ?? null,
      graceEndsAt: evalResult.graceEndsAt,
      daysRemaining: evalResult.daysRemaining,
      maxCameras: payload?.maxCameras ?? 0,
      maxUseCasesPerCamera: payload?.maxUseCasesPerCamera ?? 0,
      effectiveMaxUseCasesPerCamera: effectiveMax,
      useCases: payload ? { ...payload.useCases } : {},
      features: payload ? [...payload.features] : [],
      usage,
      overQuota,
      warnings,
      reason: evalResult.reason,
    };

    if (role === 'SUPERADMIN' || role === 'MANAGER') {
      base.machineId = this.machineId.getMachineId();
      base.hostIds = this.machineId.getHostIds() ?? null;
      base.licenseId = payload?.licenseId ?? this.dbState.lastLicenseId ?? null;
      base.kid = payload?.kid ?? null;
      base.installedAt = this.dbState.installedAt?.toISOString() ?? null;
      base.installedBy = this.dbState.installedBy ?? null;
    }

    return base;
  }

  /** Used by LicenseClockJob to inspect cached lastExpiryWarningAt / lastSeenAt. */
  getDbState(): Readonly<CachedLicenseState> {
    return this.dbState;
  }

  private async computeUsageAndOverQuota(
    evalResult: LicenseEvaluation,
  ): Promise<{ usage: LicenseUsageDto; overQuota: LicenseOverQuotaDto }> {
    const [enabledCameras, enabledUseCases] = await Promise.all([
      this.prisma.camera.count({ where: { enabled: true } }),
      this.prisma.cameraUseCase.findMany({
        where: { enabled: true },
        select: { cameraId: true, useCase: true },
      }),
    ]);

    const useCasesCount: Record<string, number> = {};
    const perCamCount = new Map<string, number>();
    for (const row of enabledUseCases) {
      useCasesCount[row.useCase] = (useCasesCount[row.useCase] ?? 0) + 1;
      perCamCount.set(row.cameraId, (perCamCount.get(row.cameraId) ?? 0) + 1);
    }

    const overQuota: LicenseOverQuotaDto = {
      cameras: 0,
      perCamera: [],
      useCases: {},
    };

    if (evalResult.active && evalResult.payload) {
      const payload = evalResult.payload;
      const effectiveMax = Math.min(
        payload.maxUseCasesPerCamera,
        this.siteSettings.current.maxUseCasesPerCamera,
      );
      if (enabledCameras > payload.maxCameras) {
        overQuota.cameras = enabledCameras - payload.maxCameras;
      }
      for (const [camId, count] of perCamCount) {
        if (count > effectiveMax) overQuota.perCamera.push(camId);
      }
      overQuota.perCamera.sort();

      for (const [uc, used] of Object.entries(useCasesCount)) {
        const quota = payload.useCases[uc] ?? 0;
        if (used > quota) {
          overQuota.useCases[uc] = { used, quota };
        }
      }
    }

    return {
      usage: { cameras: enabledCameras, useCases: useCasesCount },
      overQuota,
    };
  }

  private readLicenseFile(force: boolean): {
    raw: string | null;
    devFallback: boolean;
  } {
    const filePath = this.env.LICENSE_FILE;
    try {
      const st = statSync(filePath);
      if (force || this.cachedMtimeMs !== st.mtimeMs) {
        this.cachedRaw = readFileSync(filePath, 'utf8');
        this.cachedMtimeMs = st.mtimeMs;
      }
      return { raw: this.cachedRaw, devFallback: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cachedRaw = null;
        this.cachedMtimeMs = null;
        if (this.env.LICENSE_MODE === 'dev') {
          return { raw: this.getDevAutoToken(), devFallback: true };
        }
        return { raw: null, devFallback: false };
      }
      this.logger.warn(
        `Failed to read license file ${filePath}: ${(err as Error).message}`,
      );
      return { raw: null, devFallback: false };
    }
  }

  private getDevAutoToken(): string {
    if (this.devAutoToken) return this.devAutoToken;
    const now = this.clock();
    const useCases: Record<string, number> = {};
    for (const id of this.contracts.validator.assignableUseCases()) {
      useCases[id] = 1000;
    }
    this.devAutoToken = encodeLicense(
      {
        schemaVersion: 1,
        kid: DEV_KID,
        type: 'trial',
        licenseId: 'lic_dev_local',
        customer: 'Development Mode',
        machineId: '*',
        issuedAt: new Date(now.getTime() - MS_PER_DAY).toISOString(),
        expiresAt: new Date(now.getTime() + 30 * MS_PER_DAY).toISOString(),
        graceDays: 14,
        maxCameras: 1000,
        maxUseCasesPerCamera: 20,
        useCases,
        features: ['webhooks', 'pdf_export'],
      },
      DEV_PRIVATE_KEY_PEM,
    );
    return this.devAutoToken;
  }
}
