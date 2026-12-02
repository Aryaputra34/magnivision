import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Actor } from '../auth/actor';
import { apiError, needsSuperadmin } from '../common/errors';
import { ContractsService } from '../contracts/contracts.service';
import type {
  CameraUseCaseConfigVersion,
  Prisma,
} from '../generated/prisma/client';
import { ModelsService } from '../models/models.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigNotifier } from './config-notifier';
import { diffJson, type JsonChange } from './json-diff';
import { restrictedChanges } from './restricted-changes';

export type ConfigSnapshot = {
  version: number;
  useCase: string;
  settings: unknown;
};

export type SaveResult = {
  version: number;
  before: ConfigSnapshot;
  after: ConfigSnapshot;
  /** The camera has `auditCamera` set: the change is an audit-camera change. */
  auditCamera: boolean;
};

type SaveInput = {
  baseVersion: number;
  settings: Record<string, unknown>;
  note?: string;
};

/** A version without settings; the author id is never exposed. */
const summary = (useCase: string, v: CameraUseCaseConfigVersion) => ({
  version: v.version,
  useCase,
  schemaVersion: v.schemaVersion,
  note: v.note,
  createdAt: v.createdAt,
  author: { type: v.authorType, name: v.authorName },
});

const full = (useCase: string, v: CameraUseCaseConfigVersion) => ({
  ...summary(useCase, v),
  settings: v.settings,
});

const byPath = (a: JsonChange, b: JsonChange) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

@Injectable()
export class ConfigVersionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly notifier: ConfigNotifier,
    private readonly models: ModelsService,
  ) {}

  async active(cameraId: string, useCase: string) {
    const uc = await this.cameraUseCase(cameraId, useCase);
    const version = await this.prisma.cameraUseCaseConfigVersion.findUnique({
      where: {
        cameraUseCaseId_version: {
          cameraUseCaseId: uc.id,
          version: uc.activeVersion,
        },
      },
    });
    if (!version) throw new NotFoundException('Config version not found');
    return full(uc.useCase, version);
  }

  async list(cameraId: string, useCase: string) {
    const uc = await this.cameraUseCase(cameraId, useCase);
    const rows = await this.prisma.cameraUseCaseConfigVersion.findMany({
      where: { cameraUseCaseId: uc.id },
      orderBy: { version: 'desc' },
    });
    return rows.map((r) => summary(uc.useCase, r));
  }

  async get(cameraId: string, useCase: string, version: number) {
    const uc = await this.cameraUseCase(cameraId, useCase);
    const [row, previous] = await Promise.all([
      this.prisma.cameraUseCaseConfigVersion.findUnique({
        where: {
          cameraUseCaseId_version: { cameraUseCaseId: uc.id, version },
        },
      }),
      this.prisma.cameraUseCaseConfigVersion.findFirst({
        where: {
          cameraUseCaseId: uc.id,
          version: { lt: version },
        },
        orderBy: { version: 'desc' },
      }),
    ]);
    if (!row) throw new NotFoundException('Config version not found');
    const changes: JsonChange[] = [];
    if (previous) {
      changes.push(...diffJson(previous.settings, row.settings));
      changes.sort(byPath);
    }
    return { ...full(uc.useCase, row), changes };
  }

  async save(
    actor: Actor,
    cameraId: string,
    useCase: string,
    input: SaveInput,
  ): Promise<SaveResult> {
    const { validator, registry } = this.contracts;
    let result: SaveResult;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const uc = await tx.cameraUseCase.findUnique({
          where: { cameraId_useCase: { cameraId, useCase } },
          include: { camera: { select: { auditCamera: true } } },
        });
        if (!uc) throw new NotFoundException('Camera use case not found');
        if (input.baseVersion !== uc.activeVersion) {
          throw apiError(
            409,
            'STALE_VERSION',
            `The config is at version ${uc.activeVersion}; reload and retry`,
          );
        }
        const current = await tx.cameraUseCaseConfigVersion.findUnique({
          where: {
            cameraUseCaseId_version: {
              cameraUseCaseId: uc.id,
              version: uc.activeVersion,
            },
          },
        });
        const contract = registry.useCases.get(useCase);
        if (!validator.assignableUseCases().includes(useCase) || !contract) {
          throw new BadRequestException('Unknown or unassignable use case');
        }
        const valid = validator.validateSettings(useCase, input.settings);
        if (!valid.ok) {
          throw apiError(
            400,
            'SETTINGS_INVALID',
            'Settings are invalid',
            valid.errors,
          );
        }
        const restricted = restrictedChanges(
          validator,
          useCase,
          (current?.settings as object | null) ?? null,
          input.settings,
          actor.role,
        );
        if (restricted.length > 0) {
          throw needsSuperadmin(
            `Only a superadmin can change: ${restricted.join(', ')}`,
            restricted,
          );
        }
        await this.models.assertSelectable(
          (input.settings as { model_id?: string }).model_id,
          (current?.settings as { model_id?: string } | null)?.model_id,
        );
        const version = uc.activeVersion + 1;
        await tx.cameraUseCaseConfigVersion.create({
          data: {
            cameraUseCaseId: uc.id,
            version,
            settings: input.settings as Prisma.InputJsonObject,
            schemaVersion: contract.schemaVersion,
            authorType: actor.type,
            authorId: actor.id,
            authorName: actor.name,
            note: input.note ?? null,
          },
        });
        await tx.cameraUseCase.update({
          where: { id: uc.id },
          data: { activeVersion: version },
        });
        return {
          version,
          before: {
            version: uc.activeVersion,
            useCase,
            settings: current?.settings ?? null,
          },
          after: { version, useCase, settings: input.settings },
          auditCamera: uc.camera.auditCamera,
        };
      });
    } catch (err) {
      // The primary key (cameraUseCaseId, version) is the guard against a concurrent save.
      if ((err as { code?: string }).code === 'P2002') {
        throw apiError(
          409,
          'STALE_VERSION',
          'The config changed meanwhile; reload and retry',
        );
      }
      throw err;
    }
    await this.notifier.notify(cameraId, result.version, useCase);
    return result;
  }

  /** Saves an earlier version's settings as a new version, through the same checks. */
  async rollback(
    actor: Actor,
    cameraId: string,
    useCase: string,
    input: { baseVersion: number; version: number },
  ): Promise<SaveResult> {
    const uc = await this.cameraUseCase(cameraId, useCase);
    const target = await this.prisma.cameraUseCaseConfigVersion.findUnique({
      where: {
        cameraUseCaseId_version: {
          cameraUseCaseId: uc.id,
          version: input.version,
        },
      },
    });
    if (!target) throw new NotFoundException('Config version not found');
    return this.save(actor, cameraId, useCase, {
      baseVersion: input.baseVersion,
      settings: target.settings as Record<string, unknown>,
      note: `rollback to v${target.version}`,
    });
  }

  private async cameraUseCase(cameraId: string, useCase: string) {
    const uc = await this.prisma.cameraUseCase.findUnique({
      where: { cameraId_useCase: { cameraId, useCase } },
    });
    if (!uc) throw new NotFoundException('Camera use case not found');
    return uc;
  }
}
