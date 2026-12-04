import type { EventMessage } from '@magnivision/contracts';
import type { Severity } from '../generated/prisma/enums';

const SEVERITY_RANK: Record<Severity, number> = {
  info: 0,
  warning: 1,
  critical: 2,
};

export type WebhookFilterTarget = {
  enabled: boolean;
  cameraIds: string[];
  useCases: string[];
  eventTypes: string[];
  minSeverity: Severity;
};

export type MatchableEvent = Pick<
  EventMessage,
  'cameraId' | 'useCase' | 'type' | 'severity'
>;

/**
 * Checks whether an ingested event matches a webhook endpoint's active filters.
 * Empty filter arrays match everything; `minSeverity` uses info < warning < critical.
 */
export function matchesWebhookEndpoint(
  endpoint: WebhookFilterTarget,
  event: MatchableEvent,
): boolean {
  if (!endpoint.enabled) return false;
  if (SEVERITY_RANK[event.severity] < SEVERITY_RANK[endpoint.minSeverity]) {
    return false;
  }
  if (
    endpoint.cameraIds.length > 0 &&
    (event.cameraId === null || !endpoint.cameraIds.includes(event.cameraId))
  ) {
    return false;
  }
  if (
    endpoint.useCases.length > 0 &&
    !endpoint.useCases.includes(event.useCase)
  ) {
    return false;
  }
  if (
    endpoint.eventTypes.length > 0 &&
    !endpoint.eventTypes.includes(`${event.useCase}.${event.type}`)
  ) {
    return false;
  }
  return true;
}
