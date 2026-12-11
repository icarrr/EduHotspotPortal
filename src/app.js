import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import cookieSession from 'cookie-session';
import multer from 'multer';
import nunjucks from 'nunjucks';
import ExcelJS from 'exceljs';
import { query, one, ensureSchema, getSettings, saveSetting, audit, hashPassword, checkPassword } from './db.js';
import { withMikrotik, mergeSessions } from './mikrotik.js';
import { runAll } from './tasks.js';

const ROOT = process.cwd();
const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
const ALLOWED_ROLES = ['admin', 'guru', 'siswa', 'trial'];
const MAX_IMPORT_ROWS = 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MIN = 15;
const SESSION_MAX_AGE_MS = 12 * 3600e3;
const USERNAME_RE = /^[\w.@-]{1,64}$/;
const PROFILE_FIELD_RE = /^[A-Za-z0-9_.-]{1,64}$/; // role-profile role / profile_name (SR-03)
const MAC_RE = /^([0-9A-F]{2}[:-]){5}([0-9A-F]{2})$/;
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

if (IS_PROD && (process.env.SECRET_KEY || '').length < 32) {
  throw new Error('SECRET_KEY must be set to at least 32 random characters in production');
}

export const app = express();
app.set('trust proxy', 1); // one hop: the client IP Vercel appends to X-Forwarded-For, not a client-supplied one
app.disable('x-powered-by');
// SR-12. style-src keeps 'unsafe-inline' for the inline <style>/style= in the templates; scripts never get it.
// Google Fonts (Inter) is dynamic per browser, so it is allowed by origin only, without SRI.
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "style-src 'self' https://cdn.jsdelivr.net https://fonts.googleapis.com 'unsafe-inline'",
  "font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
app.use((req, res, next) => {
  res.set({
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  });
  next();
});
// Defaults so error pages render even if a request fails before the session middleware finishes.
Object.assign(app.locals, {
  get_flashed_messages: () => [],
  request: { endpoint: null },
  current_user: { is_authenticated: false, has_role: () => false },
});

// ---------- templates (Jinja2 templates run unchanged-ish on Nunjucks) ----------
const routes = {}; // endpoint name -> path, for url_for()
const env = nunjucks.configure(path.join(ROOT, 'views'), { autoescape: true, express: app });
env.addGlobal('url_for', (endpoint, params = {}) => {
  if (endpoint === 'static') return `/static/${params.filename}`;
  let p = routes[endpoint];
  if (!p) throw new Error(`Unknown endpoint ${endpoint}`);
  const rest = { ...params };
  delete rest.__keywords;
  p = p.replace(/:(\w+)/g, (_, k) => { const v = rest[k]; delete rest[k]; return encodeURIComponent(v); });
  const qs = new URLSearchParams(rest).toString();
  return qs ? `${p}?${qs}` : p;
});
env.addFilter('tojson', (v) => JSON.stringify(v));
// Dates are shown in WITA (Asia/Makassar, UTC+8) like the school's clock.
env.addFilter('strftime', (d, fmt) => {
  if (!d) return '';
  const w = new Date(new Date(d).getTime() + 8 * 3600e3);
  const pad = (n) => String(n).padStart(2, '0');
  return fmt.replace('%Y', w.getUTCFullYear()).replace('%m', pad(w.getUTCMonth() + 1)).replace('%d', pad(w.getUTCDate()))
    .replace('%H', pad(w.getUTCHours())).replace('%M', pad(w.getUTCMinutes())).replace('%S', pad(w.getUTCSeconds()));
});

// ---------- middleware ----------
app.use(express.static(path.join(ROOT, 'public'))); // on Vercel the CDN serves public/ before this runs
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(cookieSession({
  name: 'ehp_session',
  keys: [process.env.SECRET_KEY || 'dev-secret-key-change-in-production'],
  httpOnly: true,
  sameSite: 'lax',
  secure: IS_PROD,
  maxAge: SESSION_MAX_AGE_MS,
}));

