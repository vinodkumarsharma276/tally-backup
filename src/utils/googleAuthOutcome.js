'use strict';

/*
 * How a "Connect Google" run (tools/auth.js) ended, shared by the script that
 * runs the sign-in and the desktop app that started it.
 *
 * The script reports through its exit code, so each way of failing gets a code
 * of its own. Before this, every failure was exit code 1 and the app could only
 * say "did not complete": a person who took longer than the wait, or who
 * finished in a browser on another computer (where 127.0.0.1 is that computer),
 * saw a dead "127.0.0.1 refused to connect" page and no reason anywhere.
 */

// Long enough to find the right Google account, read the consent screen and
// get past two-step verification on a phone.
const AUTH_TIMEOUT_MS = 15 * 60 * 1000;

const AUTH_EXIT = Object.freeze({
  OK: 0,
  FAILED: 1, // anything not listed below
  TIMEOUT: 2, // nobody came back to the loopback address in time
  DENIED: 3, // Google sent the browser back with an error (declined, access_denied)
  SAVE_FAILED: 4, // consent worked but the token could not be stored
});

/** Every reason a sign-in can fail with. Also the telemetry allow-list. */
const AUTH_FAILURE_REASONS = ['timeout', 'denied', 'save_failed', 'cancelled', 'error'];

const REASON_BY_CODE = {
  [AUTH_EXIT.TIMEOUT]: 'timeout',
  [AUTH_EXIT.DENIED]: 'denied',
  [AUTH_EXIT.SAVE_FAILED]: 'save_failed',
};

/**
 * The result of an auth.js run from its exit, as { status, reason }.
 * A run ended by a signal was stopped by the app (cancelled or replaced).
 */
function authOutcome(code, signal) {
  if (code === AUTH_EXIT.OK) return { status: 'success', reason: null };
  if (code === null || code === undefined) return { status: 'failed', reason: signal ? 'cancelled' : 'error' };
  return { status: 'failed', reason: REASON_BY_CODE[code] || 'error' };
}

/** An Error that tells auth.js which exit code to use. */
function authError(message, exitCode) {
  const error = new Error(message);
  error.exitCode = exitCode;
  return error;
}

module.exports = { AUTH_TIMEOUT_MS, AUTH_EXIT, AUTH_FAILURE_REASONS, authOutcome, authError };
