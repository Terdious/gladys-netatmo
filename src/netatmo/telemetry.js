// -----------------------------------------------------------------------------
// Telemetry engine: discovery sync + the global 120s value refresh loop.
//
// The core service refreshes ALL devices with one batched load every 120s
// (`pollRefreshingValues`); this engine keeps that design — devices are
// created with should_poll:false. Each API endpoint has its own pace
// (src/netatmo/pacedReads.js, issue #89): a cycle reads homestatus, the others
// every 10 to 30 minutes, which matters against the Netatmo rate limits. A
// load stays complete all the same, from the last answers. Bursty callers
// (config save = connection sync + discovery re-publish, scan spam) share ONE
// account load through a short-TTL single-flight cache.
//
// State emission follows the declarative UPDATE_MAPPINGS table (core PR
// #2619): suffix by suffix, in key order, skipping absent values (core PR
// #2617 — zeros are values, undefined/null are not), transformed through
// `readValues` by feature category/type.
//
// On top of the core behaviour:
//   - a value unchanged since the last publish is skipped, with a 30-minute
//     keep-alive re-publish (the state history is not flooded every cycle);
//   - the per-device transport badge is published: `cloud` when reachable,
//     `unreachable` for the modules rebuilt from the homestatus errors array
//     (core PR #2620 surfaced as a badge instead of a raw param);
//   - a PARTIAL load (an API family failed) never replaces the published
//     discovery list: devices must not vanish during a Netatmo hiccup;
//   - an API family failing for DEGRADED_AFTER_FAILED_LOADS loads in a row
//     marks the devices it leaves without fresh values as degraded (badge
//     tooltip) and reports it through `onDegradedChange` (connection status
//     message) — until the first complete load (issue #33);
//   - every regular cycle ends with the getevents poll
//     (src/netatmo/eventsPoll.js): the momentary detections when the webhooks
//     deliver nothing;
//   - a webhook event only reads the homestatus of its home again
//     (`refreshForEvents`), or only the camera snapshots after a detection;
//   - Netatmo refusing calls for its usage limit pauses the reads (client.js),
//     with its own degraded message until a load goes through again;
//   - a room setpoint command or an Energy webhook event re-reads the account
//     on a short ladder (3 s, 10 s, 30 s): the relay reaches the thermostat
//     after the cloud acknowledged, and a commanded setpoint is never
//     overwritten by the old value Netatmo still reports meanwhile.
// -----------------------------------------------------------------------------

import {
  createLogger,
  DEVICE_TRANSPORTS,
  DEVICE_FEATURE_CATEGORIES,
} from '@gladysassistant/integration-sdk';

import {
  REFRESH_VALUES_INTERVAL_MS,
  STATE_KEEP_ALIVE_MS,
  MAX_ENTRIES_PER_REQUEST,
  SECURITY_MODULE_TYPES,
  HLS_CAMERA_MODULE_TYPES,
  CAMERA_LIVE_QUALITIES,
  DEFAULT_CAMERA_LIVE_QUALITY,
  ROOM_DERIVED_SUFFIXES,
  SHUTTER_REFRESH_DELAY_MS,
  THERMOSTAT_REFRESH_DELAYS_MS,
  PARAMS,
  SUPPORTED_CATEGORY_TYPE,
  DEGRADED_AFTER_FAILED_LOADS,
  DEGRADED_MESSAGES,
  PACED_READS,
} from './constants.js';
import { loadAccount, netatmoId } from './discovery.js';
import { convertDevice } from './convert.js';
import { UPDATE_MAPPINGS } from './updateMappings.js';
import { readValues } from './deviceMapping.js';
import { createCameraImages, buildLiveUrl } from './camera.js';
import { createBticinoDiagnostic } from './bticino.js';
import { createPacedReads } from './pacedReads.js';

const logger = createLogger({ name: 'netatmo-telemetry' });

// Bursts (config save, double scan) within this window share one account load.
const DEFAULT_LOAD_TTL_MS = 10 * 1000;
// The SDK acks the camera get-image command within 15s: budget the on-demand
// snapshot under it and fall back to the last published image when exceeded.
const ON_DEMAND_SNAPSHOT_BUDGET_MS = 12 * 1000;