app.use(async (req, res, next) => {
  await ensureSchema();
  req.flash = (message, category = 'info') => { req.session.flashes = [...(req.session.flashes || []), [category, message]]; };
  res.locals.get_flashed_messages = () => { const f = req.session.flashes || []; req.session.flashes = null; return f; };
  res.locals.request = { endpoint: null };
  res.locals.current_user = { is_authenticated: false, has_role: () => false };
  if (req.session.uid) {
    const fresh = Date.now() - (req.session.iat || 0) < SESSION_MAX_AGE_MS; // server-side expiry, a copied cookie stops working
    const op = fresh && await one('SELECT id, username, name, role, active FROM operators WHERE id = $1', [req.session.uid]);
    if (op?.active) {
      req.user = op;
      res.locals.current_user = { ...op, is_authenticated: true, is_active: true, has_role: (...r) => r.includes(op.role) };
    } else {
      req.session = {}; // expired session, or deleted/deactivated operator
    }
  }
  req.session.csrf ||= crypto.randomBytes(32).toString('base64url');
  res.locals.csrf_token = req.session.csrf;
  next();
});

const csrfOk = (req) => {
  const given = Buffer.from(String(req.body?._csrf ?? ''));
  const want = Buffer.from(req.session.csrf);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
};
// Every state-changing request needs the session's token. The multipart import checks it itself after multer.
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path === '/api/cron') return next();
  if (req.path === '/users/import' && req.is('multipart/form-data')) return next();
  return csrfOk(req) ? next() : forbidden(res);
});

const loginRequired = (req, res, next) => (req.user ? next() : res.redirect(routes['auth.login']));
const roleRequired = (...roles) => (req, res, next) => (roles.includes(req.user?.role) ? next() : forbidden(res));
const operatorRequired = [loginRequired, roleRequired('admin_it', 'operator')];
const adminRequired = [loginRequired, roleRequired('admin_it')];
const forbidden = (res) => res.status(403).render('errors/403.html');

// Registers a route under a Flask-style endpoint name so templates' url_for() keeps working.
function route(methods, endpoint, p, ...handlers) {
  routes[endpoint] = p;
  const tag = (req, res, next) => { res.locals.request.endpoint = endpoint; next(); };
  for (const m of methods) app[m](p, tag, ...handlers);
}

const generatePassword = (len = 6) => {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from({ length: len }, () => chars[crypto.randomInt(chars.length)]).join('');
};

