import type { Camera, CameraUseCase } from '../generated/prisma/client';
import type { Role } from '../generated/prisma/enums';
import { mediamtxPaths } from '../mediamtx/paths';
import type { InferenceSchedule } from './schedule';
import type { UrlCipher } from './url-cipher';

export type LiveUrls = { main: string; sub: string | null };

export type CameraUseCaseView = {
  id: string;
  useCase: string;
  enabled: boolean;
  targetFps: number;
  schedule: InferenceSchedule | null;
  activeVersion: number;
  createdAt: Date;
  updatedAt: Date;
};

export type CameraWithUseCases = Camera & { useCases: CameraUseCase[] };

export type UserCameraView = {
  id: string;
  name: string;
  area: string | null;
  groupId: string | null;
  enabled: boolean;
  useCases: CameraUseCaseView[];
  /** WHEP endpoints behind Caddy; null for FILE or disabled cameras and without MediaMTX. */
  liveUrls: LiveUrls | null;
};

export type ManagerCameraView = UserCameraView & {
  sourceType: Camera['sourceType'];
  recordingPath: string | null;
  targetFps: number;
  engineGroup: string;
  auditCamera: boolean;
  inferenceStream: Camera['inferenceStream'];
  nxCameraId: string | null;
  recording: {
    enabled: boolean;
    stream: Camera['recordingStream'];
    retentionDays: number | null;
    evidenceRetentionDays: number | null;
    clipBeforeSec: number;
    clipAfterSec: number;
  };
  createdAt: Date;
  updatedAt: Date;
};

export type SuperadminCameraView = ManagerCameraView & {
  mainStreamUrl: string;
  subStreamUrl: string | null;
};

export type CameraView =
  UserCameraView | ManagerCameraView | SuperadminCameraView;

export function toCameraUseCaseView(uc: CameraUseCase): CameraUseCaseView {
  return {
    id: uc.id,
    useCase: uc.useCase,
    enabled: uc.enabled,
    targetFps: uc.targetFps,
    schedule: (uc.schedule as InferenceSchedule | null) ?? null,
    activeVersion: uc.activeVersion,
    createdAt: uc.createdAt,
    updatedAt: uc.updatedAt,
  };
}

/**
 * What `role` may see of a camera. The stream URLs are decrypted only for SUPERADMIN; they
 * never appear in any other view. `live`: the API has MediaMTX configured (liveUrls).
 */
export function toCameraView(
  camera: CameraWithUseCases,
  role: Role,
  cipher: UrlCipher,
  live: boolean,
  visibleGroupIds?: ReadonlySet<string>,
): CameraView {
  const paths = mediamtxPaths(camera);
  const useCases = [...camera.useCases]
    .sort((a, b) =>
      a.useCase < b.useCase ? -1 : a.useCase > b.useCase ? 1 : 0,
    )
    .map(toCameraUseCaseView);
  const groupId =
    camera.groupId && (!visibleGroupIds || visibleGroupIds.has(camera.groupId))
      ? camera.groupId
      : null;
  const user: UserCameraView = {
    id: camera.id,
    name: camera.name,
    area: camera.area,
    groupId,
    enabled: camera.enabled,
    useCases,
    liveUrls:
      live && camera.enabled && paths
        ? {
            main: `/media/webrtc/${paths.main}/whep`,
            sub: paths.sub ? `/media/webrtc/${paths.sub}/whep` : null,
          }
        : null,
  };
  if (role === 'USER') return user;

  const manager: ManagerCameraView = {
    ...user,
    sourceType: camera.sourceType,
    // derived, never the stored column
    recordingPath: paths?.recorded ?? null,
    targetFps: camera.targetFps,
    engineGroup: camera.engineGroup,
    auditCamera: camera.auditCamera,
    inferenceStream: camera.inferenceStream,
    nxCameraId: camera.nxCameraId,
    recording: {
      enabled: camera.recordingEnabled,
      stream: camera.recordingStream,
      retentionDays: camera.retentionDays,
      evidenceRetentionDays: camera.evidenceRetentionDays,
      clipBeforeSec: camera.clipBeforeSec,
      clipAfterSec: camera.clipAfterSec,
    },
    createdAt: camera.createdAt,
    updatedAt: camera.updatedAt,
  };
  if (role !== 'SUPERADMIN') return manager;

  return {
    ...manager,
    mainStreamUrl: cipher.decrypt(camera.mainStreamUrlEnc),
    subStreamUrl: camera.subStreamUrlEnc
      ? cipher.decrypt(camera.subStreamUrlEnc)
      : null,
  };
}
