import { ApiProperty, getSchemaPath, ApiExtraModels } from '@nestjs/swagger';

/** Per-use-case runtime state reported inside `cam:{id}:status` `useCases`. */
export class CameraUseCaseStatusDto {
  state!: string;
  fps!: number;
  /** The config version the engine runs for this use case; null until reported. */
  @ApiProperty({ type: Number, nullable: true })
  appliedVersion!: number | null;
  /** Why the engine rejected the latest config; null when accepted. */
  @ApiProperty({ type: String, nullable: true })
  configError!: string | null;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: "The use case's live values (see its live schema)",
  })
  live!: Record<string, unknown>;
}

/** What the engine publishes in `cam:{id}:status`. Times are epoch milliseconds. */
@ApiExtraModels(CameraUseCaseStatusDto)
export class CameraStatusDto {
  state!: string;
  fps!: number;
  @ApiProperty({ type: Number, nullable: true })
  lastFrameAt!: number | null;
  restarts!: number;
  updatedAt!: number;
  @ApiProperty({
    type: 'object',
    additionalProperties: { $ref: getSchemaPath(CameraUseCaseStatusDto) },
    description: 'Per-use-case runtime status keyed by useCase id',
  })
  useCases!: Record<string, CameraUseCaseStatusDto>;
}

export class CameraOnlineDto {
  online!: boolean;
  @ApiProperty({ type: CameraStatusDto, nullable: true })
  status!: CameraStatusDto | null;
}

export class CameraStatusEntryDto extends CameraOnlineDto {
  cameraId!: string;
}
