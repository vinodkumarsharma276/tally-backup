'use strict';

/*
 * The Postgres store, against a real Postgres.
 *
 * Production runs STORE=postgres on Neon, but every other suite uses the
 * MemoryStore, so nothing proved PostgresStore honours the same contract. It
 * did not: it had no users or devices, and Google sign-in threw on the first
 * request. This suite runs the store, the enquiry store and a real sign-in
 * request against PGlite -- Postgres compiled to WebAssembly, served over the
 * wire protocol -- so it needs no database server and no Docker.
 *
 * Set TEST_DATABASE_URL to run it against a real server instead (it creates
 * and drops its own tables, so point it at a scratch database).
 *
 * Run: node test/postgres.test.js   (from the server directory)
 */

const assert = require('assert');
const http = require('http');

const { PostgresStore } = require('../src/store/PostgresStore');
const { PostgresEnquiryStore } = require('../src/contact');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([name, true]);
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push([name, false]);
    console.log(`FAIL ${name}: ${error.stack || error.message}`);
  }
}

async function startDatabase() {
  if (process.env.TEST_DATABASE_URL) return { url: process.env.TEST_DATABASE_URL, stop: async () => {} };
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 20 });
  await server.start();
  const { port } = server.server.address();
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop: async () => {
      await server.stop();
      await db.close();
    },
  };
}

function request(server, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { 'Content-Type': 'application/json', ...headers },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const database = await startDatabase();
  const config = { ...loadConfig({ NODE_ENV: 'test' }), store: 'postgres', databaseUrl: database.url };
  const store = new PostgresStore(config);

  try {
    await check('the schema is created on first start', async () => {
      await store.init();
      assert.strictEqual((await store.getPlan('pro')).name, 'Pro');
    });

    await check('starting again on the same database is harmless', async () => {
      const again = new PostgresStore(config);
      await again.init();
      await again.close();
      assert.strictEqual((await store.listTenants()).length, 0);
    });

    await check('a tenant authenticates with its licence key and not another', async () => {
      await store.createTenant({ id: 'acme', email: 'ops@acme.test', licenseKey: 'KEY-1', planId: 'pro' });
      assert.strictEqual((await store.authenticateTenant('acme', 'KEY-1')).id, 'acme');
      assert.strictEqual(await store.authenticateTenant('acme', 'KEY-2'), null);
    });

    await check('usage accumulates uploads and reports quota as numbers', async () => {
      await store.setUsage('acme', { bytesStored: 80 * 1024 ** 3, bytesUploadedDelta: 10 });
      const usage = await store.setUsage('acme', { bytesUploadedDelta: 5 });
      assert.strictEqual(usage.bytesUploaded, 15);
      assert.strictEqual(typeof usage.bytesStored, 'number');
      assert.strictEqual(usage.warn, true);
      assert.strictEqual(usage.overQuota, false);
    });

    await check('a lapsed grace period suspends the tenant', async () => {
      await store.setSubscription('acme', { status: 'grace', graceUntil: new Date(Date.now() - 1000).toISOString(), subscriptionId: 'sub_1' });
      assert.strictEqual((await store.getTenantBySubscription('sub_1')).id, 'acme');
      assert.strictEqual(await store.expireGracePeriods(), 1);
      assert.strictEqual((await store.getTenant('acme')).status, 'suspended');
    });

    await check('signing in twice keeps one user and refreshes the profile', async () => {
      const first = await store.upsertUser({ providerSubject: '42', email: 'a@example.com', name: 'A', picture: null });
      const second = await store.upsertUser({ providerSubject: '42', email: 'a@example.com', name: 'A B', picture: 'p' });
      assert.strictEqual(first.id, 'google:42');
      assert.strictEqual(second.id, first.id);
      assert.match(first.personId, /^[0-9a-f-]{36}$/);
      assert.strictEqual(second.personId, first.personId, 'the person id is kept across sign-ins');
      assert.strictEqual((await store.getUser('google:42')).name, 'A B');
      assert.strictEqual(await store.getUser('google:nobody'), null);
    });

    await check('a user from before person ids gets one, once', async () => {
      await store.pool.query("INSERT INTO users (id, provider, provider_subject, email) VALUES ('google:old', 'google', 'old', 'o@example.com')");
      const first = await store.getUser('google:old');
      assert.match(first.personId, /^[0-9a-f-]{36}$/);
      assert.strictEqual((await store.getUser('google:old')).personId, first.personId);
      const signedIn = await store.upsertUser({ providerSubject: 'old', email: 'o@example.com', name: 'O', picture: null });
      assert.strictEqual(signedIn.personId, first.personId, 'signing in keeps the id already given');
    });

    await check('devices are listed per user and updated in place', async () => {
      await store.upsertDevice({ id: 'd1', userId: 'google:42', name: 'PC', platform: 'win32', appVersion: '0.0.1' });
      await store.upsertDevice({ id: 'd1', userId: 'google:42', name: 'PC', platform: 'win32', appVersion: '0.0.2' });
      await store.upsertUser({ providerSubject: '7', email: 'b@example.com', name: 'B', picture: null });
      await store.upsertDevice({ id: 'd2', userId: 'google:7', name: 'Other', platform: 'linux', appVersion: '0.0.2' });
      const devices = await store.listDevices('google:42');
      assert.strictEqual(devices.length, 1);
      assert.strictEqual(devices[0].appVersion, '0.0.2');
      assert.ok(devices[0].firstSeenAt && devices[0].lastSeenAt);
    });

    await check('a Google sign-in through the API works on Postgres', async () => {
      const app = createApp({
        config: { ...config, googleClientIds: ['client-a'] },
        store,
        vendingProvider: null,
        billingProvider: null,
        verifyIdToken: async () => ({ subject: '99', email: 'owner@example.com', name: 'Owner', picture: null }),
      });
      const server = app.listen(0);
      try {
        const signIn = await request(server, 'POST', '/v1/auth/google', {
          idToken: 'token', device: { id: 'machine-1', name: 'Office PC', platform: 'win32', appVersion: '0.0.2' },
        });
        assert.strictEqual(signIn.status, 200, JSON.stringify(signIn.body));
        const me = await request(server, 'GET', '/v1/me', null, { Authorization: `Bearer ${signIn.body.token}` });
        assert.strictEqual(me.status, 200, JSON.stringify(me.body));
        assert.strictEqual(me.body.user.email, 'owner@example.com');
        assert.strictEqual(me.body.devices[0].id, 'machine-1');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    await check('website enquiries are kept in Postgres', async () => {
      const enquiries = new PostgresEnquiryStore({ ...config, contact: { ...config.contact, store: 'postgres' } });
      const { id } = await enquiries.save({ name: 'Asha', email: 'asha@example.com', message: 'Hello', receivedAt: new Date().toISOString(), ip: '1.2.3.4' });
      const saved = await enquiries.list();
      assert.ok(id.startsWith('enq_'));
      assert.strictEqual(saved.length, 1);
      assert.strictEqual(saved[0].email, 'asha@example.com');
      assert.strictEqual(saved[0].message, 'Hello');
      await enquiries.close();
    });
  } finally {
    await store.close().catch(() => {});
    await database.stop();
  }

  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
