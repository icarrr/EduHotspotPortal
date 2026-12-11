import { X509Certificate } from 'node:crypto';
import { RouterOSAPI } from 'node-routeros';
import { getSettings } from './db.js';

// RouterOS returns every value as a string; turn 'true'/'false' into booleans
// so templates and callers can test `disabled == true` like before.
const normalize = (row) =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === 'true' ? true : v === 'false' ? false : v]));

const errMsg = (e) => String(e?.message || e);
const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;

// TLS options for API-SSL. With a pinned certificate (PEM of the router's own certificate, usually
// self-signed) the chain is trusted only through that certificate and the peer must have exactly
// its SHA-256 fingerprint; the hostname is not checked because the pin is stricter. Without a pin,
// Node's default public CA store + hostname check applies (e.g. a Let's Encrypt cert on the router).
// Never rejectUnauthorized:false. Throws on an invalid PEM.
export function tlsOptions(pem) {
  if (!pem) return {};
  const pinned = new X509Certificate(pem).fingerprint256;
  return {
    ca: pem,
    checkServerIdentity: (_host, cert) =>
      cert.fingerprint256 === pinned ? undefined : new Error('Router certificate fingerprint mismatch'),
  };
}

export class MikroTikClient {
  conn = null;

  async loadSettings() {
    const s = await getSettings();
    this.useSsl = s.mikrotik_use_ssl === 'true';
    this.host = s.mikrotik_host || '192.168.1.1';
    this.port = parseInt(s.mikrotik_port || (this.useSsl ? '8729' : '8728'), 10);
    this.username = s.mikrotik_user || 'apiuser';
    this.password = s.mikrotik_password || '';
    this.tlsCert = s.mikrotik_tls_cert || '';
  }

  async connect() {
    if (this.conn) return true;
    await this.loadSettings();
    if (IS_PROD && !this.useSsl) {
      // Vercel reaches the router over the internet: never send the API login in plaintext.
      console.error('MikroTik connection refused: enable API-SSL (mikrotik_use_ssl) in production');
      return false;
    }
    try {
      const conn = new RouterOSAPI({
        host: this.host,
        port: this.port,
        user: this.username,
        password: this.password,
        timeout: 5,
        ...(this.useSsl ? { tls: tlsOptions(this.tlsCert) } : {}),
      });
      conn.on('error', (e) => console.error('MikroTik socket error:', errMsg(e))); // unhandled 'error' would crash the function
      await conn.connect();
      this.conn = conn;
      return true;
    } catch (e) {
      console.error(`MikroTik connection failed: ${errMsg(e)} (host ${this.host}:${this.port}, ssl ${this.useSsl})`);
      return false;
    }
  }

  async disconnect() {
    const conn = this.conn;
    this.conn = null;
    if (conn) await conn.close().catch(() => {});
  }

  async print(menu) {
    if (!(await this.connect())) return [];
    try {
      return (await this.conn.write(`${menu}/print`)).map(normalize);
    } catch (e) {
      console.error(`Failed to read ${menu}: ${errMsg(e)}`);
      return [];
    }
  }

  getHotspotUsers() { return this.print('/ip/hotspot/user'); }
  getActiveSessions() { return this.print('/ip/hotspot/active'); }
  getHosts() { return this.print('/ip/hotspot/host'); }

  // Runs a write command; returns [success, message] like the Python client.
  async run(menu, params, okMessage) {
    if (!(await this.connect())) return [false, 'Connection failed'];
    try {
      await this.conn.write(menu, params);
      return [true, okMessage];
    } catch (e) {
      return [false, errMsg(e)];
    }
  }

  async findUserId(username) {
    if (!(await this.connect())) return null;
    const rows = await this.conn.write('/ip/hotspot/user/print', [`?name=${username}`]);
    return rows[0]?.['.id'] ?? null;
  }

  async runOnUser(username, menu, params, okMessage) {
    if (!(await this.connect())) return [false, 'Connection failed'];
    try {
      const id = await this.findUserId(username);
      if (!id) return [false, 'User not found'];
      await this.conn.write(menu, [`=.id=${id}`, ...params]);
      return [true, okMessage];
    } catch (e) {
      return [false, errMsg(e)];
    }
  }

  addHotspotUser(username, password, profile, role) {
    const params = [`=name=${username}`, `=password=${password}`, '=disabled=no', '=server=hotspot1'];
    if (profile) params.push(`=profile=${profile}`);
    if (role) params.push(`=comment=role:${role}`);
    return this.run('/ip/hotspot/user/add', params, 'User added successfully');
  }

  deleteHotspotUser(username) {
    return this.runOnUser(username, '/ip/hotspot/user/remove', [], 'User deleted successfully');
  }

  editHotspotUser(username, { password, profile, disabled, macAddress } = {}) {
    const params = [];
    if (password !== undefined) params.push(`=password=${password}`);
    if (profile !== undefined) params.push(`=profile=${profile}`);
    if (disabled !== undefined) params.push(`=disabled=${disabled}`);
    if (macAddress !== undefined) params.push(`=mac-address=${macAddress}`);
    return this.runOnUser(username, '/ip/hotspot/user/set', params, 'User updated successfully');
  }

  enableUser(username) { return this.editHotspotUser(username, { disabled: 'no' }); }
  disableUser(username) { return this.editHotspotUser(username, { disabled: 'yes' }); }
  resetPassword(username, password) { return this.editHotspotUser(username, { password }); }
  bindMacToUser(username, mac) { return this.editHotspotUser(username, { macAddress: mac }); }
  unbindMacFromUser(username) { return this.editHotspotUser(username, { macAddress: '' }); }

  resetUserCounters(username) {
    return this.runOnUser(username, '/ip/hotspot/user/reset-counters', [], 'Counters reset successfully');
  }

  disconnectSession(sessionId) {
    return this.run('/ip/hotspot/active/remove', [`=.id=${sessionId}`], 'Session disconnected');
  }
}

export const getMikrotikClient = () => new MikroTikClient();

// Connects, runs fn, always disconnects. Use for every request that talks to the router.
export async function withMikrotik(fn) {
  const mt = getMikrotikClient();
  try {
    return await fn(mt);
  } finally {
    await mt.disconnect();
  }
}

// Hosts list merged with active sessions (dashboard + online page).
export function mergeSessions(hosts, activeSessions) {
  return hosts.map((h) => {
    const s = activeSessions.find((a) => (a['mac-address'] || '') === (h['mac-address'] || ''));
    if (!s) return { ...h, user: null, logged_in: false };
    return { ...h, user: s.user, address: s.address, uptime: s.uptime, 'idle-time': s['idle-time'], '.id': s['.id'], logged_in: true };
  });
}
