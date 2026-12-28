// -----------------------------------------------------------------------------
// Unit tests of the Gladys Plus webhook engine (issue #5): registration at
// Netatmo through getWebhooks(), the "trigger, not data" debounced refresh, and
// the graceful degradation when Gladys Plus is not linked.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { createNetatmoClient } from '../../src/netatmo/client.js';
import { createWebhooks } from '../../src/netatmo/webhooks.js';
import { startFakeNetatmo } from '../helpers/fakeNetatmo.js';

let netatmo;
let client;

beforeEach(async () => {
  netatmo = await startFakeNetatmo();
  netatmo.state.accessTokens.push('seeded-token');
  client = createNetatmoClient({
    oauth: { ensureFreshAccessToken: async () => 'seeded-token', refreshTokens: async () => {} },
    baseUrl: netatmo.url,
  });
});

afterEach(async () => {
  await netatmo.close();
});

// Injectable timers: capture the scheduled callback so the test drives it.
function fakeTimers() {
  const scheduled = [];
  return {
    scheduled,
    setTimeout: (fn) => {
      scheduled.push(fn);
      return scheduled.length; // a truthy handle
    },
    clearTimeout: () => {},
    async flush() {
      const pending = scheduled.splice(0);
      for (const fn of pending) {
        await fn();
      }
    },
  };
}

test('register() registers the relay URL at Netatmo when Gladys Plus is available', async () => {
  const gladys = {
    getWebhooks: async () => ({
      available: true,
      webhooks: [{ key: 'events', mode: 'fire_and_forget', url: 'https://relay/webhook/abc' }],
    }),
  };
  const webhooks = createWebhooks({ gladys, client, refresh: async () => {} });

  const ok = await webhooks.register();
  assert.equal(ok, true);
  assert.equal(webhooks.isRegistered(), true);
  assert.equal(netatmo.state.addWebhookRequests.length, 1);
  assert.equal(netatmo.state.addWebhookRequests[0].url, 'https://relay/webhook/abc');
});

test('register() degrades to poll only when Gladys Plus is not linked', async () => {
  const gladys = { getWebhooks: async () => ({ available: false, webhooks: [] }) };
  const webhooks = createWebhooks({ gladys, client, refresh: async () => {} });

  const ok = await webhooks.register();
  assert.equal(ok, false);
  assert.equal(webhooks.isRegistered(), false);
  assert.equal(netatmo.state.addWebhookRequests.length, 0);
});

test('register() degrades to poll only on an older core without the webhook endpoint', async () => {
  const gladys = {
    getWebhooks: async () => {
      throw new Error('404 not found');
    },
  };
  const webhooks = createWebhooks({ gladys, client, refresh: async () => {} });

  assert.equal(await webhooks.register(), false);
  assert.equal(netatmo.state.addWebhookRequests.length, 0);
});

test('a burst of events triggers a single debounced refresh (trigger, not data)', async () => {
  const gladys = { getWebhooks: async () => ({ available: false, webhooks: [] }) };
  let refreshCount = 0;
  const timers = fakeTimers();
  const webhooks = createWebhooks({
    gladys,
    client,
    refresh: async () => {
      refreshCount += 1;
    },
    timers,
  });

  // Three events in the same burst schedule exactly one refresh.
  webhooks.handleEvent();
  webhooks.handleEvent();
  webhooks.handleEvent();
  assert.equal(timers.scheduled.length, 1);

  await timers.flush();
  assert.equal(refreshCount, 1);

  // A later event schedules a fresh refresh.
  webhooks.handleEvent();
  await timers.flush();
  assert.equal(refreshCount, 2);
});

