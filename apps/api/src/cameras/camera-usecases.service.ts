import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Actor } from '../auth/actor';
import { apiError, needsSuperadmin } from '../common/errors';
import { ContractsService } from '../contracts/contracts.service';
import { Prisma } from '../generated/prisma/client';
import { LicenseService } from '../license/license.service';
import { ModelsService } from '../models/models.service';
import { PrismaService } from '../prisma/prisma.service';
import { type CameraUseCaseView, toCameraUseCaseView } from './camera-view';
import { ConfigNotifier } from './config-notifier';
import type {
  AttachCameraUseCaseDto,
  UpdateCameraUseCaseDto,
} from './dto/camera-usecase.dto';
import { normalizeSchedule } from './schedule';

const code = (err: unknown) => (err as { code?: string }).code;

export type AttachUseCaseResult = {
  view: CameraUseCaseView;
  auditCamera: boolean;
};

export type UpdateUseCaseResult = {
  before: CameraUseCaseView;
  after: CameraUseCaseView;
  auditCamera: boolean;
};

export type DetachUseCaseResult = {
  before: CameraUseCaseView;
  auditCamera: boolean;
};

@Injectable()
export class CameraUseCasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly notifier: ConfigNotifier,
    private readonly models: ModelsService,
    private readonly license: LicenseService,
  ) {}

  async attach(
    actor: Actor,
    cameraId: string,
    dto: AttachCameraUseCaseDto,
  ): Promise<AttachUseCaseResult> {
    const { validator, registry } = this.contracts;
    const contract = registry.useCases.get(dto.useCase);
    if (!validator.assignableUseCases().includes(dto.useCase) || !contract) {
      throw new BadRequestException('Unknown or unassignable use case');
    }
    const valid = validator.validateSettings(dto.useCase, dto.settings);
    if (!valid.ok) {
      throw apiError(
        400,
        'SETTINGS_INVALID',
        'Settings are invalid',
        valid.errors,
      );
    }
    await this.models.assertSelectable(
      (dto.settings as { model_id?: string }).model_id,
      undefined,
    );

    const enabled = dto.enabled ?? true;
    const targetFps = dto.targetFps ?? contract.defaultFps ?? 5;
    const schedule = normalizeSchedule(dto.schedule);

    let result: AttachUseCaseResult;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const [camera] = await tx.$queryRaw<
          { id: string; auditCamera: boolean }[]
        >`SELECT "id", "auditCamera" FROM "Camera" WHERE "id" = ${cameraId} FOR UPDATE`;
        if (!camera) throw new NotFoundException('Camera not found');

        const existing = await tx.cameraUseCase.findUnique({
          where: { cameraId_useCase: { cameraId, useCase: dto.useCase } },
          select: { id: true },
        });
        if (existing) {
          throw apiError(
            409,
            'USE_CASE_ALREADY_ATTACHED',
            `Use case '${dto.useCase}' is already attached to camera '${cameraId}'`,
          );
        }

        if (enabled) {
          await this.license.assertCanEnableUseCases(
            cameraId,
            [dto.useCase],
            tx,
          );
        } else {
          this.license.assertActive();
          if (this.license.useCaseQuota(dto.useCase) <= 0) {
            throw apiError(
              403,
              'LICENSE_USE_CASE_NOT_LICENSED',
              `Use case '${dto.useCase}' is not included in the active license`,
            );
          }
        }

        const created = await tx.cameraUseCase.create({
          data: {
            cameraId,
            useCase: dto.useCase,
            enabled,
            targetFps,
            schedule:
              schedule === undefined || schedule === null
                ? Prisma.DbNull
                : schedule,
            activeVersion: 1,
            versions: {
              create: {
                version: 1,
                settings: dto.settings as Prisma.InputJsonObject,
                schemaVersion: contract.schemaVersion,
                authorType: actor.type,
                authorId: actor.id,
                authorName: actor.name,
                note: dto.note ?? null,
              },
            },
          },
        });

        return {
          view: toCameraUseCaseView(created),
          auditCamera: camera.auditCamera,
        };
      });
    } catch (err) {
      if (code(err) === 'P2002') {
        throw apiError(
          409,
          'USE_CASE_ALREADY_ATTACHED',
          `Use case '${dto.useCase}' is already attached to camera '${cameraId}'`,
        );
      }
      throw err;
    }

    await this.notifier.notify(cameraId, 1, dto.useCase);
    return result;
  }

  async update(
    actor: Actor,
    cameraId: string,
    useCase: string,
    dto: UpdateCameraUseCaseDto,
  ): Promise<UpdateUseCaseResult> {
    const schedule = normalizeSchedule(dto.schedule);
    const result = await this.prisma.$transaction(async (tx) => {
      const [camera] = await tx.$queryRaw<
        { id: string; auditCamera: boolean }[]
      >`SELECT "id", "auditCamera" FROM "Camera" WHERE "id" = ${cameraId} FOR UPDATE`;
      if (!camera) throw new NotFoundException('Camera not found');

      const before = await tx.cameraUseCase.findUnique({
        where: { cameraId_useCase: { cameraId, useCase } },
      });
      if (!before) {
        throw new NotFoundException('Camera use case not found');
      }

      if (
        dto.targetFps !== undefined &&
        dto.targetFps !== before.targetFps &&
        actor.role !== 'SUPERADMIN'
      ) {
        throw needsSuperadmin('Changing targetFps needs the SUPERADMIN role', [
          '/targetFps',
        ]);
      }

      const data: Prisma.CameraUseCaseUpdateInput = {};
      let changed = false;

      if (dto.enabled !== undefined && dto.enabled !== before.enabled) {
        if (dto.enabled) {
          await this.license.assertCanEnableUseCases(cameraId, [useCase], tx);
        }
        data.enabled = dto.enabled;
        changed = true;
      }

      if (dto.targetFps !== undefined && dto.targetFps !== before.targetFps) {
        data.targetFps = dto.targetFps;
        changed = true;
      }

      if (schedule !== undefined) {
        const beforeJson = JSON.stringify(before.schedule ?? null);
        const nextJson = JSON.stringify(schedule);
        if (beforeJson !== nextJson) {
          data.schedule = schedule === null ? Prisma.DbNull : schedule;
          changed = true;
        }
      }

      const after = changed
        ? await tx.cameraUseCase.update({
            where: { id: before.id },
            data,
          })
        : before;

      return {
        before: toCameraUseCaseView(before),
        after: toCameraUseCaseView(after),
        auditCamera: camera.auditCamera,
      };
    });

    await this.notifier.notify(cameraId, result.after.activeVersion, useCase);
    return result;
  }

  async detach(
    cameraId: string,
    useCase: string,
  ): Promise<DetachUseCaseResult> {
    const result = await this.prisma.$transaction(async (tx) => {
      const camera = await tx.camera.findUnique({
        where: { id: cameraId },
        select: { id: true, auditCamera: true },
      });
      if (!camera) throw new NotFoundException('Camera not found');

      const existing = await tx.cameraUseCase.findUnique({
        where: { cameraId_useCase: { cameraId, useCase } },
      });
      if (!existing) {
        throw new NotFoundException('Camera use case not found');
      }

      await tx.cameraUseCase.delete({ where: { id: existing.id } });
      return {
        before: toCameraUseCaseView(existing),
        auditCamera: camera.auditCamera,
      };
    });

    await this.notifier.notify(cameraId, null, useCase);
    return result;
  }
}
