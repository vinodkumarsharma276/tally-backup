'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Website enquiries are persisted before the notification email is sent, so a
 * mail outage can never lose a lead. Stores are pluggable the same way the
 * tenant store and vending providers are.
 *
 * Every store implements: async save(enquiry) -> { id }
 */

function newId() {
  return `enq_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
}

class MemoryEnquiryStore {
  constructor() {
    this.name = 'memory';
    this.saved = [];
  }

  async save(enquiry) {
    const record = { id: newId(), ...enquiry };
    this.saved.push(record);
    return { id: record.id };
  }

  async list() {
    return this.saved.slice();
  }
}

/** Append-only JSONL on local disk. Durable enough for a single small node. */
class FileEnquiryStore {
  constructor(config) {
    this.name = 'file';
    this.file = path.resolve(config.contact.filePath);
  }

  async save(enquiry) {
    const record = { id: newId(), ...enquiry };
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await fs.promises.appendFile(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    return { id: record.id };
  }
}

/**
 * Google Cloud Firestore. The SDK is an optional dependency so the service still
 * starts without it when CONTACT_STORE is anything else.
 */
class FirestoreEnquiryStore {
  constructor(config) {
    this.name = 'firestore';
    this.config = config;
    this.collection = config.contact.firestore.collection;
    this.db = null;
  }

  _client() {
    if (this.db) return this.db;
    let Firestore;
    try {
      ({ Firestore } = require('@google-cloud/firestore'));
    } catch {
      throw new Error(
        'CONTACT_STORE=firestore requires the @google-cloud/firestore optional dependency. Run `npm install` in server/.'
      );
    }
    const { projectId, credentialsJson, databaseId } = this.config.contact.firestore;
    const options = {};
    if (projectId) options.projectId = projectId;
    if (databaseId) options.databaseId = databaseId;
    // Inline service-account JSON suits PaaS hosts with no writable filesystem;
    // otherwise fall back to GOOGLE_APPLICATION_CREDENTIALS / workload identity.
    if (credentialsJson) {
      let parsed;
      try {
        parsed = JSON.parse(credentialsJson);
      } catch {
        throw new Error('FIRESTORE_CREDENTIALS_JSON is not valid JSON.');
      }
      options.credentials = { client_email: parsed.client_email, private_key: parsed.private_key };
      if (!options.projectId && parsed.project_id) options.projectId = parsed.project_id;
    }
    this.db = new Firestore(options);
    return this.db;
  }

  async save(enquiry) {
    const id = newId();
    await this._client().collection(this.collection).doc(id).set({ id, ...enquiry });
    return { id };
  }
}

/**
 * Postgres, in the same database as the tenant store (DATABASE_URL). Each
 * enquiry is kept whole as JSON, so a new form field needs no migration.
 */
class PostgresEnquiryStore {
  constructor(config) {
    this.name = 'postgres';
    this.config = config;
    this.pool = null;
    this.ready = null;
  }

  _init() {
    if (!this.ready) {
      this.ready = (async () => {
        const { createPgPool } = require('../store/pgPool');
        this.pool = createPgPool(this.config, 'CONTACT_STORE=postgres');
        await this.pool.query(`
          CREATE TABLE IF NOT EXISTS enquiries (
            id TEXT PRIMARY KEY,
            received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            data JSONB NOT NULL
          )
        `);
      })().catch((error) => {
        // Let the next enquiry try again rather than failing forever.
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  async save(enquiry) {
    await this._init();
    const id = newId();
    await this.pool.query('INSERT INTO enquiries (id, data) VALUES ($1, $2)', [id, JSON.stringify({ id, ...enquiry })]);
    return { id };
  }

  async list() {
    await this._init();
    const { rows } = await this.pool.query('SELECT data FROM enquiries ORDER BY received_at');
    return rows.map((row) => row.data);
  }

  async close() {
    if (this.pool) await this.pool.end();
  }
}

function createEnquiryStore(config) {
  switch ((config.contact.store || 'none').toLowerCase()) {
    case 'postgres':
      return new PostgresEnquiryStore(config);
    case 'firestore':
      return new FirestoreEnquiryStore(config);
    case 'file':
      return new FileEnquiryStore(config);
    case 'memory':
      return new MemoryEnquiryStore();
    case 'none':
    default:
      return null;
  }
}

module.exports = { createEnquiryStore, MemoryEnquiryStore, FileEnquiryStore, FirestoreEnquiryStore, PostgresEnquiryStore };