const sendXlsx = async (res, wb, filename) => {
  res.setHeader('Content-Type', XLSX_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
  res.send(Buffer.from(await wb.xlsx.writeBuffer()));
};

const param = (req, name) => String(req.params[name] ?? '');

// ---------- auth ----------
route(['get'], 'auth.login', '/auth/login', (req, res) => res.render('auth/login.html'));
app.post('/auth/login', async (req, res) => {
  const ip = String(req.ip || 'unknown').slice(0, 64);
  // Record the attempt before counting, so a burst of parallel guesses cannot all see a low count.
  await query('INSERT INTO login_attempts (ip) VALUES ($1)', [ip]);
  const { n } = await one(
    `SELECT count(*)::int AS n FROM login_attempts WHERE ip = $1 AND ts > now() - interval '${LOGIN_WINDOW_MIN} minutes'`, [ip]);
  if (n > LOGIN_MAX_FAILS) {
    req.flash(`Too many failed attempts. Try again in ${LOGIN_WINDOW_MIN} minutes.`, 'danger');
    return res.status(429).render('auth/login.html');
  }
  const username = String(req.body.username || '');
  const op = await one('SELECT id, password_hash, active FROM operators WHERE username = $1', [username]);
  if (op?.active && checkPassword(req.body.password || '', op.password_hash)) {
    await query('DELETE FROM login_attempts WHERE ip = $1', [ip]);
    req.session = { uid: op.id, iat: Date.now() }; // fresh session object; the next request issues a new CSRF token
    req.flash('Login successful', 'success');
    return res.redirect(routes['main.dashboard']);
  }
  await query(`DELETE FROM login_attempts WHERE ts < now() - interval '1 day'`);
  req.flash('Invalid username or password', 'danger');
  res.render('auth/login.html');
});

route(['post'], 'auth.logout', '/auth/logout', loginRequired, (req, res) => {
  req.session = { flashes: [['info', 'Logged out successfully']] };
  res.redirect(routes['auth.login']);
});

// ---------- dashboard ----------
// Visitors without a session get the public landing page instead of a bare redirect to login.
const landingOrNext = (req, res, next) => (req.user ? next() : res.render('landing.html'));
route(['get'], 'main.dashboard', '/', landingOrNext, async (req, res) => {
  const data = await withMikrotik(async (mt) => {
    if (!(await mt.connect())) return { mikrotik_connected: false, active_sessions: [] };
    const [users, active, hosts] = [await mt.getHotspotUsers(), await mt.getActiveSessions(), await mt.getHosts()];
    await syncUsersToDb(users);
    return {
      mikrotik_connected: true,
      total_users: users.length,
      online_users: active.length,
      disabled_users: users.filter((u) => u.disabled === true).length,
      active_sessions: mergeSessions(hosts, active),
    };
  });
  const { n } = await one(`SELECT count(*)::int AS n FROM hotspot_users WHERE created_at >= date_trunc('day', now())`);
  res.render('main/dashboard.html', { total_users: 0, online_users: 0, disabled_users: 0, ...data, new_today: n });
});

// Keeps a local record of router users (creation dates etc.); never overwrites existing rows.
async function syncUsersToDb(mikrotikUsers) {
  if (!mikrotikUsers.length) return;
  const rows = mikrotikUsers.map((u) => {
    const comment = u.comment ? String(u.comment).replace('role:', '') : '';
    return [String(u.name ?? ''), comment, comment || 'siswa', u.profile || '', u.disabled === true ? 'disabled' : 'active'];
  });
  await query(
    `INSERT INTO hotspot_users (username, name, role, profile, status)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
     ON CONFLICT (username) DO NOTHING`,
    [0, 1, 2, 3, 4].map((i) => rows.map((r) => r[i])),
  );
}

// ---------- hotspot users ----------
route(['get'], 'users.index', '/users/', operatorRequired, async (req, res) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  let users = await withMikrotik((mt) => mt.getHotspotUsers());
  if (search) {
    users = users.filter((u) => String(u.name ?? '').toLowerCase().includes(search) || String(u.comment ?? '').toLowerCase().includes(search));
    if (!users.length) req.flash(`No users found for "${search}"`, 'info');
  }
  // Passwords are fetched one at a time from users.password (admin only), never sent in the list.
  res.set('Cache-Control', 'no-store');
  res.render('users/index.html', { users: users.map(({ password, ...u }) => u), search });
});

route(['get'], 'users.password', '/users/password/:username', adminRequired, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const username = param(req, 'username');
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'Invalid username' });
  // getHotspotUsers logs router errors server-side and returns [] on failure.
  const user = (await withMikrotik((mt) => mt.getHotspotUsers())).find((u) => String(u.name) === username);
  if (!user) return res.status(404).json({ error: 'Password unavailable' });
  res.json({ username, password: String(user.password ?? '') });
});

route(['get', 'post'], 'users.add', '/users/add', operatorRequired, async (req, res) => {
  if (req.method !== 'POST') return res.render('users/add.html');
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '') || generatePassword();
  const role = ALLOWED_ROLES.includes(req.body.role) ? req.body.role : 'siswa';
  if (!USERNAME_RE.test(username)) {
    req.flash('Username must be 1-64 characters: letters, numbers, _ . @ -', 'danger');
    return res.render('users/add.html');
  }
  const [ok, message] = await withMikrotik((mt) => mt.addHotspotUser(username, password, role, role));
  if (!ok) {
    console.error(`Add ${username} failed: ${message}`);
    req.flash('Failed to add user', 'danger');
    return res.render('users/add.html');
  }
  await audit(req.user.id, 'create', username, `Role: ${role}`);
  // Shown on this response only: a flash would keep the password in the (signed, not encrypted) session cookie.
  res.set('Cache-Control', 'no-store');
  res.render('users/add.html', {
    get_flashed_messages: () => [...res.locals.get_flashed_messages(), ['success', `User ${username} added successfully. Password: ${password}`]],
  });
});

