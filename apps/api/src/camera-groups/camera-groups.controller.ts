import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { setAudit } from '../audit/audit-context';
import type { Actor } from '../auth/actor';
import { CurrentActor, MinRole } from '../auth/decorators';
import { ApiErrorBody } from '../common/errors';
import { CameraGroupsService } from './camera-groups.service';
import {
  CameraGroupDto,
  CreateCameraGroupDto,
  SetGroupCamerasDto,
  SetGroupUsersDto,
  UpdateCameraGroupDto,
} from './dto/camera-group.dto';

@Controller('camera-groups')
export class CameraGroupsController {
  constructor(private readonly groups: CameraGroupsService) {}

  @Get()
  @ApiOkResponse({ type: [CameraGroupDto] })
  list(@CurrentActor() actor: Actor): Promise<CameraGroupDto[]> {
    return this.groups.list(actor);
  }

  @MinRole('MANAGER')
  @Post()
  @ApiCreatedResponse({ type: CameraGroupDto })
  @ApiConflictResponse({
    type: ApiErrorBody,
    description: 'Group name already exists (CAMERA_GROUP_NAME_TAKEN)',
  })
  async create(
    @CurrentActor() actor: Actor,
    @Body() dto: CreateCameraGroupDto,
    @Req() req: Request,
  ): Promise<CameraGroupDto> {
    const group = await this.groups.create(actor, dto);
    setAudit(req, {
      action: 'camera_group.create',
      entity: 'camera_group',
      entityId: group.id,
      after: group,
    });
    return group;
  }

  @MinRole('MANAGER')
  @Patch(':id')
  @ApiOkResponse({ type: CameraGroupDto })
  @ApiConflictResponse({
    type: ApiErrorBody,
    description: 'Group name already exists (CAMERA_GROUP_NAME_TAKEN)',
  })
  async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCameraGroupDto,
    @Req() req: Request,
  ): Promise<CameraGroupDto> {
    const { before, after } = await this.groups.update(id, dto);
    setAudit(req, {
      action: 'camera_group.update',
      entity: 'camera_group',
      entityId: id,
      before,
      after,
    });
    return after;
  }

  @MinRole('MANAGER')
  @Delete(':id')
  @HttpCode(204)
  @ApiNoContentResponse()
  async remove(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    const before = await this.groups.remove(id);
    setAudit(req, {
      action: 'camera_group.delete',
      entity: 'camera_group',
      entityId: id,
      before,
    });
  }

  @MinRole('MANAGER')
  @Put(':id/cameras')
  @ApiOkResponse({ type: CameraGroupDto })
  async setCameras(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SetGroupCamerasDto,
    @Req() req: Request,
  ): Promise<CameraGroupDto> {
    const { before, after } = await this.groups.setCameras(id, dto.cameraIds);
    setAudit(req, {
      action: 'camera_group.cameras',
      entity: 'camera_group',
      entityId: id,
      before: { cameraIds: before.cameraIds },
      after: { cameraIds: after.cameraIds },
    });
    return after;
  }

  @MinRole('MANAGER')
  @Put(':id/users')
  @ApiOkResponse({ type: CameraGroupDto })
  async setUsers(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SetGroupUsersDto,
    @Req() req: Request,
  ): Promise<CameraGroupDto> {
    const { before, after } = await this.groups.setUsers(id, dto.userIds);
    setAudit(req, {
      action: 'camera_group.users',
      entity: 'camera_group',
      entityId: id,
      before: { userIds: before.userIds },
      after: { userIds: after.userIds },
    });
    return after;
  }
}
