-- AlterTable: User.allCamerasAccess (default true for both existing and new users)
ALTER TABLE "User" ADD COLUMN "allCamerasAccess" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable: CameraUseCase.schedule (null = 24/7)
ALTER TABLE "CameraUseCase" ADD COLUMN "schedule" JSONB;

-- CreateTable: CameraGroup (1 camera belongs to at most 1 group via Camera.groupId)
CREATE TABLE "CameraGroup" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CameraGroup_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CameraGroup_name_key" ON "CameraGroup"("name");

-- AlterTable: Camera.groupId
ALTER TABLE "Camera" ADD COLUMN "groupId" UUID;
CREATE INDEX "Camera_groupId_idx" ON "Camera"("groupId");
ALTER TABLE "Camera" ADD CONSTRAINT "Camera_groupId_fkey"
    FOREIGN KEY ("groupId") REFERENCES "CameraGroup"("id") ON DELETE SET NULL ON UPDATE RESTRICT;

-- CreateTable: UserCameraAccess
CREATE TABLE "UserCameraAccess" (
    "userId" UUID NOT NULL,
    "cameraId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserCameraAccess_pkey" PRIMARY KEY ("userId","cameraId")
);

CREATE INDEX "UserCameraAccess_cameraId_idx" ON "UserCameraAccess"("cameraId");
ALTER TABLE "UserCameraAccess" ADD CONSTRAINT "UserCameraAccess_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "UserCameraAccess" ADD CONSTRAINT "UserCameraAccess_cameraId_fkey"
    FOREIGN KEY ("cameraId") REFERENCES "Camera"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- CreateTable: UserCameraGroupAccess
CREATE TABLE "UserCameraGroupAccess" (
    "userId" UUID NOT NULL,
    "groupId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserCameraGroupAccess_pkey" PRIMARY KEY ("userId","groupId")
);

CREATE INDEX "UserCameraGroupAccess_groupId_idx" ON "UserCameraGroupAccess"("groupId");
ALTER TABLE "UserCameraGroupAccess" ADD CONSTRAINT "UserCameraGroupAccess_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "UserCameraGroupAccess" ADD CONSTRAINT "UserCameraGroupAccess_groupId_fkey"
    FOREIGN KEY ("groupId") REFERENCES "CameraGroup"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- CreateTable: EventBookmark
CREATE TABLE "EventBookmark" (
    "userId" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventBookmark_pkey" PRIMARY KEY ("userId","eventId")
);

CREATE INDEX "EventBookmark_userId_createdAt_idx" ON "EventBookmark"("userId", "createdAt");
ALTER TABLE "EventBookmark" ADD CONSTRAINT "EventBookmark_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "EventBookmark" ADD CONSTRAINT "EventBookmark_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- Runtime grants for mv_api role
GRANT SELECT, INSERT, UPDATE, DELETE ON "CameraGroup" TO mv_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON "UserCameraAccess" TO mv_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON "UserCameraGroupAccess" TO mv_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON "EventBookmark" TO mv_api;
