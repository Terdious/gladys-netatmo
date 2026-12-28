// -----------------------------------------------------------------------------
// Authenticated Netatmo API client.
//
// Every call goes out with a fresh Bearer token (the OAuth manager refreshes
// it when needed); a 401/403 answer triggers ONE forced refresh + retry, in
// case Netatmo invalidated the token early.
//
// Endpoints mirror the core service: homesdata/homestatus (Energy topology +
// live status), getthermostatsdata (legacy Energy details), getstationsdata
// (Weather stations), gethomecoachsdata (Home Coach air quality monitors,
// issue #37), setroomthermpoint (room setpoint: manual, boost or back to the
// schedule), switchhomeschedule (active heating schedule, issue #58),
// setthermmode (heating mode of a home), setpersonsaway / setpersonshome
// (presence of the persons known to the cameras) and webrtc/offer +
// webrtc/terminate (live view of the WebRTC cameras, issue #70) and getevents
// (the last events of a home: fallback of the webhook detections).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';

import { NETATMO_BASE_URL, API_PATHS } from './constants.js';
import { createApiUsage, isUsageLimit } from './apiUsage.js';

const logger = createLogger({ name: 'netatmo-client' });

// Netatmo error code for "scope rights" refusals (403): NOT a token problem.
const SCOPE_ERROR_CODE = 13;
// Hard bound on any single Netatmo API request.
const REQUEST_TIMEOUT_MS = 30 * 1000;
// Longest Netatmo error text carried in an error message.
const MAX_ERROR_DETAIL_LENGTH = 200;

/**
 * The reason Netatmo gives for refusing a request, for the error message:
 * `Invalid mode (code 21)` from `{"error": {"code": 21, "message": "Invalid
 * mode"}}`. Without it a refusal read "answered 400" only, in the logs and in
 * the Gladys UI, and the cause could not be told apart (forum: a room switched
 * off from Gladys, refused by Netatmo). The webhooks/v1 endpoint puts its
 * `code` and `message` at the top level, the token endpoint may answer a plain
 * string (`{"error": "invalid_grant"}`). Always on one line: one log line per
 * error.
 * @param {object} body parsed answer (`{}` when it was not JSON)
 * @returns {string} the reason, '' when Netatmo gave none
 */
export function describeApiError(body) {
  const error = body?.error ?? { code: body?.code, message: body?.message };
  let detail = '';
  if (typeof error === 'string') {
    detail = error;
  } else if (error && typeof error === 'object') {
    const message = typeof error.message === 'string' ? error.message.trim() : '';
    const code = error.code ?? null;
    if (message && code !== null) {
      detail = `${message} (code ${code})`;
    } else if (message) {
      detail = message;
    } else if (code !== null) {
      detail = `code ${code}`;
    }
  }
  detail = detail.replace(/\s+/g, ' ').trim();
  return detail.length > MAX_ERROR_DETAIL_LENGTH
    ? `${detail.slice(0, MAX_ERROR_DETAIL_LENGTH)}…`
    : detail;
}

/**
 * Create the Netatmo API client.
 * @param {object} deps dependencies
 * @param {object} deps.oauth OAuth manager (created by createNetatmoOAuth)
 * @param {typeof fetch} [deps.fetchImpl] fetch implementation (tests)
 * @param {string} [deps.baseUrl] Netatmo base URL (tests)
 * @param {() => number} [deps.now] clock (tests)
 */
