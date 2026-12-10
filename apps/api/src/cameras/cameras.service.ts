import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Actor } from '../auth/actor';
import { CameraAccessService } from '../camera-access/camera-access.service';
import { apiError, needsSuperadmin } from '../common/errors';
import { ENV, type Env } from '../config/env';
import { ContractsService } from '../contracts/contracts.service';
import { Prisma } from '../generated/prisma/client';
import type { SourceType } from '../generated/prisma/enums';
import { PathSync } from '../mediamtx/path-sync.service';
import { LicenseService } from '../license/license.service';
import { ModelsService } from '../models/models.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  type CameraView,
  type CameraWithUseCases,
  toCameraView,
} from './camera-view';
import { ConfigNotifier } from './config-notifier';
import type { CreateCameraDto } from './dto/create-camera.dto';
import type { UpdateCameraDto } from './dto/update-camera.dto';
import { normalizeSchedule } from './schedule';
import { UrlCipher } from './url-cipher';

const RTSP_URL = /^rtsps?:\/\//;
const MANAGER_FIELDS = new Set(['name', 'area', 'enabled']);
const REDACTED = '[redacted]';

const INCLUDE_USE_CASES = {
  useCases: { orderBy: { useCase: 'asc' as const } },
};

const code = (err: unknown) => (err as { code?: string }).code;

/** Audit snapshot: the MANAGER view with both stream URLs redacted (never decrypted). */
export function auditView(
  camera: CameraWithUseCases,
  cipher: UrlCipher,
): Record<string, unknown> {
  return {
    ...toCameraView(camera, 'MANAGER', cipher, false),
    mainStreamUrl: REDACTED,
    subStreamUrl: REDACTED,
  };
}

export type CameraUpdate = {
  before: CameraWithUseCases;
  after: CameraWithUseCases;
  streamUrlsChanged: boolean;
  view: CameraView;
};

