-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('SUPERADMIN', 'MANAGER', 'USER');

-- CreateEnum
CREATE TYPE "SourceType" AS ENUM ('RTSP', 'MEDIAMTX', 'NX', 'FILE');

-- CreateEnum
CREATE TYPE "StreamChoice" AS ENUM ('MAIN', 'SUB');

-- CreateEnum
CREATE TYPE "LoginResult" AS ENUM ('SUCCESS', 'WRONG_PASSWORD', 'DISABLED', 'LOCKED', 'RATE_LIMITED', 'LOGOUT');

-- CreateEnum
CREATE TYPE "Severity" AS ENUM ('info', 'warning', 'critical');

-- CreateEnum
CREATE TYPE "ModelFormat" AS ENUM ('ONNX', 'PT', 'ENGINE');

-- CreateEnum
CREATE TYPE "ModelSource" AS ENUM ('BUILTIN', 'FILESYSTEM', 'UPLOAD', 'CONVERTED');

-- CreateEnum
CREATE TYPE "ModelStatus" AS ENUM ('UPLOADED', 'VALIDATING', 'READY', 'FAILED', 'CONVERTING');

-- CreateEnum
CREATE TYPE "EvidenceReason" AS ENUM ('SEVERITY', 'AUDIT_CAMERA', 'USER');

-- CreateEnum
CREATE TYPE "EvidenceStatus" AS ENUM ('QUEUED', 'KEPT', 'NO_RECORDING', 'FAILED');

-- CreateEnum
CREATE TYPE "ExportStatus" AS ENUM ('QUEUED', 'DONE', 'FAILED', 'EXPIRED');