export function createNetatmoClient({
  oauth,
  fetchImpl = fetch,
  baseUrl = NETATMO_BASE_URL,
  now = Date.now,
}) {
  const usage = createApiUsage({ now });
  // Commands sent so far, counted when they leave AND when they are answered:
  // a state read before or during a command may not show it (pacedReads.js).
  // The home ones (heating mode, schedule) also change homesdata.
  let commands = 0;
  let homeCommands = 0;

  async function requestOnce(
    path,
    accessToken,
    { method = 'GET', form, json, timeoutMs = REQUEST_TIMEOUT_MS } = {},
  ) {
    usage.record(path);
    return fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' } : {}),
        ...(json ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      ...(json ? { body: JSON.stringify(json) } : {}),
      // A hung connection must never stall a whole refresh cycle (the
      // single-flight would keep returning the stuck promise for minutes).
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /**
   * Authenticated request returning the parsed JSON body.
   * @param {string} path API path (from API_PATHS, may carry a query string)
   * @param {object} [options] `{method, form}` (form POST) or `{method, json}` (JSON POST),
   *   plus an optional `timeoutMs` (default 30 s)
   * @returns {Promise<object>} parsed response body
   */
  async function request(path, options = {}) {
    // Refused for the usage limit a moment ago: the reads wait for the end of
    // the pause. A command still goes out — the user asked for it.
    const pauseEnd = usage.pauseEnd();
    if (pauseEnd !== null && (options.method ?? 'GET') === 'GET') {
      const error = new Error(
        `Netatmo API ${path.split('?')[0]} not called: usage limit reached, paused until ${new Date(pauseEnd).toISOString()}`,
      );
      error.rateLimited = true;
      throw error;
    }
    let accessToken = await oauth.ensureFreshAccessToken();
    let response = await requestOnce(path, accessToken, options);
    let body = await response.json().catch(() => ({}));
    // Netatmo reports an expired/invalid token as 401 OR 403 (error code 3);
    // a 403 with error code 13 is a SCOPE refusal — refreshing would burn a
    // refresh-token rotation and replay a non-idempotent POST for nothing.
    // Same for the usage limit, which Netatmo also reports as a 403.
    const isAuthFailure =
      (response.status === 401 || response.status === 403) &&
      body?.error?.code !== SCOPE_ERROR_CODE &&
      !isUsageLimit(response.status, body);
    if (isAuthFailure) {
      logger.warn(
        `Netatmo answered ${response.status} on ${path} — refreshing the token and retrying once`,
      );
      await oauth.refreshTokens();
      accessToken = await oauth.ensureFreshAccessToken();
      response = await requestOnce(path, accessToken, options);
      body = await response.json().catch(() => ({}));
    }
    if (!response.ok) {
      const detail = describeApiError(body);
      const error = new Error(
        `Netatmo API ${path} answered ${response.status}${detail ? `: ${detail}` : ''}`,
      );
      error.status = response.status;
      error.body = body;
      if (isUsageLimit(response.status, body)) {
        error.rateLimited = true;
        const wasPaused = usage.pauseEnd() !== null;
        const end = usage.refused(response.headers?.get?.('retry-after'));
        const log = wasPaused ? logger.debug : logger.warn;
        log.call(
          logger,
          `Netatmo usage limit reached (${error.message}), ${usage.report().total} call(s) in the last hour: polling paused until ${new Date(end).toISOString()}`,
        );
      }
      throw error;
    }
    return body;
  }

  /** A request that changes a state at Netatmo (see `commands`). */
  async function command(path, options, { home = false } = {}) {
    const count = () => {
      commands += 1;
      homeCommands += home ? 1 : 0;
    };
    count();
    try {
      return await request(path, { method: 'POST', ...options });
    } finally {
      count();
    }
  }

  /**
   * Fetch the homes topology (homes, rooms, modules).
   * @returns {Promise<Array>} the homes array (empty when none)
   */
  async function getHomesData() {
    const body = await request(API_PATHS.HOMESDATA);
    return body?.body?.homes ?? [];
  }

  /**
   * Fetch the live status of one home. Unreachable-module errors are reported
   * at `body.home.errors` or `body.errors` depending on the API mood.
   * @param {string} homeId Netatmo home id
   * @returns {Promise<{home: object, errors: Array}>} home status + errors
   */
  async function getHomeStatus(homeId) {
    const query = new URLSearchParams({ home_id: homeId }).toString();
    const body = await request(`${API_PATHS.HOMESTATUS}?${query}`);
    if (body?.status !== 'ok' || !body?.body?.home) {
      return { home: undefined, errors: [] };
    }
    const { home } = body.body;
    return { home, errors: home.errors ?? body.body.errors ?? [] };
  }

  /**
   * Fetch the last events of one home (pyatmo `async_update_events`, fixture
   * getevents.json): `body.home.events`, newest first — each with its `id`,
   * `type`, `time` (UNIX seconds), `module_id`, and for the outdoor camera
   * the `subevents` (`human` / `animal` / `vehicle`). The read scopes of the
   * cameras, doorbell and alarms (BTicino: `read_bfi` / `read_mx`) cover it.
   * @param {string} homeId Netatmo home id
   * @param {{size?: number, timeoutMs?: number}} [options] number of events
   *   asked for, request timeout
   * @returns {Promise<Array<object>>} the events (empty when none)
   */
  async function getEvents(homeId, { size, timeoutMs } = {}) {
    const params = { home_id: homeId };
    if (size) {
      params.size = String(size);
    }
    const query = new URLSearchParams(params).toString();
    const body = await request(`${API_PATHS.GET_EVENTS}?${query}`, timeoutMs ? { timeoutMs } : {});
    if (body?.status !== 'ok') {
      const error = new Error(`Netatmo API ${API_PATHS.GET_EVENTS} answered without a status ok`);
      error.body = body;
      throw error;
    }
    const events = body?.body?.home?.events;
    return Array.isArray(events) ? events : [];
  }

  /**
   * Fetch the legacy thermostat data (relay plugs + thermostat modules).
   * @returns {Promise<Array>} the plugs array (each carries `modules`)
   */
  async function getThermostatsData() {
    const body = await request(API_PATHS.GET_THERMOSTATS);
    return body?.status === 'ok' ? (body?.body?.devices ?? []) : [];
  }

  /**
   * Fetch the weather stations (NAMain devices, each carrying `modules`).
   * @returns {Promise<Array>} the stations array
   */
  async function getStationsData() {
    const body = await request(API_PATHS.GET_WEATHER_STATIONS);
    return body?.status === 'ok' ? (body?.body?.devices ?? []) : [];
  }

  /**
   * Fetch the Home Coach / Smart Indoor Air Quality Monitors (NHC devices,
   * legacy API shaped like getstationsdata: `_id`, `station_name`,
   * `dashboard_data`, no modules).
   * @returns {Promise<Array>} the Home Coach devices array
   */
  async function getHomeCoachsData() {
    const body = await request(API_PATHS.GET_HOME_COACHS);
    return body?.status === 'ok' ? (body?.body?.devices ?? []) : [];
  }

  /**
   * Set the setpoint of a room (POST /api/setroomthermpoint). Without a
   * `mode`, a manual setpoint like the core does (the device setpoint
   * feature). Issue #58 adds the other modes: `max` (boost) and `home` (back
   * to the schedule), and an optional `endtime` bounding a manual setpoint or
   * a boost. Like pyatmo, `temp` and `endtime` only travel when they mean
   * something: `temp` for `manual`, `endtime` for `manual` and `max`.
   * @param {{homeId: string, roomId: string, temp?: number, mode?: string,
   *   endtime?: number}} setpoint target, temperature (°C), mode
   *   (`manual` | `max` | `home`) and end (UNIX seconds)
   * @returns {Promise<object>} parsed response body
   */
  async function setRoomThermpoint({ homeId, roomId, temp, mode = 'manual', endtime }) {
    const form = { home_id: homeId, room_id: roomId, mode };
    if (mode === 'manual' && temp !== undefined && temp !== null) {
      form.temp = temp;
    }
    if (mode !== 'home' && endtime !== undefined && endtime !== null) {
      form.endtime = String(Math.round(endtime));
    }
    return command(API_PATHS.SET_ROOM_THERMPOINT, { form });
  }

  /**
   * Switch the active heating schedule of a home (issue #58, pyatmo
   * `Home.async_switch_schedule`): the schedule ids are the homesdata
   * `homes[].schedules[].id`.
   * @param {string} homeId Netatmo home id
   * @param {string} scheduleId Netatmo schedule id
   * @returns {Promise<object>} parsed response body
   */
  async function switchHomeSchedule(homeId, scheduleId) {
    return command(
      API_PATHS.SWITCH_HOME_SCHEDULE,
      { form: { home_id: homeId, schedule_id: scheduleId } },
      { home: true },
    );
  }

  /**
   * Set the heating mode of a whole home (issue #38): follow the schedule,
   * away or frost guard. `endtime` (UNIX seconds) bounds an away / frost
   * guard period; Netatmo ignores it for the schedule.
   * @param {string} homeId Netatmo home id
   * @param {string} mode `schedule` | `away` | `hg`
   * @param {number} [endtime] end of the away / frost guard period (UNIX seconds)
   * @returns {Promise<object>} parsed response body
   */
  async function setThermMode(homeId, mode, endtime) {
    const form = { home_id: homeId, mode };
    if (endtime !== undefined && endtime !== null && mode !== 'schedule') {
      form.endtime = String(Math.round(endtime));
    }
    return command(API_PATHS.SET_THERM_MODE, { form }, { home: true });
  }

  /**
   * Mark one person as away, or the whole home as empty when no person is
   * given (issue #39) — what re-arms the camera monitoring set to follow the
   * presence.
   * @param {string} homeId Netatmo home id
   * @param {string} [personId] Netatmo person id; absent = everybody
   * @returns {Promise<object>} parsed response body
   */
  async function setPersonsAway(homeId, personId) {
    const form = { home_id: homeId };
    if (personId) {
      form.person_id = personId;
    }
    return command(API_PATHS.SET_PERSONS_AWAY, { form });
  }

  /**
   * Mark persons as at home (issue #39). The ids travel as a repeated
   * `person_ids[]` form field, like pyatmo does.
   * @param {string} homeId Netatmo home id
   * @param {string[]} personIds Netatmo person ids
   * @returns {Promise<object>} parsed response body
   */
  async function setPersonsHome(homeId, personIds) {
    const form = [['home_id', homeId], ...personIds.map((id) => ['person_ids[]', id])];
    return command(API_PATHS.SET_PERSONS_HOME, { form });
  }

  /**
   * Set the state of a module through the JSON /api/setstate endpoint: camera
   * monitoring on/off (core PR #2623) or a roller shutter target_position +
   * bridge (issue #34). Every field besides homeId/moduleId goes into the
   * module entry as is.
   * @param {{homeId: string, moduleId: string}} state target + module fields
   * @returns {Promise<object>} parsed response body
   */
  async function setState({ homeId, moduleId, ...fields }) {
    return command(API_PATHS.SET_STATE, {
      json: { home: { id: homeId, modules: [{ id: moduleId, ...fields }] } },
    });
  }

  /**
   * Register a webhook URL at Netatmo (issue #5): Netatmo then POSTs every
   * event (Energy, camera, siren, smoke…) to this URL. Idempotent — safe to
   * re-register on every connection.
   * @param {string} url the Gladys Plus relay URL from gladys.getWebhooks()
   * @returns {Promise<object>} parsed response body
   */
  async function addWebhook(url) {
    return request(API_PATHS.ADD_WEBHOOK, { method: 'POST', form: { url } });
  }

  /**
   * The webhook URL(s) Netatmo actually holds for the application (GET
   * webhooks/v1/, read only: one webhook per application, and writing it
   * there would mean delete-then-post). Proves the registration, not the
   * delivery (pyatmo docs/home-assistant-webhook-integration.md §9).
   * @returns {Promise<string[]>} the registered URLs (usually 0 or 1)
   */
  async function listWebhooks() {
    const body = await request(API_PATHS.WEBHOOKS_V1);
    const entries = Array.isArray(body?.body) ? body.body : [];
    return entries.map((entry) => entry?.url).filter((url) => typeof url === 'string');
  }

  /**
   * Drop the registered webhook at Netatmo (on disconnect / key cleared).
   * @returns {Promise<object>} parsed response body
   */
  async function dropWebhook() {
    return request(API_PATHS.DROP_WEBHOOK, { method: 'POST', form: { app_types: 'app_security' } });
  }

  /**
   * Relay a WebRTC SDP offer to a camera (issue #70, pyatmo
   * `WebRTCCameraMixin.async_start_stream`). The offer must carry every ICE
   * candidate: Netatmo takes no trickle from third-party applications. The
   * answer is in the `body` of the response (`sdpAnswer`, `session_id`,
   * `tag_id`, and a `status` of its own: `error` with `error.code` when the
   * camera cannot stream, under an HTTP 200).
   * @param {{homeId: string, deviceId: string, sdp: string, sessionId: string,
   *   timeoutMs?: number}} offer target camera, complete SDP offer, session id
   * @returns {Promise<object>} parsed response body
   */
  async function webRtcOffer({ homeId, deviceId, sdp, sessionId, timeoutMs }) {
    return request(API_PATHS.WEBRTC_OFFER, {
      method: 'POST',
      form: { home_id: homeId, device_id: deviceId, sdp, session_id: sessionId },
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }

  /**
   * End a WebRTC session (pyatmo `WebRTCCameraMixin.async_stop_stream`), with
   * the ids the offer answered.
   * @param {{homeId: string, deviceId: string, sessionId: string,
   *   tagId?: string|null}} session target camera and session ids
   * @returns {Promise<object>} parsed response body
   */
  async function webRtcTerminate({ homeId, deviceId, sessionId, tagId }) {
    const form = { home_id: homeId, device_id: deviceId, session_id: sessionId };
    if (tagId) {
      form.tag_id = tagId;
    }
    return request(API_PATHS.WEBRTC_TERMINATE, { method: 'POST', form });
  }

  return {
    request,
    /** Calls of the last hour and current pause (Device diagnostic, issue #89). */
    getUsage: usage.report,
    /** Whether the polling is paused by the usage limit. */
    isRateLimited: () => usage.pauseEnd() !== null,
    commandCount: () => commands,
    homeCommandCount: () => homeCommands,
    getHomesData,
    getHomeStatus,
    getEvents,
    getThermostatsData,
    getStationsData,
    getHomeCoachsData,
    setRoomThermpoint,
    switchHomeSchedule,
    setThermMode,
    setPersonsAway,
    setPersonsHome,
    setState,
    addWebhook,
    listWebhooks,
    dropWebhook,
    webRtcOffer,
    webRtcTerminate,
  };
}
