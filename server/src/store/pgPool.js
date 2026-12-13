'use strict';

/**
 * One way to open a Postgres pool, shared by the tenant store and the enquiry
 * store.
 *
 * Neon (production) suspends its compute after a few idle minutes and closes
 * the connections it was holding. node-postgres reports that as an 'error'
 * event on the pool, and an unhandled 'error' event kills the process, so a
 * quiet night would take the service down. The handler below logs it instead:
 * the pool drops the dead client and the next query opens a fresh connection,
 * which wakes the database.
 */
function createPgPool(config, label = 'postgres') {
  let Pg;
  try {
    Pg = require('pg');
  } catch {
    throw new Error('Postgres requires the pg optional dependency. Run `npm install` in server/.');
  }
  if (!config.databaseUrl) throw new Error(`${label} requires DATABASE_URL.`);
  const pool = new Pg.Pool({
    connectionString: config.databaseUrl,
    // Free-tier databases allow few connections, and one small node needs few.
    max: config.databasePoolMax || 5,
    // Let idle connections go before the database closes them for us.
    idleTimeoutMillis: 60 * 1000,
    // A database waking from suspend takes a moment; longer than that is an outage.
    connectionTimeoutMillis: 15 * 1000,
  });
  pool.on('error', (error) => {
    // eslint-disable-next-line no-console
    console.error(`[${label}] idle connection closed: ${error.message}`);
  });
  return pool;
}

module.exports = { createPgPool };
