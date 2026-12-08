'use strict';

/*
 * Which address counts as the account service. An email relay is not one, and
 * reading it as one decides what a customer sees on first launch: the sign-in
 * screen is mandatory wherever an account service exists, so a config that has
 * only configured report email would be walled off behind a service that
 * answers no sign-in requests.
 *
 * Run: node test/account-service.test.js   (from the repo root)
 */

const path = require('path');
const fs = require('fs-extra');

const { accountServiceUrl } = require('../desktop/accountService');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

const RELAY = 'https://relay.example.com';
const ACCOUNT = 'https://accounts.example.com';

async function main() {
  check('an account address is the account service',
    accountServiceUrl({ account: { controlPlaneUrl: ACCOUNT } }) === ACCOUNT);

  // The case this suite exists for.
  check('an email relay alone is not an account service',
    accountServiceUrl({ email: { relay: { controlPlaneUrl: RELAY } } }) === '');

  check('an account address wins when both are set',
    accountServiceUrl({
      account: { controlPlaneUrl: ACCOUNT },
      email: { relay: { controlPlaneUrl: RELAY } },
    }) === ACCOUNT);

  // Hand-edited configs and cleared form fields both arrive as blank strings;
  // a blank must read as "no account service", not as a URL of zero length.
  check('a blank address is no address', accountServiceUrl({ account: { controlPlaneUrl: '   ' } }) === '');
  check('surrounding spaces are trimmed',
    accountServiceUrl({ account: { controlPlaneUrl: `  ${ACCOUNT}  ` } }) === ACCOUNT);

  // Called on every session:get, including before a config is readable.
  check('a missing account section is survivable', accountServiceUrl({}) === '');
  check('a missing config is survivable', accountServiceUrl(undefined) === '');
  check('a non-string address is survivable', accountServiceUrl({ account: { controlPlaneUrl: 42 } }) === '');

  // The invariant that gives this rule teeth: the shipped config carries a
  // relay but no account address, so a fresh install must open without a wall.
  const shipped = await fs.readJson(path.join(__dirname, '..', 'desktop', 'default-config.json'));
  check('the shipped config ships a relay', !!shipped.email?.relay?.controlPlaneUrl);
  check('the shipped config offers no sign-in', accountServiceUrl(shipped) === '',
    `resolved to "${accountServiceUrl(shipped)}"`);

  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error('ACCOUNT SERVICE TEST ERROR', error);
  process.exit(2);
});
