'use strict';

const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');

/**
 * Opt-in usage telemetry, linked to the tenant and the signed-in person.
 *
 * Nothing is recorded until the user says yes, and the privacy policy lists
 * every field below. That promise is kept here, not at the call sites:
 *
 *  - Only events named in EVENTS are accepted, and only their declared fields.
 *  - No field takes free text. Strings must be one of a fixed list or match a
 *    version pattern, so a file path, folder name, email address, hostname or
 *    Drive id has nowhere to go even if a caller passes one.
 *  - Sizes and counts are sent as ranges, not exact values.
 *  - Errors are reduced to a category; their messages contain paths.
 *  - Every event names its tenant: a business's account ID, or "consumer",
 *    which all individual installs share.
 *  - Once someone signs in, events carry their person ID: a random UUID the
 *    control plane issues for this purpose, never their email, name or Google
 *    account number. Until then the person is the install.
 *  - The install id is a random UUID of its own, never the device id sent at
 *    sign-in.
 *
 * Events are appended to a queue on disk as they happen (so a crash is still
 * reported on the next launch) and sent in batches. Turning telemetry off
 * deletes the queue and the install id.
 *
 * This file does not require Electron, so the tests drive it with plain Node.
 */

const ERROR_CATEGORIES = [
  'network', 'timeout', 'auth', 'permission', 'quota', 'not_found', 'disk', 'cancelled', 'conflict', 'unknown',
];
const ORIGINS = ['manual', 'scheduled', 'tray', 'catch-up', 'wizard', 'other'];
const STORAGE_TYPES = ['google_drive', 'local', 's3', 'azure_blob', 'managed', 'smb', 'none', 'other'];
const PROCESSES = ['main', 'renderer', 'child'];

const SIZE_BUCKETS = ['0', '<1MB', '1-100MB', '100MB-1GB', '1-10GB', '10-100GB', '>100GB'];
const COUNT_BUCKETS = ['0', '1', '2-5', '6-20', '21-100', '101-1k', '1k-10k', '>10k'];

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,20})?$/;
// Basename and line of a frame inside our own code, e.g. "main.js:884".
const FRAME = /^[A-Za-z0-9_.-]{1,60}\.(?:js|jsx|cjs|mjs):\d{1,6}$/;
// Constructor names of built-in errors, e.g. "TypeError".
const ERROR_NAME = /^[A-Z][A-Za-z]{0,40}$/;
const SHORT_TOKEN = /^[a-z][a-z0-9_-]{0,40}$/;
// A business's account ID on the control plane, e.g. "install-001". No "@",
// spaces or slashes, so an email address or a path is refused.
const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// The random person ID the control plane issues; never the Google account id.
const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Every individual (B2C) install, and any install with no account ID, shares it.
const CONSUMER_TENANT = 'consumer';

const field = {
  bool: { check: (v) => typeof v === 'boolean' },
  int: { check: (v) => Number.isInteger(v) && v >= -1e9 && v <= 1e12 },
  oneOf: (values) => ({ check: (v) => values.includes(v) }),
  size: { bucket: 'size' },
  count: { bucket: 'count' },
  version: { check: (v) => typeof v === 'string' && VERSION.test(v) },
  frame: { check: (v) => typeof v === 'string' && FRAME.test(v) },
  errorName: { check: (v) => typeof v === 'string' && ERROR_NAME.test(v) },
  // Electron's own reason codes ("crashed", "oom", "killed"...).
  token: { check: (v) => typeof v === 'string' && SHORT_TOKEN.test(v) },
};

const runFields = {
  origin: field.oneOf(ORIGINS),
  storage_type: field.oneOf(STORAGE_TYPES),
  duration_s: field.int,
  bytes: field.size,
  files: field.count,
  exit_code: field.int,
  error_category: field.oneOf(ERROR_CATEGORIES),
};

