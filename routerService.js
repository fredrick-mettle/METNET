'use strict';

/**
 * Router integration layer.
 *
 * Public API used by the rest of the app:
 *
 *   authorizeClient({ mac, ip, durationMinutes, voucherCode, reference, ap, ssid, radioId })
 *
 * Adapter chosen by ROUTER_TYPE:
 *   - mock      : in-memory, logs only. For UI + Paystack testing with no router.
 *   - mikrotik  : RouterOS API via node-routeros. Creates a time-limited hotspot user
 *                 named after the voucher and logs the client in via /ip/hotspot/active/login.
 *   - omada     : TP-Link Omada Controller External Portal API (hotspot/extPortal/auth,
 *                 authType 4). This app validates vouchers itself; Omada only authorizes.
 *
 * Every adapter throws RouterError with a safe, user-facing message on failure.
 */

const https = require('https');
const { RouterOSAPI } = require('node-routeros');
const { config } = require('./config');

class RouterError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'RouterError';
    this.cause = cause;
  }
}

function assertAuthInput(opts) {
  if (!opts || !opts.mac || !opts.ip) throw new RouterError('Client MAC and IP are required');
  if (!Number.isInteger(opts.durationMinutes) || opts.durationMinutes < 1) {
    throw new RouterError('Authorization duration must be at least 1 minute');
  }
}

/* ───────────────────────────── Mock adapter ───────────────────────────── */

class MockAdapter {
  constructor() {
    this.name = 'mock';
    this.sessions = new Map();
  }

  async authorize(opts) {
    this.sessions.set(opts.mac, {
      mac: opts.mac,
      ip: opts.ip,
      voucherCode: opts.voucherCode || null,
      reference: opts.reference || null,
      durationMinutes: opts.durationMinutes,
      authorizedAt: new Date().toISOString(),
    });
    console.log(
      `[router:mock] authorized ${opts.mac} (${opts.ip}) for ${opts.durationMinutes} min` +
        (opts.voucherCode ? ` voucher=${opts.voucherCode}` : ''),
    );
    return { adapter: this.name, detail: 'Mock authorization recorded' };
  }

  reset() {
    this.sessions.clear();
  }
}

/* ─────────────────────────── MikroTik adapter ─────────────────────────── */

class MikroTikAdapter {
  constructor(cfg) {
    this.name = 'mikrotik';
    this.cfg = cfg;
  }

  async connect() {
    const tls = this.cfg.router.mikrotik.tls;
    const port = this.cfg.router.port || (tls ? 8729 : 8728);
    const api = new RouterOSAPI({
      host: this.cfg.router.host,
      user: this.cfg.router.user,
      password: this.cfg.router.pass,
      port,
      timeout: 8,
      ...(tls ? { tls: { rejectUnauthorized: false } } : {}),
    });
    await api.connect();
    return api;
  }

  async authorize(opts) {
    const minutes = `${opts.durationMinutes}m`;
    const profile = this.cfg.router.mikrotik.profile;
    const code = opts.voucherCode || opts.mac.replace(/:/g, '');
    let api;
    try {
      api = await this.connect();

      // 1. Ensure a hotspot user exists for this voucher with the right time limit.
      const existing = await api.write(['/ip/hotspot/user/print', `?name=${code}`]);
      if (existing.length > 0) {
        await api.write([
          '/ip/hotspot/user/set',
          `=.id=${existing[0]['.id']}`,
          `=limit-uptime=${minutes}`,
          `=password=${code}`,
        ]);
      } else {
        await api.write([
          '/ip/hotspot/user/add',
          `=name=${code}`,
          `=password=${code}`,
          `=profile=${profile}`,
          `=limit-uptime=${minutes}`,
          `=comment=${opts.reference ? `paystack:${opts.reference}` : 'voucher'}`,
        ]);
      }

      // 2. Log the client in on the hotspot using that user.
      const loginArgs = [
        '/ip/hotspot/active/login',
        `=ip=${opts.ip}`,
        `=mac-address=${opts.mac}`,
        `=user=${code}`,
        `=password=${code}`,
      ];
      if (this.cfg.router.mikrotik.domain) loginArgs.push(`=domain=${this.cfg.router.mikrotik.domain}`);
      await api.write(loginArgs);

      return { adapter: this.name, detail: `Hotspot user ${code} logged in` };
    } catch (err) {
      throw new RouterError('Could not reach the MikroTik router. Please try again shortly.', err);
    } finally {
      if (api) {
        try {
          await api.close();
        } catch (_) {
          /* already closed */
        }
      }
    }
  }
}

