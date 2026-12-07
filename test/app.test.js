// Integration tests. Need DATABASE_URL pointing at a throwaway Postgres (e.g. a Neon branch).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DEFAULT_ADMIN_PASSWORD ||= 'admin-test-pw';
process.env.CRON_SECRET ||= 'cron-test-secret';

const { app, paginate } = await import('../src/app.js');
const { pool, query, hashPassword, checkPassword, saveSetting, SCHEMA } = await import('../src/db.js');
const { witaHour } = await import('../src/tasks.js');

let server;
let base;

before(async () => {
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${base}/auth/login`); // creates schema + admin
  await query("DELETE FROM login_attempts");
  await query("DELETE FROM operators WHERE username = 'op_test'");
  await query("INSERT INTO operators (username, role, password_hash) VALUES ('op_test', 'operator', $1)", [hashPassword('op-pw')]);
  // Point MikroTik at a closed local port so router calls fail fast.
  await saveSetting('mikrotik_host', '127.0.0.1');
  await saveSetting('mikrotik_port', '1');
});

after(async () => {
  server.close();
  await pool.end();
});

const req = (path, opts = {}) => fetch(`${base}${path}`, { redirect: 'manual', ...opts });
async function login(username, password, ip = '10.0.0.1') {
  const res = await req('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
    body: new URLSearchParams({ username, password }),
  });
  return { res, cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
}

test('password hashing round-trips and rejects wrong passwords', () => {
  const h = hashPassword('s3cret');
  assert.ok(checkPassword('s3cret', h));
  assert.ok(!checkPassword('nope', h));
  assert.ok(!checkPassword('x', 'pbkdf2:legacy'));
});

test('concurrent cold starts create the schema without racing', async () => {
  await query('DROP SCHEMA IF EXISTS race_t CASCADE; CREATE SCHEMA race_t');
  const clients = await Promise.all([1, 2, 3, 4].map(async () => {
    const c = await pool.connect();
    await c.query('SET search_path = race_t');
    return c;
  }));
  try {
    await Promise.all(clients.map((c) => c.query(SCHEMA)));
  } finally {
    for (const c of clients) { await c.query('RESET search_path'); c.release(); }
    await query('DROP SCHEMA race_t CASCADE');
  }
});

test('witaHour is UTC+8', () => {
  assert.equal(witaHour(new Date('2026-01-01T23:00:00Z')), 7);
  assert.equal(witaHour(new Date('2026-01-01T06:00:00Z')), 14);
});

test('paginate mirrors Flask iter_pages with gaps', () => {
  const p = paginate([], 10, 50, 20);
  assert.deepEqual(p.iter_pages(), [1, 2, null, 8, 9, 10, 11, 12, 13, 14, null, 19, 20]);
  assert.equal(p.has_prev, true);
  assert.equal(paginate([], 1, 50, 1).has_next, false);
});

test('every template renders with router-shaped data', async () => {
  const render = (name, ctx) => new Promise((resolve, reject) => app.render(name, ctx, (e, html) => (e ? reject(e) : resolve(html))));
  const user = { '.id': '*1', name: 'budi', password: 'pw', profile: 'siswa', comment: 'role:siswa', disabled: true };
  const session = { '.id': '*A', 'mac-address': 'AA:BB:CC:DD:EE:FF', user: 'budi', address: '10.5.50.2', uptime: '1h', 'idle-time': '0s', logged_in: true };
  const current_user = { is_authenticated: true, username: 'admin', role: 'admin_it', has_role: () => true };
  const pages = {
    'main/dashboard.html': { mikrotik_connected: true, total_users: 1, active_sessions: [session, { logged_in: false }] },
    'users/index.html': { users: [user], search: 'bu' },
    'users/edit.html': { user },
    'users/online.html': { sessions: [session, { logged_in: false, 'mac-address': '11:22:33:44:55:66' }] },
    'users/import_results.html': { created_users: [{ username: 'a"b', password: 'x', name: 'n' }], skipped: 1, errors: ['e'] },
    'users/audit_logs.html': { logs: paginate([{ action: 'create', timestamp: new Date(), operator: { name: 'A' }, target_user: 'x', details: 'd' }], 1, 50, 3) },
    'users/operators.html': { operators: [{ username: 'admin', role: 'admin_it', is_active: true, created_at: new Date() }] },
    'users/set_expiration.html': { username: 'budi', current_expires: new Date('2026-01-01T00:00:00+08:00') },
    'users/bind_mac.html': { username: 'budi', current_mac: 'AA:BB:CC:DD:EE:FF' },
    'users/add.html': {}, 'users/import.html': {},
    'settings/index.html': { settings: {}, role_profiles: [{ id: 1, role: 'siswa', profile_name: 'siswa' }] },
    'settings/expiration.html': { default_expiration_days: '30' },
    'errors/403.html': {}, 'errors/404.html': {}, 'errors/500.html': {},
  };
  for (const [name, ctx] of Object.entries(pages)) {
    const html = await render(name, { current_user, request: { endpoint: 'users.index' }, get_flashed_messages: () => [['info', 'hi']], ...ctx });
    assert.match(html, /<\/html>/, name);
  }
  const exp = await render('users/set_expiration.html', { current_user, ...pages['users/set_expiration.html'] });
  assert.match(exp, /value="2026-01-01"/);
  const users = await render('users/index.html', { current_user, ...pages['users/index.html'] });
  assert.match(users, /\/users\/edit\/budi/);
  const results = await render('users/import_results.html', { current_user, ...pages['users/import_results.html'] });
  assert.match(results, /value="\[\{&quot;username&quot;:&quot;a&#92;&quot;b/); // JSON is HTML-escaped inside the attribute
});

test('anonymous visitors to / get the public landing page', async () => {
  const res = await req('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Edu Hotspot Portal/);
  assert.match(html, /href="\/auth\/login"/);
  assert.match(html, /logo/);
  assert.match(html, /rel="icon" type="image\/svg\+xml" href="\/static\/img\/logo-mark\.svg"/);
});

test('logo assets are served as SVG', async () => {
  for (const f of ['logo.svg', 'logo-mark.svg']) {
    const res = await req(`/static/img/${f}`);
    assert.equal(res.status, 200, f);
    assert.match(res.headers.get('content-type'), /image\/svg\+xml/, f);
  }
});

test('anonymous users are redirected to login', async () => {
  for (const p of ['/users/', '/settings/', '/users/audit-logs']) {
    const res = await req(p);
    assert.equal(res.status, 302, p);
    assert.equal(res.headers.get('location'), '/auth/login');
  }
});

test('login page renders', async () => {
  const res = await req('/auth/login');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /name="password"/);
  assert.match(html, /logo/);
  assert.match(html, /alt="Edu Hotspot Portal"/);
  assert.match(html, /rel="icon" type="image\/svg\+xml" href="\/static\/img\/logo-mark\.svg"/);
});

test('admin logs in, sees dashboard without router, settings and audit logs', async () => {
  const { res, cookie } = await login('admin', process.env.DEFAULT_ADMIN_PASSWORD);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  const dash = await req('/', { headers: { cookie } });
  assert.equal(dash.status, 200);
  const html = await dash.text();
  assert.match(html, /Login successful/);
  assert.match(html, /Audit Logs/); // admin-only sidebar entry
  assert.doesNotMatch(html, /Fitur Utama/); // dashboard, not the landing page
  for (const p of ['/settings/', '/users/audit-logs', '/users/operators', '/users/', '/users/online', '/settings/expiration-settings', '/users/import']) {
    const r = await req(p, { headers: { cookie } });
    assert.equal(r.status, 200, p);
  }
  const settings = await (await req('/settings/', { headers: { cookie } })).text();
  assert.doesNotMatch(settings, /mikrotik_password" value="[^"]/);
  const tc = await (await req('/settings/test-connection', { headers: { cookie } })).json();
  assert.equal(tc.success, false);
});

test('operator cannot reach admin pages', async () => {
  const { cookie } = await login('op_test', 'op-pw', '10.0.0.2');
  assert.equal((await req('/users/', { headers: { cookie } })).status, 200);
  for (const p of ['/settings/', '/users/audit-logs', '/users/operators', '/users/delete/x']) {
    assert.equal((await req(p, { headers: { cookie } })).status, 403, p);
  }
});

test('login is rate limited after 5 failures per IP', async () => {
  for (let i = 0; i < 5; i += 1) assert.equal((await login('admin', 'wrong', '10.9.9.9')).res.status, 200);
  assert.equal((await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.9.9.9')).res.status, 429);
});

test('template download is a real xlsx', async () => {
  const { cookie } = await login('op_test', 'op-pw', '10.0.0.3');
  const res = await req('/users/download-template', { headers: { cookie } });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
});

test('non-xlsx import is rejected', async () => {
  const { cookie } = await login('op_test', 'op-pw', '10.0.0.4');
  const form = new FormData();
  form.append('xlsx_file', new Blob(['hello']), 'evil.csv');
  const res = await req('/users/import', { method: 'POST', headers: { cookie }, body: form });
  assert.equal(res.status, 302);
  const flashCookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const page = await (await req('/users/import', { headers: { cookie: flashCookie || cookie } })).text();
  assert.match(page, /Please upload an XLSX file/);
});

test('cron endpoint requires the secret', async () => {
  assert.equal((await req('/api/cron')).status, 401);
  const res = await req('/api/cron', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
  assert.equal(res.status, 200);
  assert.ok('expireTrialUsers' in (await res.json()));
});