/** Every event the app can send, and every field each one may carry. */
const EVENTS = {
  telemetry_opted_in: {},
  app_started: {
    days_since_install: field.int,
    launched_hidden: field.bool,
    sources: field.count,
    storage_type: field.oneOf(STORAGE_TYPES),
    scheduler_enabled: field.bool,
    signed_in: field.bool,
  },
  app_active: { sources: field.count, scheduler_enabled: field.bool },
  app_updated: { from_version: field.version },
  sign_in_completed: {},
  sign_in_failed: { error_category: field.oneOf(ERROR_CATEGORIES) },
  sign_in_cancelled: {},
  signed_out: {},
  storage_connected: { storage_type: field.oneOf(STORAGE_TYPES) },
  storage_connect_failed: { storage_type: field.oneOf(STORAGE_TYPES), exit_code: field.int },
  sources_changed: { sources: field.count, added: field.int, removed: field.int },
  onboarding_completed: { sources: field.count, storage_type: field.oneOf(STORAGE_TYPES) },
  backup_completed: { ...runFields, first_backup: field.bool, minutes_since_install: field.int },
  backup_failed: runFields,
  restore_completed: runFields,
  restore_failed: runFields,
  update_downloaded: { to_version: field.version },
  update_failed: { error_category: field.oneOf(ERROR_CATEGORIES) },
  app_crashed: {
    process: field.oneOf(PROCESSES),
    kind: field.token,
    reason: field.token,
    error_name: field.errorName,
    frame: field.frame,
    exit_code: field.int,
  },
};

function sizeBucket(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0';
  const MB = 1024 * 1024;
  const GB = 1024 * MB;
  if (n < MB) return '<1MB';
  if (n < 100 * MB) return '1-100MB';
  if (n < GB) return '100MB-1GB';
  if (n < 10 * GB) return '1-10GB';
  if (n < 100 * GB) return '10-100GB';
  return '>100GB';
}

function countBucket(count) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n === 1) return '1';
  if (n <= 5) return '2-5';
  if (n <= 20) return '6-20';
  if (n <= 100) return '21-100';
  if (n <= 1000) return '101-1k';
  if (n <= 10000) return '1k-10k';
  return '>10k';
}

/** Reduces an error (or its message) to one of ERROR_CATEGORIES. */
function classifyError(error) {
  const text = String((error && (error.code ? `${error.code} ${error.message}` : error.message)) || error || '').toLowerCase();
  if (!text) return 'unknown';
  if (/cancel/.test(text)) return 'cancelled';
  if (/timed? ?out|etimedout|esockettimedout/.test(text)) return 'timeout';
  if (/enotfound|econnrefused|econnreset|eai_again|network|fetch failed|could not be reached|socket hang up|offline/.test(text)) return 'network';
  if (/invalid_grant|unauthori[sz]ed|\b401\b|token.*(expired|revoked)|not signed in|sign.?in|not connected|connect google|authori[sz]e/.test(text)) return 'auth';
  if (/quota|storagequotaexceeded|over.?quota|rate.?limit|\b429\b/.test(text)) return 'quota';
  if (/eacces|eperm|permission|forbidden|\b403\b|access is denied/.test(text)) return 'permission';
  if (/enospc|disk full|no space/.test(text)) return 'disk';
  if (/enoent|not found|\b404\b/.test(text)) return 'not_found';
  if (/conflict|\b409\b/.test(text)) return 'conflict';
  return 'unknown';
}

/** The innermost stack frame that is our own code, as "file.js:line". */
function appFrame(error) {
  const stack = String((error && error.stack) || '');
  for (const line of stack.split('\n').slice(1)) {
    if (/node_modules|node:internal|electron\/js2c|<anonymous>/.test(line)) continue;
    const match = line.match(/([^\\/()\s]+\.(?:js|jsx|cjs|mjs)):(\d+)(?::\d+)?\)?\s*$/);
    if (match) {
      const frame = `${match[1]}:${match[2]}`;
      if (FRAME.test(frame)) return frame;
    }
  }
  return undefined;
}

function errorName(error) {
  const name = error && (error.name || (error.constructor && error.constructor.name));
  return typeof name === 'string' && ERROR_NAME.test(name) ? name : undefined;
}

/**
 * Keeps only the declared fields of a known event, in their declared form.
 * Returns null for an event that is not in EVENTS.
 */
function sanitize(name, props = {}) {
  const schema = Object.prototype.hasOwnProperty.call(EVENTS, name) ? EVENTS[name] : null;
  if (!schema) return null;
  const clean = {};
  for (const [key, rule] of Object.entries(schema)) {
    if (!props || props[key] === undefined || props[key] === null) continue;
    const value = props[key];
    if (rule.bucket === 'size') {
      if (SIZE_BUCKETS.includes(value)) clean[key] = value;
      else if (typeof value === 'number') clean[key] = sizeBucket(value);
    } else if (rule.bucket === 'count') {
      if (COUNT_BUCKETS.includes(value)) clean[key] = value;
      else if (typeof value === 'number') clean[key] = countBucket(value);
    } else if (rule.check(value)) {
      clean[key] = value;
    }
  }
  return clean;
}

