'use strict';

/*
 * Reading Google's refusals.
 *
 * When Google turns down an authorisation it answers with a protocol code and
 * nothing else -- `unauthorized_client`, `invalid_grant` -- and that code was
 * reaching people as the entire error message. It names neither what broke nor
 * what to do about it, and it looks like a fault in the user's own account,
 * which is the one thing it never is.
 *
 * Two different faults hide behind those codes, and they need opposite advice:
 *
 *   'authorisation' -- the saved permission is the broken part. Revoked by the
 *     user, expired, or minted by an OAuth client this build no longer uses.
 *     Connecting the account again fixes it.
 *
 *   'client' -- this build's own OAuth client is the broken part: deleted or
 *     misconfigured in the Google project behind the app. Connecting again
 *     cannot fix it, because every attempt would use the same bad client, so
 *     telling someone to reconnect would send them round a loop. It is our
 *     fault, not theirs, and the message says so.
 */

const REAUTH_CODES = ['invalid_grant', 'unauthorized_client', 'token has been expired'];
const CLIENT_CODES = ['invalid_client', 'deleted_client'];

// The code can arrive as the message, or nested in the HTTP response, depending
// on which layer of googleapis raised it.
function errorText(error) {
  if (!error) return '';
  const data = (error.response && error.response.data) || {};
  return [error.message, data.error, data.error_description]
    .filter((part) => typeof part === 'string')
    .join(' ')
    .toLowerCase();
}

function googleAuthFault(error) {
  if (!error) return null;
  const text = errorText(error);
  // Checked before the re-auth codes: a broken client can also report
  // `unauthorized_client`, and sending someone to reconnect would be a loop.
  if (CLIENT_CODES.some((code) => text.includes(code))) return 'client';
  if (REAUTH_CODES.some((code) => text.includes(code))) return 'authorisation';
  const status = error.code || error.status || (error.response && error.response.status);
  if (status === 401) return 'authorisation';
  return null;
}

function describeGoogleAuthFault(fault) {
  if (fault === 'client') {
    return (
      'Google refused this copy of Backup Genie itself, not your account, so reconnecting will not help. ' +
      'The app\'s own Google credentials need fixing in the build.'
    );
  }
  return (
    'Google account is not connected: the saved authorisation was refused. ' +
    'Go to Storage and click "Connect Google" to authorise your account again.'
  );
}

// "Not connected yet" is the ordinary state of a profile nobody has authorised,
// not a failure worth reporting. Every other error means the lookup failed while
// the account may be connected perfectly well -- the Drive API switched off on
// the project, an expired authorisation, no network. Reporting those as "no
// account" is what sent the Connect Google button back to its unconnected state
// seconds after signing in had worked, with the reason reaching nobody.
const NOT_CONNECTED = /not connected yet/i;

function googleAccountLookupFailure(error) {
  if (!error) return null;
  if (NOT_CONNECTED.test(error.message || '')) return null;
  const fault = googleAuthFault(error);
  return {
    error: (fault && describeGoogleAuthFault(fault)) || error.message || 'Google Drive could not be reached.',
  };
}

module.exports = { googleAuthFault, describeGoogleAuthFault, googleAccountLookupFailure };
