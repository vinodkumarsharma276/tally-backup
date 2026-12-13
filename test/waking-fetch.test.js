'use strict';

/*
 * The service sleeps when idle (Railway free plan) and its proxy answers 502
 * while it boots. Sign-in, report emails and managed storage must wait that
 * out, and must not resend anything the service actually answered.
 *
 * Run: node test/waking-fetch.test.js   (from the repo root)
 */

const { wakingFetch } = require('../src/utils/wakingFetch');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

// A fetch that plays back a script: a number is a status, an Error is thrown.
function scripted(steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    return { status: step, ok: step >= 200 && step < 300 };
  };
  return { fetchImpl, calls };
}

const fast = { delaysMs: [1, 1, 1, 1] };

async function main() {
  {
    const { fetchImpl, calls } = scripted([502, 502, 200]);
    const retries = [];
    const response = await wakingFetch('https://svc/x', { method: 'POST', body: '{}' }, { ...fast, fetchImpl, onRetry: (r) => retries.push(r) });
    check('a waking service is retried until it answers', response.status === 200 && calls.length === 3);
    check('each retry is reported', retries.length === 2 && retries[1].attempt === 2);
    check('the same request is sent each time', calls.every((c) => c.init.method === 'POST' && c.init.body === '{}'));
  }
  {
    const { fetchImpl, calls } = scripted([new TypeError('fetch failed'), 503, 200]);
    const response = await wakingFetch('https://svc/x', {}, { ...fast, fetchImpl });
    check('a dropped connection and a 503 are both waited out', response.status === 200 && calls.length === 3);
  }
  for (const status of [200, 400, 401, 404, 500]) {
    const { fetchImpl, calls } = scripted([status, 200]);
    const response = await wakingFetch('https://svc/x', {}, { ...fast, fetchImpl });
    check(`a ${status} reached our code, so it is returned without resending`, response.status === status && calls.length === 1);
  }
  {
    const { fetchImpl, calls } = scripted([502]);
    const response = await wakingFetch('https://svc/x', {}, { ...fast, fetchImpl });
    check('a service that never wakes returns its last answer after five tries', response.status === 502 && calls.length === 5);
  }
  {
    const { fetchImpl, calls } = scripted([new TypeError('getaddrinfo ENOTFOUND svc')]);
    let thrown = null;
    try { await wakingFetch('https://svc/x', {}, { ...fast, fetchImpl }); } catch (error) { thrown = error; }
    check('an unreachable service fails with the network error', thrown && /ENOTFOUND/.test(thrown.message) && calls.length === 5);
  }
  {
    const { fetchImpl, calls } = scripted([200]);
    await wakingFetch('https://svc/x', {}, { ...fast, fetchImpl });
    check('every try has a timeout', calls[0].init.signal instanceof AbortSignal);
  }

  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
