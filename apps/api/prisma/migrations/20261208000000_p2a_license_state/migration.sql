-- CreateTable
CREATE TABLE "LicenseState" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastLicenseId" TEXT,
    "installedAt" TIMESTAMPTZ(3),
    "installedBy" TEXT,
    "lastExpiryWarningAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LicenseState_pkey" PRIMARY KEY ("id")
);

-- Enforce single row (id = 1) and seed initial anti-rollback clock high-water mark.
ALTER TABLE "LicenseState" ADD CONSTRAINT "LicenseState_one_row" CHECK ("id" = 1);
INSERT INTO "LicenseState" ("id", "lastSeenAt", "updatedAt") VALUES (1, now(), now());

-- Single-row runtime license state table (read and update only, no delete).
GRANT SELECT, UPDATE ON "LicenseState" TO mv_api;
