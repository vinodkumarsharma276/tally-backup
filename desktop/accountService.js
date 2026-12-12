'use strict';

/*
 * Where this install's account service lives, if it has one.
 *
 * The account service and the report-email relay are two different services
 * that happen to be the same deployment today, so it is tempting to read
 * whichever address is to hand. They answer different questions. An email
 * relay address says where report email should be posted; it says nothing
 * about whether this install has accounts, and it serves no sign-in endpoint
 * of its own.
 *
 * The distinction decides what a customer sees on first launch. The shipped
 * config bakes in a relay address and deliberately leaves the account address
 * empty -- "accounts are optional until the control plane is deployed", as
 * test/shipped-defaults.test.js puts it. Treating the relay as an account
 * service therefore put a mandatory sign-in screen in front of every install,
 * pointed at a service that refuses the one request the screen can make.
 */
function accountServiceUrl(config) {
  const url = config && config.account && config.account.controlPlaneUrl;
  return typeof url === 'string' ? url.trim() : '';
}

module.exports = { accountServiceUrl };
