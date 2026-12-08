import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  hashMachineFingerprint,
  readHostFingerprintFiles,
} from '@magnivision/license';
import { ENV, type Env } from '../config/env';

/**
 * Resolves the host hardware fingerprint (`machineId`).
 * Production reads `/run/mv-machine/machine-id` (written by the root `machine-id-init` container)
 * or falls back directly to Linux host identity files. Non-Linux dev environments persist a local
 * dev machine ID next to `LICENSE_FILE` (or fall back to hostname hash when read-only).
 */
@Injectable()
export class MachineIdService {
  private readonly logger = new Logger(MachineIdService.name);
  private cached: string | null = null;

  constructor(@Inject(ENV) private readonly env: Env) {}

  getMachineId(): string {
    if (this.cached) return this.cached;
    const resolved = this.resolve();
    if (resolved) this.cached = resolved;
    return resolved;
  }

  reload(): string {
    this.cached = this.resolve();
    return this.cached;
  }

  private resolve(): string {
    const fromFile = this.readFileTrimmed(this.env.MACHINE_ID_FILE);
    if (fromFile) return fromFile;

    const host = readHostFingerprintFiles({
      machineIdPath: '/etc/machine-id',
      productUuidPath: '/sys/class/dmi/id/product_uuid',
    });
    if (host) return host.machineId;

    if (this.env.LICENSE_MODE === 'dev') {
      return this.resolveDevMachineId();
    }

    this.logger.error(
      `Host machine ID not found at ${this.env.MACHINE_ID_FILE}; standard machine-bound licenses will fail verification`,
    );
    return '';
  }

  private resolveDevMachineId(): string {
    const devPath = join(dirname(this.env.LICENSE_FILE), '.dev-machine-id');
    const existing = this.readFileTrimmed(devPath);
    if (existing) return existing;

    const generated = hashMachineFingerprint({
      machineId: `dev:${hostname()}`,
      productUuid: process.platform,
    });
    try {
      mkdirSync(dirname(devPath), { recursive: true });
      const tmp = `${devPath}.tmp.${process.pid}`;
      writeFileSync(tmp, `${generated}\n`, 'utf8');
      renameSync(tmp, devPath);
    } catch {
      // Read-only / non-existent volume in unit tests or swagger generation
    }
    return generated;
  }

  private readFileTrimmed(filePath: string): string {
    try {
      return readFileSync(filePath, 'utf8').trim();
    } catch {
      return '';
    }
  }
}
