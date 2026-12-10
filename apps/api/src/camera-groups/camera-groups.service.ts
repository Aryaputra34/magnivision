import { Injectable, NotFoundException } from '@nestjs/common';
import type { Actor } from '../auth/actor';
import { CameraAccessService } from '../camera-access/camera-access.service';
import { apiError } from '../common/errors';
import { Role } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import type {
  CameraGroupDto,
  CreateCameraGroupDto,
  UpdateCameraGroupDto,
} from './dto/camera-group.dto';

const GROUP_INCLUDE = {
  cameras: { select: { id: true }, orderBy: { id: 'asc' as const } },
  userAccess: { select: { userId: true }, orderBy: { userId: 'asc' as const } },
};

type GroupRow = {
  id: string;
  name: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
  cameras: { id: string }[];
  userAccess: { userId: string }[];
};

const code = (err: unknown) => (err as { code?: string }).code;

function toDto(
  row: GroupRow,
  includeUsers: boolean,
  allowedCameras?: ReadonlySet<string>,
): CameraGroupDto {
  const cameraIds = row.cameras
    .map((c) => c.id)
    .filter((id) => !allowedCameras || allowedCameras.has(id));
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    cameraIds,
    ...(includeUsers ? { userIds: row.userAccess.map((u) => u.userId) } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class CameraGroupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cameraAccess: CameraAccessService,
  ) {}

  async list(actor: Actor): Promise<CameraGroupDto[]> {
    const isManager =
      actor.role === Role.MANAGER || actor.role === Role.SUPERADMIN;
    if (isManager) {
      const rows = await this.prisma.cameraGroup.findMany({
        include: GROUP_INCLUDE,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      return rows.map((r) => toDto(r, true));
    }

    const scope = await this.cameraAccess.scopeFor(actor);
    if (scope.all) {
      const rows = await this.prisma.cameraGroup.findMany({
        include: GROUP_INCLUDE,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      return rows.map((r) => toDto(r, false));
    }

    if (scope.groupIds.size === 0) return [];
    const rows = await this.prisma.cameraGroup.findMany({
      where: { id: { in: [...scope.groupIds] } },
      include: GROUP_INCLUDE,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return rows.map((r) => toDto(r, false, scope.cameraIds));
  }

  async create(
    actor: Actor,
    dto: CreateCameraGroupDto,
  ): Promise<CameraGroupDto> {
    const name = dto.name.trim();
    if (!name) {
      throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: '/name', message: 'name must not be blank' },
      ]);
    }
    const cameraIds = dto.cameraIds ?? [];
    const userIds = dto.userIds ?? [];
    await this.assertCamerasExist(cameraIds, '/cameraIds');
    await this.assertAssignableUsers(userIds, '/userIds');

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const group = await tx.cameraGroup.create({
          data: {
            name,
            description: dto.description ?? null,
            createdById: actor.type === 'user' ? actor.id : null,
          },
        });
        if (cameraIds.length > 0) {
          await tx.camera.updateMany({
            where: { id: { in: cameraIds } },
            data: { groupId: group.id },
          });
        }
        if (userIds.length > 0) {
          await tx.userCameraGroupAccess.createMany({
            data: userIds.map((userId) => ({ userId, groupId: group.id })),
            skipDuplicates: true,
          });
        }
        return tx.cameraGroup.findUniqueOrThrow({
          where: { id: group.id },
          include: GROUP_INCLUDE,
        });
      });

      if (userIds.length > 0) {
        this.cameraAccess.invalidateUsers(userIds);
      }
      return toDto(created, true);
    } catch (err) {
      if (code(err) === 'P2002') {
        throw apiError(
          409,
          'CAMERA_GROUP_NAME_TAKEN',
          'Camera group name already exists',
        );
      }
      throw err;
    }
  }

  async update(
    id: string,
    dto: UpdateCameraGroupDto,
  ): Promise<{ before: CameraGroupDto; after: CameraGroupDto }> {
    const current = await this.prisma.cameraGroup.findUnique({
      where: { id },
      include: GROUP_INCLUDE,
    });
    if (!current) throw new NotFoundException('Camera group not found');

    const data: { name?: string; description?: string | null } = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) {
        throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: '/name', message: 'name must not be blank' },
        ]);
      }
      data.name = name;
    }
    if (dto.description !== undefined) {
      data.description = dto.description;
    }

    try {
      const updated =
        Object.keys(data).length > 0
          ? await this.prisma.cameraGroup.update({
              where: { id },
              data,
              include: GROUP_INCLUDE,
            })
          : current;
      return { before: toDto(current, true), after: toDto(updated, true) };
    } catch (err) {
      if (code(err) === 'P2002') {
        throw apiError(
          409,
          'CAMERA_GROUP_NAME_TAKEN',
          'Camera group name already exists',
        );
      }
      throw err;
    }
  }

  async remove(id: string): Promise<CameraGroupDto> {
    const existing = await this.prisma.cameraGroup.findUnique({
      where: { id },
      include: GROUP_INCLUDE,
    });
    if (!existing) throw new NotFoundException('Camera group not found');

    await this.prisma.cameraGroup.delete({ where: { id } });
    const affected = existing.userAccess.map((u) => u.userId);
    if (affected.length > 0) {
      this.cameraAccess.invalidateUsers(affected);
    }
    return toDto(existing, true);
  }

  async setCameras(
    id: string,
    cameraIds: string[],
  ): Promise<{ before: CameraGroupDto; after: CameraGroupDto }> {
    await this.assertCamerasExist(cameraIds, '/cameraIds');

    const { before, after } = await this.prisma.$transaction(async (tx) => {
      const current = await tx.cameraGroup.findUnique({
        where: { id },
        include: GROUP_INCLUDE,
      });
      if (!current) throw new NotFoundException('Camera group not found');

      // Remove cameras currently in this group that are no longer in cameraIds.
      await tx.camera.updateMany({
        where: {
          groupId: id,
          ...(cameraIds.length > 0 ? { id: { notIn: cameraIds } } : {}),
        },
        data: { groupId: null },
      });

      // Assign requested cameras to this group (auto-moving from any prior group).
      if (cameraIds.length > 0) {
        await tx.camera.updateMany({
          where: { id: { in: cameraIds } },
          data: { groupId: id },
        });
      }

      const updated = await tx.cameraGroup.findUniqueOrThrow({
        where: { id },
        include: GROUP_INCLUDE,
      });
      return { before: current, after: updated };
    });

    return { before: toDto(before, true), after: toDto(after, true) };
  }

  async setUsers(
    id: string,
    userIds: string[],
  ): Promise<{ before: CameraGroupDto; after: CameraGroupDto }> {
    await this.assertAssignableUsers(userIds, '/userIds');

    const { before, after } = await this.prisma.$transaction(async (tx) => {
      const current = await tx.cameraGroup.findUnique({
        where: { id },
        include: GROUP_INCLUDE,
      });
      if (!current) throw new NotFoundException('Camera group not found');

      await tx.userCameraGroupAccess.deleteMany({ where: { groupId: id } });
      if (userIds.length > 0) {
        await tx.userCameraGroupAccess.createMany({
          data: userIds.map((userId) => ({ userId, groupId: id })),
          skipDuplicates: true,
        });
      }

      const updated = await tx.cameraGroup.findUniqueOrThrow({
        where: { id },
        include: GROUP_INCLUDE,
      });
      return { before: current, after: updated };
    });

    const affected = new Set<string>([
      ...before.userAccess.map((u) => u.userId),
      ...userIds,
    ]);
    if (affected.size > 0) {
      this.cameraAccess.invalidateUsers(affected);
    }

    return { before: toDto(before, true), after: toDto(after, true) };
  }

  private async assertCamerasExist(
    cameraIds: string[],
    path: string,
  ): Promise<void> {
    if (cameraIds.length === 0) return;
    const found = await this.prisma.camera.findMany({
      where: { id: { in: cameraIds } },
      select: { id: true },
    });
    const have = new Set(found.map((c) => c.id));
    const at = cameraIds.findIndex((cid) => !have.has(cid));
    if (at >= 0) {
      throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: `${path}/${at}`, message: 'no such camera' },
      ]);
    }
  }

  private async assertAssignableUsers(
    userIds: string[],
    path: string,
  ): Promise<void> {
    if (userIds.length === 0) return;
    const found = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, role: true },
    });
    const byId = new Map(found.map((u) => [u.id, u]));
    for (let i = 0; i < userIds.length; i++) {
      const u = byId.get(userIds[i]);
      if (!u) {
        throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: `${path}/${i}`, message: 'no such user' },
        ]);
      }
      if (u.role !== Role.USER) {
        throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          {
            path: `${path}/${i}`,
            message: 'only USER accounts can be assigned to camera groups',
          },
        ]);
      }
    }
  }
}
