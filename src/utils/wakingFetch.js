'use strict';

/**
 * fetch() for the Backup Genie service, which may be asleep.
 *
 * On Railway's free plan the service sleeps after a few idle minutes. The first
 * request wakes it, and while it boots the proxy in front answers 502 (or 503,
 * or the connection drops). Those answers mean the request never reached our
 * code, so it is safe to send again. Anything else -- a 4xx, a 500 from the app
 * itself, a success -- is returned at once.
 *
 * Waits 1, 2, 4, 8 s between tries: a cold boot takes a few seconds, and a
 * service that is still down after ~15 s is down, not asleep.
 */

const WAKE_STATUSES = new Set([502, 503, 504]);
const DEFAULT_DELAYS_MS = [1000, 2000, 4000, 8000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function wakingFetch(url, init = {}, {
  fetchImpl = globalThis.fetch,
  delaysMs = DEFAULT_DELAYS_MS,
  timeoutMs = 20000,
  onRetry = () => {},
} = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    if (attempt > 0) {
      onRetry({ attempt, reason: lastError ? lastError.message : 'waking' });
      await sleep(delaysMs[attempt - 1]);
    }
    let response;
    try {
      response = await fetchImpl(url, { ...init, signal: init.signal || AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!WAKE_STATUSES.has(response.status) || attempt === delaysMs.length) return response;
    lastError = new Error(`service answered ${response.status} while waking`);
  }
  throw lastError;
}

module.exports = { wakingFetch, WAKE_STATUSES };