/* ─────────────────────────── Omada adapter ─────────────────────────── */

/** Minimal HTTPS JSON client (built-in https; self-signed controllers allowed via OMADA_INSECURE_TLS). */
function httpsJson({ method, host, port, path: urlPath, headers = {}, body, insecure }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        method,
        host,
        port,
        path: urlPath,
        rejectUnauthorized: !insecure,
        timeout: 10000,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch (_) {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Omada request timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

class OmadaAdapter {
  constructor(cfg) {
    this.name = 'omada';
    this.cfg = cfg;
  }

  /** Operator login: returns the CSRF token and session cookie required by extPortal/auth. */
  async login() {
    const omada = this.cfg.router.omada;
    const port = this.cfg.router.port || 443;
    const base = `/${omada.controllerId}/api/v2/hotspot`;
    const res = await httpsJson({
      method: 'POST',
      host: this.cfg.router.host,
      port,
      path: `${base}/login`,
      body: { name: this.cfg.router.user, password: this.cfg.router.pass },
      insecure: omada.insecureTls,
    });
    const token = res.json && res.json.result && res.json.result.token;
    if (res.status !== 200 || !res.json || res.json.errorCode !== 0 || !token) {
      throw new RouterError(`Omada operator login failed (HTTP ${res.status})`);
    }
    const cookies = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    return { token, cookies, base, port, host: this.cfg.router.host };
  }

  async authorize(opts) {
    const omada = this.cfg.router.omada;
    const session = await this.login();

    const body = {
      site: omada.site,
      clientMac: opts.mac,
      clientIp: opts.ip,
      apMac: opts.ap || omada.apMac,
      ssidName: opts.ssid || omada.ssid,
      radioId: Number(opts.radioId || omada.radioId),
      time: opts.durationMinutes * 60 * 1000, // milliseconds since epoch-style duration
      authType: '4',
      originUrl: '',
      totalTrafficLimitBytes: 0,
      downloadRateLimitKbps: 0,
      uploadRateLimitKbps: 0,
    };
    if (omada.gatewayMac) body.gatewayMac = omada.gatewayMac;
    if (omada.vid) body.vid = omada.vid;

    const res = await httpsJson({
      method: 'POST',
      host: session.host,
      port: session.port,
      path: `${session.base}/extPortal/auth`,
      headers: { 'Csrf-Token': session.token, Cookie: session.cookies },
      body,
      insecure: omada.insecureTls,
    });
    if (res.status !== 200 || !res.json || res.json.errorCode !== 0) {
      const code = res.json ? res.json.errorCode : res.status;
      throw new RouterError(`Omada authorization failed (error ${code})`);
    }
    return { adapter: this.name, detail: 'Omada External Portal authorization accepted' };
  }
}

/* ─────────────────────────── Selection & API ─────────────────────────── */

const adapters = {
  mock: () => new MockAdapter(),
  mikrotik: () => new MikroTikAdapter(config),
  omada: () => new OmadaAdapter(config),
};

let active = null;

function getAdapter() {
  if (!active) {
    const factory = adapters[config.router.type];
    if (!factory) throw new RouterError(`Unknown ROUTER_TYPE "${config.router.type}"`);
    active = factory();
  }
  return active;
}

/** Grants internet access to a client. See the module header for option meanings. */
async function authorizeClient(opts) {
  assertAuthInput(opts);
  return getAdapter().authorize(opts);
}

/** Mock-only: lists recorded sessions (null for real adapters). */
function getMockSessions() {
  const a = getAdapter();
  return a instanceof MockAdapter ? [...a.sessions.values()] : null;
}

function resetForTests() {
  active = null;
}

function activeAdapterName() {
  return getAdapter().name;
}

module.exports = {
  authorizeClient,
  activeAdapterName,
  getMockSessions,
  resetForTests,
  RouterError,
  MockAdapter,
  MikroTikAdapter,
  OmadaAdapter,
};
