// -----------------------------------------------------------------------------
// End-to-end test: the REAL @gladysassistant/integration-sdk client wired by
// the REAL setupIntegration() from index.js, connected to a fake Gladys core
// (WebSocket + REST) and a fake Netatmo cloud, exercising the OAuth2 relay:
//   1. fresh install -> connection status "missing client config";
//   2. config filled -> "not connected yet";
//   3. Connect button -> authorize URL acked with client_id/scope/state;
//   4. relayed callback -> code exchanged, tokens stored in the core config,
//      connection status true, homesdata validated with the Bearer token;
//   5. replayed callback -> rejected (single-use state).
// -----------------------------------------------------------------------------

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { GladysIntegration, WEBSOCKET_MESSAGE_TYPES } from '@gladysassistant/integration-sdk';

import { setupIntegration } from '../index.js';
import { startFakeGladysCore, waitFor } from './helpers/fakeGladysCore.js';
import {
  startFakeNetatmo,
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_AUTH_CODE,
  addShutterFixtures,
  SHUTTER_BRIDGE_ID,
  addBticinoFixtures,
  BNCX_ID,
  BNEU_ID,
  BNSL_ID,
  addLegrandFixtures,
  LEGRAND_HOME_ID,
  NLG_ID,
  NLFE_ID,
} from './helpers/fakeNetatmo.js';

const { EXTERNAL_INTEGRATION } = WEBSOCKET_MESSAGE_TYPES;
const REDIRECT_URI = 'https://gladys.local/oauth-callback';

let core;
let netatmo;
let gladys;
let integration;
let messageId = 0;

function nextMessageId() {
  messageId += 1;
  return `msg-${messageId}`;
}

async function sendAndWaitResult(type, payload) {
  const id = nextMessageId();
  core.send(type, { message_id: id, ...payload });
  return waitFor(() => core.state.commandResults.find((result) => result.message_id === id));
}

// The fake core serves this object on GET /config: tests mutate it to
// simulate a config saved in the store without a config-updated push.
const coreConfig = {};

before(async () => {
  netatmo = await startFakeNetatmo();
  core = await startFakeGladysCore({ config: coreConfig });

  gladys = new GladysIntegration({
    hostApiUrl: core.url,
    token: 'integration-token',
    selector: 'netatmo',
  });
  integration = setupIntegration(gladys, { netatmoBaseUrl: netatmo.url });

  await gladys.connect();
});

after(async () => {
  integration.oauth.stop();
  await gladys.disconnect();
  await core.close();
  await netatmo.close();
});

test('a fresh install reports "missing client config" on the Configuration screen', async () => {
  const status = await waitFor(() => core.state.connectionStatuses[0]);
  assert.equal(status.connected, false);
  assert.match(status.message.en, /client id and client secret/);
});

test('Connect without saved credentials fails with an actionable status message', async () => {
  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.OAUTH_GET_AUTHORIZE_URL, {
    key: 'netatmo_account',
    redirect_uri: REDIRECT_URI,
  });
  assert.equal(result.success, false);
  assert.match(result.error, /must be saved first/);
  // The config screen gets an explicit "save first" hint (the front only
  // shows a generic error for the failed command itself).
  const status = core.state.connectionStatuses.at(-1);
  assert.match(status.message.fr, /SAUVEGARDEZ/);
});

test('a save-then-connect race is covered by the config re-fetch', async () => {
  // Credentials land in the core store, but no config-updated push reaches
  // the container (the front does not save on Connect; pushes can also race).
  Object.assign(coreConfig, { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET });
  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.OAUTH_GET_AUTHORIZE_URL, {
    key: 'netatmo_account',
    redirect_uri: REDIRECT_URI,
  });
  assert.equal(result.success, true);
  assert.equal(new URL(result.data.authorize_url).searchParams.get('client_id'), FAKE_CLIENT_ID);
});

test('filling the client credentials moves the status to "not connected yet"', async () => {
  const statusCount = core.state.connectionStatuses.length;
  core.send(EXTERNAL_INTEGRATION.CONFIG_UPDATED, {
    config: { client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET },
  });
  const status = await waitFor(() => core.state.connectionStatuses[statusCount]);
  assert.equal(status.connected, false);
  assert.match(status.message.en, /not connected yet/);
});

