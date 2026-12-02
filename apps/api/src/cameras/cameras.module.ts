import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { MediamtxModule } from '../mediamtx/mediamtx.module';
import { ModelsModule } from '../models/models.module';
import { CameraConfigController } from './camera-config.controller';
import { CameraStatusController } from './camera-status.controller';
import { CameraStatusService } from './camera-status.service';
import { CameraUseCasesController } from './camera-usecases.controller';
import { CameraUseCasesService } from './camera-usecases.service';
import { CamerasController } from './cameras.controller';
import { CamerasService } from './cameras.service';
import { ConfigNotifier } from './config-notifier';
import { ConfigVersionsService } from './config-versions.service';
import { UrlCipher } from './url-cipher';

@Module({
  imports: [ModelsModule, MediamtxModule],
  controllers: [
    CamerasController,
    CameraUseCasesController,
    CameraConfigController,
    CameraStatusController,
  ],
  providers: [
    CamerasService,
    CameraUseCasesService,
    CameraStatusService,
    ConfigVersionsService,
    ConfigNotifier,
    {
      provide: UrlCipher,
      inject: [ENV],
      useFactory: (env: Env) => new UrlCipher(env.CAMERA_URL_KEY),
    },
  ],
  exports: [
    CamerasService,
    CameraUseCasesService,
    CameraStatusService,
    ConfigNotifier,
    UrlCipher,
  ],
})
export class CamerasModule {}
