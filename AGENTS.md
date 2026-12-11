# AGENTS.md - AI Agent Guidelines for EduHotspotPortal

Read `README.md` first. The app is Node.js + Express 5, rendered with Nunjucks, stored in Postgres (Neon),
deployed on Vercel, and talks to the MikroTik router through `node-routeros`.

## Repository Structure

```
EduHotspotPortal/
├── api/
│   └── index.js           # Vercel entry: re-exports src/app.js (every non-static request is rewritten here)
├── src/
│   ├── server.js          # Local entry: `npm run dev` / `npm start` (port 7171)
│   ├── app.js             # Express app: session, auth, RBAC (route(), loginRequired, operatorRequired,
│   │                      #   adminRequired), all routes, XLSX import, /api/cron, error handlers
│   ├── db.js              # pg Pool, query/one, schema, hashPassword/checkPassword,
│   │                      #   getSettings/saveSetting, audit()   (CRITICAL: auth + state)
│   ├── mikrotik.js        # MikroTikClient, getMikrotikClient(), withMikrotik()   (CRITICAL: external API)
│   └── tasks.js           # Cron jobs: expireTrialUsers, studentTimeControl, runAll
├── views/                 # Nunjucks templates
│   ├── layouts/base.html
│   ├── landing.html       # Public page for anonymous visitors to /
│   ├── auth/ main/ users/ settings/
│   └── errors/            # 403.html, 404.html, 500.html
├── public/static/         # css/custom.css, img/logo.svg, img/logo-mark.svg, js/custom.js
├── test/app.test.js       # Integration tests (node --test), need a test DATABASE_URL
├── vercel.json            # Rewrites all paths to /api, bundles views/, two crons hitting /api/cron
├── package.json           # Scripts: dev, start, test
├── .nvmrc                 # Node version for `nvm use`
├── .env.example           # Variable names only; real .env* files are never committed
└── ehp-prd.md             # Product Requirements Document
```

Environment variables used by the code: `DATABASE_URL`, `SECRET_KEY`, `DEFAULT_ADMIN_PASSWORD`,
`CRON_SECRET`, `PORT` (local only), `NODE_ENV` / `VERCEL` (production detection).

---

## 🚨 CRITICAL RISK AREAS - STRICT SAFEGUARDS REQUIRED

### 1. AUTHENTICATION, SESSIONS & RBAC

**Risk:** Unauthorized access, session hijacking, brute force attacks

**STRICT RULES:**
- ✅ **ALWAYS** register routes with `route(methods, endpoint, path, ...handlers)` in `src/app.js`. It also
  records the endpoint name that templates use in `url_for()`.
- ✅ **EVERY** route except the login page/POST and the public landing page on `/` MUST include one of:
  - `loginRequired`: any logged-in operator
  - `operatorRequired`: roles `admin_it` or `operator`
  - `adminRequired`: role `admin_it` only
- ✅ The operator role whitelist is **`admin_it`** and **`operator`**. Nothing else may be written to
  `operators.role`. `roleRequired(...)` renders `errors/403.html` with status 403 on a mismatch.
- ✅ **NEVER** take a role or user id from the request to decide access. Use `req.user`, which the session
  middleware loads from `operators` on every request (inactive or deleted operators are logged out).
- ✅ Login is rate limited through the `login_attempts` table: `LOGIN_MAX_FAILS` (5) failures per IP within
  `LOGIN_WINDOW_MIN` (15) minutes returns 429. Keep this check before the password check.
- ✅ On successful login, assign a fresh object: `req.session = { uid: op.id }`. Never mutate the old session
  into a logged-in one.
- ✅ Passwords go through `hashPassword()` / `checkPassword()` in `src/db.js` (scrypt, constant-time compare).
  **NEVER** store, log, or put a password in `audit()` details or `console.*`.
- ✅ Sessions are `cookie-session` cookies signed with `SECRET_KEY` (`httpOnly`, `sameSite: 'lax'`,
  `secure` in production). Production refuses to start if `SECRET_KEY` is shorter than 32 characters.
- ✅ `/api/cron` is not a session route: it requires `Authorization: Bearer $CRON_SECRET`, compared with
  `crypto.timingSafeEqual`. Keep it that way.

**Code Pattern - ALL routes MUST follow:**
```js
route(['get', 'post'], 'users.example', '/users/example/:username', operatorRequired, async (req, res) => {
  const username = param(req, 'username');
  if (!USERNAME_RE.test(username)) {
    req.flash('Invalid username', 'danger');
    return res.redirect(routes['users.index']);
  }
  // req.user is the logged-in, active operator
});
```

