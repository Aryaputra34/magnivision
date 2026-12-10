import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Actor } from '../auth/actor';
import { CurrentActor } from '../auth/decorators';
import { EventListQueryDto, EventPageDto } from './dto/list.dto';
import { ListsService } from './lists.service';
import type { EventRow, Page } from './rows';

/** Events, newest first. Any logged-in role. */
@ApiTags('Integration')
@Controller('events')
export class EventsController {
  constructor(private readonly lists: ListsService) {}

  @Get()
  @ApiOkResponse({ type: EventPageDto })
  list(
    @CurrentActor() actor: Actor,
    @Query() q: EventListQueryDto,
  ): Promise<Page<EventRow>> {
    return this.lists.events(q, actor);
  }
}
