import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const JSON_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description: 'A JSON Schema (draft 2020-12)',
} as const;

export const USE_CASE_SUMMARY_KINDS = [
  'counter',
  'gauge',
  'status',
  'text',
] as const;
export type UseCaseSummaryKind = (typeof USE_CASE_SUMMARY_KINDS)[number];

export class UseCaseSummaryItemDto {
  /** Key in the use case's `live` payload (validated against liveSchema). */
  field!: string;
  label!: string;
  @ApiProperty({
    enum: USE_CASE_SUMMARY_KINDS,
    enumName: 'UseCaseSummaryKind',
  })
  kind!: UseCaseSummaryKind;
  @ApiPropertyOptional() unit?: string;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'Optional status-value to badge-tone mapping (ok | warning | critical | neutral)',
  })
  toneMap?: Record<string, string>;
}

export class UseCaseEventDto {
  /** The `type` of an `event` message. */
  type!: string;
  @ApiProperty(JSON_SCHEMA) schema!: object;
}

export class UseCaseIntervalDto {
  /** The `kind` of an `interval_open` message. */
  kind!: string;
  @ApiProperty(JSON_SCHEMA) schema!: object;
}

export class UseCaseMetricDto {
  name!: string;
  label!: string;
  unit!: string;
}

/** One use case: what a camera can be assigned to do, and what it reports. */
export class UseCaseDto {
  id!: string;
  label!: string;
  description!: string;
  category!: string;
  schemaVersion!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Default inference FPS; null for non-assignable use cases',
  })
  defaultFps!: number | null;
  @ApiProperty({
    type: [UseCaseSummaryItemDto],
    description: 'Key live fields rendered on camera cards',
  })
  summary!: UseCaseSummaryItemDto[];
  /** False for `system`, which has no settings and cannot be given to a camera. */
  assignable!: boolean;
  /** True when the use case is licensed (all assignable use cases until P2A license gating). */
  licensed!: boolean;
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Licensed quota across all cameras; null means unlimited',
  })
  quota!: number | null;
  /** Number of enabled CameraUseCase assignments currently using this use case. */
  used!: number;
  @ApiProperty({
    ...JSON_SCHEMA,
    nullable: true,
    description:
      'The camera settings schema, dereferenced, with defaults, x-geometry ("polygon", "line", "polygon-list") and x-minRole',
  })
  settingsSchema!: object | null;
  @ApiProperty({
    ...JSON_SCHEMA,
    nullable: true,
    description: 'The shape of `live` in the camera status',
  })
  liveSchema!: object | null;
  @ApiProperty({ type: [UseCaseEventDto] }) events!: UseCaseEventDto[];
  @ApiProperty({ type: [UseCaseIntervalDto] })
  intervals!: UseCaseIntervalDto[];
  @ApiProperty({ type: [UseCaseMetricDto] }) metrics!: UseCaseMetricDto[];
}
