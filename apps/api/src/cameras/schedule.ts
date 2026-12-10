import { apiError } from '../common/errors';
import type { InferenceScheduleDto } from './dto/schedule.dto';

export type ScheduleWindow = { start: string; end: string };

export type InferenceSchedule = {
  enabled: boolean;
  days: number[];
  windows: ScheduleWindow[];
};

/**
 * Validates cross-field invariants (`start !== end`) and normalizes an inference schedule
 * (sorts ISO weekdays ascending). Returns `null` when explicitly cleared, `undefined` when omitted.
 */
export function normalizeSchedule(
  schedule: InferenceScheduleDto | null | undefined,
  pointerPrefix = '/schedule',
): InferenceSchedule | null | undefined {
  if (schedule === undefined) return undefined;
  if (schedule === null) return null;

  const errors: { path: string; message: string }[] = [];
  for (let i = 0; i < schedule.windows.length; i++) {
    const w = schedule.windows[i];
    if (w.start === w.end) {
      errors.push({
        path: `${pointerPrefix}/windows/${i}`,
        message: 'start and end must differ',
      });
    }
  }
  if (errors.length > 0) {
    throw apiError(
      400,
      'VALIDATION_FAILED',
      'Request validation failed',
      errors,
    );
  }

  return {
    enabled: schedule.enabled,
    days: [...schedule.days].sort((a, b) => a - b),
    windows: schedule.windows.map((w) => ({ start: w.start, end: w.end })),
  };
}
