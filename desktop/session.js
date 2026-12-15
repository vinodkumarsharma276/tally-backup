'use strict';

const path = require('path');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs-extra');

const { setSecret, getSecret, deleteSecret, hasSecret } = require('../src/utils/SecretStore');
const configPathManager = require('../src/utils/ConfigPathManager');

/**
 * Signed-in user session.
 *
 * The session token lives in the OS credential vault; the readable profile is
 * cached on disk so the app can show who is signed in while offline. Sign-in is
 * never required: backups run regardless of session state.
 */

const TOKEN_ACCOUNT = 'backup-genie.session.token';

function sessionFile() {
  return path.join(configPathManager.dataDir, 'session.json');
}

function deviceFile() {
  return path.join(configPathManager.dataDir, 'device.json');
}

async function deviceIdentity(appVersion) {
  const file = deviceFile();
  let record = await fs.readJson(file).catch(() => null);
  if (!record || !record.id) {
    record = { id: crypto.randomUUID() };
    await fs.ensureDir(path.dirname(file));
    await fs.writeJson(file, record, { spaces: 2 });
  }
  return { id: record.id, name: os.hostname(), platform: process.platform, appVersion };
}

/**
 * The single shape every session answer takes.
 *
 * The renderer replaces its whole session object with whatever the main process
 * hands back, so a reply that omits `signInAvailable` does not merely lose a
 * field: it reads as `false`, which the sign-in gate takes to mean "an account
 * cannot be had on this install" rather than "nobody is signed in". Signing out
 * used to reply with the bare record, and so left the app open to no one.
 */
function sessionView(record, { serviceUrl = '', hasOAuthClient = false } = {}) {
  return {
    ...(record || { signedIn: false, user: null }),
    serviceUrl,
    signInAvailable: !!serviceUrl && !!hasOAuthClient,
  };
}

async function readSession() {
  const cached = await fs.readJson(sessionFile()).catch(() => null);
  if (!cached || !cached.user) return { signedIn: false, user: null };
  return { signedIn: await hasSecret(TOKEN_ACCOUNT), user: cached.user, signedInAt: cached.signedInAt };
}
async function saveSession({ token, user }) {
  await setSecret(TOKEN_ACCOUNT, token);
  await fs.ensureDir(path.dirname(sessionFile()));
  await fs.writeJson(sessionFile(), { user, signedInAt: new Date().toISOString() }, { spaces: 2 });
  return { signedIn: true, user };
}

/** Refreshes the cached user (e.g. a person ID added later); the token is untouched. */
async function updateSessionUser(user) {
  const cached = await fs.readJson(sessionFile()).catch(() => null);
  if (!cached || !cached.user || !user) return readSession();
  await fs.writeJson(sessionFile(), { ...cached, user: { ...cached.user, ...user } }, { spaces: 2 });
  return readSession();
}

async function clearSession() {
  await deleteSecret(TOKEN_ACCOUNT).catch(() => {});
  await fs.remove(sessionFile()).catch(() => {});
  return { signedIn: false, user: null };
}

async function sessionToken() {
  if (!(await hasSecret(TOKEN_ACCOUNT))) return null;
  return getSecret(TOKEN_ACCOUNT, { required: false });
}

module.exports = { readSession, saveSession, updateSessionUser, clearSession, sessionToken, deviceIdentity, sessionView };
