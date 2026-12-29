// -----------------------------------------------------------------------------
// Trace of the room setpoints Netatmo reports (forum: "Arrêt du chauffage en
// cas de fenêtre ouverte").
//
// After a setpoint sent from Gladys, Netatmo may report the previous setpoint
// again for a while: the relay reaches the valve after the cloud answered,
// and a report can even go back to the old value after showing the new one.
// The Gladys Thermostat service takes such a return for a change made on the
// valve and holds it until the next slot of its schedule (a room left at its
// night temperature all day). Nothing showed it: this logs, once per change,
// what Netatmo reports for each heated room — the setpoint, its mode, and when
// Netatmo says it was set (`therm_setpoint_start_time`) and until when — and
// flags a report whose setpoint was set BEFORE the one reported last.
//
// Logging only: nothing published changes. Every load is traced (the regular
// cycle, the re-reads after a command, the refreshes after a webhook), so a
// short-lived return to an old value is seen too.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';

import { HEATED_ROOM_MODULE_TYPES, NETATMO_SETPOINT_MODES } from './constants.js';

const defaultLogger = createLogger({ name: 'netatmo-room-setpoint-trace' });

/** A Netatmo time (UNIX seconds) as ISO 8601 UTC, or undefined. */
function isoOf(seconds) {
  const value = Number(seconds);
  if (seconds === null || seconds === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return new Date(value * 1000).toISOString().replace('.000Z', 'Z');
}

/** What a room reports, or undefined when it reports no setpoint. */
function reportOf(room) {
  if (typeof room?.therm_setpoint_temperature !== 'number') {
    return undefined;
  }
  const start = Number(room.therm_setpoint_start_time);
  return {
    temperature: room.therm_setpoint_temperature,
    mode: room.therm_setpoint_mode,
    start: Number.isFinite(start) && start > 0 ? start : undefined,
    end: room.therm_setpoint_end_time,
  };
}

/** The log line of a report: setpoint, mode, start and end. */
function describe(report) {
  const parts = [`${report.temperature} °C`, `mode ${report.mode ?? 'unknown'}`];
  const start = isoOf(report.start);
  const end = isoOf(report.end);
  parts.push(start ? `set at ${start}` : 'set at unknown time');
  if (end) {
    parts.push(`until ${end}`);
  }
  return parts.join(', ');
}

/**
 * Create the trace.
 * @param {object} [deps] dependencies
 * @param {object} [deps.logger] logger (tests)
 * @returns {{observe: (rawDevices: Array) => void}} the trace
 */
export function createRoomSetpointTrace({ logger = defaultLogger } = {}) {
  // Last report per room, by `homeId:roomId`.
  const lastReports = new Map();
  // Newest setting time seen on a manual report, per room: a report without
  // a setting time in between must not hide an older value reported again.
  const newestManualStarts = new Map();

  /**
   * Log the rooms whose reported setpoint, mode or setting time changed
   * since the last load. The first report of a room is the reference, logged
   * at debug level only (no line per room at every start).
   * @param {Array} rawDevices raw devices of a load (see discovery)
   */
  function observe(rawDevices) {
    const seen = new Set();
    for (const rawDevice of rawDevices ?? []) {
      const room = rawDevice?.room;
      if (!HEATED_ROOM_MODULE_TYPES.includes(rawDevice?.type) || !room?.id) {
        continue;
      }
      const key = `${rawDevice.home ?? ''}:${room.id}`;
      // A room with a thermostat and valves comes once per module.
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const report = reportOf(room);
      if (!report) {
        continue;
      }
      const label = `Room "${room.name ?? room.id}" (${room.id})`;
      const previous = lastReports.get(key);
      lastReports.set(key, report);
      const isManual = report.mode === NETATMO_SETPOINT_MODES.MANUAL;
      const newestManualStart = newestManualStarts.get(key);
      if (isManual && report.start !== undefined && !(newestManualStart >= report.start)) {
        newestManualStarts.set(key, report.start);
      }
      if (!previous) {
        logger.debug(`${label} setpoint reported by Netatmo: ${describe(report)}`);
        continue;
      }
      if (
        previous.temperature === report.temperature &&
        previous.mode === report.mode &&
        previous.start === report.start
      ) {
        continue;
      }
      // Only a manual setpoint can be an older value reported again: a room
      // back on its schedule (`home`, the home's `away` / `hg`...) reports the
      // start of its slot, which may well precede the manual setpoint it ends.
      // A manual setpoint really set later always has a newer setting time.
      const older =
        isManual &&
        newestManualStart !== undefined &&
        report.start !== undefined &&
        report.start < newestManualStart;
      const line =
        `${label} setpoint reported by Netatmo: ${previous.temperature} -> ${describe(report)}` +
        ` (was ${describe(previous)})`;
      if (older) {
        logger.warn(
          `${line} — this setpoint was set BEFORE the newest manual setpoint reported` +
            ` (set at ${isoOf(newestManualStart)}): Netatmo reported an older value again`,
        );
      } else {
        logger.info(line);
      }
    }
  }

  return { observe };
}
