import {
  matchesWebhookEndpoint,
  type MatchableEvent,
  type WebhookFilterTarget,
} from './webhook-matcher';

const baseEndpoint: WebhookFilterTarget = {
  enabled: true,
  cameraIds: [],
  useCases: [],
  eventTypes: [],
  minSeverity: 'info',
};

const sampleEvent: MatchableEvent = {
  cameraId: 'cam_gate_01',
  useCase: 'vehicle_gate',
  type: 'vehicle_crossing',
  severity: 'warning',
};

describe('webhook-matcher', () => {
  it('matches all events when filters are empty and enabled=true', () => {
    expect(matchesWebhookEndpoint(baseEndpoint, sampleEvent)).toBe(true);
    expect(
      matchesWebhookEndpoint(baseEndpoint, {
        ...sampleEvent,
        cameraId: null,
        useCase: 'system',
        severity: 'info',
      }),
    ).toBe(true);
  });

  it('never matches when endpoint is disabled', () => {
    expect(
      matchesWebhookEndpoint({ ...baseEndpoint, enabled: false }, sampleEvent),
    ).toBe(false);
  });

  it('enforces minSeverity ordering info < warning < critical', () => {
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, minSeverity: 'warning' },
        { ...sampleEvent, severity: 'info' },
      ),
    ).toBe(false);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, minSeverity: 'warning' },
        { ...sampleEvent, severity: 'warning' },
      ),
    ).toBe(true);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, minSeverity: 'warning' },
        { ...sampleEvent, severity: 'critical' },
      ),
    ).toBe(true);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, minSeverity: 'critical' },
        { ...sampleEvent, severity: 'warning' },
      ),
    ).toBe(false);
  });

  it('enforces cameraIds, useCases, and qualified <useCase>.<type> eventTypes filters', () => {
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, cameraIds: ['cam_gate_01'] },
        sampleEvent,
      ),
    ).toBe(true);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, cameraIds: ['cam_other'] },
        sampleEvent,
      ),
    ).toBe(false);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, cameraIds: ['cam_gate_01'] },
        { ...sampleEvent, cameraId: null },
      ),
    ).toBe(false);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, useCases: ['cashier_presence'] },
        sampleEvent,
      ),
    ).toBe(false);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, eventTypes: ['vehicle_gate.vehicle_crossing'] },
        sampleEvent,
      ),
    ).toBe(true);
    // Unqualified event type must not match
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, eventTypes: ['vehicle_crossing'] },
        sampleEvent,
      ),
    ).toBe(false);
    // Same event name from a different use case must not match
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, eventTypes: ['other_usecase.vehicle_crossing'] },
        sampleEvent,
      ),
    ).toBe(false);
    expect(
      matchesWebhookEndpoint(
        { ...baseEndpoint, eventTypes: ['vehicle_gate.other_event'] },
        sampleEvent,
      ),
    ).toBe(false);
  });
});
