// -----------------------------------------------------------------------------
// Unit tests of the room setpoint trace (forum: a room left at its night
// temperature, an older setpoint possibly reported again after a command):
// one line per change, the first report as a debug reference, a room with
// several modules traced once, an older manual setting time flagged (not a
// return to the schedule), and the telemetry tracing every load.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeConfig } from '../../src/config.js';
import { createNetatmoClient } from '../../src/netatmo/client.js';
import { createTelemetry } from '../../src/netatmo/telemetry.js';
import { createRoomSetpointTrace } from '../../src/netatmo/roomSetpointTrace.js';
import { startFakeNetatmo } from '../helpers/fakeNetatmo.js';

function recorder() {
  const lines = { debug: [], info: [], warn: [] };
  return {
    lines,
    logger: {
      debug: (line) => lines.debug.push(line),
      info: (line) => lines.info.push(line),
      warn: (line) => lines.warn.push(line),
    },
  };
}

// 2026-12-22T04:45:06Z and 2026-12-21T19:45:02Z.
const MORNING = 1_797_914_706;
const EVENING = 1_797_882_302;

function valve(id, room, home = 'home-1') {
  return { id, type: 'NRV', home, room: { id: 'room-2', name: 'Chambre', ...room } };
}

test('the first report is a debug reference, a change one info line, nothing when unchanged', () => {
  const { lines, logger } = recorder();
  const trace = createRoomSetpointTrace({ logger });
  const night = {
    therm_setpoint_temperature: 17,
    therm_setpoint_mode: 'manual',
    therm_setpoint_start_time: EVENING,
  };
  trace.observe([valve('valve-1', night)]);
  assert.deepEqual(lines.info, []);
  assert.deepEqual(lines.debug, [
    'Room "Chambre" (room-2) setpoint reported by Netatmo: 17 °C, mode manual, set at 2026-12-21T19:45:02Z',
  ]);

  trace.observe([valve('valve-1', night)]);
  assert.deepEqual(lines.info, []);

  trace.observe([
    valve('valve-1', {
      therm_setpoint_temperature: 18,
      therm_setpoint_mode: 'manual',
      therm_setpoint_start_time: MORNING,
      therm_setpoint_end_time: MORNING + 30 * 24 * 3600,
    }),
  ]);
  assert.deepEqual(lines.info, [
    'Room "Chambre" (room-2) setpoint reported by Netatmo: 17 -> 18 °C, mode manual,' +
      ' set at 2026-12-22T04:45:06Z, until 2027-01-21T04:45:06Z' +
      ' (was 17 °C, mode manual, set at 2026-12-21T19:45:02Z)',
  ]);
  assert.deepEqual(lines.warn, []);
});

test('an older setpoint reported again after a newer one is flagged', () => {
  const { lines, logger } = recorder();
  const trace = createRoomSetpointTrace({ logger });
  const night = {
    therm_setpoint_temperature: 17,
    therm_setpoint_mode: 'manual',
    therm_setpoint_start_time: EVENING,
  };
  trace.observe([valve('valve-1', night)]);
  trace.observe([
    valve('valve-1', {
      therm_setpoint_temperature: 18,
      therm_setpoint_mode: 'manual',
      therm_setpoint_start_time: MORNING,
    }),
  ]);
  trace.observe([valve('valve-1', night)]);
  assert.equal(lines.warn.length, 1);
  assert.match(
    lines.warn[0],
    /^Room "Chambre" \(room-2\) setpoint reported by Netatmo: 18 -> 17 °C, mode manual, set at 2026-12-21T19:45:02Z \(was 18 °C, mode manual, set at 2026-12-22T04:45:06Z\) — this setpoint was set BEFORE the newest manual setpoint reported \(set at 2026-12-22T04:45:06Z\)/,
  );
});

test('an older manual setpoint is flagged even after a report without setting time', () => {
  // Review of #95 (Terdious): compared with the newest manual setting time
  // seen, not with the previous report only.
  const { lines, logger } = recorder();
  const trace = createRoomSetpointTrace({ logger });
  const manual = (temperature, start) =>
    valve('valve-1', {
      therm_setpoint_temperature: temperature,
      therm_setpoint_mode: 'manual',
      therm_setpoint_start_time: start,
    });
  trace.observe([manual(17, EVENING)]);
  trace.observe([manual(18, MORNING)]);
  trace.observe([
    valve('valve-1', { therm_setpoint_temperature: 19, therm_setpoint_mode: 'home' }),
  ]);
  trace.observe([manual(17, EVENING)]);
  assert.equal(lines.info.length, 2);
  assert.equal(lines.warn.length, 1);
  assert.match(
    lines.warn[0],
    /19 -> 17 °C, mode manual, set at 2026-12-21T19:45:02Z .*set BEFORE the newest manual setpoint reported \(set at 2026-12-22T04:45:06Z\)/,
  );
  // A manual setpoint really set later is never flagged.
  trace.observe([manual(18, MORNING + 60)]);
  assert.equal(lines.warn.length, 1);
});