---

### 2. DATABASE ACCESS (Postgres / Neon)

**Risk:** SQL injection, connection exhaustion

**STRICT RULES:**
- ✅ **ALWAYS** use `query(text, params)` or `one(text, params)` from `src/db.js`. Do not create another
  `pg.Pool` or client.
- ✅ **ALWAYS** pass values as `$1, $2, …` parameters. **NEVER** put user input into an SQL string with a
  template literal or concatenation. (Interpolating a code constant such as `LOGIN_WINDOW_MIN` is the only
  accepted exception.)
- ✅ Schema changes go into `SCHEMA` in `src/db.js` and must stay idempotent (`CREATE … IF NOT EXISTS`);
  `ensureSchema()` runs it on every cold start under an advisory lock.

**Code Pattern:**
```js
const op = await one('SELECT id, role, active FROM operators WHERE username = $1', [username]);
await query('UPDATE hotspot_users SET mac_address = NULL WHERE username = $1', [username]);
```

---

### 3. MIKROTIK API COMMUNICATIONS (External API)

**Risk:** Unauthorized router access, credential leakage, API injection, connection exhaustion

**STRICT RULES:**
- ✅ **ALWAYS** reach the router through `withMikrotik(fn)` in `src/mikrotik.js`. It creates a client with
  `getMikrotikClient()` and always disconnects in `finally`. Use `getMikrotikClient()` directly only if you
  disconnect yourself in `try/finally`. **NEVER** `new MikroTikClient()` or `new RouterOSAPI()` elsewhere.
- ✅ Credentials (`mikrotik_host`, `mikrotik_port`, `mikrotik_user`, `mikrotik_password`,
  `mikrotik_use_ssl`, `mikrotik_tls_cert`) are read with `getSettings()` and written with `saveSetting()` (admin-only Settings
  page). **NEVER** hardcode them. **NEVER** send `mikrotik_password` back to the browser.
- ✅ Client methods return `[ok, message]` (writes) or an array (reads, `[]` on failure). **ALWAYS** check
  `ok` before touching the database or calling `audit()`.
- ✅ **ALWAYS** validate inputs before they reach a RouterOS command: usernames against `USERNAME_RE`, MAC
  addresses against `MAC_RE`, roles against `ALLOWED_ROLES`. Values are placed into `=name=value` words.
- ✅ RouterOS returns strings; `normalize()` turns `'true'`/`'false'` into booleans. Treat every other field
  as an untrusted string (`String(u.name)`).
- ✅ **Exposure decision (accepted, `docs/security-review.md` §5):** the router is reached from Vercel over
  **API-SSL on 8729, open to the internet and hardened**. Vercel has no fixed egress IP, so there is **no**
  "allow only the server's IP" rule; do not add one or depend on one. Security comes from:
  - **API-SSL only.** In production `connect()` refuses when `mikrotik_use_ssl` is not `'true'`. The plain `api`
    service (8728) is disabled on the router.
  - **Verified TLS.** `tlsOptions()` in `src/mikrotik.js` pins the router certificate saved as
    `mikrotik_tls_cert` (PEM, admin Settings page): it is the only trusted CA and the peer's SHA-256 fingerprint
    must equal it. With no pin, Node's public CA store + hostname check applies. **NEVER** set
    `rejectUnauthorized: false` or bypass `checkServerIdentity`.
  - **Router side:** dedicated minimal-policy API user, firewall rate limit on new 8729 connections, RouterOS kept
    up to date. Runbook: README "API Connection (MikroTik)".

**Code Pattern - ALL MikroTik calls MUST follow:**
```js
const [ok, message] = await withMikrotik((mt) => mt.disableUser(username));
if (!ok) {
  console.error(`Disable ${username} failed: ${message}`); // details stay in the server log
  req.flash('Operation failed', 'danger');                  // generic message for the user
  return res.redirect(routes['users.index']);
}
await audit(req.user.id, 'disable', username, 'Disabled by operator');
```

---

### 4. STATE MUTATION & AUDIT LOGGING (Non-Negotiable)

**Risk:** No accountability, inconsistent state between Postgres and MikroTik

**STRICT RULES:**
- ✅ **EVERY** state change calls `audit(operatorId, action, targetUser, details)` from `src/db.js`:
  hotspot user create/update/delete/enable/disable, password reset, MAC bind/unbind, expiration,
  operator create, settings, role-profile mapping, and cron changes.
- ✅ `operatorId` is `req.user.id` for requests and `null` for cron jobs (shown as "System"). Never take it
  from the request body.
