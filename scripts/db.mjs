// The local PostgreSQL database: it lives in var/pg and only this computer can reach it.
// Usage: node scripts/db.mjs <start|stop|status>. The first start creates everything, .env included.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import pg from 'pg';

const ROOT = path.resolve(import.meta.dirname, '..');
const VAR = path.join(ROOT, 'var');
const DATA = path.join(VAR, 'pg');
const ENV_FILE = path.join(ROOT, '.env');
const DB = 'medislot';

const PLATFORM = { win32: 'windows', darwin: 'darwin' }[process.platform] ?? 'linux';
const { initdb, pg_ctl } = await import(`@embedded-postgres/${PLATFORM}-${process.arch}`);

/** Reads .env, adding any setting that is missing. Secrets are random and different on every computer. */
function ensureEnv() {
  const text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '# Made by scripts/db.mjs for this computer. Never commit it.\n';
  const env = parseEnv(text);
  const secret = (bytes) => randomBytes(bytes).toString('base64url');
  const added = [];
  const setDefault = (key, value) => {
    if (key in env) return;
    env[key] = value;
    added.push(`${key}=${value}\n`);
  };
  setDefault('PG_PORT', '54330');
  setDefault('PG_SUPERUSER_PASSWORD', secret(24));
  setDefault('PG_OWNER_PASSWORD', secret(24));
  setDefault('PG_APP_PASSWORD', secret(24));
  setDefault('DATABASE_URL', `postgresql://medislot_app:${env.PG_APP_PASSWORD}@127.0.0.1:${env.PG_PORT}/${DB}`);
  setDefault('MIGRATION_DATABASE_URL', `postgresql://medislot_owner:${env.PG_OWNER_PASSWORD}@127.0.0.1:${env.PG_PORT}/${DB}`);
  setDefault('APP_ORIGIN', 'http://localhost:3000');
  setDefault('MEDISLOT_DEV_MODE', 'true');
  setDefault('MAIL_TRANSPORT', 'outbox');
  setDefault('PAYMENT_PROVIDER', 'razorpay');
  setDefault('ALLOW_MOCK_PAYMENTS', 'true');
  setDefault('FIELD_ENC_KEY_V1', randomBytes(32).toString('base64'));
  setDefault('CHALLENGE_SECRET', secret(32));
  if (added.length) writeFileSync(ENV_FILE, `${text.trimEnd()}\n${added.join('')}`);
  return env;
}

const running = () => spawnSync(pg_ctl, ['status', '-D', DATA]).status === 0;

/** Creates the empty database files on the first start. */
function createCluster(env) {
  if (existsSync(path.join(DATA, 'PG_VERSION'))) return;
  mkdirSync(VAR, { recursive: true });
  const passwordFile = path.join(VAR, '.pwfile');
  writeFileSync(passwordFile, env.PG_SUPERUSER_PASSWORD);
  try {
    execFileSync(initdb, ['-D', DATA, '-U', 'postgres', `--pwfile=${passwordFile}`, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C'], { stdio: 'inherit' });
  } finally {
    rmSync(passwordFile);
  }
  appendFileSync(path.join(DATA, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nport = ${env.PG_PORT}\ntimezone = 'UTC'\nlog_timezone = 'UTC'\n`);
}

/** Runs SQL as the superuser. */
async function asSuperuser(env, database, work) {
  const client = new pg.Client({ host: '127.0.0.1', port: Number(env.PG_PORT), user: 'postgres', password: env.PG_SUPERUSER_PASSWORD, database });
  await client.connect();
  try {
    await work(client);
  } finally {
    await client.end();
  }
}

/** Two accounts: the owner changes tables, and the app only reads and writes rows. */
async function createAccounts(env) {
  await asSuperuser(env, 'postgres', async (c) => {
    const missing = async (table, column, name) => (await c.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [name])).rowCount === 0;
    for (const [name, rights] of [
      ['medislot_owner', `LOGIN CREATEDB PASSWORD ${c.escapeLiteral(env.PG_OWNER_PASSWORD)}`],
      ['medislot_app', `LOGIN PASSWORD ${c.escapeLiteral(env.PG_APP_PASSWORD)}`],
      ['medislot_chainer', 'NOLOGIN'], // unused, but the first migration gives it rights, so it must exist
    ]) {
      if (await missing('pg_roles', 'rolname', name)) await c.query(`CREATE ROLE ${name} ${rights}`);
    }
    if (await missing('pg_database', 'datname', DB)) await c.query(`CREATE DATABASE ${DB} OWNER medislot_owner`);
  });
  await asSuperuser(env, DB, (c) =>
    c.query(`
      CREATE EXTENSION IF NOT EXISTS citext;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE EXTENSION IF NOT EXISTS btree_gist;
      -- Prisma sends times without a time zone, so the database must read them as UTC.
      ALTER DATABASE ${DB} SET timezone TO 'UTC';
      REVOKE ALL ON DATABASE ${DB} FROM PUBLIC;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${DB} TO medislot_app;
      GRANT USAGE ON SCHEMA public TO medislot_app;
      ALTER DEFAULT PRIVILEGES FOR ROLE medislot_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO medislot_app;
      ALTER DEFAULT PRIVILEGES FOR ROLE medislot_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO medislot_app;`),
  );
}

async function start() {
  const env = ensureEnv();
  createCluster(env);
  if (!running()) {
    // Output is ignored on purpose: the database would hold on to this window's output and never let it finish.
    const { status } = spawnSync(pg_ctl, ['start', '-D', DATA, '-l', path.join(VAR, 'pg.log'), '-w', '-t', '60'], { stdio: 'ignore' });
    if (status !== 0) throw new Error('The database did not start. See var/pg.log');
    console.log(`[db] started on 127.0.0.1:${env.PG_PORT}`);
  }
  await createAccounts(env);
  const prisma = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  execFileSync(process.execPath, [prisma, 'migrate', 'deploy'], { stdio: 'inherit', cwd: ROOT, env: { ...process.env, MIGRATION_DATABASE_URL: env.MIGRATION_DATABASE_URL } });
}

const command = process.argv[2];
if (command === 'start') await start();
else if (command === 'stop') running() ? execFileSync(pg_ctl, ['stop', '-D', DATA, '-m', 'fast', '-w'], { stdio: 'inherit' }) : console.log('[db] not running');
else if (command === 'status') console.log(running() ? '[db] running' : '[db] stopped');
else {
  console.error('usage: node scripts/db.mjs <start|stop|status>');
  process.exit(2);
}
