import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import type {
  LicenseMode,
  LicenseStatus,
  LicenseType,
} from '@magnivision/license';

export const LICENSE_STATUS_VALUES: LicenseStatus[] = [
  'ACTIVE',
  'GRACE',
  'EXPIRED',
  'UNLICENSED',
  'INVALID',
  'MACHINE_MISMATCH',
  'CLOCK_TAMPERED',
];

export const LICENSE_TYPE_VALUES: LicenseType[] = ['standard', 'trial'];
export const LICENSE_MODE_VALUES: LicenseMode[] = ['prod', 'dev'];

/** Per-component SHA-256 host IDs (v2); copied by a technician for offline activation. */
export class LicenseHostIdsDto {
  @ApiProperty({ enum: [2] }) v!: 2;
  @ApiPropertyOptional({ description: 'sha256 of /etc/machine-id' })
  machineId?: string;
  @ApiPropertyOptional({ description: 'sha256 of DMI product_uuid' })
  productUuid?: string;
  @ApiPropertyOptional({
    type: [String],
    description: 'sha256 of each NVIDIA GPU UUID, sorted',
  })
  gpus?: string[];
}

export class LicenseUseCaseUsageDto {
  @ApiProperty() used!: number;
  @ApiProperty() quota!: number;
}

export class LicenseUsageDto {
  @ApiProperty() cameras!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'number' } })
  useCases!: Record<string, number>;
}

export class LicenseOverQuotaDto {
  @ApiProperty({
    description: 'Number of enabled cameras above license.maxCameras (0 if ok)',
  })
  cameras!: number;

  @ApiProperty({
    type: [String],
    description: 'Camera IDs exceeding effectiveMaxUseCasesPerCamera',
  })
  perCamera!: string[];

  @ApiProperty({
    type: 'object',
    additionalProperties: {
      type: 'object',
      properties: {
        used: { type: 'number' },
        quota: { type: 'number' },
      },
      required: ['used', 'quota'],
    },
    description: 'Use cases whose active count exceeds license quota',
  })
  useCases!: Record<string, LicenseUseCaseUsageDto>;
}

export class LicenseViewDto {
  @ApiProperty({ enum: LICENSE_STATUS_VALUES, enumName: 'LicenseStatus' })
  status!: LicenseStatus;

  @ApiProperty({ enum: LICENSE_MODE_VALUES, enumName: 'LicenseMode' })
  mode!: LicenseMode;

  @ApiProperty({
    description: 'True when status is ACTIVE or GRACE',
  })
  active!: boolean;

  @ApiProperty({
    description:
      'True when running on an auto-synthesized development trial license',
  })
  devFallback!: boolean;

  @ApiProperty() clockTampered!: boolean;
  @ApiProperty() expiringSoon!: boolean;

  @ApiPropertyOptional({ type: String, nullable: true })
  customer!: string | null;

  @ApiPropertyOptional({
    enum: LICENSE_TYPE_VALUES,
    enumName: 'LicenseType',
    nullable: true,
  })
  type!: LicenseType | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  issuedAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  expiresAt!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  graceEndsAt!: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  daysRemaining!: number | null;

  @ApiProperty() maxCameras!: number;
  @ApiProperty() maxUseCasesPerCamera!: number;
  @ApiProperty() effectiveMaxUseCasesPerCamera!: number;

  @ApiProperty({ type: 'object', additionalProperties: { type: 'number' } })
  useCases!: Record<string, number>;

  @ApiProperty({ type: [String] })
  features!: string[];

  @ApiProperty({ type: LicenseUsageDto })
  usage!: LicenseUsageDto;

  @ApiProperty({ type: LicenseOverQuotaDto })
  overQuota!: LicenseOverQuotaDto;

  @ApiProperty({ type: [String] })
  warnings!: string[];

  @ApiPropertyOptional({ type: String, nullable: true })
  reason!: string | null;

  // MANAGER+ metadata
  @ApiPropertyOptional({ type: String })
  machineId?: string;

  @ApiPropertyOptional({ type: LicenseHostIdsDto, nullable: true })
  hostIds?: LicenseHostIdsDto | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  licenseId?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  kid?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  installedAt?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  installedBy?: string | null;
}

export class InstallLicenseDto {
  @ApiProperty({
    description: 'Signed mv1.<base64url(payload)>.<base64url(sig)> token',
    example: 'mv1.eyJzY2hlbWFWZXJzaW9uIjoxLC4uLn0.c2lnbmF0dXJl',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(65536)
  license!: string;
}
