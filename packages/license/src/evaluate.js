'use strict';

const { verifyLicense } = require('./codec');
const { MS_PER_DAY } = require('./validator');

const EXPIRING_SOON_DAYS = 30;
const DEFAULT_CLOCK_SKEW_TOLERANCE_MS = 24 * 60 * 60 * 1000;

function toEpochMs(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure license evaluator combining signature check, host binding, expiry/grace, and anti-rollback clock check.
 */
function evaluateLicense({
  raw,
  keyring,
  machineId,
  now = new Date(),
  lastSeenAt = null,
  clockSkewToleranceMs = DEFAULT_CLOCK_SKEW_TOLERANCE_MS,
}) {
  const nowMs = toEpochMs(now);
  if (nowMs === null) {
    throw new Error('evaluateLicense: invalid now timestamp');
  }
  const lastSeenMs = toEpochMs(lastSeenAt);
  const clockTampered = lastSeenMs !== null && nowMs < lastSeenMs - clockSkewToleranceMs;

  if (!raw || (typeof raw === 'string' && raw.trim() === '')) {
    return {
      status: clockTampered ? 'CLOCK_TAMPERED' : 'UNLICENSED',
      active: false,
      clockTampered,
      expiringSoon: false,
      daysRemaining: null,
      graceEndsAt: null,
      reason: clockTampered ? 'clock_rollback_detected' : 'license_missing',
      payload: null,
    };
  }

  const verified = verifyLicense(raw, keyring);
  if (!verified.ok) {
    return {
      status: clockTampered ? 'CLOCK_TAMPERED' : 'INVALID',
      active: false,
      clockTampered,
      expiringSoon: false,
      daysRemaining: null,
      graceEndsAt: null,
      reason: clockTampered ? 'clock_rollback_detected' : verified.reason,
      errors: verified.errors,
      payload: null,
    };
  }

  const payload = verified.payload;
  const issuedMs = Date.parse(payload.issuedAt);
  const expiresMs = Date.parse(payload.expiresAt);
  const graceEndsMs = expiresMs + payload.graceDays * MS_PER_DAY;
  const graceEndsAt = new Date(graceEndsMs).toISOString();
  const daysRemaining = Math.ceil((expiresMs - nowMs) / MS_PER_DAY);

  if (clockTampered) {
    return {
      status: 'CLOCK_TAMPERED',
      active: false,
      clockTampered: true,
      expiringSoon: false,
      daysRemaining,
      graceEndsAt,
      reason: 'clock_rollback_detected',
      payload,
    };
  }

  if (payload.machineId !== '*' && payload.machineId !== machineId) {
    return {
      status: 'MACHINE_MISMATCH',
      active: false,
      clockTampered: false,
      expiringSoon: false,
      daysRemaining,
      graceEndsAt,
      reason: 'machine_id_mismatch',
      payload,
    };
  }

  if (nowMs < issuedMs - clockSkewToleranceMs) {
    return {
      status: 'INVALID',
      active: false,
      clockTampered: false,
      expiringSoon: false,
      daysRemaining,
      graceEndsAt,
      reason: 'not_yet_valid',
      payload,
    };
  }

  if (nowMs <= expiresMs) {
    return {
      status: 'ACTIVE',
      active: true,
      clockTampered: false,
      expiringSoon: daysRemaining <= EXPIRING_SOON_DAYS,
      daysRemaining,
      graceEndsAt,
      reason: null,
      payload,
    };
  }

  if (nowMs <= graceEndsMs) {
    return {
      status: 'GRACE',
      active: true,
      clockTampered: false,
      expiringSoon: true,
      daysRemaining,
      graceEndsAt,
      reason: 'in_grace_period',
      payload,
    };
  }

  return {
    status: 'EXPIRED',
    active: false,
    clockTampered: false,
    expiringSoon: false,
    daysRemaining,
    graceEndsAt,
    reason: 'license_expired',
    payload,
  };
}

module.exports = {
  EXPIRING_SOON_DAYS,
  DEFAULT_CLOCK_SKEW_TOLERANCE_MS,
  evaluateLicense,
};