test('the Connect button gets a Netatmo authorize URL', async () => {
  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.OAUTH_GET_AUTHORIZE_URL, {
    key: 'netatmo_account',
    redirect_uri: REDIRECT_URI,
  });
  assert.equal(result.success, true);
  const url = new URL(result.data.authorize_url);
  assert.equal(url.pathname, '/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), FAKE_CLIENT_ID);
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT_URI);
  assert.ok(url.searchParams.get('scope').includes('read_station'));
  assert.ok(url.searchParams.get('state'));
});

test('the relayed callback exchanges the code, stores the tokens and validates the account', async () => {
  // Restart the round-trip to hold a valid state.
  const authorize = await sendAndWaitResult(EXTERNAL_INTEGRATION.OAUTH_GET_AUTHORIZE_URL, {
    key: 'netatmo_account',
    redirect_uri: REDIRECT_URI,
  });
  const state = new URL(authorize.data.authorize_url).searchParams.get('state');

  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.OAUTH_CALLBACK, {
    key: 'netatmo_account',
    code: FAKE_AUTH_CODE,
    state,
    redirect_uri: REDIRECT_URI,
  });
  assert.equal(result.success, true);

  // Tokens stored in the core config store, outside the config_schema.
  assert.equal(core.state.config.access_token, 'access-1');
  assert.equal(core.state.config.refresh_token, 'refresh-1');
  assert.ok(core.state.config.expires_at > 0);

  // The account was validated with a real (fake) homesdata call.
  const homesdataCall = netatmo.state.apiRequests.find((r) => r.path.startsWith('/api/homesdata'));
  assert.ok(homesdataCall);
  assert.equal(homesdataCall.authorization, 'Bearer access-1');

  // And the Configuration screen shows connected.
  const lastStatus = core.state.connectionStatuses.at(-1);
  assert.equal(lastStatus.connected, true);

  // A replayed callback (same code + state) is rejected: single-use state.
  const replay = await sendAndWaitResult(EXTERNAL_INTEGRATION.OAUTH_CALLBACK, {
    key: 'netatmo_account',
    code: FAKE_AUTH_CODE,
    state,
    redirect_uri: REDIRECT_URI,
  });
  assert.equal(replay.success, false);
  assert.match(replay.error, /state mismatch/);
});

test('a scan request publishes the discovered Netatmo devices', async () => {
  core.send(EXTERNAL_INTEGRATION.SCAN_REQUEST, {});
  const devices = await waitFor(() => core.state.discovered.at(-1));
  // 7 supported devices from the fixtures (the cameras are skipped).
  assert.equal(devices.length, 7);
  const therm = devices.find((device) => device.external_id === 'ext:netatmo:therm-1');
  assert.ok(therm);
  assert.equal(
    therm.features.some((f) => f.external_id.endsWith(':therm_setpoint_temperature')),
    true,
  );
  // The transport badges went along (unreachable valve included) — published
  // right after the device list, so wait for them.
  // (the SDK posts entries as {device_external_id, transport})
  const badge = await waitFor(() =>
    core.state.transports
      .flat()
      .find((t) => t.device_external_id === 'ext:netatmo:valve-2' && t.transport === 'unreachable'),
  );
  assert.ok(badge);
});

test('saving the configuration re-runs the discovery automatically', async () => {
  const discoveredCount = core.state.discovered.length;
  // The user enables the Security API and saves: the cameras must surface
  // without a manual re-scan on the Discovery screen. The core pushes the
  // FULL config store (the OAuth tokens live in the same store).
  core.send(EXTERNAL_INTEGRATION.CONFIG_UPDATED, {
    config: {
      ...core.state.config,
      client_id: FAKE_CLIENT_ID,
      client_secret: FAKE_CLIENT_SECRET,
      security_api: 'true',
    },
  });
  await waitFor(() => core.state.discovered.length > discoveredCount);
  const republished = core.state.discovered.at(-1);
  // 7 devices + 2 cameras + siren + door tag + smoke alarm + CO alarm + the
  // known persons of the home (issue #57).
  assert.equal(republished.length, 14);
  assert.ok(republished.some((device) => device.external_id === 'ext:netatmo:camera-1'));
  assert.ok(republished.some((device) => device.external_id === 'ext:netatmo:doortag-1'));
  // The cameras are on: the refresh cycle now reads the home's events too
  // (getevents, the webhook fallback of the detections).
  const polled = await waitFor(() => netatmo.state.getEventsRequests[0]);
  assert.deepEqual(polled, { home_id: 'home-1', size: '30' });
});

