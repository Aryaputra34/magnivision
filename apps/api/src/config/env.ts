import { BUILD_MODE, type LicenseMode } from '@magnivision/license';

/** Injection token for the validated {@link Env}. */
export const ENV = Symbol('ENV');

export type Env = Readonly<{
  /** Postgres as `mv_api`. The Prisma CLI uses DATABASE_MIGRATE_URL (prisma.config.ts). */
  DATABASE_URL: string;
  REDIS_URL: string;
  /** AES-256 key for the stored camera stream URLs (decoded from base64). */
  CAMERA_URL_KEY: Buffer;
  /** Shared secret of the Python engine for /internal/engine/* (Authorization: Bearer). */
  ENGINE_TOKEN: string;
  COOKIE_SECURE: boolean;
  /** Public product name used in Swagger and default site branding. */
  APP_NAME: string;
  /** `superadmin`: the docs answer 404 unless a SUPERADMIN session or API token asks. */
  SWAGGER: 'public' | 'superadmin' | 'off';
  PORT: number;
  /** Whether the Redis stream consumer runs in this process. */
  INGEST: 'on' | 'off';
  /** Whether background jobs (the offline check) run in this process. */
  JOBS: 'on' | 'off';
  /** The AI models folder: `inbox/`, `registry/` and the built-in files of tools/fetch_models.py. */
  MODELS_DIR: string;
  /** Largest accepted model upload, in bytes. */
  MODEL_UPLOAD_MAX_BYTES: number;
  /** The folder the engine writes event JPEGs to, as `<camera>/<date>/<event>.jpg`; retention deletes here. */
  SNAPSHOT_DIR: string;
  /** Kept clips, as `<camera>/<date>/<event>.mp4`. */
  EVIDENCE_DIR: string;
  /** Finished PDF exports, as `<job id>.pdf`. */
  EXPORTS_DIR: string;
  /** Gotenberg, e.g. http://gotenberg:3000; unset: no PDF exports. */
  GOTENBERG_URL: string | undefined;
  /** MediaMTX's playback server, e.g. http://host.docker.internal:9996; unset: clips are unavailable. */
  MEDIAMTX_PLAYBACK_URL: string | undefined;
  /**
   * The name the API resolves to find its reverse proxy (Caddy's compose service name). Only the
   * addresses it resolves to may set X-Forwarded-For; from source, set it to 127.0.0.1.
   */
  TRUSTED_PROXY_HOST: string;
  /** The recordings volume as the API sees it, for the free-space figure of stream-info and the sweep of deleted cameras. */
  RECORDINGS_DIR: string;
  /** MediaMTX's Control API, e.g. http://host.docker.internal:9997; unset: no path sync, no live video. */
  MEDIAMTX_API_URL: string | undefined;
  /** The password of MediaMTX's user `mv` (Control API, playback). Required with MEDIAMTX_API_URL. */
  MEDIAMTX_PASSWORD: string | undefined;
  /** Allow webhook delivery to RFC1918/ULA private LAN addresses (on-prem client systems). */
  WEBHOOK_ALLOW_PRIVATE_LAN: boolean;
  /** Allow webhook delivery to loopback addresses (dev/testing only). */
  WEBHOOK_ALLOW_LOOPBACK: boolean;
  /** Path to the signed offline license file (.lic). */
  LICENSE_FILE: string;
  /** Path to the host machine-id hash written by the machine-id-init container. */
  MACHINE_ID_FILE: string;
  /** Path to the v2 host IDs (host-ids.json) written by the machine-id-init container. */
  HOST_IDS_FILE: string;
  /**
   * Portal site code (MV_SITE_ID, written by install.sh). When set, a v2 license whose `siteId`
   * differs is INVALID (`site_mismatch`); unset: the check is skipped.
   */
  MV_SITE_ID: string | undefined;
  /** Active license keyring mode; production Docker builds always lock this to 'prod'. */
  LICENSE_MODE: LicenseMode;
}>;

export class EnvError extends Error {
  override name = 'EnvError';
}

type Source = Record<string, string | undefined>;
type Check<T> = (value: string) => T | undefined;

const url =
  (...protocols: string[]): Check<string> =>
  (value) => {
    try {
      return protocols.includes(new URL(value).protocol) ? value : undefined;
    } catch {
      return undefined;
    }
  };

const oneOf =
  <T extends string>(...allowed: T[]): Check<T> =>
  (value) =>
    (allowed as string[]).includes(value) ? (value as T) : undefined;

const key32: Check<Buffer> = (value) => {
  const bytes = Buffer.from(value, 'base64');
  // the round trip rejects characters that Buffer.from silently skips
  return bytes.length === 32 && bytes.toString('base64') === value
    ? bytes
    : undefined;
};

const token32: Check<string> = (value) =>
  value.length >= 32 ? value : undefined;

const port: Check<number> = (value) => {
  const n = Number(value);
  return /^\d+$/.test(value) && n >= 1 && n <= 65535 ? n : undefined;
};

const positiveInt: Check<number> = (value) => {
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) && n > 0
    ? n
    : undefined;
};

const text: Check<string> = (value) => value;

const appName: Check<string> = (value) => {
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 100 ? trimmed : undefined;
};

const password12: Check<string> = (value) =>
  value.length >= 12 ? value : undefined;