/** Sends a batch to PostHog's capture API. No person profiles, no GeoIP. */
class PostHogSink {
  constructor({ host, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
    this.host = String(host || '').replace(/\/$/, '');
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get ready() {
    return !!(this.host && this.apiKey && this.fetch);
  }

  async send(events) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetch(`${this.host}/batch/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: this.apiKey,
          batch: events.map((event) => ({
            // Events queued before uuids were added have none; PostHog makes one.
            ...(event.uuid ? { uuid: event.uuid } : {}),
            event: event.event,
            timestamp: event.timestamp,
            properties: {
              ...event.properties,
              distinct_id: event.distinctId,
              $process_person_profile: false,
              $geoip_disable: true,
              $lib: 'backup-genie-desktop',
            },
          })),
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`telemetry upload refused with ${response.status}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

class Telemetry {
  /**
   * @param {object} options
   * @param {string} options.dataDir     where the queue and install id live
   * @param {object} options.sink        { ready, send(events) }
   * @param {object} options.context     fields added to every event (app_version, os...)
   * @param {boolean} [options.enabled]  the user's consent
   * @param {boolean} [options.allowSend] false in development builds
   */
  constructor({ dataDir, sink, context = {}, enabled = false, allowSend = true, maxQueue = 1000, now = () => new Date(), log = () => {} }) {
    this.queueFile = path.join(dataDir, 'telemetry-queue.jsonl');
    // A batch being uploaded. It stays on disk until the upload succeeds, so a
    // process that quits or dies mid-upload sends it on the next launch.
    this.sendingFile = path.join(dataDir, 'telemetry-sending.jsonl');
    this.stateFile = path.join(dataDir, 'telemetry-state.json');
    this.sink = sink;
    this.context = sanitizeContext(context);
    this.enabled = !!enabled;
    this.allowSend = allowSend;
    this.maxQueue = maxQueue;
    this.now = now;
    this.log = log;
    this.flushing = null;
    this.identity = { tenantId: CONSUMER_TENANT, personId: null };
  }

  /**
   * Who the events are about: the tenant (a business's account ID, or the one
   * shared consumer tenant) and the signed-in person. Values that do not look
   * like an ID are dropped, so an email or a name cannot get through here.
   */
  setIdentity({ tenantId, personId } = {}) {
    this.identity = {
      tenantId: typeof tenantId === 'string' && TENANT_ID.test(tenantId) ? tenantId : CONSUMER_TENANT,
      personId: typeof personId === 'string' && PERSON_ID.test(personId) ? personId : null,
    };
    return this.identity;
  }

  /** Recording happens only with consent and somewhere to send it. */
  get active() {
    return this.enabled && !!(this.sink && this.sink.ready);
  }

  readState() {
    try {
      return fs.readJsonSync(this.stateFile);
    } catch {
      return {};
    }
  }

  writeState(patch) {
    const next = { ...this.readState(), ...patch };
    fs.ensureDirSync(path.dirname(this.stateFile));
    fs.writeJsonSync(this.stateFile, next, { spaces: 2 });
    return next;
  }

  /** The random install id, created the first time it is needed. */
  installId() {
    const state = this.readState();
    if (state.installId) return state;
    return this.writeState({ installId: crypto.randomUUID(), installedAt: this.now().toISOString() });
  }

  /**
   * Applies a consent decision. Saying no deletes everything queued and the
   * install id, so a later yes starts as a new, unlinked install.
   */
  setEnabled(enabled) {
    const was = this.enabled;
    this.enabled = !!enabled;
    if (!this.enabled) {
      fs.removeSync(this.queueFile);
      fs.removeSync(this.sendingFile);
      fs.removeSync(this.stateFile);
      return;
    }
    if (!was) this.track('telemetry_opted_in');
  }

  /**
   * Records an event. Synchronous, so an event recorded just before the
   * process dies is on disk for the next launch. Never throws.
   */
  track(name, props = {}) {
    try {
      if (!this.active) return false;
      const properties = sanitize(name, props);
      if (!properties) {
        this.log(`Telemetry: dropped unknown event "${name}".`);
        return false;
      }
      const { installId } = this.installId();
      const { tenantId, personId } = this.identity;
      const event = {
        // PostHog keeps one event per uuid, so a batch sent again after a
        // quit mid-upload is not counted twice.
        uuid: crypto.randomUUID(),
        event: name,
        // PostHog's "person": the signed-in person, or this install until then.
        distinctId: personId || installId,
        timestamp: this.now().toISOString(),
        properties: {
          ...this.context,
          ...properties,
          tenant_id: tenantId,
          tenant_type: tenantId === CONSUMER_TENANT ? 'consumer' : 'business',
          install_id: installId,
          ...(personId ? { person_id: personId } : {}),
        },
      };
      fs.ensureDirSync(path.dirname(this.queueFile));
      // The leading newline closes off a line torn by an earlier crash, which
      // would otherwise swallow this event too. readQueue skips blank lines.
      fs.appendFileSync(this.queueFile, `\n${JSON.stringify(event)}\n`);
      return true;
    } catch (error) {
      this.log(`Telemetry: could not record "${name}": ${error.message}`);
      return false;
    }
  }

  readQueue() {
    return readEvents(this.queueFile);
  }

  /** Sends what is queued. Kept on disk until it is sent; capped at maxQueue. */
  async flush() {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      if (!this.active || !this.allowSend) return { sent: 0 };
      // A batch left by a process that quit mid-upload goes first.
      let events = [...readEvents(this.sendingFile), ...this.readQueue()];
      if (!events.length) return { sent: 0 };
      if (events.length > this.maxQueue) events = events.slice(-this.maxQueue);
      // Move the batch out of the queue before sending, so events recorded
      // during the upload are not lost when the queue is rewritten. Moved, not
      // deleted: quitting does not wait for the upload, and the batch must
      // survive that.
      writeEvents(this.sendingFile, events);
      fs.removeSync(this.queueFile);
      try {
        for (let i = 0; i < events.length; i += 100) await this.sink.send(events.slice(i, i + 100));
        fs.removeSync(this.sendingFile);
        return { sent: events.length };
      } catch (error) {
        const kept = [...events, ...this.readQueue()].slice(-this.maxQueue);
        writeEvents(this.queueFile, kept);
        fs.removeSync(this.sendingFile);
        this.log(`Telemetry: upload failed, ${kept.length} event(s) kept for later (${classifyError(error)}).`);
        return { sent: 0, error };
      }
    })();
    try {
      return await this.flushing;
    } finally {
      this.flushing = null;
    }
  }
}

function writeEvents(file, events) {
  fs.ensureDirSync(path.dirname(file));
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}

function readEvents(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A line torn by a crash mid-write is skipped, not fatal.
    }
  }
  return events;
}

