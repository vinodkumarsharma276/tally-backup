'use strict';

/*
 * Google's refusals, as a person reads them. The codes themselves
 * ('unauthorized_client', 'invalid_grant') were reaching people as the whole
 * error message, which named neither the fault nor the fix and looked like a
 * problem with their own Google account.
 *
 * The split that matters: a refused *authorisation* is fixed by connecting the
 * account again, while a refused *client* is our own build being wrong, and
 * telling someone to reconnect would send them round a loop.
 *
 * Run: node test/google-auth-error.test.js   (from the repo root)
 */

const path = require('path');
const fs = require('fs-extra');

const { googleAuthFault, describeGoogleAuthFault } = require('../src/utils/googleAuthError');
const GoogleDriveService = require('../src/GoogleDriveService');

const ROOT = path.join(__dirname, '..', 'temp', 'google-auth-error');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

async function main() {
  await fs.remove(ROOT);
  await fs.ensureDir(ROOT);

  // The error that prompted this: raised by a Drive call, not by sign-in.
  check('unauthorized_client is a refused authorisation',
    googleAuthFault(new Error('unauthorized_client')) === 'authorisation');
  check('invalid_grant is a refused authorisation',
    googleAuthFault(new Error('invalid_grant')) === 'authorisation');
  check('an expired token is a refused authorisation',
    googleAuthFault(new Error('Token has been expired or revoked.')) === 'authorisation');

  // googleapis reports the code from whichever layer raised it.
  check('a code nested in the response is read',
    googleAuthFault({ message: 'Request failed', response: { data: { error: 'invalid_grant' } } }) === 'authorisation');
  check('a 401 on the error is a refused authorisation', googleAuthFault({ code: 401 }) === 'authorisation');
  check('a 401 on the response is a refused authorisation',
    googleAuthFault({ response: { status: 401 } }) === 'authorisation');

  check('invalid_client is a broken client', googleAuthFault(new Error('invalid_client')) === 'client');
  check('deleted_client is a broken client', googleAuthFault(new Error('deleted_client')) === 'client');

  // Everything else must pass through untouched, or a network blip would be
  // reported as an account problem and the user would reconnect for nothing.
  check('a network error is not an auth failure',
    googleAuthFault(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com')) === null);
  check('a quota error is not an auth failure',
    googleAuthFault({ code: 403, message: 'User rate limit exceeded' }) === null);
  check('no error is not an auth failure', googleAuthFault(undefined) === null);

  check('the authorisation sentence names the button',
    /Connect Google/.test(describeGoogleAuthFault('authorisation')));
  check('the client sentence says reconnecting will not help',
    /will not help/.test(describeGoogleAuthFault('client')));
  check('neither sentence leaks the protocol code',
    !/unauthorized_client|invalid_grant|invalid_client/.test(
      describeGoogleAuthFault('authorisation') + describeGoogleAuthFault('client')));

  // Behaviour on the service itself.
  const tokenPath = path.join(ROOT, 'token.json');
  const service = () => new GoogleDriveService({ tokenPath });

  await fs.writeJson(tokenPath, { refresh_token: 'stale' });
  let thrown = null;
  try {
    await service().handleAuthFailure(new Error('unauthorized_client'));
  } catch (error) {
    thrown = error;
  }
  check('a refused authorisation throws a sentence', !!thrown && /Connect Google/.test(thrown.message),
    thrown ? thrown.message : '(nothing thrown)');
  // The heart of it: a token Google has rejected must stop counting as
  // "connected", or the next attempt walks into the same wall.
  check('a refused authorisation clears the stored token', !(await fs.pathExists(tokenPath)));

  await fs.writeJson(tokenPath, { refresh_token: 'still-good' });
  thrown = null;
  try {
    await service().handleAuthFailure(new Error('invalid_client'));
  } catch (error) {
    thrown = error;
  }
  check('a broken client throws a sentence', !!thrown && /will not help/.test(thrown.message));
  check('a broken client keeps the stored token', await fs.pathExists(tokenPath));

  check('a non-auth error reports back instead of throwing',
    (await service().handleAuthFailure(new Error('socket hang up'))) === false);

  await fs.remove(ROOT);

  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error('GOOGLE AUTH ERROR TEST ERROR', error);
  process.exit(2);
});
