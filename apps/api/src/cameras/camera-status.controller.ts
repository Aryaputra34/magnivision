import {
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  StreamableFile,
} from '@nestjs/common';
import { ApiOkResponse, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Actor } from '../auth/actor';
import { CurrentActor } from '../auth/decorators';
import { CameraAccessService } from '../camera-access/camera-access.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  type CameraStatus,
  CameraStatusService,
} from './camera-status.service';
import { CameraOnlineDto, CameraStatusEntryDto } from './dto/camera-status.dto';

export type CameraOnline = { online: boolean; status: CameraStatus | null };

const toOnline = (status: CameraStatus | null): CameraOnline => ({
  online: status !== null,
  status,
});

/** Live state from Redis, for any role: the engine's status hash and its latest frame. */
@Controller()
export class CameraStatusController {
  constructor(
    private readonly statuses: CameraStatusService,
    private readonly prisma: PrismaService,
    private readonly cameraAccess: CameraAccessService,
  ) {}

  @Get('camera-status')
  @ApiTags('Integration')
  @ApiOkResponse({
    type: [CameraStatusEntryDto],
    description: 'Every camera, by id',
  })
  async list(
    @CurrentActor() actor: Actor,
  ): Promise<({ cameraId: string } & CameraOnline)[]> {
    const scope = await this.cameraAccess.scopeFor(actor);
    if (!scope.all && scope.cameraIds.size === 0) return [];
    const cameras = await this.prisma.camera.findMany({
      where: scope.all ? undefined : { id: { in: [...scope.cameraIds] } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    const statuses = await this.statuses.read(cameras.map((c) => c.id));
    return cameras.map(({ id }) => ({
      cameraId: id,
      ...toOnline(statuses.get(id) ?? null),
    }));
  }

  @Get('cameras/:id/status')
  @ApiTags('Integration')
  @ApiOkResponse({ type: CameraOnlineDto })
  async get(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ): Promise<CameraOnline> {
    await this.cameraAccess.assertCanAccess(actor, id);
    await this.assertCamera(id);
    return toOnline((await this.statuses.read([id])).get(id) ?? null);
  }

  @Get('cameras/:id/frame')
  @Header('Cache-Control', 'no-store')
  @ApiProduces('image/jpeg')
  @ApiOkResponse({
    description: "The engine's latest frame (404 until it has sent one)",
    content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } },
  })
  async frame(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
  ): Promise<StreamableFile> {
    await this.cameraAccess.assertCanAccess(actor, id);
    await this.assertCamera(id);
    const jpeg = await this.statuses.frame(id);
    if (!jpeg) throw new NotFoundException('No frame yet');
    return new StreamableFile(jpeg, { type: 'image/jpeg' });
  }

  private async assertCamera(id: string): Promise<void> {
    const found = await this.prisma.camera.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Camera not found');
  }
}