- ✅ Order: MikroTik operation first → check `ok` → `audit()` → local `query()` update. The router is the
  source of truth; the local `hotspot_users` table only mirrors it.
- ✅ Use the action whitelist:
  ```js
  'create', 'update', 'delete', 'reset', 'enable', 'disable',
  'bulk_import', 'settings_update', 'profile_mapping_change'
  ```
- ✅ `details` describes the change (`'Password reset by operator'`), never the password itself.

**Code Pattern:**
```js
const [ok] = await withMikrotik((mt) => mt.bindMacToUser(username, mac));
if (!ok) { req.flash('Failed to bind MAC', 'danger'); return page(); }
await audit(req.user.id, 'update', username, `MAC bound: ${mac}`);
await query(
  `INSERT INTO hotspot_users (username, mac_address) VALUES ($1, $2)
   ON CONFLICT (username) DO UPDATE SET mac_address = EXCLUDED.mac_address`, [username, mac]);
```

---

### 5. FILE UPLOAD (XLSX Import)

**Risk:** Malicious files, DoS via large files, formula or macro content

**STRICT RULES:**
- ✅ Uploads use `multer` with `memoryStorage()` and `limits: { fileSize: 5 MB, files: 1 }`, single field
  `xlsx_file`. Nothing is written to disk.
- ✅ **ALWAYS** reject a missing file and any name not ending in `.xlsx`.
- ✅ Parse with `exceljs` (`wb.xlsx.load(buffer)`) inside `try/catch`; on error log it and show
  "Error processing file".
- ✅ Read cell `.text` (the displayed value), never evaluate formulas. **NEVER** use `eval()`,
  `new Function()` or `vm` on imported data.
- ✅ **MAX** `MAX_IMPORT_ROWS` (1000) data rows per import.
- ✅ Validate every row: username against `USERNAME_RE`, role against `ALLOWED_ROLES` (default `siswa`),
  name trimmed and cut to 100 characters. Each created user gets an `audit(…, 'bulk_import', …)` row.

---

### 6. INPUT VALIDATION (All User Inputs)

**Risk:** XSS, SQL injection, RouterOS command injection

**STRICT RULES:**
- ✅ **ALWAYS** coerce request values with `String(…)` and trim before use (`req.body`, `req.query`,
  `param(req, name)`).
- ✅ Validate against the existing whitelists and patterns in `src/app.js`:
  - Hotspot user roles: `ALLOWED_ROLES = ['admin', 'guru', 'siswa', 'trial']` (fallback `siswa`)
  - Operator roles: `admin_it`, `operator`
  - `USERNAME_RE` (1-64 chars: letters, numbers, `_ . @ -`), `MAC_RE`, dates as `YYYY-MM-DD`
  - Host length ≤ 253 and port 1-65535 on the Settings page
- ✅ Nunjucks autoescape is on. **NEVER** use the `| safe` filter on user or router data.

---

### 7. ERROR HANDLING & INFORMATION LEAKAGE

**Risk:** Revealing stack traces, hosts, credentials or database structure

**STRICT RULES:**
- ✅ Unhandled errors go to the Express error handler, which logs with `console.error` and renders
  `errors/500.html`. Unknown paths render `errors/404.html`. **NEVER** send `err.stack` or `err.message`
  in a response.
- ✅ **NEVER** show raw MikroTik errors (`message` from a client method, `e.message`) to users. Log the
  detail, flash a generic message.
- ✅ **NEVER** log passwords, `SECRET_KEY`, `CRON_SECRET` or `DATABASE_URL`.
- ✅ Routes flash fixed messages (`'Failed to add user'`) and log the MikroTik detail; `/settings/test-connection`
  returns only `Connection failed` plus a static hint (`docs/security-review.md` SR-05, SR-06). The router
  host and port still appear in the server log (`src/mikrotik.js`) as the only clue when the router cannot be
  reached; that line holds no secret.

---

### 8. SCHEDULED JOBS (Vercel Cron)

**Risk:** Mass enable/disable of student accounts, duplicate audit rows

**STRICT RULES:**
- ✅ `vercel.json` calls `/api/cron` twice a day: `0 23 * * *` (07:00 WITA) and `0 6 * * *` (14:00 WITA).
  `runAll()` in `src/tasks.js` runs `studentTimeControl()` then `expireTrialUsers()`, each in its own
  `try/catch`.