route(['get', 'post'], 'users.edit', '/users/edit/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  await withMikrotik(async (mt) => {
    const user = (await mt.getHotspotUsers()).find((u) => String(u.name) === username);
    if (!user) {
      req.flash('User not found', 'danger');
      return res.redirect(routes['users.index']);
    }
    if (req.method !== 'POST') return res.render('users/edit.html', { user });
    const profile = String(req.body.profile || '');
    const disabled = req.body.enabled ? 'no' : 'yes';
    const [ok, message] = await mt.editHotspotUser(username, { profile, disabled });
    if (ok) {
      await audit(req.user.id, 'update', username, `Profile: ${profile}, disabled: ${disabled}`);
      req.flash(`User ${username} updated`, 'success');
    } else {
      console.error(`Update ${username} failed: ${message}`);
      req.flash('Failed to update user', 'danger');
    }
    res.redirect(routes['users.index']);
  });
});

route(['post'], 'users.delete', '/users/delete/:username', adminRequired, async (req, res) => {
  const username = param(req, 'username');
  const [ok, message] = await withMikrotik((mt) => mt.deleteHotspotUser(username));
  if (ok) {
    await audit(req.user.id, 'delete', username, 'Deleted');
    req.flash(`User ${username} deleted`, 'success');
  } else {
    console.error(`Delete ${username} failed: ${message}`);
    req.flash('Failed to delete user', 'danger');
  }
  res.redirect(routes['users.index']);
});

route(['post'], 'users.bulk_delete', '/users/bulk-delete', adminRequired, async (req, res) => {
  const usernames = [req.body.usernames ?? []].flat().map(String);
  if (!usernames.length) {
    req.flash('No users selected', 'warning');
    return res.redirect(routes['users.index']);
  }
  let deleted = 0;
  let failed = 0;
  await withMikrotik(async (mt) => {
    for (const username of usernames) {
      const [ok] = await mt.deleteHotspotUser(username);
      if (ok) { deleted += 1; await audit(req.user.id, 'delete', username, 'Bulk delete'); } else failed += 1;
    }
  });
  if (deleted) req.flash(`${deleted} user(s) deleted successfully`, 'success');
  if (failed) req.flash(`${failed} user(s) failed to delete`, 'danger');
  res.redirect(routes['users.index']);
});

route(['get', 'post'], 'users.reset_password', '/users/reset-password/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  if (req.method !== 'POST') {
    res.set('Cache-Control', 'no-store');
    return res.json({ password: crypto.randomBytes(6).toString('base64url').slice(0, 8), username });
  }
  const newPassword = String(req.body.password || '').trim();
  if (!newPassword) {
    req.flash('Password cannot be empty', 'danger');
    return res.redirect(routes['users.index']);
  }
  const [ok, message] = await withMikrotik((mt) => mt.resetPassword(username, newPassword));
  if (ok) {
    await audit(req.user.id, 'reset', username, 'Password reset by operator');
    req.flash(`Password for ${username} has been reset`, 'success');
  } else {
    console.error(`Password reset for ${username} failed: ${message}`);
    req.flash('Failed to reset password', 'danger');
  }
  res.redirect(routes['users.index']);
});

route(['post'], 'users.reset_counters', '/users/reset-counters/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  const [ok, message] = await withMikrotik((mt) => mt.resetUserCounters(username));
  if (ok) {
    await audit(req.user.id, 'update', username, 'Counters reset');
    req.flash(`Counters reset for ${username}`, 'success');
  } else {
    console.error(`Counter reset for ${username} failed: ${message}`);
    req.flash('Failed to reset counters', 'danger');
  }
  res.redirect(routes['users.index']);
});

route(['post'], 'users.toggle', '/users/toggle/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  await withMikrotik(async (mt) => {
    const user = (await mt.getHotspotUsers()).find((u) => String(u.name) === username);
    if (!user) return req.flash('User not found', 'danger');
    const enable = user.disabled === true;
    const [ok, message] = enable ? await mt.enableUser(username) : await mt.disableUser(username);
    if (!ok) { console.error(`Toggle ${username} failed: ${message}`); return req.flash('Failed to update user', 'danger'); }
    await audit(req.user.id, enable ? 'enable' : 'disable', username, 'Toggled by operator');
    req.flash(`User ${username} ${enable ? 'enabled' : 'disabled'}`, 'success');
  });
  res.redirect(routes['users.index']);
});

route(['get'], 'users.online_sessions', '/users/online', operatorRequired, async (req, res) => {
  const sessions = await withMikrotik(async (mt) => mergeSessions(await mt.getHosts(), await mt.getActiveSessions()));
  res.render('users/online.html', { sessions });
});

