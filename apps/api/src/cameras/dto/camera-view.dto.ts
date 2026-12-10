import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SourceType, StreamChoice } from '../../generated/prisma/enums';
import { CameraUseCaseViewDto } from './camera-usecase.dto';

export class CameraRecordingDto {
  enabled!: boolean;
  @ApiProperty({ enum: StreamChoice, enumName: 'StreamChoice' })
  stream!: StreamChoice;
  retentionDays!: number | null;
  evidenceRetentionDays!: number | null;
  clipBeforeSec!: number;
  clipAfterSec!: number;
}

export class LiveUrlsDto {
  @ApiProperty({
    description: 'WHEP URL of the main stream, behind Caddy and a session.',
    example: '/media/webrtc/mv_gate/whep',
  })
  main!: string;
  @ApiProperty({ type: String, nullable: true })
  sub!: string | null;
}

/**
 * A camera as the caller's role sees it (`toCameraView`). Every role gets the base fields and
 * `useCases`; MANAGER and SUPERADMIN also get the operating fields; only SUPERADMIN gets the stream URLs.
 */
export class CameraViewDto {
  id!: string;
  name!: string;
  area!: string | null;
  @ApiProperty({ type: String, nullable: true })
  groupId!: string | null;
  enabled!: boolean;
  @ApiProperty({
    type: [CameraUseCaseViewDto],
    description: 'Attached use cases, sorted by useCase id',
  })
  useCases!: CameraUseCaseViewDto[];
  @ApiProperty({
    type: LiveUrlsDto,
    nullable: true,
    description:
      'Null for FILE or disabled cameras, and when the API has no MediaMTX configured (demo profile). The frontend never builds MediaMTX paths itself.',
  })
  liveUrls!: LiveUrlsDto | null;

  // MANAGER and SUPERADMIN
  @ApiPropertyOptional({ enum: SourceType, enumName: 'SourceType' })
  sourceType?: SourceType;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'The MediaMTX path being recorded (mv_<id>, or mv_<id>_sub), derived from the recording settings. Null for FILE cameras or with recording off.',
  })
  recordingPath?: string | null;
  targetFps?: number;
  engineGroup?: string;
  auditCamera?: boolean;
  @ApiPropertyOptional({ enum: StreamChoice, enumName: 'StreamChoice' })
  inferenceStream?: StreamChoice;
  @ApiPropertyOptional({ type: String, nullable: true })
  nxCameraId?: string | null;
  recording?: CameraRecordingDto;
  createdAt?: Date;
  updatedAt?: Date;

  // SUPERADMIN only
  mainStreamUrl?: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  subStreamUrl?: string | null;
}
