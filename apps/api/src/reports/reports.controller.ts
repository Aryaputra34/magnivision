import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Actor } from '../auth/actor';
import { CurrentActor } from '../auth/decorators';
import { EventStatsDto, EventStatsQueryDto } from './dto/event-stats.dto';
import {
  IntervalStatsDto,
  IntervalStatsQueryDto,
} from './dto/interval-stats.dto';
import { MetricSeriesDto, MetricSeriesQueryDto } from './dto/metric-series.dto';
import { EventStatsService } from './event-stats.service';
import { IntervalStatsService } from './interval-stats.service';
import { MetricSeriesService } from './metric-series.service';

/** Aggregates for the dashboard pages. Any logged-in role. Rows are sparse: empty buckets are left out. */
@ApiTags('Integration')
@Controller('reports')
export class ReportsController {
  constructor(
    private readonly events: EventStatsService,
    private readonly intervals: IntervalStatsService,
    private readonly metrics: MetricSeriesService,
  ) {}

  @Get('events/stats')
  @ApiOkResponse({ type: EventStatsDto })
  eventStats(
    @CurrentActor() actor: Actor,
    @Query() q: EventStatsQueryDto,
  ): Promise<EventStatsDto> {
    return this.events.stats(q, actor);
  }

  @Get('intervals/stats')
  @ApiOkResponse({ type: IntervalStatsDto })
  intervalStats(
    @CurrentActor() actor: Actor,
    @Query() q: IntervalStatsQueryDto,
  ): Promise<IntervalStatsDto> {
    return this.intervals.stats(q, actor);
  }

  @Get('metrics/series')
  @ApiOkResponse({ type: MetricSeriesDto })
  metricSeries(
    @CurrentActor() actor: Actor,
    @Query() q: MetricSeriesQueryDto,
  ): Promise<MetricSeriesDto> {
    return this.metrics.series(q, actor);
  }
}
