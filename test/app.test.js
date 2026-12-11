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
const cookieOf = (res, fallback = '') => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') || fallback;
// Reads the session's CSRF token from the login form; returns the cookie that holds it.
async function csrf(cookie = '') {
  const res = await req('/auth/login', { headers: { cookie } });
  const token = (await res.text()).match(/name="_csrf" value="([^"]+)"/)[1];
  return { cookie: cookieOf(res, cookie), token };
}
const post = (path, cookie, fields = {}) => req(path, {
  method: 'POST',
  headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields),
});
async function login(username, password, ip = '10.0.0.1') {
  const s = await csrf();
  const res = await req('/auth/login', {
    method: 'POST',
    headers: { cookie: s.cookie, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
    body: new URLSearchParams({ _csrf: s.token, username, password }),
  });
  return { res, cookie: cookieOf(res) };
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
    const html = await render(name, { current_user, csrf_token: 'tok', request: { endpoint: 'users.index' }, get_flashed_messages: () => [['info', 'hi']], ...ctx });
    assert.match(html, /<\/html>/, name);
    const posts = html.match(/<form[^>]*method="post"[^>]*>/gi) ?? [];
    assert.equal((html.match(/name="_csrf" value="tok"/g) ?? []).length, posts.length, `${name}: every POST form carries the CSRF token`);
    assert.doesNotMatch(html, /\son[a-z]+=/i, `${name}: no inline event handler`);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i, `${name}: no inline <script>`);
    assert.doesNotMatch(html, /<a\b[^>]*\bhref="javascript:/i, `${name}: no javascript: URL`);
    assert.doesNotMatch(html, /href="\/(auth\/logout|users\/(delete|toggle|reset-counters|disconnect|unbind-mac)\/|settings\/(init-profiles|role-profile\/delete\/))/, `${name}: POST-only route linked by href`);
  }
  const exp = await render('users/set_expiration.html', { current_user, ...pages['users/set_expiration.html'] });
  assert.match(exp, /value="2026-01-01"/);
  const users = await render('users/index.html', { current_user, ...pages['users/index.html'] });
  assert.match(users, /\/users\/edit\/budi/);
  assert.doesNotMatch(users, /data-password/);
  assert.match(users, /data-url="\/users\/password\/budi"/);
  // A router-side name with a quote lands in a data-* attribute as text, never in JS.
  const evil = "x');alert(1);//";
  const evilUsers = await render('users/index.html', { current_user, csrf_token: 't', users: [{ ...user, name: evil }] });
  assert.match(evilUsers, /data-confirm="Delete user x&#39;\);alert\(1\);\/\/\?"/);
  const results = await render('users/import_results.html', { current_user, ...pages['users/import_results.html'] });
  assert.match(results, /value="\[\{&quot;username&quot;:&quot;a&#92;&quot;b/); // JSON is HTML-escaped inside the attribute
  // SR-08: operators get no password column, no Export link, no password download.
  const operator = { is_authenticated: true, username: 'op', role: 'operator', has_role: (...r) => r.includes('operator') };
  const opUsers = await render('users/index.html', { current_user: operator, ...pages['users/index.html'] });
  assert.doesNotMatch(opUsers, /<th>Password<\/th>|password-mask|\/users\/password\/|\/users\/export/);
  const opEmpty = await render('users/index.html', { current_user: operator, users: [] });
  assert.match(opEmpty, /colspan="6"/);
  const opResults = await render('users/import_results.html', { current_user: operator, ...pages['users/import_results.html'] });
  assert.doesNotMatch(opResults, /\/users\/download-passwords/);
  assert.match(opResults, /Only an admin can download them/);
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
  assert.equal(tc.message, 'Connection failed'); // no host or port
});

test('operator cannot reach admin pages', async () => {
  const { cookie } = await login('op_test', 'op-pw', '10.0.0.2');
  assert.equal((await req('/users/', { headers: { cookie } })).status, 200);
  for (const p of ['/settings/', '/users/audit-logs', '/users/operators']) {
    assert.equal((await req(p, { headers: { cookie } })).status, 403, p);
  }
  const s = await csrf(cookie);
  assert.equal((await post('/users/delete/x', s.cookie, { _csrf: s.token })).status, 403);
});

test('passwords are admin-only and never cached', async () => {
  const op = await login('op_test', 'op-pw', '10.0.0.5');
  const opCsrf = await csrf(op.cookie);
  assert.equal((await req('/users/export', { headers: { cookie: op.cookie } })).status, 403);
  assert.equal((await req('/users/password/x', { headers: { cookie: op.cookie } })).status, 403);
  assert.equal((await post('/users/download-passwords', opCsrf.cookie, { _csrf: opCsrf.token, data: '[]' })).status, 403);
  const opList = await req('/users/', { headers: { cookie: op.cookie } });
  assert.equal(opList.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await opList.text(), /data-password|\/users\/export|\/users\/password\//);

  const admin = await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.0.0.6');
  const s = await csrf(admin.cookie);
  const nostore = async (res, label) => {
    assert.notEqual(res.status, 403, label);
    assert.equal(res.headers.get('cache-control'), 'no-store', label);
  };
  await nostore(await req('/users/', { headers: { cookie: admin.cookie } }), 'users.index');
  await nostore(await req('/users/export', { headers: { cookie: admin.cookie } }), 'users.export_users');
  const pw = await req('/users/password/x', { headers: { cookie: admin.cookie } });
  await nostore(pw, 'users.password');
  assert.equal(pw.status, 404); // router unreachable in tests: generic error, no detail
  assert.deepEqual(await pw.json(), { error: 'Password unavailable' });
  const bad = await req('/users/password/a%20b', { headers: { cookie: admin.cookie } });
  assert.equal(bad.status, 400);
  await nostore(await post('/users/download-passwords', s.cookie, { _csrf: s.token, data: '[]' }), 'users.download_passwords');
  await nostore(await req('/users/reset-password/x', { headers: { cookie: admin.cookie } }), 'users.reset_password GET');
  const form = new FormData();
  form.append('_csrf', s.token);
  form.append('xlsx_file', new Blob(['hello']), 'evil.csv');
  await nostore(await req('/users/import', { method: 'POST', headers: { cookie: s.cookie }, body: form }), 'import results');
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
  const { cookie, token } = await csrf((await login('op_test', 'op-pw', '10.0.0.4')).cookie);
  const form = new FormData();
  form.append('_csrf', token);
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

test('POST without a valid CSRF token gets 403', async () => {
  const s = await csrf((await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.0.0.5')).cookie);
  const missing = await post('/users/add', s.cookie, { username: 'csrf_probe' });
  assert.equal(missing.status, 403);
  assert.match(await missing.text(), /403/);
  assert.equal((await post('/users/add', s.cookie, { _csrf: 'x'.repeat(s.token.length), username: 'csrf_probe' })).status, 403);
  assert.equal((await post('/users/add', s.cookie, { _csrf: 'short', username: 'csrf_probe' })).status, 403);
  // A token from another session is not accepted either.
  const other = await csrf();
  assert.equal((await post('/users/add', s.cookie, { _csrf: other.token, username: 'csrf_probe' })).status, 403);
  // Login is covered too (login CSRF).
  assert.equal((await post('/auth/login', other.cookie, { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD })).status, 403);
  // Multipart import checks the token after parsing.
  const form = new FormData();
  form.append('xlsx_file', new Blob(['hello']), 'a.xlsx');
  assert.equal((await req('/users/import', { method: 'POST', headers: { cookie: s.cookie }, body: form })).status, 403);
});

test('POST with a valid CSRF token passes the check', async () => {
  const s = await csrf((await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.0.0.6')).cookie);
  const bad = await post('/users/add', s.cookie, { _csrf: s.token, username: '' }); // fails validation, after the CSRF check
  assert.equal(bad.status, 200);
  assert.match(await bad.text(), /Username must be 1-64 characters/);
  const routerDown = await post('/users/add', s.cookie, { _csrf: s.token, username: 'csrf_probe' });
  const html = await routerDown.text();
  assert.match(html, /Failed to add user/);
  assert.doesNotMatch(html, /ECONNREFUSED|127\.0\.0\.1/); // raw router error stays in the log
});

test('old GET action URLs no longer change state', async () => {
  const s = await csrf((await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.0.0.7')).cookie);
  const { rows: [rp] } = await query(
    `INSERT INTO role_profiles (role, profile_name) VALUES ('csrf_t', 'csrf_t')
     ON CONFLICT (role) DO UPDATE SET profile_name = EXCLUDED.profile_name RETURNING id`);
  for (const p of ['/auth/logout', '/users/delete/x', '/users/toggle/x', '/users/reset-counters/x', '/users/disconnect/*1',
    '/users/unbind-mac/x', '/settings/init-profiles', `/settings/role-profile/delete/${rp.id}`]) {
    assert.equal((await req(p, { headers: { cookie: s.cookie } })).status, 404, p);
  }
  assert.equal((await query('DELETE FROM role_profiles WHERE id = $1', [rp.id])).rowCount, 1); // GET left it in place
  const out = await post('/auth/logout', s.cookie, { _csrf: s.token });
  assert.equal(out.status, 302);
  assert.equal((await req('/users/', { headers: { cookie: cookieOf(out) } })).status, 302); // logged out
});

test('responses carry anti-framing headers', async () => {
  const res = await req('/auth/login');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('every page carries the CSP and every jsDelivr tag has SRI', async () => {
  const { cookie } = await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.0.0.12');
  const pages = [['/', ''], ['/auth/login', ''], ['/', cookie], ['/users/', cookie], ['/users/online', cookie],
    ['/settings/', cookie], ['/users/import', cookie], ['/nope-404', cookie]];
  for (const [p, c] of pages) {
    const res = await req(p, { headers: { cookie: c } });
    assert.equal(res.status, p === '/nope-404' ? 404 : 200, p);
    const csp = res.headers.get('content-security-policy') || '';
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src '));
    assert.equal(scriptSrc, "script-src 'self' https://cdn.jsdelivr.net", p);
    assert.match(csp, /default-src 'self'/, p);
    assert.match(csp, /object-src 'none'/, p);
    assert.match(csp, /frame-ancestors 'none'/, p);
    const html = await res.text();
    assert.ok(!html.includes('@latest'), p);
    const cdnTags = html.match(/<(link|script)\b[^>]*cdn\.jsdelivr\.net[^>]*>/g) || [];
    for (const tag of cdnTags) {
      assert.match(tag, /integrity="sha384-[A-Za-z0-9+/=]+"/, `${p}: ${tag}`);
      assert.match(tag, /crossorigin="anonymous"/, `${p}: ${tag}`);
    }
    if (p !== '/nope-404') assert.ok(cdnTags.length >= 2, p);
  }
});

// Throwaway self-signed test certificates (EC P-256, CN router-a / router-b); not used anywhere else.
const ROUTER_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZMCYOSDFa/HJ6k+a
ZspeSVkkc4lXgF9KyrRoMEtLH46hRANCAAR695l1i2+5P0eVn6onliiRJYTT2qrl
zSDOwPSBV/c6mz6KSHhwKOWmoP3k5kmtm+NQrXW/KRDcaN/nYiPtS9eE
-----END PRIVATE KEY-----`;
const ROUTER_CERT = `-----BEGIN CERTIFICATE-----
MIIBezCCASOgAwIBAgIUSNvGPxDXkSZbxTSPTWc5ZFS5CJIwCgYIKoZIzj0EAwIw
EzERMA8GA1UEAwwIcm91dGVyLWEwIBcNMjYxMjExMDAxMTE2WhgPMjEyNjExMTcw
MDExMTZaMBMxETAPBgNVBAMMCHJvdXRlci1hMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEeveZdYtvuT9HlZ+qJ5YokSWE09qq5c0gzsD0gVf3Ops+ikh4cCjlpqD9
5OZJrZvjUK11vykQ3Gjf52Ij7UvXhKNTMFEwHQYDVR0OBBYEFB1LeyNtIGxQZJuF
yBJ6Nzhi7/7rMB8GA1UdIwQYMBaAFB1LeyNtIGxQZJuFyBJ6Nzhi7/7rMA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRgAwQwIfPGKgFmHYDPr3Kt85bi7XtdOi
8cr6hIrh8p/NI2BD5AIgTaFLROX1KNpiDgaQAPyOCXOE9sxYz2jNoSU21WpkV0w=
-----END CERTIFICATE-----`;
const OTHER_CERT = `-----BEGIN CERTIFICATE-----
MIIBfDCCASOgAwIBAgIUTF7g0EfdXq45PfyAsS4X9hg5KeIwCgYIKoZIzj0EAwIw
EzERMA8GA1UEAwwIcm91dGVyLWIwIBcNMjYxMjExMDAxMTE2WhgPMjEyNjExMTcw
MDExMTZaMBMxETAPBgNVBAMMCHJvdXRlci1iMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEXXFw0RPZgaF/+EYxsO4HChpoCPCorDtifF0eT9WL+yeuKFZ6X8peLJRQ
15KcpOLfzHF5lOSIjchVSxIoXDL/eqNTMFEwHQYDVR0OBBYEFJBsVgbpcPPANSZv
O+EtCjFAzhxEMB8GA1UdIwQYMBaAFJBsVgbpcPPANSZvO+EtCjFAzhxEMA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgJnitEFdArUdOQIwfMBJ/YpBy
bZ4InI6nYiCx8SlKd3oCICfG9RLFVhugqLn2DNE4QRNq0ArdQH62I9Sj6Drs4/eK
-----END CERTIFICATE-----`;

test('API-SSL connects only to the pinned router certificate', async () => {
  const tls = await import('node:tls');
  const { tlsOptions } = await import('../src/mikrotik.js');
  const srv = tls.createServer({ key: ROUTER_KEY, cert: ROUTER_CERT }, (s) => s.end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const connect = (pem) => new Promise((resolve) => {
    const s = tls.connect(srv.address().port, '127.0.0.1', tlsOptions(pem), () => { s.destroy(); resolve('ok'); });
    s.on('error', (e) => resolve(e.message));
  });
  try {
    assert.equal(await connect(ROUTER_CERT), 'ok'); // pinned cert, IP host: no hostname check needed
    assert.notEqual(await connect(OTHER_CERT), 'ok'); // wrong pin
    assert.notEqual(await connect(''), 'ok'); // no pin: self-signed is rejected by the public CA store
  } finally {
    srv.close();
  }
  // Chain trusted but fingerprint differs: the pin check itself rejects it.
  assert.match(tlsOptions(OTHER_CERT).checkServerIdentity('x', { fingerprint256: 'AA:BB' }).message, /fingerprint mismatch/);
  assert.throws(() => tlsOptions('not a certificate'));
});

test('admin can pin the router certificate; an invalid PEM is rejected', async () => {
  const s = await csrf((await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.0.0.8')).cookie);
  const fields = { _csrf: s.token, mikrotik_host: '127.0.0.1', mikrotik_port: '1', mikrotik_user: 'apiuser' };
  try {
    const bad = await post('/settings/', s.cookie, { ...fields, mikrotik_tls_cert: 'garbage' });
    const flashed = await req('/settings/', { headers: { cookie: cookieOf(bad, s.cookie) } });
    assert.match(await flashed.text(), /Invalid router certificate/);
    const good = await post('/settings/', s.cookie, { ...fields, mikrotik_tls_cert: ROUTER_CERT });
    assert.equal(good.status, 302);
    const { X509Certificate } = await import('node:crypto');
    const html = await (await req('/settings/', { headers: { cookie: cookieOf(good, s.cookie) } })).text();
    assert.ok(html.includes(new X509Certificate(ROUTER_CERT).fingerprint256));
    assert.ok(!html.includes(ROUTER_CERT.split('\n')[1])); // the PEM itself is not echoed back
  } finally {
    await query("DELETE FROM settings WHERE key = 'mikrotik_tls_cert'");
  }
});

test('role-profile mapping rejects role or profile names outside the strict pattern', async () => {
  const s = await csrf((await login('admin', process.env.DEFAULT_ADMIN_PASSWORD, '10.0.0.9')).cookie);
  for (const [role, profile_name] of [["x');alert(1);//", 'sr03_ok'], ['sr03_ok', "p'\"<b>"]]) {
    const res = await post('/settings/role-profile/add', s.cookie, { _csrf: s.token, role, profile_name });
    assert.equal(res.status, 302);
    const page = await (await req('/settings/', { headers: { cookie: cookieOf(res, s.cookie) } })).text();
    assert.match(page, /Invalid role or profile name/);
    assert.equal((await query('SELECT 1 FROM role_profiles WHERE role = $1 OR profile_name = $2', [role, profile_name])).rowCount, 0);
  }
});
