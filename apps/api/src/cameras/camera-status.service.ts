import { Inject, Injectable } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';
import type {
  CameraStatusDto,
  CameraUseCaseStatusDto,
} from './dto/camera-status.dto';

/** What the engine publishes in the hash `cam:{id}:status`, parsed. */
export type CameraStatus = CameraStatusDto;

export const statusKey = (id: string) => `cam:${id}:status`;
export const frameKey = (id: string) => `cam:${id}:frame`;

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const numOrNull = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const intOrNull = (value: unknown): number | null => {
  const n = numOrNull(value);
  return n === null ? null : Math.trunc(n);
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function parseLive(raw: unknown): Record<string, unknown> {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const value: unknown = JSON.parse(raw);
    return isPlainObject(value) ? value : {};
  } catch {
    return {};
  }
}

function parseSlot(raw: unknown): CameraUseCaseStatusDto | null {
  if (!isPlainObject(raw)) return null;
  return {
    state: typeof raw.state === 'string' && raw.state ? raw.state : 'starting',
    fps: num(raw.fps),
    appliedVersion: intOrNull(raw.appliedVersion),
    configError:
      typeof raw.configError === 'string' && raw.configError
        ? raw.configError
        : null,
    live: parseLive(raw.live),
  };
}

function parseUseCases(
  hash: Record<string, string>,
): Record<string, CameraUseCaseStatusDto> {
  if (hash.useCases !== undefined) {
    try {
      const parsed: unknown = JSON.parse(hash.useCases);
      if (!isPlainObject(parsed)) return {};
      const out: Record<string, CameraUseCaseStatusDto> = {};
      for (const [id, raw] of Object.entries(parsed)) {
        const slot = parseSlot(raw);
        if (slot) out[id] = slot;
      }
      return out;
    } catch {
      return {};
    }
  }

  // Defensive fallback for legacy single-use-case engine hashes during P1A -> P1B rollout.
  if (hash.useCase) {
    return {
      [hash.useCase]: {
        state: hash.state ?? 'starting',
        fps: num(hash.fps),
        appliedVersion: intOrNull(hash.appliedVersion),
        configError: hash.configError ? hash.configError : null,
        live: parseLive(hash.live),
      },
    };
  }

  return {};
}

/** Parses a status hash, or returns null for a missing key (HGETALL gives {}). */
function parseStatus(hash: Record<string, string>): CameraStatus | null {
  if (Object.keys(hash).length === 0) return null;
  return {
    state: hash.state ?? 'starting',
    fps: num(hash.fps),
    lastFrameAt: numOrNull(hash.lastFrameAt),
    restarts: num(hash.restarts),
    updatedAt: num(hash.updatedAt),
    useCases: parseUseCases(hash),
  };
}

@Injectable()
export class CameraStatusService {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** The status of each camera id; null when its key is missing (the camera is offline). */
  async read(ids: string[]): Promise<Map<string, CameraStatus | null>> {
    const result = new Map<string, CameraStatus | null>();
    if (ids.length === 0) return result;
    const pipeline = this.redis.pipeline();
    for (const id of ids) pipeline.hgetall(statusKey(id));
    const replies = (await pipeline.exec()) ?? [];
    ids.forEach((id, i) => {
      const [err, hash] = replies[i] ?? [new Error('no reply'), null];
      if (err) throw err;
      result.set(id, parseStatus(hash as Record<string, string>));
    });
    return result;
  }

  /** The latest JPEG of a camera, or null. */
  frame(id: string): Promise<Buffer | null> {
    return this.redis.getBuffer(frameKey(id));
  }
}