// Region/City names only: Intl also takes "+07:00", which Postgres reads with the sign flipped
export function isTimeZone(value: string): boolean {
  if (value !== 'UTC' && !/^[A-Za-z]+\/[A-Za-z0-9_+\-/]+$/.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates the environment. Throws one {@link EnvError} naming every bad variable (never its
 * value, which may be a secret), so the app refuses to start.
 */
export function loadEnv(source: Source = process.env): Env {
  const problems: string[] = [];

  function read<T>(
    name: string,
    check: Check<T>,
    expected: string,
    fallback?: T,
  ): T {
    const raw = source[name];
    if (raw === undefined || raw === '') {
      if (fallback !== undefined) return fallback;
      problems.push(`  ${name}: required, ${expected}`);
      return undefined as T;
    }
    const value = check(raw);
    if (value === undefined) problems.push(`  ${name}: must be ${expected}`);
    return value as T;
  }

  const env: Env = {
    DATABASE_URL: read(
      'DATABASE_URL',
      url('postgres:', 'postgresql:'),
      'a postgresql:// URL',
    ),
    REDIS_URL: read('REDIS_URL', url('redis:', 'rediss:'), 'a redis:// URL'),
    CAMERA_URL_KEY: read(
      'CAMERA_URL_KEY',
      key32,
      'base64 that decodes to 32 bytes (openssl rand -base64 32)',
    ),
    ENGINE_TOKEN: read(
      'ENGINE_TOKEN',
      token32,
      'at least 32 characters (openssl rand -hex 32)',
    ),
    COOKIE_SECURE:
      read('COOKIE_SECURE', oneOf('true', 'false'), 'true or false', 'true') ===
      'true',
    APP_NAME: read(
      'APP_NAME',
      appName,
      '1 to 100 non-whitespace characters',
      'MagniVision',
    ),
    SWAGGER: read(
      'SWAGGER',
      oneOf('public', 'superadmin', 'off'),
      'public, superadmin or off',
      'off',
    ),
    PORT: read('PORT', port, 'a port number (1-65535)', 3001),
    INGEST: read('INGEST', oneOf('on', 'off'), 'on or off', 'on'),
    JOBS: read('JOBS', oneOf('on', 'off'), 'on or off', 'on'),
    MODELS_DIR: read('MODELS_DIR', text, 'a folder path', '/data/models'),
    MODEL_UPLOAD_MAX_BYTES: read(
      'MODEL_UPLOAD_MAX_BYTES',
      positiveInt,
      'a positive number of bytes',
      1073741824,
    ),
    SNAPSHOT_DIR: read(
      'SNAPSHOT_DIR',
      text,
      'a folder path',
      '/data/snapshots',
    ),
    EVIDENCE_DIR: read('EVIDENCE_DIR', text, 'a folder path', '/data/evidence'),
    EXPORTS_DIR: read('EXPORTS_DIR', text, 'a folder path', '/data/exports'),
    GOTENBERG_URL: source.GOTENBERG_URL
      ? read('GOTENBERG_URL', url('http:', 'https:'), 'an http(s) URL')
      : undefined,
    MEDIAMTX_PLAYBACK_URL: source.MEDIAMTX_PLAYBACK_URL
      ? read('MEDIAMTX_PLAYBACK_URL', url('http:', 'https:'), 'an http(s) URL')
      : undefined,
    TRUSTED_PROXY_HOST: read(
      'TRUSTED_PROXY_HOST',
      text,
      'a host name or address',
      'caddy',
    ),
    RECORDINGS_DIR: read(
      'RECORDINGS_DIR',
      text,
      'a folder path',
      '/data/recordings',
    ),
    MEDIAMTX_API_URL: source.MEDIAMTX_API_URL
      ? read('MEDIAMTX_API_URL', url('http:', 'https:'), 'an http(s) URL')
      : undefined,
    MEDIAMTX_PASSWORD:
      source.MEDIAMTX_API_URL || source.MEDIAMTX_PASSWORD
        ? read(
            'MEDIAMTX_PASSWORD',
            password12,
            'at least 12 characters (openssl rand -hex 24)',
          )
        : undefined,
    WEBHOOK_ALLOW_PRIVATE_LAN:
      read(
        'WEBHOOK_ALLOW_PRIVATE_LAN',
        oneOf('true', 'false'),
        'true or false',
        'false',
      ) === 'true',
    WEBHOOK_ALLOW_LOOPBACK:
      read(
        'WEBHOOK_ALLOW_LOOPBACK',
        oneOf('true', 'false'),
        'true or false',
        'false',
      ) === 'true',
    LICENSE_FILE: read(
      'LICENSE_FILE',
      text,
      'a file path',
      '/data/license/license.lic',
    ),
    MACHINE_ID_FILE: read(
      'MACHINE_ID_FILE',
      text,
      'a file path',
      '/run/mv-machine/machine-id',
    ),
    HOST_IDS_FILE: read(
      'HOST_IDS_FILE',
      text,
      'a file path',
      '/run/mv-machine/host-ids.json',
    ),
    MV_SITE_ID: source.MV_SITE_ID
      ? read(
          'MV_SITE_ID',
          (v) => (/^[a-z0-9][a-z0-9-]{1,62}$/.test(v) ? v : undefined),
          'a site code ([a-z0-9-], 2-63 chars, starting with a letter or digit)',
        )
      : undefined,
    LICENSE_MODE:
      BUILD_MODE === 'prod'
        ? 'prod'
        : read('LICENSE_MODE', oneOf('prod', 'dev'), 'prod or dev', 'dev'),
  };

  if (problems.length > 0) {
    throw new EnvError(`Invalid environment:\n${problems.join('\n')}`);
  }
  return env;
}
