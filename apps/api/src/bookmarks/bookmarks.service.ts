import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Actor } from '../auth/actor';
import { CameraAccessService } from '../camera-access/camera-access.service';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { decodeCursor, encodeCursor } from '../reports/cursor';
import { EVENT_INCLUDE, eventRow } from '../reports/rows';
import {
  BOOKMARKS_DEFAULT_LIMIT,
  type BookmarkPageDto,
  type BookmarkQueryDto,
  type EventBookmarkDto,
  type UpsertBookmarkDto,
} from './dto/bookmark.dto';

function normalizeNote(
  note: string | null | undefined,
): string | null | undefined {
  if (note === undefined) return undefined;
  if (note === null) return null;
  const trimmed = note.trim();
  return trimmed === '' ? null : trimmed;
}

@Injectable()
export class BookmarksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cameraAccess: CameraAccessService,
  ) {}

  private assertHumanUser(actor: Actor): void {
    if (actor.type !== 'user') {
      throw new ForbiddenException('API tokens cannot manage bookmarks');
    }
  }

  private async assertEventAccessible(
    actor: Actor,
    eventId: string,
  ): Promise<void> {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, cameraId: true },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    const scope = await this.cameraAccess.scopeFor(actor);
    if (
      !scope.all &&
      (!event.cameraId || !scope.cameraIds.has(event.cameraId))
    ) {
      throw new NotFoundException('Event not found');
    }
  }

  async upsert(
    actor: Actor,
    eventId: string,
    dto: UpsertBookmarkDto,
  ): Promise<EventBookmarkDto> {
    this.assertHumanUser(actor);
    await this.assertEventAccessible(actor, eventId);

    const note = normalizeNote(dto.note);
    const row = await this.prisma.eventBookmark.upsert({
      where: { userId_eventId: { userId: actor.id, eventId } },
      create: {
        userId: actor.id,
        eventId,
        note: note ?? null,
      },
      update: note !== undefined ? { note } : {},
    });

    return {
      eventId: row.eventId,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async remove(actor: Actor, eventId: string): Promise<void> {
    this.assertHumanUser(actor);
    await this.assertEventAccessible(actor, eventId);

    await this.prisma.eventBookmark.deleteMany({
      where: { userId: actor.id, eventId },
    });
  }

  async list(actor: Actor, q: BookmarkQueryDto): Promise<BookmarkPageDto> {
    this.assertHumanUser(actor);
    const limit = q.limit ?? BOOKMARKS_DEFAULT_LIMIT;
    const after = q.cursor ? decodeCursor(q.cursor) : undefined;
    const scope = await this.cameraAccess.scopeFor(actor);

    if (!scope.all && scope.cameraIds.size === 0) {
      return { rows: [], nextCursor: null };
    }

    const baseWhere: Prisma.EventBookmarkWhereInput = {
      userId: actor.id,
      ...(scope.all
        ? {}
        : { event: { cameraId: { in: [...scope.cameraIds] } } }),
    };

    const where: Prisma.EventBookmarkWhereInput = after
      ? {
          AND: [
            baseWhere,
            {
              OR: [
                { createdAt: { lt: new Date(after.t) } },
                { createdAt: new Date(after.t), eventId: { lt: after.id } },
              ],
            },
          ],
        }
      : baseWhere;

    const found = await this.prisma.eventBookmark.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { eventId: 'desc' }],
      take: limit + 1,
      include: { event: { include: EVENT_INCLUDE } },
    });

    const page = found.slice(0, limit);
    const last = page[page.length - 1];
    return {
      rows: page.map((b) => ({
        event: eventRow(b.event, { bookmarked: true, bookmarkNote: b.note }),
        note: b.note,
        bookmarkedAt: b.createdAt.toISOString(),
      })),
      nextCursor:
        found.length > limit
          ? encodeCursor({ t: last.createdAt.toISOString(), id: last.eventId })
          : null,
    };
  }
}