-- CreateTable
CREATE TABLE "User" (
    "id" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiToken" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ApiToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" BIGSERIAL NOT NULL,
    "time" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorName" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "ip" TEXT,
    "auditCamera" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LoginLog" (
    "id" BIGSERIAL NOT NULL,
    "time" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "username" TEXT NOT NULL,
    "userId" UUID,
    "result" "LoginResult" NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "LoginLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Camera" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "area" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sourceType" "SourceType" NOT NULL,
    "mainStreamUrlEnc" TEXT NOT NULL,
    "subStreamUrlEnc" TEXT,
    "targetFps" INTEGER NOT NULL DEFAULT 10,
    "engineGroup" TEXT NOT NULL DEFAULT 'default',
    "auditCamera" BOOLEAN NOT NULL DEFAULT false,
    "recordingEnabled" BOOLEAN NOT NULL DEFAULT true,
    "recordingStream" "StreamChoice" NOT NULL DEFAULT 'MAIN',
    "inferenceStream" "StreamChoice" NOT NULL DEFAULT 'MAIN',
    "retentionDays" INTEGER,
    "evidenceRetentionDays" INTEGER,
    "clipBeforeSec" INTEGER NOT NULL DEFAULT 15,
    "clipAfterSec" INTEGER NOT NULL DEFAULT 15,
    "nxCameraId" TEXT,
    "firstSeenAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Camera_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CameraUseCase" (
    "id" UUID NOT NULL,
    "cameraId" TEXT NOT NULL,
    "useCase" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "targetFps" INTEGER NOT NULL DEFAULT 5,
    "activeVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CameraUseCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CameraUseCaseConfigVersion" (
    "cameraUseCaseId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "settings" JSONB NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "authorType" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "authorName" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CameraUseCaseConfigVersion_pkey" PRIMARY KEY ("cameraUseCaseId","version")
);

-- CreateTable
CREATE TABLE "Event" (
    "id" TEXT NOT NULL,
    "time" TIMESTAMPTZ(3) NOT NULL,
    "cameraId" TEXT,
    "useCase" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "severity" "Severity" NOT NULL,
    "configVersion" INTEGER,
    "schemaVersion" INTEGER NOT NULL,
    "snapshotPath" TEXT,
    "data" JSONB NOT NULL,
    "ingestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Interval" (
    "id" TEXT NOT NULL,
    "cameraId" TEXT NOT NULL,
    "useCase" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subjectId" TEXT,
    "start" TIMESTAMPTZ(3) NOT NULL,
    "end" TIMESTAMPTZ(3),
    "endReason" TEXT,
    "configVersion" INTEGER,
    "schemaVersion" INTEGER NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "Interval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Metric" (
    "cameraId" TEXT NOT NULL,
    "useCase" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "minute" TIMESTAMPTZ(3) NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "Metric_pkey" PRIMARY KEY ("cameraId","useCase","name","minute")
);

-- CreateTable
CREATE TABLE "DeadEvent" (
    "id" BIGSERIAL NOT NULL,
    "streamId" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeadEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiModel" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "version" TEXT,
    "format" "ModelFormat" NOT NULL,
    "source" "ModelSource" NOT NULL,
    "status" "ModelStatus" NOT NULL,
    "filePath" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "sha256" TEXT,
    "sizeBytes" BIGINT,
    "classNames" JSONB,
    "validation" JSONB,
    "convertedFromId" UUID,
    "createdById" UUID,
    "notes" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AiModel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SiteSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "siteName" TEXT NOT NULL,
    "brandSubtitle" TEXT,
    "brandLogoUrl" TEXT,
    "timeZone" TEXT NOT NULL,
    "maxUseCasesPerCamera" INTEGER NOT NULL DEFAULT 4,
    "recordingRetentionDays" INTEGER NOT NULL,
    "snapshotRetentionDays" INTEGER NOT NULL,
    "auditSnapshotRetentionDays" INTEGER NOT NULL,
    "evidenceRetentionDays" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SiteSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Evidence" (
    "eventId" TEXT NOT NULL,
    "cameraId" TEXT NOT NULL,
    "eventTime" TIMESTAMPTZ(3) NOT NULL,
    "reason" "EvidenceReason" NOT NULL,
    "status" "EvidenceStatus" NOT NULL DEFAULT 'QUEUED',
    "runAt" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "filePath" TEXT,
    "sizeBytes" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Evidence_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "ExportJob" (
    "id" UUID NOT NULL,
    "params" JSONB NOT NULL,
    "status" "ExportStatus" NOT NULL DEFAULT 'QUEUED',
    "runAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "filePath" TEXT,
    "sizeBytes" INTEGER,
    "finishedAt" TIMESTAMPTZ(3),
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExportJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEndpoint" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "secretEnc" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "cameraIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "useCases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "eventTypes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "minSeverity" "Severity" NOT NULL DEFAULT 'info',
    "timeoutMs" INTEGER NOT NULL DEFAULT 5000,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WebhookEndpoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookDelivery" (
    "id" BIGSERIAL NOT NULL,
    "endpointId" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "httpStatus" INTEGER,
    "attempts" INTEGER NOT NULL,
    "latencyMs" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebhookDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");

-- CreateIndex
CREATE UNIQUE INDEX "ApiToken_tokenHash_key" ON "ApiToken"("tokenHash");

-- CreateIndex
CREATE INDEX "AuditLog_entity_entityId_time_idx" ON "AuditLog"("entity", "entityId", "time");

-- CreateIndex
CREATE INDEX "AuditLog_time_idx" ON "AuditLog"("time");

-- CreateIndex
CREATE INDEX "LoginLog_time_idx" ON "LoginLog"("time");

-- CreateIndex
CREATE INDEX "CameraUseCase_useCase_enabled_idx" ON "CameraUseCase"("useCase", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "CameraUseCase_cameraId_useCase_key" ON "CameraUseCase"("cameraId", "useCase");

-- CreateIndex
CREATE INDEX "Event_cameraId_type_time_idx" ON "Event"("cameraId", "type", "time");

-- CreateIndex
CREATE INDEX "Event_cameraId_useCase_time_idx" ON "Event"("cameraId", "useCase", "time");

-- CreateIndex
CREATE INDEX "Event_time_idx" ON "Event"("time");

-- CreateIndex
CREATE INDEX "Interval_cameraId_kind_start_idx" ON "Interval"("cameraId", "kind", "start");

-- CreateIndex
CREATE INDEX "Interval_cameraId_useCase_start_idx" ON "Interval"("cameraId", "useCase", "start");

-- CreateIndex
CREATE UNIQUE INDEX "AiModel_filePath_key" ON "AiModel"("filePath");

-- CreateIndex
CREATE UNIQUE INDEX "AiModel_sha256_key" ON "AiModel"("sha256");

-- CreateIndex
CREATE INDEX "Evidence_status_runAt_idx" ON "Evidence"("status", "runAt");

-- CreateIndex
CREATE INDEX "Evidence_cameraId_eventTime_idx" ON "Evidence"("cameraId", "eventTime");

-- CreateIndex
CREATE INDEX "WebhookDelivery_endpointId_createdAt_idx" ON "WebhookDelivery"("endpointId", "createdAt");

-- CreateIndex
CREATE INDEX "WebhookDelivery_createdAt_idx" ON "WebhookDelivery"("createdAt");

-- AddForeignKey
ALTER TABLE "ApiToken" ADD CONSTRAINT "ApiToken_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CameraUseCase" ADD CONSTRAINT "CameraUseCase_cameraId_fkey" FOREIGN KEY ("cameraId") REFERENCES "Camera"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CameraUseCaseConfigVersion" ADD CONSTRAINT "CameraUseCaseConfigVersion_cameraUseCaseId_fkey" FOREIGN KEY ("cameraUseCaseId") REFERENCES "CameraUseCase"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_cameraId_fkey" FOREIGN KEY ("cameraId") REFERENCES "Camera"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Interval" ADD CONSTRAINT "Interval_cameraId_fkey" FOREIGN KEY ("cameraId") REFERENCES "Camera"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Metric" ADD CONSTRAINT "Metric_cameraId_fkey" FOREIGN KEY ("cameraId") REFERENCES "Camera"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Evidence" ADD CONSTRAINT "Evidence_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_endpointId_fkey" FOREIGN KEY ("endpointId") REFERENCES "WebhookEndpoint"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- Partial unique index: one open camera_offline interval per camera (OfflineJob uses ON CONFLICT DO NOTHING).
-- Prisma does not model partial indexes in schema.prisma; keep this index in future migrations.
CREATE UNIQUE INDEX "Interval_open_camera_offline"
  ON "Interval" ("cameraId")
  WHERE "useCase" = 'system' AND "kind" = 'camera_offline' AND "end" IS NULL;

-- SiteSettings: enforce single row (id = 1) and seed MagniVision defaults.
ALTER TABLE "SiteSettings" ADD CONSTRAINT "SiteSettings_one_row" CHECK ("id" = 1);
INSERT INTO "SiteSettings" (
  "id", "siteName", "timeZone", "maxUseCasesPerCamera",
  "recordingRetentionDays", "snapshotRetentionDays",
  "auditSnapshotRetentionDays", "evidenceRetentionDays", "updatedAt"
)
VALUES (1, 'MagniVision', 'Asia/Jakarta', 4, 7, 90, 365, 365, now());

-- Application database role: the running API connects as mv_api, never as mv_owner.
-- deploy/postgres/init/01-api-role.sh creates mv_api with LOGIN on first Postgres start;
-- this creates it NOLOGIN when missing (tests, fresh databases).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mv_api') THEN
    CREATE ROLE mv_api NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO mv_api;

-- Mutable application tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "User", "ApiToken", "Camera", "CameraUseCase",
  "AiModel", "Evidence", "ExportJob", "WebhookEndpoint"
TO mv_api;

-- Single-row settings table (read and edit only).
GRANT SELECT, UPDATE ON "SiteSettings" TO mv_api;

-- Append-only with cascade/retention delete only (no UPDATE).
GRANT SELECT, INSERT, DELETE ON "CameraUseCaseConfigVersion", "WebhookDelivery" TO mv_api;

-- Strictly append-only analytics and audit tables (no UPDATE, DELETE, or TRUNCATE).
GRANT SELECT, INSERT ON "Event", "AuditLog", "LoginLog", "DeadEvent", "Interval", "Metric" TO mv_api;

-- The only columns that may change after insert on Interval and Metric.
GRANT UPDATE ("end", "endReason", "data") ON "Interval" TO mv_api;
GRANT UPDATE ("value") ON "Metric" TO mv_api;

-- Sequence grants for BIGSERIAL primary keys (AuditLog, LoginLog, DeadEvent, WebhookDelivery).
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO mv_api;
