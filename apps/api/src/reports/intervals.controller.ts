import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Actor } from '../auth/actor';
import { CurrentActor } from '../auth/decorators';
import { IntervalListQueryDto, IntervalPageDto } from './dto/list.dto';
import { ListsService } from './lists.service';
import type { IntervalRow, Page } from './rows';

/** Intervals by start, newest first. Any logged-in role. */
@ApiTags('Integration')
@Controller('intervals')
export class IntervalsController {
  constructor(private readonly lists: ListsService) {}

  @Get()
  @ApiOkResponse({ type: IntervalPageDto })
  list(
    @CurrentActor() actor: Actor,
    @Query() q: IntervalListQueryDto,
  ): Promise<Page<IntervalRow>> {
    return this.lists.intervals(q, actor);
  }
}
