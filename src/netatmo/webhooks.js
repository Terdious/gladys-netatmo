// -----------------------------------------------------------------------------
// Gladys Plus webhooks (issue #5, SDK 0.9.0 contract B.17).
//
// A local Gladys is not reachable from the Internet, so Netatmo events cannot
// hit it directly. Gladys Plus relays them: the SDK gives us a public URL
// (getWebhooks), we register it at Netatmo (addwebhook), and Netatmo POSTs its
// events to it — relayed to onWebhook.
//
// Doctrine "trigger, not data": events arrive duplicated, late or out of order,
// and their payloads are partial — a webhook event only TRIGGERS a refresh
// through the Netatmo API (the poll stays the source of truth), it is never
// applied as a state. A burst of events is debounced into a single refresh, of
// the homes the events are about, and two refreshes keep a minimum spacing
// (issue #89): an event never costs the calls of a full account load.
//
// Availability degrades cleanly: no Gladys Plus linked (getWebhooks.available
// false), or an older core without the endpoint → we stay on poll only.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';

import { WEBHOOK_KEY, WEBHOOK_DEBOUNCE_MS, WEBHOOK_MIN_SPACING_MS } from './constants.js';

const logger = createLogger({ name: 'netatmo-webhooks' });

/**
 * Create the webhook engine.
 * @param {object} deps dependencies
 * @param {object} deps.gladys SDK instance (getWebhooks)
 * @param {object} deps.client Netatmo API client (addWebhook/dropWebhook)
 * @param {(what: {homeIds: string[]|null, topology: boolean, state: boolean})
 *   => Promise<void>} deps.refresh refresh triggered by the events (see handleEvent)
 * @param {number} [deps.debounceMs] debounce window (tests)
 * @param {{setTimeout: Function, clearTimeout: Function}} [deps.timers] injectable timers (tests)
 * @param {() => number} [deps.now] clock (tests)
 */
export function createWebhooks({
  gladys,
  client,
  refresh,
  debounceMs = WEBHOOK_DEBOUNCE_MS,
  timers = { setTimeout, clearTimeout },
  now = Date.now,
}) {
  let debounceTimer = null;
  // When the armed refresh runs, and what it covers.
  let dueAt = null;
  let pending = null;
  let lastRefreshAt = -Infinity;
  let registered = false;
  // URL handed to Netatmo by the last successful registration.
  let registeredUrl = null;

  /**
   * (Re)register the relay URL at Netatmo. Best effort: called on every
   * successful connection and whenever the Gladys Plus availability changes.
   * @returns {Promise<boolean>} true when the webhook is registered
   */
  async function register() {
    let info;
    try {
      info = await gladys.getWebhooks();
    } catch (err) {
      // Older Gladys core without the webhook relay: poll only.
      logger.debug(`getWebhooks unavailable (older core?): ${err.message}`);
      return false;
    }
    if (!info || !info.available) {
      logger.debug('Gladys Plus not linked — webhooks unavailable, staying on poll only');
      registered = false;
      return false;
    }
    const events = (info.webhooks ?? []).find((webhook) => webhook.key === WEBHOOK_KEY);
    if (!events || !events.url) {
      logger.warn(`No "${WEBHOOK_KEY}" webhook returned by Gladys — staying on poll only`);
      return false;
    }
    try {
      await client.addWebhook(events.url);
      registered = true;
      registeredUrl = events.url;
      logger.info('Netatmo webhook registered — events will trigger an immediate refresh');
      return true;
    } catch (err) {
      logger.warn(`Netatmo addwebhook failed (${err.message}) — staying on poll only`);
      return false;
    }
  }

  /** Run the armed refresh with everything the events asked for. */
  async function run() {
    const what = pending;
    debounceTimer = null;
    pending = null;
    lastRefreshAt = now();
    try {
      await refresh({
        homeIds: what.homeIds ? [...what.homeIds] : null,
        topology: what.topology,
        state: what.state,
      });
    } catch (err) {
      logger.warn(`Webhook-triggered refresh failed: ${err.message}`);
    }
  }

  /**
   * Handle one relayed webhook event: debounce a refresh (never apply the
   * payload). The events arriving before it runs join it; the most urgent one
   * decides when. Fire-and-forget mode — the resolved value is ignored.
   * @param {object} [need] what the event needs (events.js refreshNeedOf)
   * @param {string} [need.homeId] the home concerned, every home when unknown
   * @param {boolean} [need.topology] the homes themselves changed (homesdata)
   * @param {boolean} [need.state] an API state changed (false: only the camera
   *   snapshots have something new)
   * @param {number} [need.minSpacingMs] minimum delay since the last refresh
   */
  function handleEvent({
    homeId,
    topology = false,
    state = true,
    minSpacingMs = WEBHOOK_MIN_SPACING_MS,
  } = {}) {
    pending ??= { homeIds: new Set(), topology: false, state: false };
    pending.topology ||= topology;
    if (state) {
      pending.state = true;
      if (!homeId) {
        pending.homeIds = null;
      }
      pending.homeIds?.add(homeId);
    }
    const at = Math.max(now() + debounceMs, lastRefreshAt + minSpacingMs);
    if (debounceTimer) {
      if (dueAt <= at) {
        return; // a refresh is already scheduled for this burst
      }
      timers.clearTimeout(debounceTimer);
    }
    dueAt = at;
    debounceTimer = timers.setTimeout(run, at - now());
  }

  /** Cancel a pending debounced refresh (on disconnect / shutdown). */
  function stop() {
    if (debounceTimer) {
      timers.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pending = null;
  }

  /** Best-effort drop of the Netatmo webhook (only when one was registered). */
  async function drop() {
    if (!registered) {
      return;
    }
    try {
      await client.dropWebhook();
      registered = false;
      logger.info('Netatmo webhook dropped');
    } catch (err) {
      logger.debug(`Netatmo dropwebhook failed (ignored): ${err.message}`);
    }
  }

  /**
   * Compare the URL Netatmo holds for the application with ours (Device
   * diagnostic). Never throws.
   * @returns {Promise<{ours: string|null, atNetatmo: string[]|null,
   *   matches: boolean, error: string|null}>} the check
   */
  async function check() {
    try {
      const atNetatmo = await client.listWebhooks();
      return {
        ours: registeredUrl,
        atNetatmo,
        matches: Boolean(registeredUrl) && atNetatmo.includes(registeredUrl),
        error: null,
      };
    } catch (err) {
      return { ours: registeredUrl, atNetatmo: null, matches: false, error: err.message };
    }
  }

  return { register, handleEvent, stop, drop, check, isRegistered: () => registered };
}
