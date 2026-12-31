'use strict';

/*
 * "Connect Google" tells the app why it failed.
 *
 * The loopback sign-in used to give up after 5 minutes with the same exit code
 * as every other failure. A person who took longer, or who finished in a
 * browser on another computer, got "127.0.0.1 refused to connect" and the app
 * only ever said "did not complete". Now the wait is 15 minutes and a timeout,
 * a refusal by Google and a token that could not be saved each exit with a
 * code of their own, which the app turns into a reason (and telemetry may
 * carry only as one of a fixed list).
 *
 * Run: node test/google-auth-timeout.test.js   (from the repo root)
 */

const http = require('http');

const { runLoopbackFlow } = require('../tools/auth');
const { AUTH_TIMEOUT_MS, AUTH_EXIT, AUTH_FAILURE_REASONS, authOutcome } = require('../src/utils/googleAuthOutcome');
const { sanitize } = require('../desktop/telemetry');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

const CREDENTIALS = { installed: { client_id: 'test-client', client_secret: 'test-secret' } };

/** Starts a flow and returns { done, port } once the consent URL is "opened". */
function startFlow(driveService, timeoutMs) {
  let opened;
  const portReady = new Promise((resolve) => { opened = resolve; });
  const done = runLoopbackFlow(driveService, CREDENTIALS, {
    timeoutMs,
    open: (authUrl) => {
      const redirect = new URL(authUrl).searchParams.get('redirect_uri');
      opened(Number(new URL(redirect).port));
    },
  }).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  return { done, portReady };
}

function get(port, pathAndQuery) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathAndQuery }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', (error) => resolve({ error }));
  });
}

async function main() {
  // --- the wait itself ------------------------------------------------------
  check('the sign-in waits at least 15 minutes', AUTH_TIMEOUT_MS >= 15 * 60 * 1000, `${AUTH_TIMEOUT_MS} ms`);

  // --- exit codes to reasons ------------------------------------------------
  check('exit 0 is success', authOutcome(0, null).status === 'success');
  check('exit 2 is a timeout', authOutcome(AUTH_EXIT.TIMEOUT, null).reason === 'timeout');
  check('exit 3 is a refusal', authOutcome(AUTH_EXIT.DENIED, null).reason === 'denied');
  check('exit 4 is a save failure', authOutcome(AUTH_EXIT.SAVE_FAILED, null).reason === 'save_failed');
  check('exit 1 is a plain error', authOutcome(AUTH_EXIT.FAILED, null).reason === 'error');
  check('an unknown code is a plain error', authOutcome(9, null).reason === 'error');
  check('a run stopped by a signal was cancelled', authOutcome(null, 'SIGTERM').reason === 'cancelled');
  check('the exit codes are distinct',
    new Set(Object.values(AUTH_EXIT)).size === Object.keys(AUTH_EXIT).length);

  // --- a timeout ------------------------------------------------------------
  {
    const { done, portReady } = startFlow({ saveToken: async () => {} }, 150);
    const port = await portReady;
    const outcome = await done;
    check('a flow nobody finishes rejects', !outcome.ok);
    check('... with the timeout exit code', outcome.error && outcome.error.exitCode === AUTH_EXIT.TIMEOUT,
      outcome.error && outcome.error.exitCode);
    check('... saying it timed out and must be finished on this computer',
      outcome.error && /timed out/i.test(outcome.error.message) && /this computer/.test(outcome.error.message),
      outcome.error && outcome.error.message);
    check('... and maps to the "timeout" reason', outcome.error && authOutcome(outcome.error.exitCode).reason === 'timeout');
    const late = await get(port, '/?code=too-late');
    check('a browser that comes back late finds the port closed', !!late.error, late.status);
  }

  // --- Google refuses -------------------------------------------------------
  {
    const { done, portReady } = startFlow({ saveToken: async () => {} }, 5000);
    const port = await portReady;
    const response = await get(port, '/?error=access_denied');
    const outcome = await done;
    check('a refusal shows a failure page', response.status === 400, response.status);
    check('a refusal exits with its own code', !outcome.ok && outcome.error.exitCode === AUTH_EXIT.DENIED,
      outcome.error && outcome.error.exitCode);
  }

  // --- the token cannot be saved --------------------------------------------
  {
    const { done, portReady } = startFlow({ saveToken: async () => { throw new Error('vault locked'); } }, 5000);
    const port = await portReady;
    const response = await get(port, '/?code=abc');
    const outcome = await done;
    check('a save failure shows a failure page', response.status === 500, response.status);
    check('a save failure exits with its own code', !outcome.ok && outcome.error.exitCode === AUTH_EXIT.SAVE_FAILED,
      outcome.error && outcome.error.exitCode);
  }

  // --- success --------------------------------------------------------------
  {
    let saved = null;
    const { done, portReady } = startFlow({ saveToken: async (code) => { saved = code; } }, 5000);
    const port = await portReady;
    const waiting = await get(port, '/favicon.ico');
    check('a request without a code keeps waiting', waiting.status === 400, waiting.status);
    const response = await get(port, '/?code=good-code');
    const outcome = await done;
    check('a returned code is saved', saved === 'good-code', saved);
    check('the flow then resolves', outcome.ok, outcome.error && outcome.error.message);
    check('the success page says so', response.status === 200 && /connected/i.test(response.body), response.status);
  }

  // --- telemetry ------------------------------------------------------------
  const kept = sanitize('storage_connect_failed', { storage_type: 'google_drive', exit_code: 2, reason: 'timeout' });
  check('storage_connect_failed still carries storage type and exit code',
    kept.storage_type === 'google_drive' && kept.exit_code === 2, JSON.stringify(kept));
  check('storage_connect_failed carries the reason', kept.reason === 'timeout', JSON.stringify(kept));
  check('every failure reason is allowed',
    AUTH_FAILURE_REASONS.every((reason) => sanitize('storage_connect_failed', { reason }).reason === reason));
  const leaked = sanitize('storage_connect_failed', { reason: 'Timed out at C:\\Users\\someone\\config.json' });
  check('a free-text reason is dropped', !('reason' in leaked), JSON.stringify(leaked));

  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error('GOOGLE AUTH TIMEOUT TEST ERROR', error);
  process.exit(2);
});
