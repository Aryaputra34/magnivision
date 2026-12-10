import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { Role } from '../../generated/prisma/enums';

export class UserCameraAccessDto {
  @ApiProperty() userId!: string;
  @ApiProperty({ enum: Role, enumName: 'Role' }) role!: Role;
  @ApiProperty() allCamerasAccess!: boolean;
  @ApiProperty({ type: [String] }) cameraIds!: string[];
  @ApiProperty({ type: [String] }) groupIds!: string[];
  @ApiProperty({
    type: [String],
    description:
      'Effective accessible camera ids (all cameras for SUPERADMIN/MANAGER or allCamerasAccess=true; else cameraIds)',
  })
  effectiveCameraIds!: string[];
}

export class UpdateUserCameraAccessDto {
  @ApiProperty({
    description:
      'When true, USER sees all cameras and all groups; when false, strictly limited to cameraIds and groupIds',
  })
  @IsBoolean()
  allCamerasAccess!: boolean;

  @ApiPropertyOptional({
    type: [String],
    description:
      'Complete list of directly allowed camera ids (Model B strict access when allCamerasAccess=false)',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsString({ each: true })
  cameraIds?: string[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Complete list of visible camera group ids (when allCamerasAccess=false)',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  groupIds?: string[];
}