test('a return to the schedule with an older setting time is an info line, not a warning', () => {
  const { lines, logger } = recorder();
  const trace = createRoomSetpointTrace({ logger });
  trace.observe([
    valve('valve-1', {
      therm_setpoint_temperature: 18,
      therm_setpoint_mode: 'manual',
      therm_setpoint_start_time: MORNING,
    }),
  ]);
  // The schedule's slot began before the manual setpoint (review of #95).
  trace.observe([
    valve('valve-1', {
      therm_setpoint_temperature: 17,
      therm_setpoint_mode: 'home',
      therm_setpoint_start_time: EVENING,
    }),
  ]);
  assert.deepEqual(lines.warn, []);
  assert.equal(lines.info.length, 1);
  assert.match(lines.info[0], /18 -> 17 °C, mode home, set at 2026-12-21T19:45:02Z/);
});

test('the same setpoint set again (new setting time) is a change; no time is not "older"', () => {
  const { lines, logger } = recorder();
  const trace = createRoomSetpointTrace({ logger });
  trace.observe([
    valve('valve-1', {
      therm_setpoint_temperature: 18,
      therm_setpoint_mode: 'manual',
      therm_setpoint_start_time: EVENING,
    }),
  ]);
  trace.observe([
    valve('valve-1', {
      therm_setpoint_temperature: 18,
      therm_setpoint_mode: 'manual',
      therm_setpoint_start_time: MORNING,
    }),
  ]);
  // No setting time: logged as unknown, never flagged.
  trace.observe([
    valve('valve-1', { therm_setpoint_temperature: 19, therm_setpoint_mode: 'schedule' }),
  ]);
  assert.equal(lines.info.length, 2);
  assert.match(lines.info[0], /18 -> 18 °C, mode manual, set at 2026-12-22T04:45:06Z/);
  assert.match(lines.info[1], /18 -> 19 °C, mode schedule, set at unknown time/);
  assert.deepEqual(lines.warn, []);
});

test('one line per room, per home; modules without a room or setpoint and other types ignored', () => {
  const { lines, logger } = recorder();
  const trace = createRoomSetpointTrace({ logger });
  const at = (temperature) => ({
    therm_setpoint_temperature: temperature,
    therm_setpoint_mode: 'manual',
    therm_setpoint_start_time: MORNING,
  });
  const load = (temperature) => [
    valve('valve-1', at(temperature)),
    valve('valve-2', at(temperature)),
    valve('valve-3', at(temperature), 'home-2'),
    { id: 'therm-1', type: 'NATherm1', home: 'home-1', room: {} },
    { id: 'valve-9', type: 'NRV', home: 'home-1', room: { id: 'room-9' } },
    { id: 'station-1', type: 'NAMain', room: { id: 'room-2', therm_setpoint_temperature: 5 } },
    null,
  ];
  trace.observe(load(17));
  assert.equal(lines.debug.length, 2);
  trace.observe(load(18));
  assert.equal(lines.info.length, 2);
  assert.equal(lines.debug.length, 2);
  trace.observe(undefined);
});

test('the telemetry traces every load, and a failing trace never breaks it', async () => {
  const netatmo = await startFakeNetatmo();
  try {
    netatmo.state.accessTokens.push('seeded-token');
    const client = createNetatmoClient({
      oauth: { ensureFreshAccessToken: async () => 'seeded-token', refreshTokens: async () => {} },
      baseUrl: netatmo.url,
    });
    const gladys = {
      devices: [],
      externalId: (suffix) => `ext:netatmo:${suffix}`,
      async publishStates() {},
      async publishDiscoveredDevices() {},
      async publishTransports() {},
      async publishCameraImage() {},
    };
    const loads = [];
    const telemetry = createTelemetry({
      gladys,
      client,
      loadTtlMs: 0,
      roomSetpointTrace: { observe: (rawDevices) => loads.push(rawDevices) },
    });
    const config = normalizeConfig();
    await telemetry.syncDiscovery(config);
    await telemetry.refreshNow(config);
    assert.equal(loads.length, 2);
    assert.ok(loads[0].some((device) => device.type === 'NRV' && device.room?.id === 'room-2'));

    const failing = createTelemetry({
      gladys,
      client,
      loadTtlMs: 0,
      roomSetpointTrace: {
        observe() {
          throw new Error('boom');
        },
      },
    });
    assert.ok((await failing.syncDiscovery(config)).length > 0);
    telemetry.stop();
    failing.stop();
  } finally {
    await netatmo.close();
  }
});
