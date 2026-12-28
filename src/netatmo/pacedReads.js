// -----------------------------------------------------------------------------
// Paced reads: each Netatmo endpoint at its own pace (issue #89).
//
// An account load (discovery.js loadAccount) merges five endpoints. Read at
// every 120 s cycle, they cost ~150 calls per hour for one home, when only
// `homestatus` carries live states:
//   - `homesdata` (names, rooms, schedules) changes when the user changes it;
//   - `getstationsdata` and `gethomecoachsdata` follow the stations, which
//     upload every ~10 minutes (`homestatus` carries their current measures);
//   - `getthermostatsdata` only adds the boiler connection of the relay, and
//     the battery percent and own temperature of the thermostat.
//
// The reads below have the shape of the API client, so loadAccount merges a
// remembered answer exactly like a new one: every load is COMPLETE, whatever
// was really asked. What makes an answer remembered unusable:
//   - its age (SLOW_READ_INTERVALS_MS, HOME_STATUS_MIN_AGE_MS);
//   - an explicit `invalidate` (scan, configuration, `topology_changed`…);
//   - a command sent since: the answer may show the state before it.
// A failed read is never remembered, and forgets the previous answer: the next
// load asks again, as before.
// -----------------------------------------------------------------------------

import {
  HOME_STATUS_MIN_AGE_MS,
  PACED_READS,
  REFRESH_VALUES_INTERVAL_MS,
  SLOW_READ_INTERVALS_MS,
} from './constants.js';

/**
 * Create the paced reads.
 * @param {object} deps dependencies
 * @param {object} deps.client Netatmo API client
 * @param {() => number} [deps.now] clock (tests)
 * @param {object} [deps.intervals] pace per read (tests), 0 = every load
 * @param {number} [deps.homeStatusMinAgeMs] age under which a regular cycle
 *   does not read a homestatus again (tests)
 */
export function createPacedReads({
  client,
  now = Date.now,
  intervals = SLOW_READ_INTERVALS_MS,
  homeStatusMinAgeMs = HOME_STATUS_MIN_AGE_MS,
}) {
  // Answers by key (a PACED_READS value, or `status:<home id>`):
  // {answer, at, version}.
  const answers = new Map();
  // Invalidation counters by key: an answer asked before is unusable.
  const invalidations = new Map();
  const statusKey = (homeId) => `status:${homeId}`;

  /** What must not have moved between the request and its reuse. */
  function versionOf(key) {
    const commands =
      key === PACED_READS.HOMES
        ? client.homeCommandCount?.()
        : key.startsWith('status:')
          ? client.commandCount?.()
          : 0;
    return `${invalidations.get(key) ?? 0}/${commands ?? 0}`;
  }

  async function read(key, isRecent, ask) {
    const known = answers.get(key);
    const version = versionOf(key);
    if (known && known.version === version && isRecent(now() - known.at)) {
      // A copy: the loads annotate the payloads they merge.
      return structuredClone(known.answer);
    }
    answers.delete(key);
    const at = now();
    const answer = await ask();
    answers.set(key, { answer: structuredClone(answer), at, version });
    return answer;
  }

  // The cycles tick every REFRESH_VALUES_INTERVAL_MS, never to the
  // millisecond: half a cycle of tolerance, or a 10 minute pace would wait for
  // the cycle after.
  const paced = (key, ask) =>
    read(key, (age) => age < (intervals[key] ?? 0) - REFRESH_VALUES_INTERVAL_MS / 2, ask);

  /**
   * The reads of one load.
   * @param {object} [scope] what the load is about
   * @param {string[]|null} [scope.homeIds] only these homes are read again (a
   *   webhook event): the others keep their last homestatus. null = every home
   * @param {boolean} [scope.fresh] read homestatus again whatever its age
   * @returns {object} `getHomesData`, `getHomeStatus`, `getThermostatsData`,
   *   `getStationsData`, `getHomeCoachsData`, like the API client
   */
  function forLoad({ homeIds = null, fresh = false } = {}) {
    return {
      getHomesData: () => paced(PACED_READS.HOMES, () => client.getHomesData()),
      getThermostatsData: () => paced(PACED_READS.ENERGY, () => client.getThermostatsData()),
      getStationsData: () => paced(PACED_READS.WEATHER, () => client.getStationsData()),
      getHomeCoachsData: () => paced(PACED_READS.AIRCARE, () => client.getHomeCoachsData()),
      async getHomeStatus(homeId) {
        const isRecent = homeIds
          ? () => !homeIds.includes(homeId)
          : (age) => !fresh && age < homeStatusMinAgeMs;
        const status = await read(statusKey(homeId), isRecent, () => client.getHomeStatus(homeId));
        if (!status.home) {
          answers.delete(statusKey(homeId)); // no status in the answer: a failure
        }
        return status;
      },
    };
  }

  return {
    forLoad,
    /** Read these again at the next load (all the slow ones by default). */
    invalidate(...keys) {
      for (const key of keys.length > 0 ? keys : Object.values(PACED_READS)) {
        invalidations.set(key, (invalidations.get(key) ?? 0) + 1);
      }
    },
    /** Whether every slow answer in use was asked within the last `ms`. */
    areRecent: (ms) =>
      Object.values(PACED_READS).every((key) => {
        const known = answers.get(key);
        return !known || now() - known.at < ms;
      }),
    /** When the remembered answer was asked (epoch ms), undefined when none. */
    askedAt: (key) => answers.get(key)?.at,
  };
}
