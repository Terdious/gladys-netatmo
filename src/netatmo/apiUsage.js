// -----------------------------------------------------------------------------
// Netatmo API usage: how many calls went out, and the pause after a refusal
// for the hourly limit (issue #89).
//
// The limits count per user AND application, commands included: 50 calls per
// 10 seconds and 500 per hour, announced lower from 1 March 2027. Netatmo
// refuses a call over them with the error code 26 ("User usage reached"),
// under HTTP 403 or 429 (both reported by pyatmo and openHAB users). Calling
// again only burns the next window: the polling pauses, for `Retry-After` when
// Netatmo sends one. Code 11 (429 too) is another thing, too many calls at the
// same time: no pause, the next cycle asks again.
// -----------------------------------------------------------------------------

import {
  API_USAGE_WINDOW_MS,
  RATE_LIMIT_MAX_PAUSE_MS,
  RATE_LIMIT_PAUSE_MS,
  USAGE_ERROR_CODE,
  CONCURRENCY_ERROR_CODE,
} from './constants.js';

/**
 * Whether an answer refuses the call for the usage limit.
 * @param {number} status HTTP status
 * @param {object} body parsed answer
 * @returns {boolean} true for the usage limit
 */
export function isUsageLimit(status, body) {
  const code = body?.error?.code;
  if (code === USAGE_ERROR_CODE) {
    return true;
  }
  return status === 429 && code !== CONCURRENCY_ERROR_CODE;
}

/**
 * How long to pause: `Retry-After` (seconds or HTTP date), bounded, else the
 * default pause.
 * @param {string|null|undefined} retryAfter header value
 * @param {number} nowMs current time (epoch ms)
 * @returns {number} the pause in ms
 */
export function pauseOf(retryAfter, nowMs) {
  const value = String(retryAfter ?? '').trim();
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - nowMs;
  return Number.isFinite(ms) && ms > 0
    ? Math.min(ms, RATE_LIMIT_MAX_PAUSE_MS)
    : RATE_LIMIT_PAUSE_MS;
}

/** `/api/homestatus?home_id=…` -> `homestatus` (never an id in a report). */
function endpointOf(path) {
  return path.split('?')[0].split('/').filter(Boolean).at(-1);
}

/**
 * Create the usage counter.
 * @param {object} [deps] dependencies
 * @param {() => number} [deps.now] clock (tests)
 * @returns {object} the counter
 */
export function createApiUsage({ now = Date.now } = {}) {
  // Calls of the last hour, oldest first: {at, endpoint}.
  const calls = [];
  // Times of the refusals for the usage limit, over the last hour.
  const refusals = [];
  let pausedUntil = null;

  function forgetOld() {
    const limit = now() - API_USAGE_WINDOW_MS;
    while (calls.length > 0 && calls[0].at <= limit) {
      calls.shift();
    }
    while (refusals.length > 0 && refusals[0] <= limit) {
      refusals.shift();
    }
  }

  /** End of the current pause (epoch ms), null when the polling runs. */
  function pauseEnd() {
    return pausedUntil !== null && pausedUntil > now() ? pausedUntil : null;
  }

  return {
    pauseEnd,
    /** Count one call sent to Netatmo. */
    record(path) {
      forgetOld();
      calls.push({ at: now(), endpoint: endpointOf(path) });
    },
    /**
     * Start (or extend) the pause after a refusal.
     * @returns {number} its end (epoch ms)
     */
    refused(retryAfter) {
      refusals.push(now());
      pausedUntil = Math.max(pausedUntil ?? 0, now() + pauseOf(retryAfter, now()));
      return pausedUntil;
    },
    /**
     * The calls of the last hour, for the Device diagnostic.
     * @returns {{total: number, endpoints: Array<{endpoint: string, count: number}>,
     *   refusals: number, pausedUntil: number|null}} the usage, busiest first
     */
    report() {
      forgetOld();
      const counts = new Map();
      for (const { endpoint } of calls) {
        counts.set(endpoint, (counts.get(endpoint) ?? 0) + 1);
      }
      return {
        total: calls.length,
        endpoints: [...counts]
          .map(([endpoint, count]) => ({ endpoint, count }))
          .sort((a, b) => b.count - a.count),
        refusals: refusals.length,
        pausedUntil: pauseEnd(),
      };
    },
  };
}