test('a scene action reaches its handler through the real SDK wiring', async () => {
  // The account was loaded by the previous steps: its single home is known.
  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.SCENE_ACTION_RUN, {
    key: 'set_heating_mode',
    fields: { mode: 'hg' },
  });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.outputs, { home_name: 'Maison' });
  assert.deepEqual(netatmo.state.setThermModeRequests.at(-1), { home_id: 'home-1', mode: 'hg' });
});

test('a dashboard widget content comes through the real SDK wiring', async () => {
  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.WIDGET_GET, {
    key: 'netatmo_heating',
    settings: {},
    language: 'en',
    units: 'metric',
  });
  assert.equal(result.success, true);
  const { components } = result.data.content;
  // The home and its active schedule (caption), the rooms (status).
  assert.equal(components[0].text.en, 'Maison · Schedule: Semaine');
  assert.ok(components.some((component) => component.type === 'status'));
});

test('a token lacking the doorbell scopes asks to click Connect again (issue #35)', async () => {
  const statusCount = core.state.connectionStatuses.length;
  // A token granted before the doorbell scopes existed: the refresh echoes the old scope set.
  netatmo.state.grantedScopes = netatmo.state.grantedScopes.filter(
    (scope) => !scope.includes('doorbell'),
  );
  await integration.oauth.refreshTokens();
  const status = await waitFor(() => core.state.connectionStatuses[statusCount]);
  // Still connected (everything else works), with an actionable hint.
  assert.equal(status.connected, true);
  assert.match(status.message.en, /click Connect again/);
  assert.match(status.message.fr, /Connecter/);
});

test('enabling the roller shutters surfaces them, and a command reaches setstate', async () => {
  addShutterFixtures(netatmo.state);
  core.send(EXTERNAL_INTEGRATION.CONFIG_UPDATED, {
    config: {
      ...core.state.config,
      client_id: FAKE_CLIENT_ID,
      client_secret: FAKE_CLIENT_SECRET,
      security_api: 'true',
      shutter_api: 'true',
    },
  });
  // Wait for THE publish carrying the shutters: a refresh cycle of the
  // previous configuration may still re-publish the discovery meanwhile.
  const shutter = await waitFor(() =>
    core.state.discovered.at(-1)?.find((device) => device.external_id === 'ext:netatmo:0009999992'),
  );
  const state = shutter.features.find((f) => f.external_id.endsWith(':state'));

  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.DEVICE_SET_VALUE, {
    device: shutter,
    device_feature: state,
    value: 1,
  });
  assert.equal(result.success, true);
  assert.deepEqual(netatmo.state.setStateRequests.at(-1), {
    home: {
      id: 'home-1',
      modules: [{ id: '0009999992', target_position: 100, bridge: SHUTTER_BRIDGE_ID }],
    },
  });
});

test('webhook events read again the homestatus of their home only (issue #89)', async () => {
  const states = () =>
    netatmo.state.apiRequests
      .map(({ path }) => path)
      .filter((path) => /homesdata|homestatus|getstationsdata|getthermostatsdata/.test(path));
  // Let the refreshes of the previous tests end.
  await integration.telemetry.refreshNow(integration.getConfig());
  netatmo.state.apiRequests.length = 0;
  for (const event of ['NACamera-movement', 'NSD-smoke', 'NACamera-off']) {
    core.send(EXTERNAL_INTEGRATION.WEBHOOK_RECEIVED, {
      webhook_key: 'events',
      method: 'POST',
      body: JSON.stringify({ push_type: event, camera_id: 'camera-1', home_id: 'home-1' }),
    });
  }
  await waitFor(() => states().length > 0, { timeout: 5000 });
  await integration.telemetry.refreshNow(integration.getConfig(), { homeIds: [] });
  assert.deepEqual(states(), ['/api/homestatus?home_id=home-1']);
});