- ✅ Both jobs **MUST stay idempotent**: running them twice in a row changes nothing the second time.
  - `expireTrialUsers()` only picks `role = 'trial'`, `status = 'active'` users past `expires_at`, and sets
    them to `expired`.
  - `studentTimeControl()` skips users already in the wanted state, and does nothing unless the
    `student_time_control_enabled` setting is `'true'`.
- ✅ School hours are `STUDENT_LOGIN_START` (7) to `STUDENT_LOGIN_END` (14), in WITA. Always compute the
  hour with `witaHour()` (UTC+8, no DST). Never use the server's local time.
- ✅ Jobs use `withMikrotik()` and `audit(null, …)` like any other state change.

---

### 9. DEPLOYMENT & SECRETS

**Risk:** Weak secrets, leaked credentials

**STRICT RULES:**
- ✅ All secrets come from environment variables (set with `vercel env add` in production, `.env` locally).
- ✅ **NEVER** commit `.env`, `.env.local`, `.env.admin` or any other `.env*` file except `.env.example`
  (which holds names only). `.gitignore` already covers them.
- ✅ **NEVER** read `.env`, `.env.admin` or `.env.local` as an agent.
- ✅ `SECRET_KEY`: at least 32 random characters. `DEFAULT_ADMIN_PASSWORD`: strong; it only seeds the first
  `admin` on an empty database.
- ✅ Production runs over HTTPS on Vercel; session cookies are `secure` there automatically.
- ✅ Commit, push and deploy are the Owner's call, not an agent's.

---

## 🛡️ CODE REVIEW CHECKLIST (Mandatory)

Before ANY commit, verify:

- [ ] Every new route uses `route()` with `loginRequired`, `operatorRequired` or `adminRequired`
- [ ] Roles are checked against `admin_it` / `operator` and `ALLOWED_ROLES`, never taken from the request
- [ ] All SQL uses `query` / `one` with `$n` parameters
- [ ] All router calls go through `withMikrotik()` (or `getMikrotikClient()` with `try/finally`)
- [ ] Every state change calls `audit()` after the MikroTik `ok` check
- [ ] No passwords or secrets in logs, audit details or responses
- [ ] No stack traces or raw MikroTik errors reach users
- [ ] Uploads keep the extension, size and row limits
- [ ] Cron jobs stay idempotent and use `witaHour()`
- [ ] No `.env*` file (other than `.env.example`) is tracked
- [ ] `npm test` passes against a test database

---

## 🚫 WHAT NOT TO DO (Anti-Patterns)

❌ **NEVER** add a route without an auth middleware (except login and the landing page)
❌ **NEVER** build SQL with user input in a template literal
❌ **NEVER** open a MikroTik connection without guaranteed disconnect
❌ **NEVER** trust MikroTik responses without checking `ok` / coercing with `String()`
❌ **NEVER** use `eval()`, `new Function()` or `vm` with user data
❌ **NEVER** log passwords or put them in audit details
❌ **NEVER** use `| safe` on user or router data in templates
❌ **NEVER** commit `.env*` files
❌ **NEVER** show detailed error messages to end users

---

## 📋 TESTING

```bash
nvm use        # reads .nvmrc
npm install
npm test       # node --test "test/*.test.js"
```

- The tests are integration tests. They **need `DATABASE_URL` pointing at a test database** (for example a
  separate Neon branch), never production. **They write to it**: they create the schema, add an `op_test`
  operator, clear `login_attempts`, and overwrite the `mikrotik_host` / `mikrotik_port` settings.
- `npm test` loads `.env` if it exists (`--env-file-if-exists=.env`); make sure it points at the test DB.
- MikroTik is pointed at `127.0.0.1:1`, so router calls fail fast; no router is needed.
- Current coverage in `test/app.test.js`: password hashing, concurrent schema creation, `witaHour`,
  pagination, every template rendering, landing page and logo assets, anonymous redirects to login,
  admin access, operator 403 on admin pages, login rate limit (429 after 5 failures), XLSX template
  download, non-XLSX import rejected, `/api/cron` secret check, router certificate pinning (wrong pin
  fails to connect, invalid PEM rejected on Settings).
- Add a test to `test/app.test.js` for every new route or security rule.

---

## 🚨 WHEN IN DOUBT

**STOP and ASK** if:
- You're unsure which auth middleware a new route needs
- You're adding a new external API call or a new MikroTik command
- You're changing file upload handling
- You're changing the `operators`, `audit_logs` or `settings` tables, or the cron schedule
- You see credentials or secrets in code

**Over-constrain rather than under-specify.**

---

**Last updated:** 2026-12-11
**Enforced by:** All AI agents working on this repository
