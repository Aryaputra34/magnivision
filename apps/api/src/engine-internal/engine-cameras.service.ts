import { Inject, Injectable } from '@nestjs/common';
import type { InferenceSchedule } from '../cameras/schedule';
import { UrlCipher } from '../cameras/url-cipher';
import type { Camera } from '../generated/prisma/client';
import { ENV, type Env } from '../config/env';
import { ContractsService } from '../contracts/contracts.service';
import { LicenseService } from '../license/license.service';
import { mediamtxPaths } from '../mediamtx/paths';
import { ModelsService } from '../models/models.service';
import { PrismaService } from '../prisma/prisma.service';
import { SiteSettingsService } from '../site-settings/site-settings.service';

export type EngineCameraUseCase = {
  useCase: string;
  /** CameraUseCase.activeVersion. */
  version: number;
  /** Of that version. */
  schemaVersion: number;
  targetFps: number;
  /** Optional active hours schedule in SiteSettings.timeZone; null = 24/7. */
  schedule: InferenceSchedule | null;
  /** The active version's settings with schema defaults filled in. */
  settings: Record<string, unknown>;
  /** `path` is relative to the models directory: the registry row of `model_id`, else `model_name`. */
  model: { path: string; imgsz: number | [number, number] };
};

export type EngineCamera = {
  id: string;
  name: string;
  /** Contains credentials (the camera's or MediaMTX's). Never log it. */
  sourceUrl: string;
  /** Stream decode ceiling: max(camera.targetFps, ...activeUseCases.targetFps). */
  streamFps: number;
  nxCameraId: string | null;
  /** Only enabled use cases, sorted by useCase id. Empty when none are enabled. */
  useCases: EngineCameraUseCase[];
};

@Injectable()
export class EngineCamerasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly cipher: UrlCipher,
    private readonly models: ModelsService,
    private readonly license: LicenseService,
    private readonly settings: SiteSettingsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  get timeZone(): string {
    return this.settings.timeZone;
  }

  /**
   * With MediaMTX configured the engine reads every non-FILE camera through it (one connection
   * per camera, recording and live view share it). The engine runs on the MediaMTX host (host
   * network or from source), so 127.0.0.1:8554 is fixed. The password may hold `@ : / #`: it is
   * percent-encoded, the camera's own URL never appears here.
   */
  private sourceUrl(camera: Camera): string {
    const paths = mediamtxPaths(camera);
    const { MEDIAMTX_API_URL, MEDIAMTX_PASSWORD } = this.env;
    if (paths && MEDIAMTX_API_URL && MEDIAMTX_PASSWORD) {
      return `rtsp://mv:${encodeURIComponent(MEDIAMTX_PASSWORD)}@127.0.0.1:8554/${paths.engine}`;
    }
    const useSub = camera.inferenceStream === 'SUB' && camera.subStreamUrlEnc;
    return this.cipher.decrypt(
      useSub ? camera.subStreamUrlEnc! : camera.mainStreamUrlEnc,
    );
  }

  /** The enabled cameras of an engine group, sorted by id, deterministically capped by active license. */
  async snapshot(group: string): Promise<EngineCamera[]> {
    if (!this.license.isActive()) return [];

    const rawCameras = await this.prisma.camera.findMany({
      where: { enabled: true, engineGroup: group },
      include: {
        useCases: {
          where: { enabled: true },
          orderBy: { useCase: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    });
    if (rawCameras.length === 0) return [];

    const cameras = this.license.capEngineSnapshot(rawCameras);
    if (cameras.length === 0) return [];

    const activeUseCases = cameras.flatMap((c) => c.useCases);
    const versions =
      activeUseCases.length > 0
        ? await this.prisma.cameraUseCaseConfigVersion.findMany({
            where: {
              OR: activeUseCases.map((uc) => ({
                cameraUseCaseId: uc.id,
                version: uc.activeVersion,
              })),
            },
          })
        : [];
    const byUseCaseId = new Map(versions.map((v) => [v.cameraUseCaseId, v]));

    const out: EngineCamera[] = [];
    for (const camera of cameras) {
      const useCases: EngineCameraUseCase[] = [];
      for (const uc of camera.useCases) {
        const active = byUseCaseId.get(uc.id);
        if (!active) continue; // activeVersion always names a stored version
        const settings = this.contracts.validator.withDefaults(
          uc.useCase,
          active.settings as object,
        ) as Record<string, unknown>;
        const modelId = settings.model_id as string | undefined;
        const registryFile = modelId
          ? await this.models.resolvePath(modelId)
          : null;
        useCases.push({
          useCase: uc.useCase,
          version: uc.activeVersion,
          schemaVersion: active.schemaVersion,
          targetFps: uc.targetFps,
          schedule: (uc.schedule as InferenceSchedule | null) ?? null,
          settings,
          model: {
            path: registryFile ?? (settings.model_name as string),
            imgsz: settings.imgsz as number | [number, number],
          },
        });
      }

      const streamFps =
        useCases.length > 0
          ? Math.max(camera.targetFps, ...useCases.map((u) => u.targetFps))
          : camera.targetFps;

      out.push({
        id: camera.id,
        name: camera.name,
        sourceUrl: this.sourceUrl(camera),
        streamFps,
        nxCameraId: camera.nxCameraId,
        useCases,
      });
    }
    return out;
  }
}
