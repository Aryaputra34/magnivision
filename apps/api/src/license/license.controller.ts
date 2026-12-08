import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import { ApiBadRequestResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { setAudit } from '../audit/audit-context';
import type { Actor } from '../auth/actor';
import { CurrentActor, MinRole } from '../auth/decorators';
import { ApiErrorBody } from '../common/errors';
import { InstallLicenseDto, LicenseViewDto } from './dto/license.dto';
import { LicenseService } from './license.service';

@ApiTags('License')
@Controller('license')
export class LicenseController {
  constructor(private readonly license: LicenseService) {}

  /** Active license status, quotas, live usage, and over-quota warnings. MANAGER+ also sees machineId. */
  @Get()
  @ApiOkResponse({ type: LicenseViewDto })
  get(@CurrentActor() actor: Actor): Promise<LicenseViewDto> {
    return this.license.getView(actor.role);
  }

  /** Verifies and atomically installs a signed offline license token. MANAGER or SUPERADMIN. */
  @Put()
  @MinRole('MANAGER')
  @ApiOkResponse({ type: LicenseViewDto })
  @ApiBadRequestResponse({
    type: ApiErrorBody,
    description:
      'LICENSE_INVALID: signature, machineId, schema or expiry check failed',
  })
  async install(
    @Body() dto: InstallLicenseDto,
    @CurrentActor() actor: Actor,
    @Req() req: Request,
  ): Promise<LicenseViewDto> {
    const { view, auditAfter } = await this.license.install(dto.license, actor);
    setAudit(req, {
      action: 'license.install',
      entity: 'license',
      entityId: view.licenseId ?? undefined,
      after: auditAfter,
    });
    return view;
  }
}
