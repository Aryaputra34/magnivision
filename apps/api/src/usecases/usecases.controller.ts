import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { ContractsService } from '../contracts/contracts.service';
import { LicenseService } from '../license/license.service';
import { PrismaService } from '../prisma/prisma.service';
import { UseCaseDto } from './dto/usecase.dto';

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** What the zone editor, camera cards and generated forms are built from. Any logged-in role. */
@ApiTags('Integration')
@Controller('usecases')
export class UsecasesController {
  constructor(
    private readonly contracts: ContractsService,
    private readonly prisma: PrismaService,
    private readonly license: LicenseService,
  ) {}

  @Get()
  @ApiOkResponse({ type: [UseCaseDto], description: 'Sorted by id' })
  async list(): Promise<UseCaseDto[]> {
    const counts = await this.prisma.cameraUseCase.groupBy({
      by: ['useCase'],
      where: { enabled: true },
      _count: { _all: true },
    });
    const usedById = new Map(counts.map((c) => [c.useCase, c._count._all]));

    return [...this.contracts.registry.useCases]
      .sort(([a], [b]) => byName(a, b))
      .map(([id, c]) => {
        const assignable = c.settings !== null;
        const quota = assignable ? this.license.useCaseQuota(id) : null;
        return {
          id,
          label: c.label,
          description: c.description,
          category: c.category,
          schemaVersion: c.schemaVersion,
          defaultFps: c.defaultFps,
          summary: c.summary,
          assignable,
          licensed: assignable && (quota ?? 0) > 0,
          quota,
          used: usedById.get(id) ?? 0,
          settingsSchema: c.settings,
          liveSchema: c.live,
          events: Object.keys(c.events)
            .sort(byName)
            .map((type) => ({ type, schema: c.events[type] })),
          intervals: Object.keys(c.intervals)
            .sort(byName)
            .map((kind) => ({ kind, schema: c.intervals[kind] })),
          metrics: Object.keys(c.metrics)
            .sort(byName)
            .map((name) => ({ name, ...c.metrics[name] })),
        };
      });
  }
}
