import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { CameraAccessService } from '../camera-access/camera-access.service';
import { CameraStatusService } from '../cameras/camera-status.service';
import { PrismaService } from '../prisma/prisma.service';
import type { SocketUser } from './handshake';
import { LiveGateway } from './live.gateway';

const TICK_MS = 2000;
const IDS_TTL_MS = 10_000;
const WARN_EVERY_MS = 60_000;
const REFRESH_WAIT_MS = 1000;

/**
 * While anyone is in the `status` room, sends `status.snapshot {at, cameras}` every 2 s: the
 * status of every camera, null for one that is offline. The status comes from Redis, so it keeps
 * flowing while Postgres is down (the camera ids are cached 10 s and then reused).
 */
@Injectable()
export class StatusBroadcaster implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(StatusBroadcaster.name);
  private timer?: NodeJS.Timeout;
  private busy = false;
  private ids: { at: number; list: string[] } | null = null;
  private warnedAt = 0;

  constructor(
    private readonly gateway: LiveGateway,
    private readonly statuses: CameraStatusService,
    private readonly prisma: PrismaService,
    private readonly cameraAccess: CameraAccessService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One tick; public for tests. A failure skips the tick and is logged at most once a minute. */
  async tick(): Promise<void> {
    const room = this.gateway.server?.sockets.adapter.rooms.get('status');
    // a slow Redis must not stack ticks up
    if (!room || room.size === 0 || this.busy) return;
    this.busy = true;
    try {
      const statuses = await this.statuses.read(await this.cameraIds());
      const at = new Date().toISOString();
      const allCameras = Object.fromEntries(statuses);
      const sockets = await this.gateway.server.in('status').fetchSockets();
      for (const socket of sockets) {
        const user = socket.data as SocketUser;
        const scope = await this.cameraAccess.scopeForUserId(
          user.userId,
          user.role,
        );
        if (scope.all) {
          socket.emit('status.snapshot', { at, cameras: allCameras });
        } else {
          const filtered: typeof allCameras = {};
          for (const [camId, status] of statuses) {
            if (scope.cameraIds.has(camId)) filtered[camId] = status;
          }
          socket.emit('status.snapshot', { at, cameras: filtered });
        }
      }
    } catch (err) {
      if (Date.now() - this.warnedAt >= WARN_EVERY_MS) {
        this.warnedAt = Date.now();
        this.log.warn(
          `status tick failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      this.busy = false;
    }
  }

  /**
   * The camera ids, from a cache of 10 s. A refresh that does not answer within a second is not
   * waited for: the old list is used (and the refresh is tried again in 2 s), so a slow Postgres
   * does not stop the status that comes from Redis.
   */
  private async cameraIds(): Promise<string[]> {
    if (this.ids && Date.now() - this.ids.at < IDS_TTL_MS) return this.ids.list;
    const refresh = this.prisma.camera
      .findMany({ select: { id: true }, orderBy: { id: 'asc' } })
      .then((cameras) => {
        this.ids = { at: Date.now(), list: cameras.map((c) => c.id) };
      });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        refresh,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, REFRESH_WAIT_MS);
        }),
      ]);
    } catch (err) {
      if (!this.ids) throw err; // nothing cached to fall back on
    } finally {
      clearTimeout(timer);
    }
    if (!this.ids) {
      // first refresh still pending: nothing to show yet
      refresh.catch(() => undefined);
      throw new Error('the camera list is not available yet');
    }
    if (Date.now() - this.ids.at >= IDS_TTL_MS) {
      this.ids.at = Date.now() - IDS_TTL_MS + 2000; // try again in 2 s
      refresh.catch(() => undefined); // a late failure is not an unhandled rejection
    }
    return this.ids.list;
  }
}
