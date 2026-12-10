import { DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { TerminusModule } from '@nestjs/terminus';
import { ApiTokensModule } from './api-tokens/api-tokens.module';
import { ErrorFilter } from './common/error.filter';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { BookmarksModule } from './bookmarks/bookmarks.module';
import { CameraAccessModule } from './camera-access/camera-access.module';
import { CameraGroupsModule } from './camera-groups/camera-groups.module';
import { ENV, type Env } from './config/env';
import { CamerasModule } from './cameras/cameras.module';
import { ContractsModule } from './contracts/contracts.module';
import { EngineInternalModule } from './engine-internal/engine-internal.module';
import { EvidenceModule } from './evidence/evidence.module';
import { ExportsModule } from './exports/exports.module';
import { HealthController } from './health/health.controller';
import { IngestModule } from './ingest/ingest.module';
import { JobsModule } from './jobs/jobs.module';
import { LicenseModule } from './license/license.module';
import { LiveModule } from './live/live.module';
import { MediaModule } from './media/media.module';
import { ModelsModule } from './models/models.module';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { ReportsModule } from './reports/reports.module';
import { UsecasesModule } from './usecases/usecases.module';
import { SiteSettingsModule } from './site-settings/site-settings.module';
import { SystemLogModule } from './system-log/system-log.module';
import { UsersModule } from './users/users.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({})
export class AppModule {
  /** `env` comes from loadEnv(); ENV is global, so every module can inject it. */
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: [
        PrismaModule,
        RedisModule,
        ContractsModule,
        SiteSettingsModule,
        LicenseModule,
        TerminusModule,
        AuthModule,
        CameraAccessModule,
        AuditModule,
        SystemLogModule,
        UsersModule,
        ApiTokensModule,
        CamerasModule,
        CameraGroupsModule,
        BookmarksModule,
        EngineInternalModule,
        EvidenceModule,
        IngestModule,
        JobsModule,
        LiveModule,
        MediaModule,
        ModelsModule,
        ReportsModule,
        ExportsModule,
        UsecasesModule,
        WebhooksModule,
      ],
      controllers: [HealthController],
      providers: [
        { provide: ENV, useValue: env },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
      exports: [ENV],
    };
  }
}