route(['post'], 'users.disconnect', '/users/disconnect/:session_id', operatorRequired, async (req, res) => {
  const sessionId = param(req, 'session_id');
  const [ok, message] = await withMikrotik((mt) => mt.disconnectSession(sessionId));
  if (ok) {
    await audit(req.user.id, 'update', sessionId, 'Session disconnected');
    req.flash('Session disconnected', 'success');
  } else {
    console.error(`Disconnect ${sessionId} failed: ${message}`);
    req.flash('Failed to disconnect', 'danger');
  }
  res.redirect(routes['users.online_sessions']);
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }).single('xlsx_file');

route(['get', 'post'], 'users.import_users', '/users/import', operatorRequired, async (req, res) => {
  if (req.method !== 'POST') return res.render('users/import.html');
  res.set('Cache-Control', 'no-store'); // the results page lists new passwords
  const back = (msg) => { req.flash(msg, 'danger'); res.redirect(routes['users.import_users']); };
  try {
    await new Promise((resolve, reject) => upload(req, res, (e) => (e ? reject(e) : resolve())));
  } catch (e) {
    return back(e.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 5MB)' : 'Upload failed');
  }
  if (!csrfOk(req)) return forbidden(res);
  if (!req.file || !req.file.originalname) return back('No file selected');
  if (!req.file.originalname.toLowerCase().endsWith('.xlsx')) return back('Please upload an XLSX file');

  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(req.file.buffer);
  } catch (e) {
    console.error('XLSX import error:', e.message);
    return back('Error processing file');
  }
  const ws = wb.worksheets[0];
  if (!ws) return back('Error processing file');
  const rows = [];
  ws.eachRow((row, n) => { if (n > 1) rows.push([1, 2, 3].map((c) => String(row.getCell(c).text ?? '').trim())); });
  if (rows.length > MAX_IMPORT_ROWS) return back(`Too many rows (max ${MAX_IMPORT_ROWS})`);

  const created_users = [];
  const errors = [];
  let skipped = 0;
  await withMikrotik(async (mt) => {
    const existing = new Set((await mt.getHotspotUsers()).map((u) => String(u.name)));
    for (const [username, name, rawRole] of rows) {
      if (!username) continue;
      if (!USERNAME_RE.test(username)) { errors.push(`${username.slice(0, 64)}: invalid username`); continue; }
      if (existing.has(username)) { skipped += 1; continue; }
      const role = ALLOWED_ROLES.includes(rawRole.toLowerCase()) ? rawRole.toLowerCase() : 'siswa';
      const password = generatePassword();
      const [ok, message] = await mt.addHotspotUser(username, password, role, role);
      if (!ok) { console.error(`Import ${username} failed: ${message}`); errors.push(`${username}: failed`); continue; }
      existing.add(username);
      created_users.push({ username, password, name: name.slice(0, 100) });
      await audit(req.user.id, 'bulk_import', username, `Imported via XLSX, Role: ${role}`);
    }
  });

  if (created_users.length) return res.render('users/import_results.html', { created_users, skipped, errors });
  if (skipped) req.flash(`Skipped ${skipped} duplicate users`, 'warning');
  for (const err of errors.slice(0, 5)) req.flash(err, 'danger');
  res.redirect(routes['users.index']);
});

route(['get'], 'users.download_template', '/users/download-template', operatorRequired, async (req, res) => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Users Template');
  ws.addRows([['username', 'nama', 'role'], ['12345', 'Budi Santoso', 'siswa'], ['67890', 'Siti Nurhaliza', 'guru'], ['11111', 'Ahmad Staff', 'trial']]);
  await sendXlsx(res, wb, 'users_template.xlsx');
});

route(['post'], 'users.download_passwords', '/users/download-passwords', adminRequired, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let users = [];
  try { users = JSON.parse(String(req.body.data || '[]')); } catch { /* empty sheet */ }
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('User Passwords');
  ws.addRow(['username', 'nama', 'password']);
  for (const u of Array.isArray(users) ? users : []) ws.addRow([String(u?.username ?? ''), String(u?.name ?? ''), String(u?.password ?? '')]);
  await sendXlsx(res, wb, 'user_passwords.xlsx');
});