function sanitizeContext(context) {
  const clean = {};
  if (VERSION.test(String(context.app_version || ''))) clean.app_version = context.app_version;
  if (['win32', 'linux', 'darwin'].includes(context.os)) clean.os = context.os;
  // Windows build numbers (10.0.26300) identify an OS release, not a person.
  if (/^\d{1,3}\.\d{1,3}\.\d{1,6}$/.test(String(context.os_version || ''))) clean.os_version = context.os_version;
  if (['x64', 'arm64', 'ia32'].includes(context.arch)) clean.arch = context.arch;
  if (SHORT_TOKEN.test(String(context.edition || '').toLowerCase())) clean.edition = String(context.edition).toLowerCase();
  if (typeof context.packaged === 'boolean') clean.packaged = context.packaged;
  return clean;
}

/** The storage type a config backs up to, as a STORAGE_TYPES value. */
function primaryStorageType(config) {
  const profiles = Object.values((config && config.storageProfiles) || {});
  if (!profiles.length) return 'none';
  const sources = ((config.backup && config.backup.sources) || []).filter((s) => s.operation === 'backup');
  const used = sources.map((s) => config.storageProfiles[s.storageProfile]).find(Boolean) || profiles[0];
  const type = used && used.type;
  return STORAGE_TYPES.includes(type) ? type : 'other';
}

function backupSourceCount(config) {
  return ((config && config.backup && config.backup.sources) || []).filter((s) => s.operation === 'backup').length;
}

module.exports = {
  Telemetry,
  PostHogSink,
  EVENTS,
  ERROR_CATEGORIES,
  CONSUMER_TENANT,
  sanitize,
  sanitizeContext,
  sizeBucket,
  countBucket,
  classifyError,
  appFrame,
  errorName,
  primaryStorageType,
  backupSourceCount,
};
