'use strict';

/*
 * Telemetry must never carry what the privacy policy says it does not.
 *
 * The policy promises: opt-in only; no file or folder names, contents, email
 * addresses or computer names; sizes as ranges; turning it off deletes what was
 * not yet sent. desktop/telemetry.js enforces that in one place, and this suite
 * tries to get personal data past it.
 *
 * Run: node test/telemetry.test.js   (from the repo root)
 */

const os = require('os');
const path = require('path');
const fs = require('fs-extra');

const {
  Telemetry,
  PostHogSink,
  sanitize,
  sanitizeContext,
  classifyError,
  appFrame,
  sizeBucket,
  countBucket,
  primaryStorageType,
} = require('../desktop/telemetry');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

const PRIVATE = [
  'C:\\Users\\asha\\Documents\\Tally Data',
  '/home/asha/accounts',
  'Accounts 2026',
  'asha@example.com',
  'ASHA-LAPTOP',
  '1AbCdEfGhIjKlMnOpQrStUvWxYz',
];

function fakeSink() {
  const sink = { ready: true, batches: [], fail: false };
  sink.send = async (events) => {
    if (sink.fail) throw new Error('getaddrinfo ENOTFOUND eu.i.posthog.com');
    sink.batches.push(events);
  };
  return sink;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bg-telemetry-'));
}