/** Reject after `ms` while the underlying work keeps running. */
function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Create the telemetry engine.
 * @param {object} deps dependencies
 * @param {object} deps.gladys SDK instance
 * @param {object} deps.client Netatmo API client
 * @param {() => number} [deps.now] clock (tests)
 * @param {number} [deps.refreshIntervalMs] loop cadence override (tests)
 * @param {number} [deps.loadTtlMs] account-load cache TTL override (tests)
 * @param {typeof fetch} [deps.fetchImpl] fetch used for the camera endpoints
 * @param {(message: object|null) => any} [deps.onDegradedChange] called with
 *   the multi-language message when the account becomes degraded, with null
 *   when it recovers
 * @param {object} [deps.bticinoDiagnostic] BTicino diagnostic logger (issue
 *   #59), fed with the BTicino entries of every load
 * @param {object} [deps.webRtc] WebRTC relay (src/netatmo/webrtc.js): the
 *   stream-protocol param of the WebRTC cameras in the discovery (issue #70)
 * @param {object} [deps.eventsPoll] getevents poll (src/netatmo/eventsPoll.js),
 *   run at the end of every regular cycle; its `events` family joins the health
 * @param {number[]} [deps.thermostatRefreshDelaysMs] re-read ladder after a
 *   setpoint command or an Energy event (tests)
 * @param {object} [deps.pacing] pace of the API reads (tests), see
 *   createPacedReads: `{intervals, homeStatusMinAgeMs}`
 */
export function createTelemetry({
  gladys,
  client,
  now = Date.now,
  refreshIntervalMs = REFRESH_VALUES_INTERVAL_MS,
  loadTtlMs = DEFAULT_LOAD_TTL_MS,
  fetchImpl = fetch,
  onDegradedChange = () => {},
  bticinoDiagnostic = createBticinoDiagnostic(),
  webRtc = null,
  eventsPoll = null,
  thermostatRefreshDelaysMs = THERMOSTAT_REFRESH_DELAYS_MS,
  pacing = {},
}) {
  const reads = createPacedReads({ client, now, ...pacing });
  // Last published value per feature external_id: {state, at}.
  const published = new Map();
  let refreshTimer = null;
  let refreshInFlight = null;
  // The refresh waiting for the one in flight, shared by its callers.
  let queuedRefresh = null;
  // Pending one-shot refreshes, by key: a shutter command (30 s) and a
  // Legrand command (2 s) each keep their own timer.
  const delayedRefreshTimers = new Map();
  // Setpoints commanded from Gladys that Netatmo does not report yet, by
  // feature external id: the old value is held back until the ladder ends.
  const awaitedStates = new Map();
  // Current ladder of each key: a superseded or stopped ladder stops stepping.
  const ladderGenerations = new Map();

  const cameras = createCameraImages({ fetchImpl, now });
  // Last raw Netatmo payload per camera id (vpn_url, is_local...), refreshed
  // by every load — the on-demand snapshot handler reads from here instead of
  // paying a full account load per image request.
  const rawCamerasById = new Map();
  // Live URL last published per camera id: a change (VPN rotation, local/VPN
  // switch, user-edited quality) triggers a discovery re-publish so the
  // framework upserts the CAMERA_URL param of the created device.
  const lastLiveUrls = new Map();
  // Last successfully published image per camera id: served as a fallback
  // when an on-demand snapshot cannot complete within the ack budget.
  const lastImages = new Map();
  // Homesdata homes summaries (names, known persons, modules, heating mode),
  // by home id — read by the scene triggers/actions (issue #39).
  const homesById = new Map();
  // Last raw Netatmo payload of every device, by id — read by the dashboard
  // widgets (issue #40) for what no feature carries (battery health,
  // reachability, camera monitoring).
  const rawDevicesById = new Map();
  // Change listeners (widget freshness nudges): notified with a kind —
  // 'heating', 'weather' or 'cameras' — when the matching data changed.
  const updateListeners = [];
  // Last data signature per kind: a nudge only when something moved.
  const signatures = new Map();
  // Every device of the account seen by a load, by Netatmo id: during an
  // outage, the devices a partial load misses still get a degraded badge.
  const knownDevices = new Map();
  // Consecutive loads in which each API family failed (`homes`, `energy`,
  // `weather`, `aircare`), and the degraded message currently reported (null when ok).
  const failedLoads = new Map();
  let degradedMessage = null;
  // Health of each API family for the "Device diagnostic" report: time of its
  // last successful load (epoch ms) — the consecutive failures are in
  // failedLoads. And the last load itself (raw devices and raw entries).
  const lastSuccessAt = new Map();
  let lastLoad = null;

  // --- Account load (single-flight + short TTL) ------------------------------
  let loadCache = null; // {key, at, promise}
  let lastLoadKey = null;

  function loadCacheKey(config) {
    return [
      config.energy_api,
      config.weather_api,
      config.security_api,
      config.shutter_api,
      config.aircare_api,
      config.bticino_api,
      config.legrand_api,
    ].join('|');
  }

  /**
   * Load the account, sharing one in-flight/recent load between bursty
   * callers (config save = sync + discovery, scan bursts).
   * @param {object} config normalized integration config
   * @param {{homeIds?: string[]|null, fresh?: boolean}} [scope] what to read
   *   again (see pacedReads.js forLoad)
   * @returns {Promise<{devices: Array, partial: boolean}>} raw devices + flag
   */
  function loadAccountCached(config, scope) {
    const key = loadCacheKey(config);
    if (lastLoadKey !== null && lastLoadKey !== key) {
      // Another set of families: the outage memory of the previous one no
      // longer applies (a disabled family must not keep degraded badges).
      knownDevices.clear();
      failedLoads.clear();
      lastSuccessAt.clear();
    }
    lastLoadKey = key;
    if (hasRecentLoad(key)) {
      return loadCache.promise;
    }
    const promise = loadAccount(reads.forLoad(scope), config).then((result) => {
      afterLoad(result, config);
      notifyOnChange('heating', heatingSignature());
      notifyOnChange('weather', weatherSignature());
      notifyOnChange('cameras', camerasSignature());
      return result;
    });
    loadCache = { key, at: now(), promise };
    promise.catch(() => {
      // Never cache a failed load.
      if (loadCache?.promise === promise) {
        loadCache = null;
      }
    });
    return promise;
  }

  /** Whether the burst cache answers for this set of families. */
  function hasRecentLoad(key) {
    return Boolean(loadCache) && loadCache.key === key && now() - loadCache.at < loadTtlMs;
  }

  /**
   * A load reading EVERY endpoint again, for what the user asks to see now (a
   * scan, the diagnostic) — unless a load that did just ran. A cycle or an
   * event reads only a part: a new device would be missing from it.
   */
  function loadWholeAccount(config) {
    if (!hasRecentLoad(loadCacheKey(config)) || !reads.areRecent(loadTtlMs)) {
      reads.invalidate();
      loadCache = null;
    }
    return loadAccountCached(config);
  }

  // Last "devices not supported" count: logged at info only when it changes.
  let lastNotHandledCount = null;

  /**
   * The API families failing for DEGRADED_AFTER_FAILED_LOADS loads in a row:
   * one failed cycle is a hiccup, not worth a badge.
   */
  function degradedFamilies() {
    return [...failedLoads]
      .filter(([, count]) => count >= DEGRADED_AFTER_FAILED_LOADS)
      .map(([family]) => family);
  }

  /** Count the failed families of a load and report the degraded transitions. */
  function trackFailures(failed = []) {
    for (const family of failedLoads.keys()) {
      if (!failed.includes(family)) {
        failedLoads.delete(family);
      }
    }
    for (const family of failed) {
      failedLoads.set(family, (failedLoads.get(family) ?? 0) + 1);
    }
    const families = degradedFamilies();
    let message = null;
    if (failed.length > 0 && client.isRateLimited?.()) {
      message = DEGRADED_MESSAGES.RATE_LIMITED; // known at once, no hiccup
    } else if (families.length > 0) {
      message =
        families.length === 1 && families[0] === 'weather'
          ? DEGRADED_MESSAGES.WEATHER
          : DEGRADED_MESSAGES.PARTIAL;
    }
    if (message !== degradedMessage) {
      degradedMessage = message;
      if (message === DEGRADED_MESSAGES.RATE_LIMITED) {
        logger.debug('Netatmo usage limit reached — reported on the Configuration screen');
      } else if (message) {
        logger.warn(
          `Netatmo API failing for ${DEGRADED_AFTER_FAILED_LOADS}+ cycles: ${families.join(', ')} — devices marked degraded`,
        );
      } else {
        logger.info('Netatmo API recovered — degraded state cleared');
      }
      Promise.resolve()
        .then(() => onDegradedChange(message))
        .catch((err) => logger.debug(`onDegradedChange failed: ${err.message}`));
    }
  }

  /** The API families a load runs for a configuration (see loadAccount). */
  function familiesOf(config) {
    const families = [];
    if (
      config.energy_api ||
      config.security_api ||
      config.weather_api ||
      config.shutter_api ||
      config.bticino_api ||
      config.legrand_api
    ) {
      families.push('homes');
    }
    for (const [family, enabled] of [
      ['energy', config.energy_api],
      ['weather', config.weather_api],
      ['aircare', config.aircare_api],
    ]) {
      if (enabled) {
        families.push(family);
      }
    }
    return families;
  }

  /** Post-load bookkeeping: camera cache upkeep + stale-entry pruning. */
  function afterLoad(result, config = {}) {
    const { devices: rawDevices, partial, failed = [], homes = [], bticino } = result;
    trackFailures(failed);
    const at = now();
    for (const family of familiesOf(config)) {
      if (!failed.includes(family)) {
        // When Netatmo really answered, not when its answer was used again.
        const asked = family === PACED_READS.HOMES ? undefined : reads.askedAt(family);
        lastSuccessAt.set(family, asked ?? at);
      }
    }
    lastLoad = { ...result, at };
    if (bticino) {
      // BTicino diagnostic log (issue #59): only present with the toggle on,
      // logged on change. Never allowed to break a load.
      try {
        bticinoDiagnostic.logLoad(bticino, { partial });
      } catch (err) {
        logger.debug(`BTicino diagnostic log failed: ${err.message}`);
      }
    }
    for (const rawDevice of rawDevices) {
      const id = netatmoId(rawDevice);
      if (id) {
        knownDevices.set(id, rawDevice);
      }
    }
    // A partial load only refreshes the homes it did see: absence is not
    // proof that a home is gone.
    if (!partial) {
      homesById.clear();
      rawDevicesById.clear();
    }
    for (const home of homes) {
      homesById.set(home.id, home);
    }
    for (const rawDevice of rawDevices) {
      const id = netatmoId(rawDevice);
      if (id && !rawDevice.not_handled) {
        rawDevicesById.set(id, rawDevice);
        // The modules grouped on their BTicino gateway (issue #59).
        for (const module of rawDevice.grouped_modules ?? []) {
          if (netatmoId(module)) {
            rawDevicesById.set(netatmoId(module), module);
          }
        }
      }
    }

    const notHandledCount = rawDevices.filter((rawDevice) => rawDevice.not_handled).length;
    if (!partial && notHandledCount !== lastNotHandledCount) {
      logger.info(`Netatmo devices not supported: ${notHandledCount}`);
      lastNotHandledCount = notHandledCount;
    }
    const cameraIds = new Set();
    for (const rawDevice of rawDevices) {
      const id = netatmoId(rawDevice);
      if (id && SECURITY_MODULE_TYPES.includes(rawDevice.type) && !rawDevice.apiNotConfigured) {
        cameraIds.add(id);
        rawCamerasById.set(id, rawDevice);
      }
    }
    if (partial) {
      // An incomplete load must not evict anything: absence is not proof.
      return;
    }
    for (const id of rawCamerasById.keys()) {
      if (!cameraIds.has(id)) {
        rawCamerasById.delete(id);
        lastLiveUrls.delete(id);
        lastImages.delete(id);
      }
    }
    cameras.prune(cameraIds);
    const loadedIds = new Set(rawDevices.map((rawDevice) => netatmoId(rawDevice)));
    for (const id of knownDevices.keys()) {
      if (!loadedIds.has(id)) {
        knownDevices.delete(id);
      }
    }
    // Devices removed from the account must not pin dedup entries forever.
    // The modules grouped on a BTicino gateway key their own features.
    const devicePrefixes = new Set(
      rawDevices
        .flatMap((rawDevice) => [rawDevice, ...(rawDevice.grouped_modules ?? [])])
        .map((rawDevice) => netatmoId(rawDevice))
        .filter(Boolean)
        .map((id) => `${gladys.externalId(id)}:`),
    );
    for (const key of published.keys()) {
      const prefix = key.slice(0, key.lastIndexOf(':') + 1);
      if (!devicePrefixes.has(prefix)) {
        published.delete(key);
      }
    }
  }

  // --- Change notifications (widget nudges, issue #40) -----------------------

  /**
   * Heating data the widget shows: mode, rooms (temperatures, setpoint mode)
   * and heating schedules (the active one) per home.
   */
  function heatingSignature() {
    return JSON.stringify(
      [...homesById.values()].map((home) => [home.id, home.therm_mode, home.rooms, home.schedules]),
    );
  }

  /** Weather health the widget shows: battery and reachability per module. */
  function weatherSignature() {
    return JSON.stringify(
      [...rawDevicesById.values()]
        .filter((rawDevice) => /^NA(Main|Module[1-4])$/.test(rawDevice.type))
        .map((rawDevice) => [
          netatmoId(rawDevice),
          rawDevice.reachable,
          rawDevice.battery_percent ?? rawDevice.battery_state,
        ]),
    );
  }

  /** Camera data the widget shows: the monitoring state per camera. */
  function camerasSignature() {
    return JSON.stringify(
      [...rawCamerasById.values()].map((rawDevice) => [netatmoId(rawDevice), rawDevice.monitoring]),
    );
  }

  /** Notify the listeners of a kind whose data signature changed. */
  function notifyOnChange(kind, signature) {
    if (signatures.get(kind) === signature) {
      return;
    }
    signatures.set(kind, signature);
    notify(kind);
  }

  function notify(kind) {
    for (const listener of updateListeners) {
      try {
        listener(kind);
      } catch (err) {
        logger.debug(`Update listener failed for ${kind}: ${err.message}`);
      }
    }
  }

  /**
   * Register a change listener (widget freshness nudges).
   * @param {(kind: 'heating'|'weather'|'cameras') => void} listener callback
   */
  function onUpdate(listener) {
    updateListeners.push(listener);
  }

  /** The degraded message currently reported (null when every API answers). */
  function getDegradedMessage() {
    return degradedMessage;
  }

  /**
   * Remember a state Gladys already holds (a command it saved itself, issue
   * #60): the next refresh publishes the module's state only if Netatmo
   * reports something else — and a later change back to the previous value
   * is not mistaken for "unchanged".
   * @param {string} featureExternalId feature external id
   * @param {number} state the state Gladys saved
   */
  function rememberState(featureExternalId, state) {
    published.set(featureExternalId, { state, at: now() });
  }

  /** Forget the dedup memory so the next refresh re-publishes every value. */
  function resetDedup() {
    published.clear();
    loadCache = null;
  }

  // --- Publish helpers -------------------------------------------------------

  /** Run `publish` in chunks, respecting the per-request cap of the host API. */
  async function publishChunked(publish, entries) {
    for (let i = 0; i < entries.length; i += MAX_ENTRIES_PER_REQUEST) {
      await publish(entries.slice(i, i + MAX_ENTRIES_PER_REQUEST));
    }
  }

  /** The created Gladys device matching a Netatmo id, if any. */
  function findGladysDevice(id) {
    const externalId = gladys.externalId(id);
    return (gladys.devices ?? []).find((device) => device.external_id === externalId);
  }

  /**
   * Build the states of one device from the declarative mapping.
   * @param {object} gladysDevice the device as known by Gladys (features)
   * @param {object} rawDevice the raw Netatmo device of this cycle
   * @param {string} [featurePrefix] external id prefix of the features: the
   *   device's, or a module grouped on it (BTicino door entry, issue #59)
   * @returns {Array<{device_feature_external_id: string, state: number}>} states
   */
  function buildDeviceStates(gladysDevice, rawDevice, featurePrefix = gladysDevice.external_id) {
    const entry = UPDATE_MAPPINGS[rawDevice.type];
    // A function builds the table from the device itself (per-person
    // features of the known-persons device, issue #57).
    const mapping = typeof entry === 'function' ? entry(rawDevice) : entry;
    if (!mapping) {
      return [];
    }
    // Stale-module detection (issue #10): Netatmo keeps returning the
    // LAST-KNOWN module values (battery, rf, measures) for a dead/offline
    // module, with `reachable: false` set. Never republish those — only the
    // room-derived values stay meaningful (fed by the other room sensors).
    const unreachable = rawDevice.reachable === false;
    const states = [];
    for (const [suffix, extractValue] of Object.entries(mapping)) {
      if (unreachable && !ROOM_DERIVED_SUFFIXES.includes(suffix)) {
        continue;
      }
      const featureExternalId = `${featurePrefix}:${suffix}`;
      const feature = (gladysDevice.features ?? []).find(
        (f) => f.external_id === featureExternalId,
      );
      if (!feature) {
        continue;
      }
      const rawValue = extractValue(rawDevice);
      if (rawValue === undefined || rawValue === null) {
        // No value in this payload: never emit an absent state (core PR #2617).
        continue;
      }
      const transform = readValues[feature.category]?.[feature.type];
      const state = transform ? transform(rawValue) : rawValue;
      if (state === undefined || state === null || Number.isNaN(state)) {
        continue;
      }
      if (awaitedStates.has(featureExternalId)) {
        if (state !== awaitedStates.get(featureExternalId)) {
          continue; // the relay has not reached the thermostat yet
        }
        awaitedStates.delete(featureExternalId);
      }
      const previous = published.get(featureExternalId);
      if (previous && previous.state === state && now() - previous.at < STATE_KEEP_ALIVE_MS) {
        continue; // unchanged and fresh: dedup
      }
      published.set(featureExternalId, { state, at: now() });
      // Text features (e.g. the Home Coach air quality level) carry a string
      // state, published as `text`.
      states.push(
        feature.category === DEVICE_FEATURE_CATEGORIES.TEXT
          ? { device_feature_external_id: featureExternalId, text: String(state) }
          : { device_feature_external_id: featureExternalId, state },
      );
    }
    return states;
  }

  /** Transport badge of one raw device (unreachable = core PR #2620 rebuild). */
  function transportOf(rawDevice) {
    return rawDevice.reachable === false ? DEVICE_TRANSPORTS.UNREACHABLE : DEVICE_TRANSPORTS.CLOUD;
  }

  /**
   * Whether the load left this device without fresh values while an API
   * family is degraded: the device is missing from the load, or it is a
   * Weather device getstationsdata should have fed and homestatus did not
   * carry (issue #33).
   */
  function isStale(rawDevice, loaded, families) {
    if (families.length === 0) {
      return false;
    }
    if (!loaded) {
      return true;
    }
    return (
      families.includes('weather') &&
      rawDevice.categoryAPI === SUPPORTED_CATEGORY_TYPE.WEATHER &&
      !rawDevice.homestatus
    );
  }

  /**
   * Publish the per-device transport badges: the devices of the load, plus
   * the known devices it missed during an outage (degraded). An entry without
   * `degraded` clears a previous degraded state. Defensive: an older Gladys
   * core without the endpoint must never crash the loop.
   */
  async function publishTransports(rawDevices) {
    const families = degradedFamilies();
    const loadedIds = new Set(rawDevices.map((rawDevice) => netatmoId(rawDevice)));
    const missed = [...knownDevices]
      .filter(([id]) => !loadedIds.has(id))
      .map(([, rawDevice]) => rawDevice);
    const entries = [
      ...rawDevices.map((rawDevice) => ({ rawDevice, loaded: true })),
      ...missed.map((rawDevice) => ({ rawDevice, loaded: false })),
    ]
      .filter(
        ({ rawDevice }) =>
          !rawDevice.not_handled && !rawDevice.apiNotConfigured && netatmoId(rawDevice),
      )
      .map(({ rawDevice, loaded }) => {
        const entry = {
          external_id: gladys.externalId(netatmoId(rawDevice)),
          transport: transportOf(rawDevice),
        };
        if (degradedMessage && isStale(rawDevice, loaded, families)) {
          entry.degraded = true;
          entry.message = degradedMessage;
        }
        return entry;
      });
    try {
      await publishChunked((chunk) => gladys.publishTransports(chunk), entries);
    } catch (err) {
      logger.debug(`publishTransports skipped (older Gladys core?): ${err.message}`);
    }
  }

  // --- Camera live stream ----------------------------------------------------

  /**
   * Resolve the live-stream enrichment of every known camera: base URL
   * (LOCAL network first, from the snapshot cache), quality read back from
   * the created device so a user edit is never overwritten.
   * @returns {Promise<Map<string, {liveUrl: string, quality: string}>>} by camera id
   */
  async function buildCameraEnrichments(config) {
    const enrichments = new Map();
    for (const [id, rawDevice] of rawCamerasById) {
      if (!HLS_CAMERA_MODULE_TYPES.includes(rawDevice.type)) {
        continue; // no HLS live stream (doorbell, Indoor Camera Advance: WebRTC only)
      }
      try {
        const baseUrl = await cameras.resolveBaseUrl(rawDevice);
        if (!baseUrl) {
          continue;
        }
        // Quality resolution: per-device param first (once the front lets
        // users edit device params), then the global configuration select.
        const qualityParam = (findGladysDevice(id)?.params ?? []).find(
          (param) => param.name === PARAMS.CAMERA_QUALITY,
        )?.value;
        const quality = CAMERA_LIVE_QUALITIES.includes(qualityParam)
          ? qualityParam
          : CAMERA_LIVE_QUALITIES.includes(config?.camera_quality)
            ? config.camera_quality
            : DEFAULT_CAMERA_LIVE_QUALITY;
        enrichments.set(id, { liveUrl: buildLiveUrl(baseUrl, quality), quality });
      } catch (err) {
        logger.debug(`Live URL resolution failed for camera ${id}: ${err.message}`);
      }
    }
    return enrichments;
  }

  // --- Discovery -------------------------------------------------------------

  /** Publish the discovered devices + transport badges for the given load. */
  async function publishDiscovery({ devices: rawDevices, partial }, config) {
    const enrichments = await buildCameraEnrichments(config);
    const convertAll = (cameraStreamParam) =>
      rawDevices
        .map((rawDevice) => convertDevice(gladys, rawDevice, enrichments, { cameraStreamParam }))
        .filter(Boolean);
    const cameraStreamParam = webRtc?.discoveryParam() ?? null;
    let devices = convertAll(cameraStreamParam);
    if (partial) {
      // publishDiscoveredDevices REPLACES the previous list: a partial load
      // would make devices vanish from the Discovery screen. Keep the last
      // complete list; badges still reflect what was loaded.
      logger.warn('Partial Netatmo load — keeping the previously published discovery list');
    } else {
      try {
        await gladys.publishDiscoveredDevices(devices);
      } catch (err) {
        // A Gladys core without the WebRTC relay (issue #70) rejects the
        // whole list over the unknown GLADYS_* param: publish it again
        // without, the doorbell and the Advance keep the still image.
        if (!cameraStreamParam || !webRtc.isParamRejection(err)) {
          throw err;
        }
        webRtc.rejectedByCore();
        devices = convertAll(null);
        await gladys.publishDiscoveredDevices(devices);
      }
      for (const [id, enrichment] of enrichments) {
        lastLiveUrls.set(id, enrichment.liveUrl);
      }
      logger.info(`Discovery published ${devices.length} Netatmo device(s)`);
    }
    await publishTransports(rawDevices);
    return devices;
  }

  /**
   * Discovery pipeline: load every raw device, publish the discovered list
   * and the transport badges.
   * @param {object} config normalized integration config
   * @returns {Promise<Array>} the published Gladys device payloads
   */
  async function syncDiscovery(config) {
    return publishDiscovery(await loadWholeAccount(config), config);
  }

  // --- Camera images ---------------------------------------------------------

  /**
   * Refresh the dashboard image of every created camera (external counterpart
   * of the core updateCameraImage): snapshot fetched local-first, published
   * through POST /camera/image. Failures are logged and never abort the cycle.
   */
  async function refreshCameraImages() {
    let changed = false;
    for (const [id, rawDevice] of rawCamerasById) {
      const externalId = gladys.externalId(id);
      const hasCameraFeature = (findGladysDevice(id)?.features ?? []).some(
        (f) => f.external_id === `${externalId}:camera`,
      );
      if (!hasCameraFeature) {
        continue; // not created by the user (yet), or created before the camera feature shipped
      }
      try {
        const image = await cameras.getImage(rawDevice);
        if (image) {
          changed = changed || lastImages.get(id) !== image;
          lastImages.set(id, image);
          await gladys.publishCameraImage(externalId, image);
        }
      } catch (err) {
        logger.warn(`Camera image refresh failed for ${id}: ${err.message}`);
      }
    }
    if (changed) {
      // New snapshots: the cameras widget shows them under new image keys.
      notify('cameras');
    }
  }

  /** Fetch a fresh on-demand snapshot, loading the account when needed. */
  async function fetchFreshSnapshot(config, device, id) {
    if (!rawCamerasById.has(id)) {
      await refreshValues(config);
    }
    const rawDevice = rawCamerasById.get(id);
    if (!rawDevice) {
      throw new Error(`Camera ${device.external_id} is unknown to the Netatmo account`);
    }
    const image = await cameras.getImage(rawDevice);
    if (!image) {
      throw new Error(`Camera ${device.external_id} did not return a snapshot`);
    }
    return image;
  }

  /**
   * On-demand snapshot for the SDK getImage command (user opens the camera
   * in Gladys). Bounded under the command ack window: when the fresh snapshot
   * cannot land in time (cold start, slow LAN resolution), the last published
   * image is served instead of an error.
   * @param {object} config normalized integration config
   * @param {object} device the Gladys device of the command
   * @returns {Promise<string>} `image/jpg;base64,...` string
   */
  async function getCameraSnapshot(config, device) {
    const id = device.external_id.replace(gladys.externalId(''), '');
    try {
      const image = await withTimeout(
        fetchFreshSnapshot(config, device, id),
        ON_DEMAND_SNAPSHOT_BUDGET_MS,
        `Camera ${device.external_id} snapshot timed out`,
      );
      lastImages.set(id, image);
      return image;
    } catch (err) {
      const fallback = lastImages.get(id);
      if (fallback) {
        logger.warn(
          `On-demand snapshot failed for ${id} (${err.message}) — serving the last image`,
        );
        return fallback;
      }
      throw err;
    }
  }

  // --- Refresh loop ----------------------------------------------------------

  /**
   * One refresh cycle (single-flight, like the core refreshNetatmoValues):
   * load every raw device and publish the states of the devices the user
   * created in Gladys.
   * @param {object} config normalized integration config
   * @param {{homeIds?: string[]|null, fresh?: boolean}} [scope] what to read
   *   again; a regular cycle when absent
   * @returns {Promise<number>} number of states published
   */
  function refreshValues(config, scope) {
    if (refreshInFlight) {
      return refreshInFlight;
    }
    refreshInFlight = (async () => {
      const load = await loadAccountCached(config, scope);
      const rawDevices = load.devices;
      const states = [];
      for (const rawDevice of rawDevices) {
        const id = netatmoId(rawDevice);
        if (!id || rawDevice.not_handled) {
          continue;
        }
        const gladysDevice = findGladysDevice(id);
        if (!gladysDevice) {
          continue; // not created by the user (yet)
        }
        states.push(...buildDeviceStates(gladysDevice, rawDevice));
        // Modules grouped on a BTicino gateway (issue #59): their own table,
        // id and reachability — nothing from behind an unreachable gateway.
        for (const module of rawDevice.grouped_modules ?? []) {
          const moduleId = netatmoId(module);
          if (moduleId) {
            const reachable = rawDevice.reachable === false ? false : module.reachable;
            states.push(
              ...buildDeviceStates(
                gladysDevice,
                { ...module, reachable },
                gladys.externalId(moduleId),
              ),
            );
          }
        }
      }
      if (states.length > 0) {
        await publishChunked((chunk) => gladys.publishStates(chunk), states);
      }
      await refreshCameraImages();
      // Live stream upkeep (core PR #2625): when a camera's live URL moved
      // (VPN rotation, local/VPN switch, user-edited quality), re-publish the
      // discovery so the framework upserts the CAMERA_URL param of the
      // created device — read by the core rtsp-camera service.
      const enrichments = await buildCameraEnrichments(config);
      const liveUrlChanged = [...enrichments].some(
        ([id, enrichment]) => lastLiveUrls.get(id) !== enrichment.liveUrl,
      );
      if (liveUrlChanged) {
        logger.info('Camera live URL changed — re-publishing the discovery to refresh CAMERA_URL');
        await publishDiscovery(load, config);
      } else {
        await publishTransports(rawDevices);
      }
      // Momentary detections from getevents (the webhook fallback): last, so
      // the polled states are never delayed by it. Never throws. Regular
      // cycles only: a command or a webhook event brings no other detection.
      if (eventsPoll && !scope) {
        await eventsPoll.poll(config, getHomes());
      }
      logger.debug(`Refresh cycle published ${states.length} state(s)`);
      return states.length;
    })();
    return refreshInFlight.finally(() => {
      refreshInFlight = null;
    });
  }

  /**
   * Refresh right now from a FRESH homestatus (after a command whose effect
   * the next 120 s cycle would otherwise show late): the burst cache is
   * bypassed, and a cycle already in flight — started before the command —
   * is awaited first so it cannot hide the new state. The callers waiting for
   * the same cycle share one refresh, of all the homes they need.
   * @param {object} config normalized integration config
   * @param {{homeIds?: string[]|null}} [scope] the homes to read again, every
   *   home by default
   * @returns {Promise<number>} number of states published
   */
  function refreshNow(config, { homeIds = null } = {}) {
    if (queuedRefresh) {
      queuedRefresh.config = config;
      queuedRefresh.homeIds =
        queuedRefresh.homeIds && homeIds
          ? [...new Set([...queuedRefresh.homeIds, ...homeIds])]
          : null;
      return queuedRefresh.promise;
    }
    const request = { config, homeIds };
    queuedRefresh = request;
    request.promise = (async () => {
      while (refreshInFlight) {
        await refreshInFlight.catch(() => {});
      }
      queuedRefresh = null;
      loadCache = null;
      return refreshValues(request.config, { homeIds: request.homeIds, fresh: true });
    })();
    return request.promise;
  }

  /**
   * Refresh what webhook events are about (webhooks.js handleEvent).
   * @param {object} config normalized integration config
   * @param {{homeIds: string[]|null, topology: boolean, state: boolean}} what
   *   the homes whose state changed (null: unknown, every home), whether the
   *   homes themselves changed; without `state`, only the camera snapshots
   * @returns {Promise<void>}
   */
  async function refreshForEvents(config, { homeIds, topology, state }) {
    if (topology) {
      reads.invalidate(PACED_READS.HOMES);
    }
    if (state) {
      await refreshNow(config, { homeIds });
    } else {
      await refreshCameraImages();
    }
  }

  /**
   * Start the periodic refresh loop (immediate first cycle, every endpoint
   * read: the account or the configuration may have changed).
   */
  function start(config) {
    stop();
    reads.invalidate();
    const run = () =>
      refreshValues(config).catch((err) =>
        logger.error(`Netatmo value refresh failed: ${err.message}`),
      );
    run();
    refreshTimer = setInterval(run, refreshIntervalMs);
    refreshTimer.unref?.();
  }

  /** Cancel the pending one-shot refreshes (all of them, or one key). */
  function clearDelayedRefresh(key) {
    for (const [timerKey, timer] of delayedRefreshTimers) {
      if (key === undefined || key === timerKey) {
        clearTimeout(timer);
        delayedRefreshTimers.delete(timerKey);
      }
    }
  }

  /**
   * Arm ONE refresh after `delayMs` (a shutter command moves a motor for a
   * few dozen seconds; a Legrand brightness slider sends a burst of
   * commands): commands in a row re-arm the same timer instead of stacking
   * API loads. Each key has its own timer, so a quick refresh never cancels
   * the later one a shutter needs.
   * @param {object} config normalized integration config
   * @param {number} [delayMs] delay before the refresh
   * @param {string} [key] which pending refresh to re-arm
   */
  function scheduleRefresh(config, delayMs = SHUTTER_REFRESH_DELAY_MS, key = 'shutter') {
    clearDelayedRefresh(key);
    const timer = setTimeout(() => {
      delayedRefreshTimers.delete(key);
      // A fresh load: a cycle or a burst-cached load predating the command
      // would not show its effect.
      refreshNow(config).catch((err) =>
        logger.error(`Netatmo value refresh failed: ${err.message}`),
      );
    }, delayMs);
    timer.unref?.();
    delayedRefreshTimers.set(key, timer);
  }

  /**
   * Re-read the account on the THERMOSTAT_REFRESH_DELAYS_MS ladder, each step
   * from a fresh load. With `expected` (a setpoint command), the old value is
   * held back meanwhile and the ladder stops once Netatmo reports the
   * commanded one; past the last step, the next load publishes whatever
   * Netatmo reports (a setpoint it did not apply shows again). Without it (an
   * Energy event, new value unknown), the whole ladder runs. Arming a key
   * again restarts its ladder.
   * @param {object} config normalized integration config
   * @param {string} key which ladder to (re)arm
   * @param {object} [options] what the ladder is for
   * @param {string} [options.featureExternalId] the commanded feature
   * @param {number} [options.state] the commanded state
   * @param {string} [options.homeId] the only home to read again
   * @param {boolean} [options.topology] the schedules of the homes changed too
   */
  function scheduleThermostatRefreshes(
    config,
    key,
    { featureExternalId, state, homeId, topology = false } = {},
  ) {
    const expected = featureExternalId ? { featureExternalId, state } : null;
    if (topology) {
      reads.invalidate(PACED_READS.HOMES);
    }
    clearDelayedRefresh(key);
    const generation = (ladderGenerations.get(key) ?? 0) + 1;
    ladderGenerations.set(key, generation);
    const current = () => ladderGenerations.get(key) === generation;
    if (expected) {
      awaitedStates.set(expected.featureExternalId, expected.state);
    }
    const step = (index) => {
      const timer = setTimeout(async () => {
        delayedRefreshTimers.delete(key);
        try {
          await refreshNow(config, { homeIds: homeId ? [homeId] : null });
        } catch (err) {
          logger.warn(`Netatmo thermostat refresh failed: ${err.message}`);
        }
        if (!current()) {
          return; // superseded by a newer command, or stopped
        }
        if (expected && !awaitedStates.has(expected.featureExternalId)) {
          logger.debug(`${expected.featureExternalId} confirmed by Netatmo`);
          return;
        }
        if (index + 1 < thermostatRefreshDelaysMs.length) {
          step(index + 1);
          return;
        }
        if (expected) {
          logger.info(
            `${expected.featureExternalId}: Netatmo still reports another value — published at the next cycle`,
          );
          awaitedStates.delete(expected.featureExternalId);
          published.delete(expected.featureExternalId);
        }
      }, thermostatRefreshDelaysMs[index]);
      timer.unref?.();
      delayedRefreshTimers.set(key, timer);
    };
    step(0);
  }

  /** Stop the periodic refresh loop (and any pending one-shot refresh). */
  function stop() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    clearDelayedRefresh();
    ladderGenerations.clear();
    awaitedStates.clear();
  }

  /**
   * Homes summaries of the last account load (see discovery summarizeHome).
   * @returns {Array<object>} one entry per homesdata home
   */
  function getHomes() {
    return [...homesById.values()];
  }

  /**
   * Last raw Netatmo payload of a device (see rawDevicesById).
   * @param {string} id Netatmo id
   * @returns {object|undefined} the raw device
   */
  function getRawDevice(id) {
    return rawDevicesById.get(id);
  }

  /**
   * Patch the room of the last raw payloads (issue #77): after a room command
   * Netatmo acknowledged, every module of that room sees the new value until
   * the next load replaces the payloads.
   * @param {string} homeId Netatmo home id
   * @param {string} roomId Netatmo room id
   * @param {object} patch room fields to overwrite, e.g. `{therm_setpoint_mode: 'off'}`
   */
  function patchRoom(homeId, roomId, patch) {
    for (const rawDevice of rawDevicesById.values()) {
      if (rawDevice.home === homeId && rawDevice.room?.id === roomId) {
        Object.assign(rawDevice.room, patch);
      }
    }
  }

  /**
   * Forget the last published state of a feature (issue #77): Gladys saved
   * the value of a command itself, so the next load must publish what Netatmo
   * reports even when it matches what this loop published before the command.
   * @param {string} featureExternalId feature external id
   */
  function forgetPublished(featureExternalId) {
    published.delete(featureExternalId);
  }

  /**
   * The account as the last load saw it, for the "Device diagnostic" report:
   * every endpoint read again, unless a load just ran.
   * @param {object} config normalized integration config
   * @returns {Promise<object>} loadAccount result
   */
  function getAccount(config) {
    return loadWholeAccount(config);
  }

  /** The last account load (with its time `at`), null before the first one. */
  function getLastLoad() {
    return lastLoad;
  }

  /**
   * Health of the API families and of the last load (diagnostic report).
   * @returns {{lastLoadAt: number|null, partial: boolean|null, degraded: string|null,
   *   families: Array<{family: string, lastSuccessAt: number|null, failures: number}>}}
   */
  function getHealth() {
    const families = new Set([...lastSuccessAt.keys(), ...failedLoads.keys()]);
    // The getevents poll (once it ran): its own family, never degraded.
    const events = eventsPoll?.getHealth() ?? null;
    return {
      lastLoadAt: lastLoad?.at ?? null,
      partial: lastLoad ? lastLoad.partial : null,
      degraded: degradedMessage?.en ?? null,
      families: [
        ...[...families].map((family) => ({
          family,
          lastSuccessAt: lastSuccessAt.get(family) ?? null,
          failures: failedLoads.get(family) ?? 0,
        })),
        ...(events ? [events] : []),
      ],
    };
  }

  /**
   * Last image published (or served on demand) for a camera.
   * @param {string} id Netatmo camera id
   * @returns {string|undefined} `image/jpg;base64,...` string
   */
  function getCameraImage(id) {
    return lastImages.get(id);
  }

  return {
    syncDiscovery,
    refreshValues,
    refreshNow,
    refreshForEvents,
    getHomes,
    getRawDevice,
    patchRoom,
    forgetPublished,
    getAccount,
    getLastLoad,
    getHealth,
    getCameraImage,
    onUpdate,
    scheduleRefresh,
    scheduleThermostatRefreshes,
    getCameraSnapshot,
    getDegradedMessage,
    rememberState,
    resetDedup,
    start,
    stop,
  };
}
