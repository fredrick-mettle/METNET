'use strict';

/**
 * Loads and validates environment configuration once at startup.
 * Fails fast with a readable message when required values are missing.
 */
require('dotenv').config();

const VALID_ROUTER_TYPES = ['mock', 'mikrotik', 'omada'];

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer (got "${raw}")`);
  return n;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function str(name, fallback = '') {
  const raw = process.env[name];
  return raw === undefined ? fallback : raw.trim();
}

const config = {
  port: int('PORT', 3000),
  baseUrl: str('BASE_URL', 'http://localhost:3000').replace(/\/+$/, ''),
  hotspotName: str('HOTSPOT_NAME', 'METNET Community Wi-Fi'),
  defaultCustomerEmail: str('DEFAULT_CUSTOMER_EMAIL', 'customer@example.com'),

  database: {
    // Supabase: Settings → Database → Connection string → Transaction pooler (port 6543).
    url: str('DATABASE_URL'),
    ssl: bool('DATABASE_SSL', true),
    poolMax: int('DATABASE_POOL_MAX', 5),
  },

  relay: {
    // Runs the router worker inside the web process. Turn off on Vercel and run relay.js on-site.
    inProcess: bool('RELAY_IN_PROCESS', true),
    pollMs: int('RELAY_POLL_MS', 3000),
  },

  admin: {
    user: str('ADMIN_USER', 'admin'),
    // Empty disables the dashboard entirely.
    password: str('ADMIN_PASSWORD'),
  },

  paystack: {
    secretKey: str('PAYSTACK_SECRET_KEY'),
    publicKey: str('PAYSTACK_PUBLIC_KEY'),
    apiBase: str('PAYSTACK_API_BASE', 'https://api.paystack.co').replace(/\/+$/, ''),
  },

  router: {
    type: str('ROUTER_TYPE', 'mock').toLowerCase(),
    host: str('ROUTER_HOST'),
    port: int('ROUTER_PORT', 0),
    user: str('ROUTER_USER'),
    pass: str('ROUTER_PASS'),
    mikrotik: {
      tls: bool('ROUTER_TLS', false),
      profile: str('ROUTER_MIKROTIK_PROFILE', 'default'),
      domain: str('ROUTER_MIKROTIK_DOMAIN'),
    },
    omada: {
      controllerId: str('OMADA_CONTROLLER_ID'),
      site: str('OMADA_SITE'),
      apMac: str('OMADA_AP_MAC'),
      ssid: str('OMADA_SSID'),
      radioId: int('OMADA_RADIO_ID', 1),
      gatewayMac: str('OMADA_GATEWAY_MAC'),
      vid: str('OMADA_VID'),
      insecureTls: bool('OMADA_INSECURE_TLS', true),
    },
  },
};

/** Returns a list of human-readable configuration problems (empty when valid). */
function validateConfig(c = config) {
  const problems = [];
  if (!c.paystack.secretKey || c.paystack.secretKey.includes('replace_me')) {
    problems.push('PAYSTACK_SECRET_KEY is missing or still a placeholder');
  }
  if (!c.paystack.publicKey || c.paystack.publicKey.includes('replace_me')) {
    problems.push('PAYSTACK_PUBLIC_KEY is missing or still a placeholder');
  }
  if (!c.database.url || c.database.url.includes('[YOUR-PASSWORD]')) {
    problems.push('DATABASE_URL is missing or still a placeholder');
  }
  if (!/^https?:\/\//.test(c.baseUrl)) problems.push('BASE_URL must start with http:// or https://');
  if (!VALID_ROUTER_TYPES.includes(c.router.type)) {
    problems.push(`ROUTER_TYPE must be one of: ${VALID_ROUTER_TYPES.join(' | ')}`);
  }
  if (c.router.type !== 'mock') {
    if (!c.router.host) problems.push('ROUTER_HOST is required for a real router');
    if (!c.router.user) problems.push('ROUTER_USER is required for a real router');
    if (!c.router.pass || c.router.pass.includes('replace_me')) {
      problems.push('ROUTER_PASS is required for a real router');
    }
  }
  if (c.router.type === 'omada') {
    if (!c.router.omada.controllerId) problems.push('OMADA_CONTROLLER_ID is required for omada');
    if (!c.router.omada.site) problems.push('OMADA_SITE is required for omada');
  }
  return problems;
}

module.exports = { config, validateConfig };