test('the events of a burst share one refresh of their homes, spaced from the last one', async () => {
  let time = 1_000_000;
  const refreshes = [];
  const armed = [];
  const webhooks = createWebhooks({
    gladys: {},
    client,
    refresh: async (what) => refreshes.push(what),
    now: () => time,
    timers: {
      setTimeout: (fn, delay) => armed.push({ fn, at: time + delay }) && armed.at(-1),
      clearTimeout: (timer) => armed.splice(armed.indexOf(timer), 1),
    },
  });
  const flush = async () => {
    const [timer] = armed.splice(0, 1);
    const delay = timer.at - time;
    time = timer.at;
    await timer.fn();
    return delay;
  };

  // A detection (snapshots only), then two states: 2 s after the first one.
  webhooks.handleEvent({ homeId: 'home-1', state: false });
  webhooks.handleEvent({ homeId: 'home-1' });
  webhooks.handleEvent({ homeId: 'home-2', topology: true });
  assert.equal(armed.length, 1);
  assert.equal(await flush(), 2000);
  assert.deepEqual(refreshes.pop(), {
    homeIds: ['home-1', 'home-2'],
    topology: true,
    state: true,
  });

  // A device_event waits for its spacing; a more urgent event brings the
  // refresh forward, for both.
  webhooks.handleEvent({ homeId: 'home-1', minSpacingMs: 60_000 });
  assert.equal(armed[0].at - time, 60_000);
  time += 3000;
  webhooks.handleEvent({ homeId: 'home-2', minSpacingMs: 10_000 });
  assert.equal(armed.length, 1);
  assert.equal(await flush(), 7000);
  assert.deepEqual(refreshes.pop().homeIds, ['home-1', 'home-2']);

  // A home unknown to one event: every home.
  webhooks.handleEvent({ homeId: 'home-1' });
  webhooks.handleEvent();
  webhooks.handleEvent({ homeId: 'home-2' });
  await flush();
  assert.deepEqual(refreshes.pop(), { homeIds: null, topology: false, state: true });
});

test('drop() removes the Netatmo webhook only when one was registered', async () => {
  const gladys = {
    getWebhooks: async () => ({
      available: true,
      webhooks: [{ key: 'events', mode: 'fire_and_forget', url: 'https://relay/webhook/abc' }],
    }),
  };
  const webhooks = createWebhooks({ gladys, client, refresh: async () => {} });

  // Nothing registered yet: drop is a no-op.
  await webhooks.drop();
  assert.equal(netatmo.state.dropWebhookRequests.length, 0);

  await webhooks.register();
  await webhooks.drop();
  assert.equal(netatmo.state.dropWebhookRequests.length, 1);
  assert.equal(webhooks.isRegistered(), false);
});

test('check() compares the URL Netatmo holds (GET webhooks/v1) with the registered one', async () => {
  const ours = 'https://api.gladysgateway.com/v1/api/external-integration/KEY/ext-netatmo/events';
  const gladys = {
    getWebhooks: async () => ({
      available: true,
      webhooks: [{ key: 'events', mode: 'fire_and_forget', url: ours }],
    }),
  };
  const webhooks = createWebhooks({ gladys, client, refresh: async () => {} });
  await webhooks.register();

  netatmo.state.overrides['/webhooks/v1/'] = { body: { status: 'ok', body: [{ url: ours }] } };
  assert.deepEqual(await webhooks.check(), {
    ours,
    atNetatmo: [ours],
    matches: true,
    error: null,
  });

  // Overwritten by another client (the developer portal field, the former
  // core Netatmo service URL…).
  const legacy = 'https://api.gladysgateway.com/v1/api/netatmo/KEY';
  netatmo.state.overrides['/webhooks/v1/'] = { body: { status: 'ok', body: [{ url: legacy }] } };
  const overwritten = await webhooks.check();
  assert.equal(overwritten.matches, false);
  assert.deepEqual(overwritten.atNetatmo, [legacy]);

  // Never throws: the error is reported.
  netatmo.state.overrides['/webhooks/v1/'] = { status: 500, body: {} };
  const failed = await webhooks.check();
  assert.equal(failed.matches, false);
  assert.equal(failed.atNetatmo, null);
  assert.match(failed.error, /webhooks\/v1\/ answered 500/);
});