route(['get'], 'users.export_users', '/users/export', adminRequired, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const users = await withMikrotik((mt) => mt.getHotspotUsers());
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Hotspot Users');
  ws.columns = [
    { header: 'username', width: 25, style: { numFmt: '@' } },
    { header: 'password', width: 20, style: { numFmt: '@' } },
    { header: 'role', width: 12 },
    { header: 'profile', width: 15 },
  ];
  for (const u of users) {
    const comment = String(u.comment ?? '');
    ws.addRow([String(u.name ?? ''), String(u.password ?? ''), comment.startsWith('role:') ? comment.slice(5) : '', u.profile ?? '']);
  }
  await sendXlsx(res, wb, 'hotspot_users.xlsx');
});

route(['get', 'post'], 'users.bind_mac', '/users/bind-mac/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  const local = await one('SELECT mac_address FROM hotspot_users WHERE username = $1', [username]);
  const page = () => res.render('users/bind_mac.html', { username, current_mac: local?.mac_address });
  if (req.method !== 'POST') return page();
  const mac = String(req.body.mac_address || '').trim().toUpperCase();
  if (!MAC_RE.test(mac)) {
    req.flash('Invalid MAC address format. Use AA:BB:CC:DD:EE:FF', 'danger');
    return res.redirect(req.originalUrl);
  }
  const [ok, message] = await withMikrotik((mt) => mt.bindMacToUser(username, mac));
  if (!ok) { console.error(`Bind MAC ${username} failed: ${message}`); req.flash('Failed to bind MAC', 'danger'); return page(); }
  await audit(req.user.id, 'update', username, `MAC bound: ${mac}`);
  await query(
    `INSERT INTO hotspot_users (username, mac_address) VALUES ($1, $2)
     ON CONFLICT (username) DO UPDATE SET mac_address = EXCLUDED.mac_address`, [username, mac]);
  req.flash(`MAC address ${mac} bound to ${username}`, 'success');
  res.redirect(routes['users.index']);
});

route(['post'], 'users.unbind_mac', '/users/unbind-mac/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  const [ok, message] = await withMikrotik((mt) => mt.unbindMacFromUser(username));
  if (ok) {
    await audit(req.user.id, 'update', username, 'MAC unbound');
    await query('UPDATE hotspot_users SET mac_address = NULL WHERE username = $1', [username]);
    req.flash(`MAC address unbound from ${username}`, 'success');
  } else {
    console.error(`Unbind MAC ${username} failed: ${message}`);
    req.flash('Failed to unbind MAC', 'danger');
  }
  res.redirect(routes['users.index']);
});

route(['get', 'post'], 'users.set_expiration', '/users/set-expiration/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  if (req.method !== 'POST') {
    const local = await one('SELECT expires_at FROM hotspot_users WHERE username = $1', [username]);
    return res.render('users/set_expiration.html', { username, current_expires: local?.expires_at });
  }
  const dateStr = String(req.body.expire_date || '');
  let expires = null;
  if (dateStr) {
    expires = new Date(`${dateStr}T00:00:00+08:00`); // midnight WITA
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || Number.isNaN(expires.getTime())) {
      req.flash('Invalid date format', 'danger');
      return res.redirect(routes['users.index']);
    }
  }
  await audit(req.user.id, 'update', username, expires ? `Expires: ${dateStr}` : 'Expiration removed');
  await query(
    `INSERT INTO hotspot_users (username, expires_at) VALUES ($1, $2)
     ON CONFLICT (username) DO UPDATE SET expires_at = EXCLUDED.expires_at`, [username, expires]);
  req.flash(expires ? `Expiration set for ${username}` : `Expiration removed for ${username}`, 'success');
  res.redirect(routes['users.index']);
});

// ---------- operators & audit ----------
route(['get', 'post'], 'users.operators', '/users/operators', adminRequired, async (req, res) => {
  if (req.method === 'POST') {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const name = String(req.body.name || '').slice(0, 100);
    const role = String(req.body.role || 'operator');
    const fail = (m) => { req.flash(m, 'danger'); res.redirect(routes['users.operators']); };
    if (!username || !password) return fail('Username and password required');
    if (!USERNAME_RE.test(username)) return fail('Invalid username');
    if (!['admin_it', 'operator'].includes(role)) return fail('Invalid role');
    if (await one('SELECT 1 FROM operators WHERE username = $1', [username])) return fail('Username already exists');
    await query('INSERT INTO operators (username, name, role, active, password_hash) VALUES ($1, $2, $3, true, $4)',
      [username, name, role, hashPassword(password)]);
    await audit(req.user.id, 'create', username, `New operator, Role: ${role}`);
    req.flash(`Operator ${username} added successfully`, 'success');
    return res.redirect(routes['users.operators']);
  }
  const { rows } = await query('SELECT id, username, name, role, active, created_at FROM operators ORDER BY id');
  res.render('users/operators.html', { operators: rows.map((o) => ({ ...o, is_active: o.active })) });
});

