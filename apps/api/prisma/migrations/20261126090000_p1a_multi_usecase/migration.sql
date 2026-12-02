-- Phase P1A: Camera -> 0..N CameraUseCase, Metric PK with useCase, SiteSettings.maxUseCasesPerCamera

-- AlterTable: SiteSettings
ALTER TABLE "SiteSettings"
ADD COLUMN "maxUseCasesPerCamera" INTEGER NOT NULL DEFAULT 4;

-- AlterTable: Camera decode ceiling default
ALTER TABLE "Camera"
ALTER COLUMN "targetFps" SET DEFAULT 10;

-- CreateTable: CameraUseCase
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

-- CreateTable: CameraUseCaseConfigVersion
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

    CONSTRAINT "CameraUseCaseConfigVersion_pkey" PRIMARY KEY ("cameraUseCaseId", "version")
);

-- CreateIndex
CREATE UNIQUE INDEX "CameraUseCase_cameraId_useCase_key" ON "CameraUseCase"("cameraId", "useCase");
CREATE INDEX "CameraUseCase_useCase_enabled_idx" ON "CameraUseCase"("useCase", "enabled");

-- AddForeignKey
ALTER TABLE "CameraUseCase"
ADD CONSTRAINT "CameraUseCase_cameraId_fkey"
FOREIGN KEY ("cameraId") REFERENCES "Camera"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

ALTER TABLE "CameraUseCaseConfigVersion"
ADD CONSTRAINT "CameraUseCaseConfigVersion_cameraUseCaseId_fkey"
FOREIGN KEY ("cameraUseCaseId") REFERENCES "CameraUseCase"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- Zero-data-loss migration: active camera use cases
INSERT INTO "CameraUseCase" (
    "id", "cameraId", "useCase", "enabled", "targetFps", "activeVersion", "createdAt", "updatedAt"
)
SELECT
    gen_random_uuid(), "id", "useCase", true, "targetFps", "activeVersion", "createdAt", "updatedAt"
FROM "Camera";

-- Zero-data-loss migration: preserve historical use cases from previous use-case switches as disabled
INSERT INTO "CameraUseCase" (
    "id", "cameraId", "useCase", "enabled", "targetFps", "activeVersion", "createdAt", "updatedAt"
)
SELECT
    gen_random_uuid(), v."cameraId", v."useCase", false, c."targetFps", MAX(v."version"), MIN(v."createdAt"), MAX(v."createdAt")
FROM "CameraConfigVersion" v
JOIN "Camera" c ON c."id" = v."cameraId"
WHERE v."useCase" <> c."useCase"
GROUP BY v."cameraId", v."useCase", c."targetFps"
ON CONFLICT ("cameraId", "useCase") DO NOTHING;

-- Zero-data-loss migration: copy all version rows into CameraUseCaseConfigVersion
INSERT INTO "CameraUseCaseConfigVersion" (
    "cameraUseCaseId", "version", "settings", "schemaVersion", "authorType", "authorId", "authorName", "note", "createdAt"
)
SELECT
    cuc."id", v."version", v."settings", v."schemaVersion", v."authorType", v."authorId", v."authorName", v."note", v."createdAt"
FROM "CameraConfigVersion" v
JOIN "CameraUseCase" cuc ON cuc."cameraId" = v."cameraId" AND cuc."useCase" = v."useCase";

-- AlterTable: Metric primary key now includes useCase
ALTER TABLE "Metric" DROP CONSTRAINT "Metric_pkey";
ALTER TABLE "Metric" ADD CONSTRAINT "Metric_pkey" PRIMARY KEY ("cameraId", "useCase", "name", "minute");

-- CreateIndex: speed up per-camera per-usecase queries
CREATE INDEX "Event_cameraId_useCase_time_idx" ON "Event"("cameraId", "useCase", "time");
CREATE INDEX "Interval_cameraId_useCase_start_idx" ON "Interval"("cameraId", "useCase", "start");

-- Drop legacy single-usecase schema
DROP TABLE "CameraConfigVersion";
ALTER TABLE "Camera" DROP COLUMN "useCase", DROP COLUMN "activeVersion";

-- Role grants for zoo_api (config versions remain append-only: no UPDATE)
GRANT SELECT, INSERT, UPDATE, DELETE ON "CameraUseCase" TO zoo_api;
GRANT SELECT, INSERT, DELETE ON "CameraUseCaseConfigVersion" TO zoo_api;
