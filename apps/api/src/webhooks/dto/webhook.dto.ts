import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Severity } from '../../generated/prisma/enums';

export const WEBHOOK_DELIVERY_STATUSES = ['DELIVERED', 'FAILED'] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export const DEFAULT_DELIVERIES_LIMIT = 50;
export const MAX_DELIVERIES_LIMIT = 200;

export class CreateWebhookDto {
  @ApiProperty({ example: 'ERP Gate Webhook', maxLength: 120 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @ApiProperty({
    example: 'https://erp.example.com/api/magnivision/webhook',
    maxLength: 2048,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  url!: string;

  @ApiPropertyOptional({
    description:
      'Optional HMAC-SHA256 signing secret (16–256 chars). Auto-generated if omitted.',
    minLength: 16,
    maxLength: 256,
  })
  @IsOptional()
  @IsString()
  @MinLength(16)
  @MaxLength(256)
  secret?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    type: [String],
    default: [],
    description: 'Empty array matches all cameras',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  cameraIds?: string[];

  @ApiPropertyOptional({
    type: [String],
    default: [],
    description: 'Empty array matches all use cases',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  useCases?: string[];

  @ApiPropertyOptional({
    type: [String],
    default: [],
    example: ['vehicle_gate.vehicle_crossing'],
    description:
      'Qualified `<useCase>.<type>` filters validated against the use-case catalog. Empty array matches all event types.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  eventTypes?: string[];

  @ApiPropertyOptional({
    enum: Severity,
    enumName: 'Severity',
    default: Severity.info,
  })
  @IsOptional()
  @IsEnum(Severity)
  minSeverity?: Severity;

  @ApiPropertyOptional({ default: 5000, minimum: 1000, maximum: 30000 })
  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(30000)
  timeoutMs?: number;
}

export class UpdateWebhookDto {
  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ maxLength: 2048 })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  url?: string;

  @ApiPropertyOptional({
    description: 'Replace the HMAC-SHA256 signing secret (16–256 chars)',
    minLength: 16,
    maxLength: 256,
  })
  @IsOptional()
  @IsString()
  @MinLength(16)
  @MaxLength(256)
  secret?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  cameraIds?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  useCases?: string[];

  @ApiPropertyOptional({
    type: [String],
    example: ['vehicle_gate.vehicle_crossing'],
    description:
      'Qualified `<useCase>.<type>` filters validated against the use-case catalog.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  eventTypes?: string[];

  @ApiPropertyOptional({ enum: Severity, enumName: 'Severity' })
  @IsOptional()
  @IsEnum(Severity)
  minSeverity?: Severity;

  @ApiPropertyOptional({ minimum: 1000, maximum: 30000 })
  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(30000)
  timeoutMs?: number;
}

export class WebhookEndpointDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() url!: string;
  @ApiProperty() enabled!: boolean;
  @ApiProperty({ type: [String] }) cameraIds!: string[];
  @ApiProperty({ type: [String] }) useCases!: string[];
  @ApiProperty({ type: [String] }) eventTypes!: string[];
  @ApiProperty({ enum: Severity, enumName: 'Severity' }) minSeverity!: Severity;
  @ApiProperty() timeoutMs!: number;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
}

/** Returned once on create; `secret` is never returned on subsequent GET requests. */
export class CreatedWebhookEndpointDto extends WebhookEndpointDto {
  @ApiProperty({
    description:
      'Signing secret used for X-Signature-256 HMAC-SHA256. Shown only once in this response.',
  })
  secret!: string;
}

export class RotatedWebhookSecretDto {
  @ApiProperty() id!: string;
  @ApiProperty({
    description:
      'New signing secret used for X-Signature-256 HMAC-SHA256. Shown only once in this response.',
  })
  secret!: string;
  @ApiProperty() updatedAt!: Date;
}

export class WebhookTestResultDto {
  @ApiProperty() delivered!: boolean;
  @ApiProperty() deliveryId!: string;
  @ApiProperty({ nullable: true, type: Number }) httpStatus!: number | null;
  @ApiProperty() latencyMs!: number;
  @ApiProperty({ nullable: true, type: String }) error!: string | null;
}

export class WebhookDeliveryQueryDto {
  @ApiPropertyOptional({
    description: 'The `nextCursor` from the previous page (last delivery id)',
  })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({
    type: Number,
    default: DEFAULT_DELIVERIES_LIMIT,
    maximum: MAX_DELIVERIES_LIMIT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_DELIVERIES_LIMIT)
  limit?: number;

  @ApiPropertyOptional({
    enum: WEBHOOK_DELIVERY_STATUSES,
    enumName: 'WebhookDeliveryStatus',
  })
  @IsOptional()
  @IsIn(WEBHOOK_DELIVERY_STATUSES)
  status?: WebhookDeliveryStatus;
}

export class WebhookDeliveryDto {
  @ApiProperty({ description: '64-bit integer id serialized as string' })
  id!: string;
  @ApiProperty() endpointId!: string;
  @ApiProperty() eventId!: string;
  @ApiProperty({
    enum: WEBHOOK_DELIVERY_STATUSES,
    enumName: 'WebhookDeliveryStatus',
  })
  status!: WebhookDeliveryStatus;
  @ApiProperty({ nullable: true, type: Number }) httpStatus!: number | null;
  @ApiProperty() attempts!: number;
  @ApiProperty({ nullable: true, type: Number }) latencyMs!: number | null;
  @ApiProperty({ nullable: true, type: String }) error!: string | null;
  @ApiProperty() createdAt!: Date;
}

export class WebhookDeliveryPageDto {
  @ApiProperty({ type: [WebhookDeliveryDto] }) rows!: WebhookDeliveryDto[];
  @ApiProperty({ nullable: true, type: String }) nextCursor!: string | null;
}