route(['get'], 'users.audit_logs', '/users/audit-logs', adminRequired, async (req, res) => {
  const perPage = 50;
  const { total } = await one('SELECT count(*)::int AS total FROM audit_logs');
  const pages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(Math.max(1, parseInt(req.query.page, 10) || 1), pages);
  const { rows } = await query(
    `SELECT l.*, o.username AS op_username, o.name AS op_name FROM audit_logs l
     LEFT JOIN operators o ON o.id = l.operator_id
     ORDER BY l.timestamp DESC, l.id DESC LIMIT $1 OFFSET $2`, [perPage, (page - 1) * perPage]);
  const items = rows.map((l) => ({
    ...l,
    operator: l.operator_id ? { username: l.op_username, name: l.op_name } : { username: 'system', name: 'System' },
  }));
  res.render('users/audit_logs.html', { logs: paginate(items, page, perPage, pages) });
});

// Same shape as Flask-SQLAlchemy's Pagination (iter_pages yields null for gaps).
export function paginate(items, page, perPage, pages) {
  return {
    items, page, per_page: perPage, pages,
    has_prev: page > 1, has_next: page < pages, prev_num: page - 1, next_num: page + 1,
    iter_pages() {
      const out = [];
      let last = 0;
      for (let p = 1; p <= pages; p += 1) {
        if (p <= 2 || p > pages - 2 || (p >= page - 2 && p <= page + 4)) {
          if (last && p - last > 1) out.push(null);
          out.push(p);
          last = p;
        }
      }
      return out;
    },
  };
}

// ---------- settings ----------
route(['get', 'post'], 'settings.index', '/settings/', adminRequired, async (req, res) => {
  if (req.method === 'POST') {
    const port = parseInt(req.body.mikrotik_port, 10);
    const host = String(req.body.mikrotik_host || '').trim();
    if (!host || host.length > 253 || !(port > 0 && port < 65536)) {
      req.flash('Invalid host or port', 'danger');
      return res.redirect(routes['settings.index']);
    }
    const tlsCert = String(req.body.mikrotik_tls_cert || '').trim();
    if (tlsCert) {
      try { new crypto.X509Certificate(tlsCert); } catch {
        req.flash('Invalid router certificate (paste the PEM of the router certificate)', 'danger');
        return res.redirect(routes['settings.index']);
      }
    }
    await saveSetting('mikrotik_host', host);
    await saveSetting('mikrotik_port', String(port));
    await saveSetting('mikrotik_user', String(req.body.mikrotik_user || '').trim());
    await saveSetting('mikrotik_use_ssl', req.body.mikrotik_use_ssl ? 'true' : 'false');
    await saveSetting('student_time_control_enabled', req.body.student_time_control_enabled ? 'true' : 'false');
    if (req.body.mikrotik_password) await saveSetting('mikrotik_password', String(req.body.mikrotik_password));
    if (tlsCert) await saveSetting('mikrotik_tls_cert', tlsCert);
    await audit(req.user.id, 'settings_update', 'settings', 'Updated MikroTik settings');
    req.flash('Settings saved successfully', 'success');
    return res.redirect(routes['settings.index']);
  }
  const settings = await getSettings();
  delete settings.mikrotik_password; // never sent back to the browser
  if (settings.mikrotik_tls_cert) settings.tls_fingerprint = new crypto.X509Certificate(settings.mikrotik_tls_cert).fingerprint256;
  const { rows: role_profiles } = await query('SELECT * FROM role_profiles ORDER BY id');
  res.render('settings/index.html', {
    settings, role_profiles, student_time_control_enabled: settings.student_time_control_enabled === 'true',
  });
});

