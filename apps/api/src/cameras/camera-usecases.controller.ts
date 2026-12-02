import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  Patch,
  Post,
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
import type { CameraUseCaseView } from './camera-view';
import { CameraUseCasesService } from './camera-usecases.service';
import {
  AttachCameraUseCaseDto,
  CameraUseCaseViewDto,
  UpdateCameraUseCaseDto,
} from './dto/camera-usecase.dto';

@Controller('cameras/:id/usecases')
export class CameraUseCasesController {
  constructor(private readonly useCases: CameraUseCasesService) {}

  @MinRole('SUPERADMIN')
  @Post()
  @ApiCreatedResponse({ type: CameraUseCaseViewDto })
  @ApiConflictResponse({
    type: ApiErrorBody,
    description:
      'Use case already attached (USE_CASE_ALREADY_ATTACHED) or active limit reached (MAX_USE_CASES_REACHED)',
  })
  async attach(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() dto: AttachCameraUseCaseDto,
    @Req() req: Request,
  ): Promise<CameraUseCaseView> {
    const { view, auditCamera } = await this.useCases.attach(actor, id, dto);
    setAudit(req, {
      action: 'camera_usecase.attach',
      entity: 'camera',
      entityId: id,
      after: view,
      auditCamera,
    });
    return view;
  }

  /** MANAGER may toggle `enabled`; changing `targetFps` requires SUPERADMIN. */
  @MinRole('MANAGER')
  @Patch(':useCase')
  @ApiOkResponse({ type: CameraUseCaseViewDto })
  @ApiConflictResponse({
    type: ApiErrorBody,
    description:
      'Enabling exceeds SiteSettings.maxUseCasesPerCamera (MAX_USE_CASES_REACHED)',
  })
  async update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('useCase') useCase: string,
    @Body() dto: UpdateCameraUseCaseDto,
    @Req() req: Request,
  ): Promise<CameraUseCaseView> {
    const { before, after, auditCamera } = await this.useCases.update(
      actor,
      id,
      useCase,
      dto,
    );
    setAudit(req, {
      action: 'camera_usecase.update',
      entity: 'camera',
      entityId: id,
      before,
      after,
      auditCamera,
    });
    return after;
  }

  /** Removes the attachment and its config versions; historical events/intervals/metrics remain intact. */
  @MinRole('SUPERADMIN')
  @Delete(':useCase')
  @HttpCode(204)
  @ApiNoContentResponse()
  async detach(
    @Param('id') id: string,
    @Param('useCase') useCase: string,
    @Req() req: Request,
  ): Promise<void> {
    const { before, auditCamera } = await this.useCases.detach(id, useCase);
    setAudit(req, {
      action: 'camera_usecase.detach',
      entity: 'camera',
      entityId: id,
      before,
      auditCamera,
    });
  }
}
