import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsObject,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Optional } from './camera-fields.dto';

/** One use case attached to a camera, as returned in camera views and use-case endpoints. */
export class CameraUseCaseViewDto {
  id!: string;
  useCase!: string;
  enabled!: boolean;
  targetFps!: number;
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
}

/** Toggle a camera use case ON/OFF (MANAGER+) or change its targetFps (SUPERADMIN). */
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
}
