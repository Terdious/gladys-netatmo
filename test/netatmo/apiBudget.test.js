// -----------------------------------------------------------------------------
// Unit tests of the Netatmo API budget (issue #89): the pace of each endpoint,
// what a webhook event reads again, the usage limit (pause, no token refresh,
// commands still sent, degraded message, recovery) and the usage counter.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeConfig } from '../../src/config.js';
import { createApiUsage, isUsageLimit, pauseOf } from '../../src/netatmo/apiUsage.js';
import { createNetatmoClient } from '../../src/netatmo/client.js';
import { createPacedReads } from '../../src/netatmo/pacedReads.js';
import { createTelemetry } from '../../src/netatmo/telemetry.js';
import { createEventsPoll } from '../../src/netatmo/eventsPoll.js';
import { refreshNeedOf } from '../../src/netatmo/events.js';
import {
  DEGRADED_MESSAGES,
  DEVICE_EVENT_MIN_SPACING_MS,
  RATE_LIMIT_MAX_PAUSE_MS,
  RATE_LIMIT_PAUSE_MS,
  REFRESH_VALUES_INTERVAL_MS,
  WEBHOOK_MIN_SPACING_MS,
} from '../../src/netatmo/constants.js';
import { startFakeNetatmo } from '../helpers/fakeNetatmo.js';

const MINUTE = 60 * 1000;
const USAGE_REACHED = { error: { code: 26, message: 'User usage reached' } };
const config = normalizeConfig({ security_api: true });

let netatmo;
let client;
let gladys;
let telemetry;
let clock;
let tokenRefreshes;
let degraded;

/** A second home with one thermostat, so a scoped read can be told apart. */
function addSecondHome(state) {
  state.homes.push({
    id: 'home-2',
    name: 'Chalet',
    rooms: [{ id: 'room-9', name: 'Séjour' }],
    modules: [{ id: 'therm-9', type: 'NATherm1', name: 'Thermostat chalet', room_id: 'room-9' }],
  });
  state.homeStatuses['home-2'] = {
    home: {
      id: 'home-2',
      rooms: [{ id: 'room-9', therm_measured_temperature: 12, therm_setpoint_temperature: 12 }],
      modules: [{ id: 'therm-9', type: 'NATherm1', battery_percent: 50, boiler_status: false }],
    },
  };
}

