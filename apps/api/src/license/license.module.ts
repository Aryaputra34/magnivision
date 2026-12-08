import { Global, Module } from '@nestjs/common';
import { LicenseController } from './license.controller';
import { LicenseService } from './license.service';
import { MachineIdService } from './machine-id.service';

@Global()
@Module({
  controllers: [LicenseController],
  providers: [MachineIdService, LicenseService],
  exports: [MachineIdService, LicenseService],
})
export class LicenseModule {}
