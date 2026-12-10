import { Global, Module } from '@nestjs/common';
import { CameraAccessService } from './camera-access.service';

@Global()
@Module({
  providers: [CameraAccessService],
  exports: [CameraAccessService],
})
export class CameraAccessModule {}