/** Calls per endpoint since the last call, `homestatus` with its home. */
function takeCalls() {
  const counts = {};
  for (const { path } of netatmo.state.apiRequests.splice(0)) {
    const url = new URL(path, 'http://x');
    const home = url.pathname.endsWith('homestatus') ? `:${url.searchParams.get('home_id')}` : '';
    const key = `${url.pathname.split('/').at(-1)}${home}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function stateOf(featureExternalId) {
  return gladys.published
    .filter((s) => s.device_feature_external_id === featureExternalId)
    .map((s) => s.state ?? s.text);
}

beforeEach(async () => {
  netatmo = await startFakeNetatmo();
  netatmo.state.accessTokens.push('seeded-token');
  addSecondHome(netatmo.state);
  clock = Date.parse('2026-12-28T10:00:00Z');
  tokenRefreshes = 0;
  degraded = [];
  client = createNetatmoClient({
    oauth: {
      ensureFreshAccessToken: async () => 'seeded-token',
      refreshTokens: async () => {
        tokenRefreshes += 1;
      },
    },
    baseUrl: netatmo.url,
    now: () => clock,
  });
  const published = [];
  gladys = {
    published,
    devices: [],
    externalId: (suffix) => `ext:netatmo:${suffix}`,
    async publishStates(states) {
      published.push(...states);
    },
    async publishDiscoveredDevices() {},
    async publishTransports() {},
    async publishCameraImage() {},
  };
  const silent = { info() {}, warn() {}, debug() {} };
  telemetry = createTelemetry({
    gladys,
    client,
    now: () => clock,
    // No camera of the fixtures answers: never wait for the network.
    fetchImpl: async () => new Response('', { status: 404 }),
    onDegradedChange: (message) => degraded.push(message),
    eventsPoll: createEventsPoll({
      client,
      events: { handleEvent: async () => ({ outcome: 'published', scenes: 0 }) },
      now: () => clock,
      logger: silent,
    }),
  });
  gladys.devices = await telemetry.syncDiscovery(config);
  takeCalls();
});

afterEach(async () => {
  telemetry.stop();
  await netatmo.close();
});

test('one hour of cycles: homestatus every time, the other endpoints at their own pace', async () => {
  const total = {};
  for (let elapsed = 0; elapsed < 60; elapsed += 2) {
    clock += REFRESH_VALUES_INTERVAL_MS - 7; // the last answer may be a bit young
    await telemetry.refreshValues(config);
    for (const [endpoint, count] of Object.entries(takeCalls())) {
      total[endpoint] = (total[endpoint] ?? 0) + count;
    }
  }
  assert.deepEqual(total, {
    'homestatus:home-1': 30,
    'homestatus:home-2': 30,
    getevents: 30, // home-1 only: the chalet has no camera
    homesdata: 2,
    getthermostatsdata: 6,
    getstationsdata: 6,
  });
});

test('a remembered legacy answer never hides what homestatus just reported', async () => {
  // The station and its module are in the home too: both sources feed them.
  netatmo.state.homes[0].modules.push({ id: 'outdoor-1', type: 'NAModule1', name: 'Extérieur' });
  const live = {
    id: 'outdoor-1',
    type: 'NAModule1',
    temperature: 3,
    reachable: true,
    battery_percent: 60,
  };
  netatmo.state.homeStatuses['home-1'].home.modules.push(live);
  clock += MINUTE;
  await telemetry.syncDiscovery(config);
  await telemetry.refreshValues(config);

  // Two minutes later the module is out of reach: getstationsdata, not read
  // again yet, still says `reachable: true`.
  live.reachable = false;
  clock += REFRESH_VALUES_INTERVAL_MS;
  takeCalls();
  await telemetry.refreshValues(config);
  assert.equal(takeCalls().getstationsdata, undefined);
  assert.equal(telemetry.getRawDevice('outdoor-1').reachable, false);
  // What only the legacy endpoint carries is still there.
  assert.equal(telemetry.getRawDevice('outdoor-1').dashboard_data.max_temp, 4.2);
});

test('a scan reads every endpoint again, unless a load just ran', async () => {
  clock += 5 * MINUTE;
  await telemetry.syncDiscovery(config);
  assert.deepEqual(takeCalls(), {
    homesdata: 1,
    'homestatus:home-1': 1,
    'homestatus:home-2': 1,
    getthermostatsdata: 1,
    getstationsdata: 1,
  });
  await telemetry.syncDiscovery(config);
  assert.deepEqual(takeCalls(), {});

  // Right after an event, which did not read the topology: read it.
  clock += 5 * MINUTE;
  await telemetry.refreshForEvents(config, { homeIds: ['home-1'], topology: false, state: true });
  takeCalls();
  await telemetry.syncDiscovery(config);
  assert.equal(takeCalls().homesdata, 1);
});

test('a state event reads its home only, and leaves the other devices alone', async () => {
  clock += 2 * MINUTE;
  netatmo.state.homeStatuses['home-2'].home.modules[0].boiler_status = true;
  await telemetry.refreshForEvents(config, { homeIds: ['home-2'], topology: false, state: true });
  assert.deepEqual(takeCalls(), { 'homestatus:home-2': 1 });
  assert.deepEqual(stateOf('ext:netatmo:therm-9:boiler_status'), [1]);
  assert.equal(telemetry.getLastLoad().partial, false);
  assert.ok(telemetry.getRawDevice('therm-1'), 'the other home is still known');

  // An unknown home: every home. A topology change: homesdata too.
  clock += 2 * MINUTE;
  await telemetry.refreshForEvents(config, { homeIds: null, topology: true, state: true });
  assert.deepEqual(takeCalls(), {
    homesdata: 1,
    'homestatus:home-1': 1,
    'homestatus:home-2': 1,
  });
  // A detection: the snapshots only.
  await telemetry.refreshForEvents(config, { homeIds: [], topology: false, state: false });
  assert.deepEqual(takeCalls(), {});
});

test('a regular cycle right after an event does not read that home twice', async () => {
  clock += 5 * MINUTE;
  await telemetry.refreshForEvents(config, { homeIds: ['home-2'], topology: false, state: true });
  takeCalls();
  clock += 30 * 1000;
  await telemetry.refreshValues(config);
  const calls = takeCalls();
  assert.equal(calls['homestatus:home-1'], 1);
  assert.equal(calls['homestatus:home-2'], undefined);
});

test('after a command, no remembered homestatus brings the old state back', async () => {
  clock += 5 * MINUTE;
  await telemetry.refreshValues(config);
  takeCalls();
  await client.setRoomThermpoint({ homeId: 'home-1', roomId: 'room-1', temp: 23 });
  // An event of the OTHER home, seconds later.
  await telemetry.refreshForEvents(config, { homeIds: ['home-2'], topology: false, state: true });
  const calls = takeCalls();
  assert.equal(calls['homestatus:home-1'], 1);
  assert.equal(calls.homesdata, undefined);
  assert.deepEqual(stateOf('ext:netatmo:therm-1:therm_setpoint_temperature').at(-1), 23);

  // The heating mode and the schedule are in homesdata as well.
  await client.setThermMode('home-1', 'away');
  await telemetry.refreshNow(config);
  assert.equal(takeCalls().homesdata, 1);
});

test('refreshes asked during a cycle share one refresh, of all their homes', async () => {
  clock += 5 * MINUTE;
  const cycle = telemetry.refreshValues(config);
  await Promise.all([
    cycle,
    telemetry.refreshNow(config, { homeIds: ['home-1'] }),
    telemetry.refreshNow(config, { homeIds: ['home-2'] }),
  ]);
  const calls = takeCalls();
  assert.equal(calls['homestatus:home-1'], 2);
  assert.equal(calls['homestatus:home-2'], 2);
});

test('createPacedReads: a failure is never remembered, and forgets the last answer', async () => {
  let fail = false;
  let asked = 0;
  const reads = createPacedReads({
    client: {
      async getStationsData() {
        asked += 1;
        if (fail) {
          throw new Error('503');
        }
        return [{ _id: 'station-1' }];
      },
    },
    now: () => clock,
  });
  const first = await reads.forLoad().getStationsData();
  first[0].annotated = true; // a load annotates its payloads
  const second = await reads.forLoad().getStationsData();
  assert.deepEqual(second, [{ _id: 'station-1' }]);
  second[0].annotated = true;
  assert.deepEqual(await reads.forLoad().getStationsData(), [{ _id: 'station-1' }]);
  assert.equal(asked, 1);
  clock += 10 * MINUTE;
  fail = true;
  await assert.rejects(reads.forLoad().getStationsData(), /503/);
  fail = false;
  await reads.forLoad().getStationsData();
  assert.equal(asked, 3);
});

test('the usage limit (403, code 26): the reads pause, then resume by themselves', async () => {
  netatmo.state.overrides['/api/homestatus'] = { status: 403, body: USAGE_REACHED };
  clock += 5 * MINUTE;
  await telemetry.refreshValues(config);
  assert.equal(tokenRefreshes, 0, 'not a token problem');
  assert.ok(client.isRateLimited());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(degraded, [DEGRADED_MESSAGES.RATE_LIMITED]);

  // Paused: the cycles call nothing, a command still goes out.
  netatmo.state.overrides = {};
  takeCalls();
  clock += 4 * MINUTE;
  await telemetry.refreshValues(config);
  assert.deepEqual(takeCalls(), {});
  await client.setRoomThermpoint({ homeId: 'home-1', roomId: 'room-1', temp: 20 });
  assert.deepEqual(takeCalls(), { setroomthermpoint: 1 });
  assert.equal(client.getUsage().refusals > 0, true);
  assert.ok(client.getUsage().pausedUntil > clock);

  clock += RATE_LIMIT_PAUSE_MS;
  await telemetry.refreshValues(config);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.isRateLimited(), false);
  assert.deepEqual(degraded, [DEGRADED_MESSAGES.RATE_LIMITED, null]);
  assert.equal(takeCalls()['homestatus:home-1'], 1);
});

test('isUsageLimit and pauseOf: codes and Retry-After', () => {
  assert.equal(isUsageLimit(403, USAGE_REACHED), true);
  assert.equal(isUsageLimit(429, USAGE_REACHED), true);
  assert.equal(isUsageLimit(429, {}), true);
  assert.equal(isUsageLimit(429, { error: { code: 11 } }), false); // too many at once
  assert.equal(isUsageLimit(403, { error: { code: 13 } }), false); // scope
  assert.equal(isUsageLimit(403, {}), false);

  const now = Date.parse('2026-12-28T10:00:00Z');
  assert.equal(pauseOf('120', now), 120 * 1000);
  assert.equal(pauseOf('Mon, 28 Dec 2026 10:05:00 GMT', now), 5 * MINUTE);
  assert.equal(pauseOf('86400', now), RATE_LIMIT_MAX_PAUSE_MS);
  for (const unusable of [undefined, null, '', '0', 'soon']) {
    assert.equal(pauseOf(unusable, now), RATE_LIMIT_PAUSE_MS);
  }
});

test('createApiUsage: the calls of the last hour, by endpoint, without any id', () => {
  let time = 0;
  const usage = createApiUsage({ now: () => time });
  usage.record('/api/homesdata');
  time = 30 * MINUTE;
  usage.record('/api/homestatus?home_id=secret');
  usage.record('/api/homestatus?home_id=secret');
  usage.record('/webhooks/v1/');
  assert.deepEqual(usage.report(), {
    total: 4,
    endpoints: [
      { endpoint: 'homestatus', count: 2 },
      { endpoint: 'homesdata', count: 1 },
      { endpoint: 'v1', count: 1 },
    ],
    refusals: 0,
    pausedUntil: null,
  });
  time = 60 * MINUTE;
  assert.equal(usage.report().total, 3);
});

test('refreshNeedOf: what each webhook event reads again', () => {
  const need = (payload) => {
    const { homeId, energy, topology, state, snapshots } = refreshNeedOf(payload);
    return { homeId, energy, topology, state, snapshots };
  };
  const nothing = { homeId: 'h', energy: false, topology: false, state: false, snapshots: false };
  assert.deepEqual(need({ push_type: 'NACamera-movement', home_id: 'h' }), {
    ...nothing,
    snapshots: true,
  });
  assert.deepEqual(need({ push_type: 'NSD-smoke', home_id: 'h' }), nothing);
  assert.deepEqual(need({ push_type: 'webhook_activation' }), { ...nothing, homeId: undefined });
  // The presence of a known person is a homestatus state.
  assert.deepEqual(need({ push_type: 'NACamera-person', home_id: 'h' }), {
    ...nothing,
    state: true,
  });
  assert.deepEqual(
    need({ push_type: 'topology_changed', change: 'module_updated', home: { id: 'h' } }),
    { ...nothing, topology: true, state: true },
  );
  assert.deepEqual(
    need(
      JSON.stringify({ push_type: 'display_change', event_type: 'set_point', home: { id: 'h' } }),
    ),
    { ...nothing, energy: true, state: true },
  );
  assert.deepEqual(
    need({ push_type: 'home_event_changed', event_type: 'schedule', home_id: 'h' }),
    {
      ...nothing,
      energy: true,
      topology: true,
      state: true,
    },
  );
  // Unknown or unreadable: every home, as before.
  assert.equal(refreshNeedOf('not json').state, true);
  assert.equal(refreshNeedOf('not json').homeId, undefined);
  assert.equal(refreshNeedOf({ push_type: 'new-thing' }).minSpacingMs, WEBHOOK_MIN_SPACING_MS);
  assert.equal(
    refreshNeedOf({ push_type: 'device_event' }).minSpacingMs,
    DEVICE_EVENT_MIN_SPACING_MS,
  );
});
