import crypto from 'node:crypto';
import pg from 'pg';

// Neon: use the pooled connection string (…-pooler…) as DATABASE_URL.
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });

export const query = (text, params) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0];

// The advisory lock serializes concurrent cold starts; parallel CREATE IF NOT EXISTS races in Postgres.
// It is released when this multi-statement query's implicit transaction ends.
export const SCHEMA = `
SELECT pg_advisory_xact_lock(727274);
CREATE TABLE IF NOT EXISTS operators (
  id SERIAL PRIMARY KEY,
  username VARCHAR(64) UNIQUE NOT NULL,
  password_hash VARCHAR(256),
  name VARCHAR(100),
  role VARCHAR(20) DEFAULT 'siswa',
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hotspot_users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(64) UNIQUE NOT NULL,
  password VARCHAR(256),
  name VARCHAR(100),
  role VARCHAR(20),
  profile VARCHAR(50),
  status VARCHAR(20) DEFAULT 'active',
  mac_address VARCHAR(17),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  last_sync TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS role_profiles (
  id SERIAL PRIMARY KEY,
  role VARCHAR(20) UNIQUE NOT NULL,
  profile_name VARCHAR(50) NOT NULL,
  description VARCHAR(100)
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  operator_id INTEGER REFERENCES operators(id),
  action VARCHAR(20),
  target_user VARCHAR(64),
  details TEXT,
  timestamp TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_timestamp_idx ON audit_logs (timestamp DESC);
CREATE TABLE IF NOT EXISTS settings (
  id SERIAL PRIMARY KEY,
  key VARCHAR(50) UNIQUE NOT NULL,
  value TEXT,
  description VARCHAR(200)
);
CREATE TABLE IF NOT EXISTS login_attempts (
  ip VARCHAR(64) NOT NULL,
  ts TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_attempts_ip_ts_idx ON login_attempts (ip, ts);
`;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

export function checkPassword(password, stored) {
  const [algo, salt, hash] = String(stored || '').split('$');
  if (algo !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = crypto.scryptSync(String(password), salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Runs once per cold start: creates tables and the first admin. Idempotent.
let ready;
export function ensureSchema() {
  ready ??= (async () => {
    await pool.query(SCHEMA);
    const { rows } = await pool.query('SELECT 1 FROM operators LIMIT 1');
    if (!rows.length) {
      const password = process.env.DEFAULT_ADMIN_PASSWORD;
      if (!password) throw new Error('DEFAULT_ADMIN_PASSWORD must be set to create the first admin');
      await pool.query(
        `INSERT INTO operators (username, name, role, password_hash) VALUES ('admin', 'Administrator', 'admin_it', $1)
         ON CONFLICT (username) DO NOTHING`,
        [hashPassword(password)],
      );
      console.log('Default admin created: admin');
    }
  })().catch((e) => { ready = undefined; throw e; });
  return ready;
}

export async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function saveSetting(key, value, description = null) {
  await pool.query(
    `INSERT INTO settings (key, value, description) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value, description],
  );
}

export async function audit(operatorId, action, targetUser, details) {
  await pool.query(
    'INSERT INTO audit_logs (operator_id, action, target_user, details) VALUES ($1, $2, $3, $4)',
    [operatorId, action, targetUser, details],
  );
}
