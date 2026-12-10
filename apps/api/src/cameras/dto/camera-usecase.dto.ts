import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsObject,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Optional } from './camera-fields.dto';
import { InferenceScheduleDto } from './schedule.dto';

/** One use case attached to a camera, as returned in camera views and use-case endpoints. */
export class CameraUseCaseViewDto {
  id!: string;
  useCase!: string;
  enabled!: boolean;
  targetFps!: number;
  @ApiProperty({
    type: InferenceScheduleDto,
    nullable: true,
    description: 'Active hours schedule in SiteSettings.timeZone; null = 24/7',
  })
  schedule!: InferenceScheduleDto | null;
  activeVersion!: number;
  createdAt!: Date;
  updatedAt!: Date;
}

/** Attach an assignable use case to a camera (used both in POST /cameras and POST /cameras/:id/usecases). */
export class AttachCameraUseCaseDto {
  @ApiProperty({ description: 'An assignable use case (not "system")' })
  @IsString()
  useCase!: string;

  @ApiPropertyOptional({ default: true })
  @Optional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 30,
    description: 'Target inference FPS; defaults to the use case defaultFps',
  })
  @Optional()
  @IsInt()
  @Min(1)
  @Max(30)
  targetFps?: number;

  @ApiProperty({
    description: 'Validated against the use case settings schema',
  })
  @IsObject()
  settings!: Record<string, unknown>;

  @ApiPropertyOptional({ maxLength: 500 })
  @Optional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @ApiPropertyOptional({
    type: InferenceScheduleDto,
    nullable: true,
    description: 'Optional active hours schedule; omit or null for 24/7',
  })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @ValidateNested()
  @Type(() => InferenceScheduleDto)
  schedule?: InferenceScheduleDto | null;
}

/** Toggle a camera use case ON/OFF or update its schedule (MANAGER+), or change its targetFps (SUPERADMIN). */
export class UpdateCameraUseCaseDto {
  @ApiPropertyOptional()
  @Optional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 30,
    description: 'Target inference FPS for this use case. SUPERADMIN only.',
  })
  @Optional()
  @IsInt()
  @Min(1)
  @Max(30)
  targetFps?: number;

  @ApiPropertyOptional({
    type: InferenceScheduleDto,
    nullable: true,
    description:
      'Active hours schedule in SiteSettings.timeZone. Pass null to reset to 24/7. Editable by MANAGER+.',
  })
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @ValidateNested()
  @Type(() => InferenceScheduleDto)
  schedule?: InferenceScheduleDto | null;
}
