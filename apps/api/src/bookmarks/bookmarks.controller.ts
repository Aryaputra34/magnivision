import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Put,
  Query,
} from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse } from '@nestjs/swagger';
import type { Actor } from '../auth/actor';
import { CurrentActor } from '../auth/decorators';
import { BookmarksService } from './bookmarks.service';
import {
  BookmarkPageDto,
  BookmarkQueryDto,
  EventBookmarkDto,
  UpsertBookmarkDto,
} from './dto/bookmark.dto';

/** Personal per-user event bookmarks (separate from site-wide Evidence). */
@Controller()
export class BookmarksController {
  constructor(private readonly bookmarks: BookmarksService) {}

  @Put('events/:id/bookmark')
  @ApiOkResponse({ type: EventBookmarkDto })
  upsert(
    @CurrentActor() actor: Actor,
    @Param('id') eventId: string,
    @Body() dto: UpsertBookmarkDto,
  ): Promise<EventBookmarkDto> {
    return this.bookmarks.upsert(actor, eventId, dto ?? {});
  }

  @Delete('events/:id/bookmark')
  @HttpCode(204)
  @ApiNoContentResponse()
  remove(
    @CurrentActor() actor: Actor,
    @Param('id') eventId: string,
  ): Promise<void> {
    return this.bookmarks.remove(actor, eventId);
  }

  @Get('bookmarks')
  @ApiOkResponse({ type: BookmarkPageDto })
  list(
    @CurrentActor() actor: Actor,
    @Query() q: BookmarkQueryDto,
  ): Promise<BookmarkPageDto> {
    return this.bookmarks.list(actor, q);
  }
}
