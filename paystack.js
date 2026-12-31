'use strict';

/** Thin Paystack API client (built-in fetch) plus webhook signature verification. */

const crypto = require('crypto');
const { config } = require('./config');

class PaystackError extends Error {
  constructor(message, { status, cause } = {}) {
    super(message);
    this.name = 'PaystackError';
    this.status = status;
    this.cause = cause;
  }
}

async function paystackRequest(method, urlPath, body) {
  let res;
  try {
    res = await fetch(`${config.paystack.apiBase}${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.paystack.secretKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new PaystackError('Could not reach Paystack', { cause: err });
  }

  let json = null;
  try {
    json = await res.json();
  } catch (_) {
    json = null;
  }
  if (!res.ok || !json || json.status !== true) {
    throw new PaystackError((json && json.message) || `Paystack HTTP ${res.status}`, { status: res.status });
  }
  return json.data;
}

/** Initialises a Mobile Money transaction (GHS, amount in pesewas, mobile_money channel only). */
function initializeTransaction({ email, amountPesewas, reference, metadata }) {
  return paystackRequest('POST', '/transaction/initialize', {
    email,
    amount: amountPesewas,
    currency: 'GHS',
    reference,
    channels: ['mobile_money'],
    callback_url: `${config.baseUrl}/api/pay/verify`,
    metadata,
  });
}

/** Verifies a transaction directly with Paystack. Never trust the browser redirect alone. */
function verifyTransaction(reference) {
  return paystackRequest('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
}

/** x-paystack-signature: HMAC SHA512 of the raw body keyed with the secret key, constant-time compare. */
function isValidWebhookSignature(rawBody, signature) {
  if (!signature || !Buffer.isBuffer(rawBody)) return false;
  const expected = crypto.createHmac('sha512', config.paystack.secretKey).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { initializeTransaction, verifyTransaction, isValidWebhookSignature, PaystackError };
