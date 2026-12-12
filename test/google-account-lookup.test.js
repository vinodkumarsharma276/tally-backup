'use strict';

/*
 * A Drive lookup that failed is not an account that was never connected.
 *
 * The desktop app asks Drive who you are to fill in the Storage card. That
 * answer used to be `null` on any error at all, and the renderer reads `null`
 * as "no Google account", so the button went back to "Connect Google" seconds
 * after signing in had plainly worked -- and the reason, in the case that
 * prompted this a Drive API switched off on the Google project, reached nobody.
 *
 * Run: node test/google-account-lookup.test.js   (from the repo root)
 */

const path = require('path');
const fs = require('fs');

const { googleAccountLookupFailure } = require('../src/utils/googleAuthError');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

// The message GoogleDriveService throws when nothing is authorised yet, read
// out of the source so a reworded message fails here rather than silently
// turning every unconnected profile into an error on screen.
function notConnectedMessage() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'GoogleDriveService.js'), 'utf8');
  const body = source.slice(source.indexOf('async getNewToken()'));
  const quoted = body.slice(0, body.indexOf(');')).match(/'([^']*)'/g) || [];
  return quoted.map((part) => part.slice(1, -1)).join('');
}

function main() {
  const absent = notConnectedMessage();
  check('the not-connected message was found in GoogleDriveService', /\S/.test(absent), absent);
  check(
    'an unconnected profile reports no failure',
    googleAccountLookupFailure(new Error(absent)) === null,
    `message was: ${absent}`
  );

  // The case that prompted this: the project has the Drive API switched off.
  const disabled = new Error(
    'Google Drive API has not been used in project 123456 before or it is disabled. ' +
      'Enable it by visiting https://console.developers.google.com/apis/api/drive.googleapis.com/overview?project=123456 then retry.'
  );
  const failure = googleAccountLookupFailure(disabled);
  check('a disabled Drive API is reported, not swallowed', failure !== null);
  check('and it keeps the words that say what to do', /disabled/i.test(failure.error));

  // A refused authorisation is translated rather than passed through raw,
  // reusing the wording from the auth-error work.
  const refused = Object.assign(new Error('invalid_grant'), {
    response: { data: { error: 'invalid_grant' } },
  });
  const refusedResult = googleAccountLookupFailure(refused);
  check('a refused authorisation is reported', refusedResult !== null);
  check(
    'and it is put into words rather than left as a code',
    !/^invalid_grant$/i.test(refusedResult.error.trim()),
    refusedResult.error
  );
  check('and it tells you what to do about it', /connect google/i.test(refusedResult.error), refusedResult.error);

  // Shapes that must not throw.
  check('no error at all is no failure', googleAccountLookupFailure(null) === null);
  check('an error with no message still reports something', /\S/.test(googleAccountLookupFailure(new Error('')).error));

  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

try {
  main();
} catch (error) {
  console.error('GOOGLE ACCOUNT LOOKUP TEST ERROR', error);
  process.exit(2);
}
