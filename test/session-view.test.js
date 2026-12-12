'use strict';

/*
 * Signing out must return you to the sign-in screen.
 *
 * The renderer gates the whole app on one expression:
 *
 *     if (!session.signedIn && session.signInAvailable) -> show the sign-in screen
 *
 * Two conditions, because there are two ways not to be signed in: nobody has
 * signed in yet, or this install cannot sign in at all (a config with no
 * service address, or a build without the git-ignored OAuth client). The second
 * is deliberately allowed to keep running without an account.
 *
 * The renderer replaces its entire session object with whatever the main
 * process hands back. So a reply that merely omits `signInAvailable` is read as
 * the second case. Signing out replied with the bare record from
 * `clearSession()`, and so left every option on screen with nobody signed in.
 *
 * Run: node test/session-view.test.js   (from the repo root)
 */

const path = require('path');
const fs = require('fs');

const { sessionView } = require('../desktop/session');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

// The renderer's gate, written as it is written in ui/src/App.jsx. If that line
// changes, this test is meant to argue with it rather than follow quietly.
const showsSignInScreen = (session) => !session.signedIn && session.signInAvailable;

// What clearSession() resolves to. Checked against the real source below.
const CLEARED = { signedIn: false, user: null };
const INSTALL = { serviceUrl: 'https://api.example.com', hasOAuthClient: true };

function main() {
  // The regression itself.
  const after = sessionView(CLEARED, INSTALL);
  check('sign-out leaves nobody signed in', after.signedIn === false);
  check('sign-out still says an account can be had here', after.signInAvailable === true);
  check(
    'sign-out sends the renderer back to the sign-in screen',
    showsSignInScreen(after) === true,
    'the app would stay open with no account'
  );

  // The bare record sign-out used to return, to show this test can fail.
  check(
    'the old bare reply would have failed this test',
    showsSignInScreen(CLEARED) !== true,
    'CLEARED unexpectedly opens the gate, so the test above proves nothing'
  );

  // A signed-in session is untouched.
  const live = sessionView({ signedIn: true, user: { email: 'someone@example.com' } }, INSTALL);
  check('a signed-in session keeps the app on screen', showsSignInScreen(live) === false);
  check('the record itself is passed through', live.user.email === 'someone@example.com');

  // Both ways an install can be unable to sign in. These must stay usable.
  const noService = sessionView(CLEARED, { serviceUrl: '', hasOAuthClient: true });
  check('no service address means sign-in is unavailable', noService.signInAvailable === false);
  check('an install with no service address stays usable', showsSignInScreen(noService) === false);

  const noClient = sessionView(CLEARED, { serviceUrl: 'https://api.example.com', hasOAuthClient: false });
  check('a build with no OAuth client cannot sign in', noClient.signInAvailable === false);
  check('a build with no OAuth client stays usable', showsSignInScreen(noClient) === false);

  // Whatever it is handed, the answer carries the fields the gate reads.
  for (const record of [undefined, null, CLEARED, { signedIn: true, user: null }]) {
    const view = sessionView(record, INSTALL);
    const label = JSON.stringify(record) || String(record);
    check(`session answer for ${label} carries signInAvailable`, 'signInAvailable' in view);
    check(`session answer for ${label} carries serviceUrl`, 'serviceUrl' in view);
    check(`session answer for ${label} has a boolean signedIn`, typeof view.signedIn === 'boolean');
  }

  // Guards the CLEARED literal above. Read out of the source rather than called:
  // clearSession() deletes the vault entry and session file of whoever runs the
  // suite, which on a developer's own machine means silently signing them out.
  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'session.js'), 'utf8');
  const body = source.slice(source.indexOf('async function clearSession()'));
  check(
    'clearSession() still returns the record this test assumes',
    /return \{ signedIn: false, user: null \};/.test(body.slice(0, body.indexOf('\n}'))),
    'update CLEARED to match desktop/session.js'
  );

  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

try {
  main();
} catch (error) {
  console.error('SESSION VIEW TEST ERROR', error);
  process.exit(2);
}
