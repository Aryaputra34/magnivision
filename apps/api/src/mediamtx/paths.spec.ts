import { randomBytes } from 'node:crypto';
import { UrlCipher } from '../cameras/url-cipher';
import type { Camera } from '../generated/prisma/client';
import {
  durationSeconds,
  isManaged,
  mediamtxPaths,
  wantedPaths,
} from './paths';

const cipher = new UrlCipher(randomBytes(32));

const camera = (over: Partial<Camera> = {}): Camera => ({
  id: 'gate',
  name: 'Gate',
  area: null,
  enabled: true,
  sourceType: 'RTSP',
  mainStreamUrlEnc: cipher.encrypt('rtsp://u:p@h/main'),
  subStreamUrlEnc: cipher.encrypt('rtsp://u:p@h/sub'),
  targetFps: 10,
  engineGroup: 'default',
  auditCamera: false,
  inferenceStream: 'MAIN',
  recordingEnabled: true,
  recordingStream: 'MAIN',
  retentionDays: null,
  evidenceRetentionDays: null,
  clipBeforeSec: 15,
  clipAfterSec: 15,
  nxCameraId: null,
  firstSeenAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

describe('wantedPaths', () => {
  it('MAIN recording, SUB inference with a sub URL: main records, sub is the engine path, neither is on demand', () => {
    const wanted = wantedPaths([camera({ inferenceStream: 'SUB' })], cipher, 7);
    expect(wanted.get('mv_gate')).toMatchObject({
      source: 'rtsp://u:p@h/main',
      record: true,
      sourceOnDemand: false,
    });
    expect(wanted.get('mv_gate_sub')).toMatchObject({
      source: 'rtsp://u:p@h/sub',
      record: false,
      sourceOnDemand: false,
    });
  });

  it('recording off, inference MAIN, a sub URL: the sub path is on demand, main is not', () => {
    const wanted = wantedPaths(
      [camera({ recordingEnabled: false })],
      cipher,
      7,
    );
    expect(wanted.get('mv_gate')).toMatchObject({
      record: false,
      sourceOnDemand: false,
    });
    expect(wanted.get('mv_gate_sub')).toMatchObject({
      record: false,
      sourceOnDemand: true,
    });
  });

  it('recordingStream SUB without a sub URL records main', () => {
    const c = camera({ recordingStream: 'SUB', subStreamUrlEnc: null });
    expect(mediamtxPaths(c)).toMatchObject({
      sub: null,
      recorded: 'mv_gate',
    });
    expect(wantedPaths([c], cipher, 7).get('mv_gate')?.record).toBe(true);
  });

  it('FILE cameras have no paths', () => {
    expect(mediamtxPaths(camera({ sourceType: 'FILE' }))).toBeNull();
    expect([
      ...wantedPaths([camera({ sourceType: 'FILE' })], cipher, 7).keys(),
    ]).toEqual([]);
  });

  it('a disabled camera keeps idle paths: no source URL, no recording, retention kept', () => {
    const wanted = wantedPaths(
      [camera({ enabled: false, retentionDays: 3 })],
      cipher,
      7,
    );
    expect([...wanted.keys()].sort()).toEqual(['mv_gate', 'mv_gate_sub']);
    for (const conf of wanted.values()) {
      expect(conf).toEqual({
        source: 'publisher',
        rtspTransport: 'tcp',
        record: false,
        recordDeleteAfter: '3d',
        sourceOnDemand: false,
      });
    }
    expect(JSON.stringify([...wanted])).not.toContain('rtsp://u:p');
  });

  it('retentionDays null takes the site default, 3 is 3d', () => {
    const wanted = (c: Camera, siteDays = 7) =>
      wantedPaths([c], cipher, siteDays).get('mv_gate')?.recordDeleteAfter;
    expect(wanted(camera())).toBe('7d');
    expect(wanted(camera(), 3)).toBe('3d');
    expect(wanted(camera({ retentionDays: 14 }), 3)).toBe('14d');
  });
});

describe('isManaged', () => {
  it('only mv_ names', () => {
    expect(isManaged('mv_gate')).toBe(true);
    expect(isManaged('feed_gate')).toBe(false);
    expect(isManaged('other_path')).toBe(false);
  });
});

describe('durationSeconds', () => {
  it('reads the spellings MediaMTX uses', () => {
    expect(durationSeconds('3d')).toBe(259200);
    expect(durationSeconds('72h0m0s')).toBe(259200);
    expect(durationSeconds('10m0s')).toBe(600);
    expect(durationSeconds('1h30m')).toBe(5400);
    expect(Number.isNaN(durationSeconds('soon'))).toBe(true);
    expect(Number.isNaN(durationSeconds(undefined))).toBe(true);
  });
});
