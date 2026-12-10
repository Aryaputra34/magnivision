import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Subject } from 'rxjs';
import type { Actor } from '../auth/actor';
import type { Role } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';

const CACHE_TTL_MS = 30_000;
const WHEP_PATH = /^\/media\/webrtc\/mv_([a-z0-9_]+)\/whep(?:\/[0-9a-f-]+)?$/;

export type CameraScope =
  | { all: true }
  | {
      all: false;
      cameraIds: ReadonlySet<string>;
      groupIds: ReadonlySet<string>;
    };

export type IntersectedCameras =
  | { all: true; cameraIds?: string[] }
  | { all: false; cameraIds: string[]; empty: boolean };

/** Emitted when a user's camera/group access changes; undefined `userId` means all users. */
export type CameraAccessChange = { userId?: string };

/**
 * Centralized per-user camera and group scope enforcement (Model B strict RBAC).
 *
 * - SUPERADMIN, MANAGER, and API tokens (`actor.type === 'token'`) always have access to all cameras.
 * - Human USER accounts with `allCamerasAccess === true` (the default) see all cameras and groups.
 * - Human USER accounts with `allCamerasAccess === false` are strictly scoped to `UserCameraAccess`
 *   for cameras and `UserCameraGroupAccess` for visible groups.
 */
@Injectable()
export class CameraAccessService {
  private readonly cache = new Map<
    string,
    { scope: CameraScope; expiresAt: number }
  >();

  readonly changed$ = new Subject<CameraAccessChange>();

  constructor(private readonly prisma: PrismaService) {}

  async scopeFor(actor: Actor): Promise<CameraScope> {
    if (actor.type !== 'user' || actor.role !== 'USER') {
      return { all: true };
    }
    return this.scopeForUserId(actor.id, actor.role);
  }

  async scopeForUserId(userId: string, role: Role): Promise<CameraScope> {
    if (role !== 'USER') {
      return { all: true };
    }
    const now = Date.now();
    const cached = this.cache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached.scope;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        allCamerasAccess: true,
        cameraAccess: { select: { cameraId: true } },
        cameraGroupAccess: { select: { groupId: true } },
      },
    });

    const scope: CameraScope = !user
      ? { all: false, cameraIds: new Set(), groupIds: new Set() }
      : user.allCamerasAccess
        ? { all: true }
        : {
            all: false,
            cameraIds: new Set(user.cameraAccess.map((r) => r.cameraId)),
            groupIds: new Set(user.cameraGroupAccess.map((r) => r.groupId)),
          };

    this.cache.set(userId, { scope, expiresAt: now + CACHE_TTL_MS });
    return scope;
  }

  async canAccess(actor: Actor, cameraId: string): Promise<boolean> {
    const scope = await this.scopeFor(actor);
    return scope.all || scope.cameraIds.has(cameraId);
  }

  async canUserIdAccess(
    userId: string,
    role: Role,
    cameraId: string,
  ): Promise<boolean> {
    const scope = await this.scopeForUserId(userId, role);
    return scope.all || scope.cameraIds.has(cameraId);
  }

  /** Throws 404 (anti-enumeration) if a scoped USER cannot access `cameraId`. */
  async assertCanAccess(
    actor: Actor,
    cameraId: string,
    notFoundMessage = 'Camera not found',
  ): Promise<void> {
    if (!(await this.canAccess(actor, cameraId))) {
      throw new NotFoundException(notFoundMessage);
    }
  }

  /**
   * Intersects optional requested `cameraIds` with the actor's allowed camera scope.
   * When `empty` is true, callers should short-circuit and return empty results.
   */
  async intersectCameraIds(
    actor: Actor,
    requested?: string[],
  ): Promise<IntersectedCameras> {
    const scope = await this.scopeFor(actor);
    if (scope.all) {
      return { all: true, cameraIds: requested };
    }
    const list = requested
      ? requested.filter((id) => scope.cameraIds.has(id))
      : [...scope.cameraIds];
    return { all: false, cameraIds: list, empty: list.length === 0 };
  }

  /**
   * Enforces camera access for Caddy `forward_auth` WebRTC WHEP requests.
   * Uses `X-Forwarded-Uri`; throws 403 Forbidden (never 401) when out of scope.
   */
  async assertCanAccessWebRtcUri(
    actor: Actor,
    forwardedUri: string | string[] | undefined,
  ): Promise<void> {
    const uri = Array.isArray(forwardedUri) ? forwardedUri[0] : forwardedUri;
    if (!uri) return;

    const scope = await this.scopeFor(actor);
    if (scope.all) return;

    const pathOnly = uri.split('?')[0];
    const match = WHEP_PATH.exec(pathOnly);
    if (match) {
      const rawPath = match[1];
      if (scope.cameraIds.has(rawPath)) return;
      if (
        rawPath.endsWith('_sub') &&
        scope.cameraIds.has(rawPath.slice(0, -4))
      ) {
        return;
      }
      throw new ForbiddenException('Camera access denied');
    }

    if (pathOnly.startsWith('/media/webrtc/')) {
      throw new ForbiddenException('Camera access denied');
    }
  }

  invalidateUser(userId: string): void {
    this.cache.delete(userId);
    this.changed$.next({ userId });
  }

  invalidateUsers(userIds: Iterable<string>): void {
    for (const userId of userIds) {
      this.cache.delete(userId);
      this.changed$.next({ userId });
    }
  }

  invalidateAll(): void {
    this.cache.clear();
    this.changed$.next({});
  }
}