route(['get'], 'settings.test_connection', '/settings/test-connection', adminRequired, async (req, res) => {
  await withMikrotik(async (mt) => {
    if (await mt.connect()) return res.json({ success: true, message: 'Connection successful' });
    res.json({
      success: false,
      message: 'Connection failed', // host and port stay in the server log (mikrotik.js)
      hint: 'Check: 1) API user enabled, 2) API service running, 3) Firewall rules (router must be reachable from the internet), 4) Correct credentials',
    });
  });
});

route(['post'], 'settings.add_role_profile', '/settings/role-profile/add', adminRequired, async (req, res) => {
  const role = String(req.body.role || '').trim();
  const profile = String(req.body.profile_name || '').trim();
  const description = String(req.body.description || '').slice(0, 100);
  if (!PROFILE_FIELD_RE.test(role) || role.length > 20 || !PROFILE_FIELD_RE.test(profile) || profile.length > 50) {
    req.flash('Invalid role or profile name', 'danger');
    return res.redirect(routes['settings.index']);
  }
  await query(
    `INSERT INTO role_profiles (role, profile_name, description) VALUES ($1, $2, $3)
     ON CONFLICT (role) DO UPDATE SET profile_name = EXCLUDED.profile_name, description = EXCLUDED.description`,
    [role, profile, description]);
  await audit(req.user.id, 'profile_mapping_change', role, `Profile: ${profile}`);
  req.flash('Role-profile mapping saved', 'success');
  res.redirect(routes['settings.index']);
});

route(['post'], 'settings.init_profiles', '/settings/init-profiles', adminRequired, async (req, res) => {
  await query(
    `INSERT INTO role_profiles (role, profile_name, description) VALUES
       ('admin', 'admin', 'Administrator access'), ('guru', 'guru', 'Teacher hotspot access'),
       ('siswa', 'siswa', 'Student hotspot access'), ('trial', 'trial', 'Trial user access')
     ON CONFLICT (role) DO NOTHING`);
  await audit(req.user.id, 'profile_mapping_change', 'settings', 'Initialized default role profiles');
  req.flash('Default role-profile mappings initialized', 'success');
  res.redirect(routes['settings.index']);
});

route(['post'], 'settings.delete_role_profile', '/settings/role-profile/delete/:id', adminRequired, async (req, res, next) => {
  const id = parseInt(req.params.id, 10);
  const deleted = Number.isInteger(id) && (await one('DELETE FROM role_profiles WHERE id = $1 RETURNING role', [id]));
  if (!deleted) return next(); // 404
  await audit(req.user.id, 'profile_mapping_change', deleted.role, 'Mapping deleted');
  req.flash('Role profile mapping deleted', 'success');
  res.redirect(routes['settings.index']);
});

route(['get', 'post'], 'settings.expiration_settings', '/settings/expiration-settings', adminRequired, async (req, res) => {
  if (req.method === 'POST') {
    const days = String(req.body.default_expiration_days || '').trim();
    if (days && !/^\d{1,4}$/.test(days)) {
      req.flash('Invalid number of days', 'danger');
      return res.redirect(routes['settings.expiration_settings']);
    }
    await saveSetting('default_expiration_days', days, 'Auto-expiration settings');
    await saveSetting('auto_expire_enabled', req.body.auto_expire_enabled ? 'true' : 'false', 'Auto-expiration settings');
    await audit(req.user.id, 'settings_update', 'settings', 'Updated expiration settings');
    req.flash('Expiration settings updated', 'success');
    return res.redirect(routes['settings.expiration_settings']);
  }
  const s = await getSettings();
  res.render('settings/expiration.html', {
    default_expiration_days: s.default_expiration_days || '30',
    auto_expire_enabled: s.auto_expire_enabled === 'true',
  });
});

// ---------- cron (Vercel Cron sends "Authorization: Bearer $CRON_SECRET") ----------
app.get('/api/cron', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const given = Buffer.from(String(req.headers.authorization || ''));
  const want = Buffer.from(`Bearer ${secret}`);
  if (!secret || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).json({ error: 'unauthorized' });
  res.json(await runAll());
});

// ---------- errors ----------
app.use((req, res) => res.status(404).render('errors/404.html'));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return;
  res.status(500).render('errors/500.html');
});

export default app;