async function main() {
  // ---------------------------------------------------------- the allow-list
  check('an unknown event is refused', sanitize('file_opened', { path: PRIVATE[0] }) === null);
  check('an undeclared field is dropped', !('path' in sanitize('backup_completed', { path: PRIVATE[0], origin: 'manual' })));

  // Every string field, offered every piece of private data.
  const { EVENTS } = require('../desktop/telemetry');
  let leaked = [];
  for (const [name, schema] of Object.entries(EVENTS)) {
    for (const key of Object.keys(schema)) {
      for (const value of PRIVATE) {
        const clean = sanitize(name, { [key]: value });
        if (clean && clean[key] === value) leaked.push(`${name}.${key}`);
      }
    }
  }
  check('no field of any event accepts a path, name, email, hostname or Drive id', leaked.length === 0, leaked.join(', '));

  check('a byte count is sent as a range', sanitize('backup_completed', { bytes: 5 * 1024 * 1024 * 1024 }).bytes === '1-10GB');
  check('a file count is sent as a range', sanitize('backup_completed', { files: 4321 }).files === '1k-10k');
  check('sizes bucket at their edges', sizeBucket(0) === '0' && sizeBucket(1) === '<1MB' && sizeBucket(200 * 1024 ** 3) === '>100GB');
  check('counts bucket at their edges', countBucket(1) === '1' && countBucket(5) === '2-5' && countBucket(10001) === '>10k');
  check('an origin outside the list is dropped', !('origin' in sanitize('backup_failed', { origin: PRIVATE[2] })));
  check('a version string passes', sanitize('app_updated', { from_version: '0.0.2' }).from_version === '0.0.2');
  check('a version with a path in it does not', !('from_version' in sanitize('app_updated', { from_version: '0.0.2/../../asha' })));

  // ------------------------------------------------------------ errors
  check('an error message with a path becomes a category', classifyError(new Error(`ENOENT: no such file '${PRIVATE[0]}'`)) === 'not_found');
  check('an offline error is network', classifyError(new Error('getaddrinfo ENOTFOUND www.googleapis.com')) === 'network');
  check('a revoked Google grant is auth', classifyError(new Error('invalid_grant: Token has been expired or revoked.')) === 'auth');
  check('a full Drive is quota', classifyError(new Error('The user\'s Drive storage quota has been exceeded.')) === 'quota');
  check('nothing at all is unknown', classifyError(null) === 'unknown');

  const thrown = new TypeError('x');
  thrown.stack = [
    `TypeError: cannot read '${PRIVATE[0]}'`,
    '    at readJson (C:\\Users\\asha\\AppData\\Local\\Programs\\backup-genie\\resources\\app.asar\\node_modules\\fs-extra\\lib\\x.js:10:5)',
    '    at trackRunOutcome (C:\\Users\\asha\\AppData\\Local\\Programs\\backup-genie\\resources\\app.asar\\desktop\\main.js:884:12)',
  ].join('\n');
  const frame = appFrame(thrown);
  check('a crash keeps the first frame of our own code, without its directory', frame === 'main.js:884', frame);
  const crash = sanitize('app_crashed', { process: 'main', kind: 'uncaught_exception', error_name: 'TypeError', frame });
  check('a crash event carries no message and no user directory', !JSON.stringify(crash).includes('asha'));

  // ------------------------------------------------------------ context
  const context = sanitizeContext({ app_version: '0.0.2', os: 'win32', os_version: '10.0.26300', arch: 'x64', edition: 'Starter', packaged: true, hostname: PRIVATE[4], user: 'asha' });
  check('context keeps only its declared fields', Object.keys(context).sort().join() === 'app_version,arch,edition,os,os_version,packaged');

  check('storage type comes from the profile a backup uses', primaryStorageType({
    storageProfiles: { drive: { type: 'google_drive' }, nas: { type: 'smb' } },
    backup: { sources: [{ operation: 'backup', storageProfile: 'nas' }] },
  }) === 'smb');
  check('no storage profile reads as none', primaryStorageType({ backup: { sources: [] } }) === 'none');

  // ------------------------------------------------------------ consent
  {
    const dir = tempDir();
    const sink = fakeSink();
    const t = new Telemetry({ dataDir: dir, sink, enabled: false });
    check('nothing is recorded before consent', t.track('app_started', {}) === false);
    check('and nothing is written to disk', !fs.existsSync(path.join(dir, 'telemetry-queue.jsonl')) && !fs.existsSync(path.join(dir, 'telemetry-state.json')));
    await t.flush();
    check('and nothing is sent', sink.batches.length === 0);

    t.setEnabled(true);
    t.track('backup_completed', { origin: 'manual', bytes: 1234 });
    const queued = t.readQueue();
    check('saying yes records the opt-in, then events', queued.map((e) => e.event).join() === 'telemetry_opted_in,backup_completed');
    const id = queued[0].distinctId;
    check('events carry a random install id', /^[0-9a-f-]{36}$/.test(id));

    t.setEnabled(false);
    check('saying no deletes the unsent queue', t.readQueue().length === 0);
    check('and the install id', !fs.existsSync(path.join(dir, 'telemetry-state.json')));
    t.setEnabled(true);
    check('saying yes again is a new, unlinked install', t.readQueue()[0].distinctId !== id);
    fs.removeSync(dir);
  }

  {
    const dir = tempDir();
    const t = new Telemetry({ dataDir: dir, sink: { ready: false, send: async () => {} }, enabled: true });
    check('a build with no telemetry key records nothing even with consent', t.track('app_started', {}) === false && t.readQueue().length === 0);
    fs.removeSync(dir);
  }

  // ------------------------------------------------------------ tenant and person
  {
    const dir = tempDir();
    const t = new Telemetry({ dataDir: dir, sink: fakeSink(), enabled: true });
    t.track('app_started', {});
    let [event] = t.readQueue();
    const installId = t.readState().installId;
    check('with no account ID an install is in the shared consumer tenant', event.properties.tenant_id === 'consumer' && event.properties.tenant_type === 'consumer');
    check('before sign-in the person is the install', event.distinctId === installId && event.properties.install_id === installId && !('person_id' in event.properties));

    const personId = '7d0f4a52-3c1e-4b8a-9f62-1a2b3c4d5e6f';
    t.setIdentity({ tenantId: 'install-001', personId });
    t.track('backup_completed', { origin: 'manual' });
    event = t.readQueue().pop();
    check('a business install names its tenant', event.properties.tenant_id === 'install-001' && event.properties.tenant_type === 'business');
    check('a signed-in person is the person, by their random ID', event.distinctId === personId && event.properties.person_id === personId);
    check('and the install is still recorded', event.properties.install_id === installId);

    t.setIdentity({ tenantId: PRIVATE[3], personId: 'google:1234567890' });
    t.track('app_active', {});
    event = t.readQueue().pop();
    check('an email cannot be passed off as a tenant ID', event.properties.tenant_id === 'consumer');
    check('a Google account id cannot be passed off as a person ID', event.distinctId === installId && !('person_id' in event.properties));
    t.setIdentity({ tenantId: PRIVATE[0] });
    check('nor can a path', t.identity.tenantId === 'consumer');

    t.setIdentity({ tenantId: 'acme', personId });
    t.setIdentity({ tenantId: 'acme' });
    t.track('signed_out', {});
    check('after sign-out the person is the install again', t.readQueue().pop().distinctId === installId);
    fs.removeSync(dir);
  }

  // ------------------------------------------------------------ queue
  {
    const dir = tempDir();
    const sink = fakeSink();
    const t = new Telemetry({ dataDir: dir, sink, enabled: true, maxQueue: 5 });
    t.track('app_started', {});
    sink.fail = true;
    const failed = await t.flush();
    check('a failed upload keeps the events', !!failed.error && t.readQueue().length === 1);
    sink.fail = false;
    const sent = await t.flush();
    check('the next upload sends them', sent.sent === 1 && sink.batches.length === 1 && t.readQueue().length === 0);

    for (let i = 0; i < 12; i += 1) t.track('app_active', { sources: i });
    sink.fail = true;
    await t.flush();
    check('an offline queue is capped, oldest dropped first', t.readQueue().length === 5 && t.readQueue()[4].properties.sources === '6-20');

    fs.appendFileSync(path.join(dir, 'telemetry-queue.jsonl'), '{"event":"app_sta');
    check('a line torn by a crash is skipped', t.readQueue().length === 5);

    // A second Telemetry on the same folder is the next launch after a crash.
    const crashed = new Telemetry({ dataDir: dir, sink, enabled: true });
    crashed.track('app_crashed', { process: 'main', kind: 'uncaught_exception' });
    const relaunch = new Telemetry({ dataDir: dir, sink: fakeSink(), enabled: true });
    check('a crash recorded before the process dies is there on the next launch', relaunch.readQueue().some((e) => e.event === 'app_crashed'));
    fs.removeSync(dir);
  }

  {
    // Quitting starts an upload and does not wait for it. The process exits
    // with the upload still in flight, and the events must not go with it.
    const dir = tempDir();
    const hanging = { ready: true, send: () => new Promise(() => {}) };
    const quitting = new Telemetry({ dataDir: dir, sink: hanging, enabled: true });
    quitting.track('storage_connect_failed', { storage_type: 'google_drive', exit_code: 1 });
    quitting.flush();
    await new Promise((resolve) => setImmediate(resolve));
    const sink = fakeSink();
    const relaunch = new Telemetry({ dataDir: dir, sink, enabled: true });
    relaunch.track('app_started', {});
    const sent = await relaunch.flush();
    const names = sink.batches.flat().map((e) => e.event).join();
    check('an upload cut short by quitting is sent on the next launch', sent.sent === 2 && names === 'storage_connect_failed,app_started', names);
    check('and then nothing is left on disk', relaunch.readQueue().length === 0 && !fs.existsSync(path.join(dir, 'telemetry-sending.jsonl')));
    const ids = sink.batches.flat().map((e) => e.uuid);
    check('each event has its own uuid, so a resend is not counted twice', ids.every((id) => /^[0-9a-f-]{36}$/.test(id)) && new Set(ids).size === ids.length);

    // An upload that fails while new events arrive keeps both, in order.
    const flaky = fakeSink();
    flaky.fail = true;
    const t = new Telemetry({ dataDir: dir, sink: flaky, enabled: true });
    t.track('app_active', {});
    const pending = t.flush();
    t.track('app_started', {});
    await pending;
    check('a failed upload keeps its batch and what arrived during it', t.readQueue().map((e) => e.event).join() === 'app_active,app_started' && !fs.existsSync(path.join(dir, 'telemetry-sending.jsonl')));
    fs.removeSync(dir);
  }

  // ------------------------------------------------------------ the wire format
  {
    let request = null;
    const sink = new PostHogSink({
      host: 'https://eu.i.posthog.com/',
      apiKey: 'phc_test',
      fetchImpl: async (url, init) => { request = { url, body: JSON.parse(init.body) }; return { ok: true, status: 200 }; },
    });
    await sink.send([{ uuid: '00000000-0000-4000-8000-000000000001', event: 'app_started', distinctId: 'id-1', timestamp: '2026-12-13T00:00:00.000Z', properties: { os: 'win32' } }]);
    check('events go to the batch endpoint', request.url === 'https://eu.i.posthog.com/batch/');
    check('the event uuid is sent, so PostHog can drop a resend', request.body.batch[0].uuid === '00000000-0000-4000-8000-000000000001');
    const sent = request.body.batch[0].properties;
    check('no person profile is created', sent.$process_person_profile === false);
    check('no location is looked up from the IP', sent.$geoip_disable === true);
    check('the install id is the distinct id', sent.distinct_id === 'id-1');

    const refusing = new PostHogSink({ host: 'https://eu.i.posthog.com', apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 401 }) });
    let threw = false;
    try { await refusing.send([]); } catch { threw = true; }
    check('a refused upload counts as a failure, so the events are kept', threw);
    check('a sink with no key is not ready', new PostHogSink({ host: 'https://eu.i.posthog.com', apiKey: '' }).ready === false);
  }

  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
