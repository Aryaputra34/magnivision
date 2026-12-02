import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { SourceType } from '../../generated/prisma/enums';
import {
  CAMERA_ID_NOT_SUB,
  CAMERA_ID_PATTERN,
  CameraFieldsDto,
  Optional,
} from './camera-fields.dto';
import { AttachCameraUseCaseDto } from './camera-usecase.dto';

export class CreateCameraDto extends CameraFieldsDto {
  @ApiProperty({ pattern: CAMERA_ID_PATTERN.source })
  @IsString()
  @Matches(CAMERA_ID_PATTERN)
  @Matches(CAMERA_ID_NOT_SUB, { message: 'id must not end with _sub' })
  id!: string;

  @ApiProperty({ minLength: 1, maxLength: 100 })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;

  @ApiProperty({ enum: SourceType, enumName: 'SourceType' })
  @IsEnum(SourceType)
  sourceType!: SourceType;

  @ApiProperty({
    description:
      'rtsp:// or rtsps:// unless sourceType is FILE. Stored encrypted.',
    maxLength: 2000,
  })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  mainStreamUrl!: string;

  @ApiPropertyOptional({
    type: [AttachCameraUseCaseDto],
    description: 'Optional initial use cases to attach to this camera',
  })
  @Optional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttachCameraUseCaseDto)
  useCases?: AttachCameraUseCaseDto[];
}