test('the BTicino toggle surfaces the door entry modules and logs their webhooks (issue #59)', async () => {
  const webhookCalls = [];
  const diagnosticCalls = [];
  const { events, bticinoDiagnostic } = integration;
  const handleWebhook = events.handleWebhook;
  const logWebhook = bticinoDiagnostic.logWebhook;
  events.handleWebhook = async (body) => {
    webhookCalls.push(body);
    return handleWebhook(body);
  };
  bticinoDiagnostic.logWebhook = (body) => {
    diagnosticCalls.push(body);
    return logWebhook(body);
  };
  const ring = { push_type: 'BNEU-incoming_call', home_id: 'home-1', module_id: BNEU_ID };
  const sendWebhook = () =>
    core.send(EXTERNAL_INTEGRATION.WEBHOOK_RECEIVED, {
      webhook_key: 'events',
      method: 'POST',
      body: ring,
      content_type: 'application/json',
    });
  try {
    // Toggle off: the event goes through the usual path, no diagnostic.
    sendWebhook();
    await waitFor(() => webhookCalls.length === 1);
    assert.equal(diagnosticCalls.length, 0);

    addBticinoFixtures(netatmo.state);
    core.send(EXTERNAL_INTEGRATION.CONFIG_UPDATED, {
      config: {
        ...core.state.config,
        client_id: FAKE_CLIENT_ID,
        client_secret: FAKE_CLIENT_SECRET,
        bticino_api: 'true',
      },
    });
    // ONE device per door entry: the gateway, carrying the outdoor light.
    const bncx = await waitFor(() =>
      core.state.discovered
        .at(-1)
        ?.find((device) => device.external_id === `ext:netatmo:${BNCX_ID}`),
    );
    assert.equal(bncx.model, 'BNCX');
    assert.ok(bncx.features.some((f) => f.external_id === `ext:netatmo:${BNSL_ID}:light`));
    assert.ok(
      !core.state.discovered.at(-1).some((d) => d.external_id === `ext:netatmo:${BNEU_ID}`),
    );

    sendWebhook();
    await waitFor(() => webhookCalls.length === 2);
    assert.deepEqual(diagnosticCalls, [ring]);
  } finally {
    events.handleWebhook = handleWebhook;
    bticinoDiagnostic.logWebhook = logWebhook;
  }
});

test('the Legrand toggle surfaces the modules, and a dimmer command reaches setstate (issue #60)', async () => {
  addLegrandFixtures(netatmo.state);
  core.send(EXTERNAL_INTEGRATION.CONFIG_UPDATED, {
    config: {
      ...core.state.config,
      client_id: FAKE_CLIENT_ID,
      client_secret: FAKE_CLIENT_SECRET,
      legrand_api: 'true',
    },
  });
  const dimmer = await waitFor(() =>
    core.state.discovered.at(-1)?.find((device) => device.external_id === `ext:netatmo:${NLFE_ID}`),
  );
  // The gateway is never a device.
  assert.ok(!core.state.discovered.at(-1).some((d) => d.external_id === `ext:netatmo:${NLG_ID}`));
  const brightness = dimmer.features.find((f) => f.external_id.endsWith(':brightness'));
  const result = await sendAndWaitResult(EXTERNAL_INTEGRATION.DEVICE_SET_VALUE, {
    device: dimmer,
    device_feature: brightness,
    value: 55,
  });
  assert.equal(result.success, true);
  assert.deepEqual(netatmo.state.setStateRequests.at(-1), {
    home: {
      id: LEGRAND_HOME_ID,
      modules: [{ id: NLFE_ID, brightness: 55, bridge: NLG_ID }],
    },
  });
  // The Legrand scopes follow the toggle.
  const authorize = await sendAndWaitResult(EXTERNAL_INTEGRATION.OAUTH_GET_AUTHORIZE_URL, {
    key: 'netatmo_account',
    redirect_uri: REDIRECT_URI,
  });
  const scope = new URL(authorize.data.authorize_url).searchParams.get('scope').split(' ');
  assert.ok(scope.includes('read_magellan') && scope.includes('write_magellan'));
});

test('the Device diagnostic action answers a plain-text report (Configuration screen)', async () => {
  const summary = await sendAndWaitResult(EXTERNAL_INTEGRATION.ACTION_RUN, {
    key: 'device_diagnostic',
    fields: {},
  });
  assert.equal(summary.success, true);
  const report = summary.data.message;
  assert.equal(typeof report, 'string');
  assert.match(
    report,
    /^Netatmo integration — device diagnostic\nIntegration version: \d+\.\d+\.\d+/,
  );
  assert.match(report, /Modules:/);
  assert.match(report, / {2}Events poll \(getevents\): last poll /);
  assert.match(report, /Last events seen by getevents \(all modules\):/);
  assert.match(
    report,
    /How to report: open an issue at https:\/\/github\.com\/Terdious\/gladys-netatmo\/issues\/new/,
  );

  // A module typed by name (accents and case ignored).
  const one = await sendAndWaitResult(EXTERNAL_INTEGRATION.ACTION_RUN, {
    key: 'device_diagnostic',
    fields: { device_ref: 'ECLAIRAGE exterieur' },
  });
  assert.equal(one.success, true);
  assert.match(one.data.message, new RegExp(`Module ${BNSL_ID}\n  Type: BNSL`));
});