@Injectable()
export class CamerasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly notifier: ConfigNotifier,
    private readonly models: ModelsService,
    private readonly pathSync: PathSync,
    private readonly license: LicenseService,
    private readonly cameraAccess: CameraAccessService,
    readonly cipher: UrlCipher,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Whether camera views carry liveUrls: only where MediaMTX is configured. */
  private get live(): boolean {
    return !!this.env.MEDIAMTX_API_URL;
  }

  async list(actor: Actor): Promise<CameraView[]> {
    const scope = await this.cameraAccess.scopeFor(actor);
    if (!scope.all && scope.cameraIds.size === 0) return [];
    const cameras = await this.prisma.camera.findMany({
      where: scope.all ? undefined : { id: { in: [...scope.cameraIds] } },
      include: INCLUDE_USE_CASES,
      orderBy: { id: 'asc' },
    });
    const visibleGroupIds = scope.all ? undefined : scope.groupIds;
    return cameras.map((c) =>
      toCameraView(c, actor.role, this.cipher, this.live, visibleGroupIds),
    );
  }

  async get(actor: Actor, id: string): Promise<CameraView> {
    const scope = await this.cameraAccess.scopeFor(actor);
    if (!scope.all && !scope.cameraIds.has(id)) {
      throw new NotFoundException('Camera not found');
    }
    return toCameraView(
      await this.find(id),
      actor.role,
      this.cipher,
      this.live,
      scope.all ? undefined : scope.groupIds,
    );
  }

  async find(id: string): Promise<CameraWithUseCases> {
    const camera = await this.prisma.camera.findUnique({
      where: { id },
      include: INCLUDE_USE_CASES,
    });
    if (!camera) throw new NotFoundException('Camera not found');
    return camera;
  }

  async create(
    actor: Actor,
    dto: CreateCameraDto,
  ): Promise<{ camera: CameraWithUseCases; view: CameraView }> {
    this.checkStreamUrl(dto.sourceType, dto.mainStreamUrl);

    const { validator, registry } = this.contracts;
    const assignable = new Set(validator.assignableUseCases());
    const initialUseCases = dto.useCases ?? [];

    const seen = new Set<string>();
    const enabledUseCases: string[] = [];
    const preparedUseCases: Prisma.CameraUseCaseCreateWithoutCameraInput[] = [];

    for (const item of initialUseCases) {
      if (seen.has(item.useCase)) {
        throw apiError(
          409,
          'USE_CASE_ALREADY_ATTACHED',
          `Duplicate use case '${item.useCase}' in request`,
        );
      }
      seen.add(item.useCase);

      const contract = registry.useCases.get(item.useCase);
      if (!assignable.has(item.useCase) || !contract) {
        throw new BadRequestException('Unknown or unassignable use case');
      }
      const result = validator.validateSettings(item.useCase, item.settings);
      if (!result.ok) {
        throw apiError(
          400,
          'SETTINGS_INVALID',
          'Settings are invalid',
          result.errors,
        );
      }
      await this.models.assertSelectable(
        (item.settings as { model_id?: string }).model_id,
        undefined,
      );
      const enabled = item.enabled ?? true;
      if (enabled) enabledUseCases.push(item.useCase);
      const schedule = normalizeSchedule(
        item.schedule,
        `/useCases/${preparedUseCases.length}/schedule`,
      );

      preparedUseCases.push({
        useCase: item.useCase,
        enabled,
        targetFps: item.targetFps ?? contract.defaultFps ?? 5,
        schedule:
          schedule === undefined || schedule === null
            ? Prisma.DbNull
            : schedule,
        activeVersion: 1,
        versions: {
          create: {
            version: 1,
            settings: item.settings as Prisma.InputJsonObject,
            schemaVersion: contract.schemaVersion,
            authorType: actor.type,
            authorId: actor.id,
            authorName: actor.name,
            note: item.note ?? null,
          },
        },
      });
    }

    const cameraEnabled = dto.enabled ?? true;
    if (cameraEnabled) {
      await this.license.assertCanEnableCameras(1);
    }
    if (enabledUseCases.length > 0) {
      await this.license.assertCanEnableUseCases(null, enabledUseCases);
    }
    // Also reject attaching disabled unlicensed use cases
    for (const item of initialUseCases) {
      if (item.enabled === false) {
        this.license.assertActive();
        if (this.license.useCaseQuota(item.useCase) <= 0) {
          throw apiError(
            403,
            'LICENSE_USE_CASE_NOT_LICENSED',
            `Use case '${item.useCase}' is not included in the active license`,
          );
        }
      }
    }

    let camera: CameraWithUseCases;
    try {
      camera = await this.prisma.camera.create({
        data: {
          id: dto.id,
          name: dto.name,
          area: dto.area ?? null,
          enabled: dto.enabled ?? true,
          sourceType: dto.sourceType,
          mainStreamUrlEnc: this.cipher.encrypt(dto.mainStreamUrl),
          subStreamUrlEnc: dto.subStreamUrl
            ? this.cipher.encrypt(dto.subStreamUrl)
            : null,
          ...(dto.targetFps !== undefined && { targetFps: dto.targetFps }),
          ...(dto.engineGroup !== undefined && {
            engineGroup: dto.engineGroup,
          }),
          ...(dto.auditCamera !== undefined && {
            auditCamera: dto.auditCamera,
          }),
          ...(dto.inferenceStream !== undefined && {
            inferenceStream: dto.inferenceStream,
          }),
          ...(dto.recording?.enabled !== undefined && {
            recordingEnabled: dto.recording.enabled,
          }),
          ...(dto.recording?.stream !== undefined && {
            recordingStream: dto.recording.stream,
          }),
          retentionDays: dto.recording?.retentionDays ?? null,
          evidenceRetentionDays: dto.recording?.evidenceRetentionDays ?? null,
          ...(dto.recording?.clipBeforeSec !== undefined && {
            clipBeforeSec: dto.recording.clipBeforeSec,
          }),
          ...(dto.recording?.clipAfterSec !== undefined && {
            clipAfterSec: dto.recording.clipAfterSec,
          }),
          nxCameraId: dto.nxCameraId ?? null,
          ...(preparedUseCases.length > 0 && {
            useCases: { create: preparedUseCases },
          }),
        },
        include: INCLUDE_USE_CASES,
      });
    } catch (err) {
      if (code(err) === 'P2002') {
        throw apiError(409, 'CAMERA_ID_TAKEN', 'Camera id already exists');
      }
      throw err;
    }
    await this.notifier.notify(camera.id, null);
    this.pathSync.request();
    return {
      camera,
      view: toCameraView(camera, actor.role, this.cipher, this.live),
    };
  }

  async update(
    actor: Actor,
    id: string,
    dto: UpdateCameraDto,
  ): Promise<CameraUpdate> {
    const before = await this.find(id);
    const data: Prisma.CameraUpdateInput = {};
    const changed: string[] = [];
    let streamUrlsChanged = false;

    const set = <K extends keyof Prisma.CameraUpdateInput>(
      field: string,
      key: K,
      next: Prisma.CameraUpdateInput[K],
      current: unknown,
    ) => {
      if (next === current) return;
      data[key] = next;
      changed.push(field);
    };

    if (dto.name !== undefined) set('name', 'name', dto.name, before.name);
    if (dto.area !== undefined) set('area', 'area', dto.area, before.area);
    if (dto.enabled !== undefined) {
      set('enabled', 'enabled', dto.enabled, before.enabled);
    }
    if (dto.sourceType !== undefined) {
      set('sourceType', 'sourceType', dto.sourceType, before.sourceType);
    }
    if (dto.targetFps !== undefined) {
      set('targetFps', 'targetFps', dto.targetFps, before.targetFps);
    }
    if (dto.engineGroup !== undefined) {
      set('engineGroup', 'engineGroup', dto.engineGroup, before.engineGroup);
    }
    if (dto.auditCamera !== undefined) {
      set('auditCamera', 'auditCamera', dto.auditCamera, before.auditCamera);
    }
    if (dto.inferenceStream !== undefined) {
      set(
        'inferenceStream',
        'inferenceStream',
        dto.inferenceStream,
        before.inferenceStream,
      );
    }
    if (dto.nxCameraId !== undefined) {
      set('nxCameraId', 'nxCameraId', dto.nxCameraId, before.nxCameraId);
    }
    const rec = dto.recording;
    if (rec) {
      if (rec.enabled !== undefined) {
        set(
          'recording.enabled',
          'recordingEnabled',
          rec.enabled,
          before.recordingEnabled,
        );
      }
      if (rec.stream !== undefined) {
        set(
          'recording.stream',
          'recordingStream',
          rec.stream,
          before.recordingStream,
        );
      }
      if (rec.retentionDays !== undefined) {
        set(
          'recording.retentionDays',
          'retentionDays',
          rec.retentionDays,
          before.retentionDays,
        );
      }
      if (rec.evidenceRetentionDays !== undefined) {
        set(
          'recording.evidenceRetentionDays',
          'evidenceRetentionDays',
          rec.evidenceRetentionDays,
          before.evidenceRetentionDays,
        );
      }
      if (rec.clipBeforeSec !== undefined) {
        set(
          'recording.clipBeforeSec',
          'clipBeforeSec',
          rec.clipBeforeSec,
          before.clipBeforeSec,
        );
      }
      if (rec.clipAfterSec !== undefined) {
        set(
          'recording.clipAfterSec',
          'clipAfterSec',
          rec.clipAfterSec,
          before.clipAfterSec,
        );
      }
    }

    // A non-superadmin sending a URL (any value, null too) is refused without decrypting or
    // comparing: a 200/403 split on equality would confirm guesses of the stored credentials.
    if (actor.role !== 'SUPERADMIN') {
      const urlFields = (['mainStreamUrl', 'subStreamUrl'] as const).filter(
        (f) => dto[f] !== undefined,
      );
      if (urlFields.length > 0) {
        throw needsSuperadmin(
          'Changing these fields needs the SUPERADMIN role',
          [...changed.filter((f) => !MANAGER_FIELDS.has(f)), ...urlFields],
        );
      }
    }

    // URLs: compare decrypted, store a new ciphertext only on a real change.
    const nextMain = dto.mainStreamUrl;
    const mainChanged =
      nextMain !== undefined &&
      nextMain !== this.cipher.decrypt(before.mainStreamUrlEnc);
    if (mainChanged) {
      data.mainStreamUrlEnc = this.cipher.encrypt(nextMain);
      changed.push('mainStreamUrl');
    }
    const nextSub = dto.subStreamUrl;
    const subChanged =
      nextSub !== undefined &&
      nextSub !==
        (before.subStreamUrlEnc
          ? this.cipher.decrypt(before.subStreamUrlEnc)
          : null);
    if (subChanged) {
      data.subStreamUrlEnc = nextSub ? this.cipher.encrypt(nextSub) : null;
      changed.push('subStreamUrl');
    }
    streamUrlsChanged = mainChanged || subChanged;

    const restricted = changed.filter((f) => !MANAGER_FIELDS.has(f));
    if (restricted.length > 0 && actor.role !== 'SUPERADMIN') {
      throw needsSuperadmin(
        'Changing these fields needs the SUPERADMIN role',
        restricted,
      );
    }

    // The scheme check needs the plaintext URL only when the URL or the source type changes.
    const sourceType = data.sourceType
      ? (data.sourceType as SourceType)
      : before.sourceType;
    if (mainChanged || data.sourceType) {
      this.checkStreamUrl(
        sourceType,
        mainChanged ? nextMain : this.cipher.decrypt(before.mainStreamUrlEnc),
      );
    }

    if (!before.enabled && data.enabled === true) {
      await this.license.assertCanEnableCameras(1);
    }

    const after =
      changed.length > 0
        ? await this.prisma.camera.update({
            where: { id },
            data,
            include: INCLUDE_USE_CASES,
          })
        : before;
    await this.notifier.notify(id, null);
    this.pathSync.request();
    return {
      before,
      after,
      streamUrlsChanged,
      view: toCameraView(after, actor.role, this.cipher, this.live),
    };
  }

  async remove(id: string): Promise<CameraWithUseCases> {
    const camera = await this.find(id);
    const [events, intervals, metrics] = await Promise.all([
      this.prisma.event.count({ where: { cameraId: id } }),
      this.prisma.interval.count({ where: { cameraId: id } }),
      this.prisma.metric.count({ where: { cameraId: id } }),
    ]);
    if (events + intervals + metrics > 0) {
      throw apiError(
        409,
        'CAMERA_HAS_DATA',
        'Camera has analytics data; disable it instead',
      );
    }
    try {
      await this.prisma.camera.delete({ where: { id } });
    } catch (err) {
      if (code(err) === 'P2003') {
        throw apiError(
          409,
          'CAMERA_HAS_DATA',
          'Camera has analytics data; disable it instead',
        );
      }
      if (code(err) === 'P2025')
        throw new NotFoundException('Camera not found');
      throw err;
    }
    await this.notifier.notify(id, null);
    this.pathSync.request();
    return camera;
  }

  /** Never echoes the URL: it may carry credentials. */
  private checkStreamUrl(sourceType: SourceType, url: string): void {
    if (sourceType !== 'FILE' && !RTSP_URL.test(url)) {
      throw new BadRequestException(
        'mainStreamUrl must start with rtsp:// or rtsps:// unless sourceType is FILE',
      );
    }
  }
}
