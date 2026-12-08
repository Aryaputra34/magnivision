export type LicenseType = 'standard' | 'trial';

export type LicenseFeature = 'webhooks' | 'pdf_export' | (string & {});

export type LicenseStatus =
  | 'ACTIVE'
  | 'GRACE'
  | 'EXPIRED'
  | 'UNLICENSED'
  | 'INVALID'
  | 'MACHINE_MISMATCH'
  | 'CLOCK_TAMPERED';

export type LicenseMode = 'prod' | 'dev';

export type LicenseKeyring = Readonly<Record<string, string>>;

export type LicensePayload = {
  schemaVersion: 1;
  kid: string;
  type: LicenseType;
  licenseId: string;
  customer: string;
  machineId: string;
  issuedAt: string;
  expiresAt: string;
  graceDays: number;
  maxCameras: number;
  maxUseCasesPerCamera: number;
  useCases: Record<string, number>;
  features: LicenseFeature[];
};

export type Ed25519KeyPair = {
  publicKey: string;
  privateKey: string;
};

export type ValidatePayloadResult =
  | { ok: true; payload: LicensePayload }
  | { ok: false; errors: string[] };

export type ParseLicenseResult =
  | {
      ok: true;
      raw: string;
      prefix: string;
      payloadB64: string;
      sigB64: string;
      signingInput: string;
      signature: Buffer;
      payload: unknown;
    }
  | { ok: false; reason: string };

export type VerifyLicenseResult =
  | { ok: true; raw: string; payload: LicensePayload }
  | { ok: false; reason: string; errors?: string[]; kid?: string };

export type EvaluateLicenseInput = {
  raw: string | null | undefined;
  keyring: LicenseKeyring;
  machineId: string;
  now?: Date | string | number;
  lastSeenAt?: Date | string | number | null;
  clockSkewToleranceMs?: number;
};

export type LicenseEvaluation = {
  status: LicenseStatus;
  active: boolean;
  clockTampered: boolean;
  expiringSoon: boolean;
  daysRemaining: number | null;
  graceEndsAt: string | null;
  reason: string | null;
  errors?: string[];
  payload: LicensePayload | null;
};

export type HostFingerprintResult = {
  machineId: string;
  sources: ('machine-id' | 'product-uuid')[];
};

export const TOKEN_PREFIX: 'mv1';
export const MAX_TOKEN_BYTES: number;
export const LICENSE_SCHEMA_VERSION: 1;
export const LICENSE_TYPES: readonly LicenseType[];
export const KNOWN_FEATURES: readonly ('webhooks' | 'pdf_export')[];
export const TRIAL_MAX_DURATION_DAYS: number;
export const MAX_GRACE_DAYS: number;
export const MS_PER_DAY: number;
export const EXPIRING_SOON_DAYS: number;
export const DEFAULT_CLOCK_SKEW_TOLERANCE_MS: number;
export const FINGERPRINT_DOMAIN: string;

export const BUILD_MODE: LicenseMode;
export const DEV_KID: string;
export const DEV_PUBLIC_KEY_PEM: string;
export const DEV_PRIVATE_KEY_PEM: string;
export const DEV_KEYRING: LicenseKeyring;
export const PROD_KEYRING: LicenseKeyring;

export function getKeyring(mode: LicenseMode): LicenseKeyring;
export function generateEd25519KeyPair(): Ed25519KeyPair;
export function validatePayload(input: unknown): ValidatePayloadResult;
export function encodeLicense(payload: LicensePayload, privateKeyPem: string): string;
export function parseLicense(raw: unknown): ParseLicenseResult;
export function verifyLicense(raw: unknown, keyring: LicenseKeyring): VerifyLicenseResult;
export function evaluateLicense(input: EvaluateLicenseInput): LicenseEvaluation;
export function hashMachineFingerprint(input: { machineId?: string; productUuid?: string }): string;
export function readHostFingerprintFiles(options?: {
  machineIdPath?: string;
  productUuidPath?: string;
}): HostFingerprintResult | null;
