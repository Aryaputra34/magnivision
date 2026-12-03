import { Module } from '@nestjs/common';
import { CamerasModule } from '../cameras/cameras.module';
import { IngestModule } from '../ingest/ingest.module';
import { WebhookDeliveryClient } from './webhook-delivery.client';
import { WebhookDispatcherService } from './webhook-dispatcher.service';
import {
  DEFAULT_WEBHOOK_BACKOFF_MS,
  WEBHOOK_BACKOFF_MS,
  WebhookQueueService,
} from './webhook-queue.service';
import { WebhookWorkerService } from './webhook-worker.service';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [CamerasModule, IngestModule],
  controllers: [WebhooksController],
  providers: [
    { provide: WEBHOOK_BACKOFF_MS, useValue: DEFAULT_WEBHOOK_BACKOFF_MS },
    WebhookDeliveryClient,
    WebhookQueueService,
    WebhookWorkerService,
    WebhookDispatcherService,
    WebhooksService,
  ],
  exports: [WebhooksService, WebhookDispatcherService],
})
export class WebhooksModule {}
