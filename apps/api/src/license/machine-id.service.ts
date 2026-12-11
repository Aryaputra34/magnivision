import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  hashMachineFingerprint,
  parseHostIdsV2,
  readHostFingerprintFiles,
  type HostIdsV2,
} from '@magnivision/license';
import { ENV, type Env } from '../config/env';

/**
 * Resolves the host hardware fingerprint (`machineId`).
 * Production reads `/run/mv-machine/machine-id` (written by the root `machine-id-init` container)
 * or falls back directly to Linux host identity files. Non-Linux dev environments persist a local
 * dev machine ID next to `LICENSE_FILE` (or fall back to hostname hash when read-only).
 *
 * v2 licenses match per-component host IDs from `HOST_IDS_FILE` (host-ids.json, written by the same
 * init container). There is no fallback: a missing or malformed file leaves them undefined.
 */
@Injectable()
export class MachineIdService {
  private readonly logger = new Logger(MachineIdService.name);
  private cached: string | null = null;
  private cachedHostIds: HostIdsV2 | undefined;
  private hostIdsWarned = false;

  constructor(@Inject(ENV) private readonly env: Env) {}

  getMachineId(): string {
    if (this.cached) return this.cached;
    const resolved = this.resolve();
    if (resolved) this.cached = resolved;
    return resolved;
  }

  reload(): string {
    this.cached = this.resolve();
    this.cachedHostIds = undefined;
    this.hostIdsWarned = false;
    return this.cached;
  }

  /**
   * v2 host IDs of this host (host-ids.json), or undefined when the file is missing or invalid.
   * Like the machine ID, a missing file is read again on the next call (the init container may be late).
   */
  getHostIds(): HostIdsV2 | undefined {
    this.cachedHostIds ??= this.resolveHostIds();
    return this.cachedHostIds;
  }

  private warnHostIds(message: string): void {
    if (this.hostIdsWarned) return;
    this.hostIdsWarned = true;
    this.logger.warn(message);
  }

  private resolveHostIds(): HostIdsV2 | undefined {
    const filePath = this.env.HOST_IDS_FILE;
    const text = this.readFileTrimmed(filePath);
    if (!text) {
      this.warnHostIds(
        `Host IDs not found at ${filePath}; v2 host-bound licenses will fail verification`,
      );
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const hostIds = parseHostIdsV2(parsed);
    if (!hostIds) {
      this.warnHostIds(
        `Host IDs at ${filePath} are not a valid v2 host IDs object; v2 host-bound licenses will fail verification`,
      );
      return undefined;
    }
    return hostIds;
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
