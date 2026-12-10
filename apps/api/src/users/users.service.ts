import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AccessEvents } from '../auth/access-events';
import type { Actor } from '../auth/actor';
import { hashPassword } from '../auth/password';
import { SessionService } from '../auth/session.service';
import { CameraAccessService } from '../camera-access/camera-access.service';
import { apiError } from '../common/errors';
import { Role } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import type { CreateUserDto } from './dto/create-user.dto';
import type { UpdateUserDto } from './dto/update-user.dto';
import type {
  UpdateUserCameraAccessDto,
  UserCameraAccessDto,
} from './dto/user-camera-access.dto';
import { UserDto } from './dto/user.dto';

const isSuperadmin = (actor: Actor) => actor.role === Role.SUPERADMIN;

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly access: AccessEvents,
    private readonly cameraAccess: CameraAccessService,
  ) {}

  /** A manager sees USER and MANAGER accounts; a superadmin sees everyone. */
  async list(actor: Actor): Promise<UserDto[]> {
    const users = await this.prisma.user.findMany({
      where: isSuperadmin(actor)
        ? undefined
        : { role: { in: [Role.USER, Role.MANAGER] } },
      orderBy: [{ createdAt: 'asc' }, { username: 'asc' }],
    });
    return users.map((u) => UserDto.from(u));
  }

  async create(actor: Actor, dto: CreateUserDto): Promise<UserDto> {
    if (dto.role === Role.SUPERADMIN && !isSuperadmin(actor)) {
      throw new ForbiddenException('Only a superadmin can create a superadmin');
    }
    const passwordHash = await hashPassword(dto.password);
    try {
      const user = await this.prisma.user.create({
        data: {
          username: dto.username,
          name: dto.name,
          role: dto.role,
          passwordHash,
          allCamerasAccess: dto.allCamerasAccess ?? true,
        },
      });
      return UserDto.from(user);
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        throw apiError(409, 'USERNAME_TAKEN', 'Username already exists');
      }
      throw err;
    }
  }

  async update(
    actor: Actor,
    id: string,
    dto: UpdateUserDto,
  ): Promise<{ before: UserDto; after: UserDto }> {
    if (dto.role === Role.SUPERADMIN && !isSuperadmin(actor)) {
      throw new ForbiddenException('Only a superadmin can grant SUPERADMIN');
    }
    const passwordHash = dto.password
      ? await hashPassword(dto.password)
      : undefined;

    const { before, after } = await this.prisma.$transaction(async (tx) => {
      const current = await tx.user.findUnique({ where: { id } });
      if (!current) throw new NotFoundException('User not found');
      if (current.role === Role.SUPERADMIN && !isSuperadmin(actor)) {
        throw new ForbiddenException(
          'Only a superadmin can change a superadmin',
        );
      }

      const stopsBeingActiveSuperadmin =
        current.role === Role.SUPERADMIN &&
        current.active &&
        (dto.active === false ||
          (dto.role !== undefined && dto.role !== Role.SUPERADMIN));
      if (stopsBeingActiveSuperadmin) {
        // Lock every active superadmin row: a concurrent demotion waits here and then counts
        // only the rows that are still active.
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "User" WHERE role = 'SUPERADMIN' AND active = true FOR UPDATE`;
        if (locked.length <= 1) {
          throw apiError(
            409,
            'LAST_SUPERADMIN',
            'Cannot remove the last active superadmin',
          );
        }
      }

      const updated = await tx.user.update({
        where: { id },
        data: {
          name: dto.name,
          role: dto.role,
          active: dto.active,
          passwordHash,
        },
      });
      return { before: current, after: updated };
    });

    if (dto.active === false || passwordHash) {
      // the sockets of a disabled user are told "disabled"; after a password reset, "revoked"
      await this.sessions.revokeAllForUser(
        id,
        undefined,
        dto.active === false ? 'disabled' : 'revoked',
      );
    }
    if (before.role !== after.role) {
      // the session stays valid: the client reconnects and lands in the rooms of its new role
      this.cameraAccess.invalidateUser(id);
      this.access.ended$.next({ userId: id, reason: 'role_changed' });
    }
    return { before: UserDto.from(before), after: UserDto.from(after) };
  }

  async getCameraAccess(
    actor: Actor,
    userId: string,
  ): Promise<UserCameraAccessDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        allCamerasAccess: true,
        cameraAccess: {
          select: { cameraId: true },
          orderBy: { cameraId: 'asc' },
        },
        cameraGroupAccess: {
          select: { groupId: true },
          orderBy: { groupId: 'asc' },
        },
      },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.role === Role.SUPERADMIN && !isSuperadmin(actor)) {
      throw new ForbiddenException(
        'Only a superadmin can inspect a superadmin',
      );
    }

    const cameraIds = user.cameraAccess.map((r) => r.cameraId);
    const groupIds = user.cameraGroupAccess.map((r) => r.groupId);
    const hasAll = user.role !== Role.USER || user.allCamerasAccess;
    const effectiveCameraIds = hasAll
      ? (
          await this.prisma.camera.findMany({
            select: { id: true },
            orderBy: { id: 'asc' },
          })
        ).map((c) => c.id)
      : cameraIds;

    return {
      userId: user.id,
      role: user.role,
      allCamerasAccess: user.allCamerasAccess,
      cameraIds,
      groupIds,
      effectiveCameraIds,
    };
  }

  async setCameraAccess(
    actor: Actor,
    userId: string,
    dto: UpdateUserCameraAccessDto,
  ): Promise<{ before: UserCameraAccessDto; after: UserCameraAccessDto }> {
    const before = await this.getCameraAccess(actor, userId);

    if (dto.cameraIds && dto.cameraIds.length > 0) {
      const found = await this.prisma.camera.findMany({
        where: { id: { in: dto.cameraIds } },
        select: { id: true },
      });
      const have = new Set(found.map((c) => c.id));
      const at = dto.cameraIds.findIndex((cid) => !have.has(cid));
      if (at >= 0) {
        throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: `/cameraIds/${at}`, message: 'no such camera' },
        ]);
      }
    }

    if (dto.groupIds && dto.groupIds.length > 0) {
      const found = await this.prisma.cameraGroup.findMany({
        where: { id: { in: dto.groupIds } },
        select: { id: true },
      });
      const have = new Set(found.map((g) => g.id));
      const at = dto.groupIds.findIndex((gid) => !have.has(gid));
      if (at >= 0) {
        throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: `/groupIds/${at}`, message: 'no such camera group' },
        ]);
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { allCamerasAccess: dto.allCamerasAccess },
      });

      if (dto.cameraIds !== undefined) {
        await tx.userCameraAccess.deleteMany({ where: { userId } });
        if (dto.cameraIds.length > 0) {
          await tx.userCameraAccess.createMany({
            data: dto.cameraIds.map((cameraId) => ({ userId, cameraId })),
            skipDuplicates: true,
          });
        }
      }

      if (dto.groupIds !== undefined) {
        await tx.userCameraGroupAccess.deleteMany({ where: { userId } });
        if (dto.groupIds.length > 0) {
          await tx.userCameraGroupAccess.createMany({
            data: dto.groupIds.map((groupId) => ({ userId, groupId })),
            skipDuplicates: true,
          });
        }
      }
    });

    this.cameraAccess.invalidateUser(userId);
    const after = await this.getCameraAccess(actor, userId);
    return { before, after };
  }
}
