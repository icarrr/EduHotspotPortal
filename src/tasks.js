// Scheduled jobs (were the Python scheduler thread). Triggered by Vercel Cron via /api/cron.
import { query, getSettings, audit } from './db.js';
import { withMikrotik } from './mikrotik.js';

export const STUDENT_LOGIN_START = 7; // WITA
export const STUDENT_LOGIN_END = 14; // WITA

export const witaHour = (date = new Date()) => (date.getUTCHours() + 8) % 24; // Asia/Makassar is UTC+8, no DST

export async function expireTrialUsers() {
  const { rows } = await query(
    `SELECT username FROM hotspot_users
     WHERE expires_at IS NOT NULL AND expires_at < now() AND status = 'active' AND role = 'trial'`,
  );
  if (!rows.length) return { expired: 0 };
  let expired = 0;
  await withMikrotik(async (mt) => {
    for (const { username } of rows) {
      const [ok, message] = await mt.disableUser(username);
      if (!ok) { console.error(`Failed to expire ${username}: ${message}`); continue; }
      await audit(null, 'disable', username, 'Auto-expired (trial user)');
      await query(`UPDATE hotspot_users SET status = 'expired' WHERE username = $1`, [username]);
      expired += 1;
    }
  });
  return { expired };
}

async function setLocalStatus(username, status) {
  await query(
    `INSERT INTO hotspot_users (username, role, status) VALUES ($1, 'siswa', $2)
     ON CONFLICT (username) DO UPDATE SET status = EXCLUDED.status`,
    [username, status],
  );
}

export async function studentTimeControl(now = new Date()) {
  const settings = await getSettings();
  if (settings.student_time_control_enabled !== 'true') return { skipped: 'disabled' };

  const hour = witaHour(now);
  const schoolHours = hour >= STUDENT_LOGIN_START && hour < STUDENT_LOGIN_END;

  return withMikrotik(async (mt) => {
    if (!(await mt.connect())) return { error: 'MikroTik connection failed' };
    const allUsers = await mt.getHotspotUsers();
    const siswa = allUsers.filter((u) => String(u.profile) === 'siswa');
    const result = { hour, schoolHours, enabled: 0, disabled: 0, disconnected: 0 };

    for (const u of siswa) {
      const username = String(u.name);
      if (schoolHours === !u.disabled) continue; // already in the wanted state
      const [ok, message] = schoolHours ? await mt.enableUser(username) : await mt.disableUser(username);
      if (!ok) { console.error(`Failed to update ${username}: ${message}`); continue; }
      await audit(null, schoolHours ? 'enable' : 'disable', username,
        schoolHours ? 'Auto-enabled: school hours started' : 'Auto-disabled: outside school hours');
      await setLocalStatus(username, schoolHours ? 'active' : 'time_disabled');
      result[schoolHours ? 'enabled' : 'disabled'] += 1;
    }

    if (!schoolHours) {
      const siswaNames = new Set(siswa.map((u) => String(u.name)));
      for (const s of await mt.getActiveSessions()) {
        if (!siswaNames.has(String(s.user))) continue;
        const [ok] = await mt.disconnectSession(s['.id']);
        if (!ok) continue;
        await audit(null, 'update', String(s.user), 'Session disconnected: outside school hours');
        result.disconnected += 1;
      }
    }
    return result;
  });
}

export async function runAll() {
  const out = {};
  for (const [name, fn] of [['studentTimeControl', studentTimeControl], ['expireTrialUsers', expireTrialUsers]]) {
    try { out[name] = await fn(); } catch (e) { console.error(`${name} failed:`, e); out[name] = { error: 'failed' }; }
  }
  return out;
}

