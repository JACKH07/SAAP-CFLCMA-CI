const { AppError } = require('../../utils/errors');
const config = require('../../config');
const {
  ORDER_ID_MAX_LENGTH,
  REFERENCE_MAX_LENGTH,
  clipOrangeField,
  extractNotifToken,
  extractPayToken,
  resolveCheckoutUrl,
  toProxiedCheckoutPath,
} = require('./orangeWebpayUrls');

const SUCCESS_STATUSES = new Set(['SUCCESS', 'SUCCESSFUL', 'SUCCESSFULL', 'SUCCEEDED']);
const FAILED_STATUSES = new Set(['FAILED', 'EXPIRED', 'CANCELLED', 'CANCELED']);

function mapOrangeStatus(raw) {
  const statusRaw = String(raw || '').toUpperCase();
  if (SUCCESS_STATUSES.has(statusRaw)) return 'SUCCESS';
  if (FAILED_STATUSES.has(statusRaw)) return 'FAILED';
  return 'PENDING';
}

/**
 * Orange Money WebPay (OAuth + webpayment + transactionstatus).
 * Sandbox : /dev + devise OUV — Production CI : /ci + devise XOF.
 */
class OrangeMoneyService {
  constructor() {
    this._accessToken = null;
    this._tokenExpiresAt = 0;
  }

  get cfg() {
    return config.orangeMoney || {};
  }

  isConfigured() {
    const c = this.cfg;
    return Boolean(c.clientId && c.clientSecret && c.merchantKey);
  }

  webpayBaseUrl() {
    const api = String(this.cfg.apiUrl || 'https://api.orange.com/orange-money-webpay').replace(
      /\/$/,
      ''
    );
    const env = String(this.cfg.env || 'dev').toLowerCase();
    if (/\/(dev|ci)\/v1$/i.test(api)) return api;
    if (/\/(dev|ci)$/i.test(api)) return `${api}/v1`;
    return `${api}/${env}/v1`;
  }

  oauthUrl() {
    return String(this.cfg.oauthUrl || 'https://api.orange.com/oauth/v3/token').replace(/\/$/, '');
  }

  /**
   * @returns {Promise<{ accessToken: string, expiresIn?: number }>}
   */
  async getAccessToken() {
    if (!this.isConfigured()) {
      throw new AppError('Orange Money non configuré', 503, 'PROVIDER_UNAVAILABLE');
    }

    if (this._accessToken && Date.now() < this._tokenExpiresAt) {
      return { accessToken: this._accessToken };
    }

    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64');
    const res = await fetch(this.oauthUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: 'grant_type=client_credentials',
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this._accessToken = null;
      this._tokenExpiresAt = 0;
      throw new AppError(
        `Orange Money auth échouée (${res.status}) ${text}`.trim(),
        502,
        'PROVIDER_UNAVAILABLE'
      );
    }

    const data = await res.json();
    const expiresIn = Number(data.expires_in || 3600);
    this._accessToken = data.access_token;
    this._tokenExpiresAt = Date.now() + Math.max(30, expiresIn - 60) * 1000;

    return {
      accessToken: this._accessToken,
      expiresIn,
    };
  }

  /**
   * @param {{ amount: number, currency?: string, orderId: string, phone?: string, reference?: string, returnUrl?: string, cancelUrl?: string, notifUrl?: string }} payload
   */
  async initiatePayment(payload) {
    const { amount, orderId, reference, returnUrl, cancelUrl, notifUrl } = payload;
    const { accessToken } = await this.getAccessToken();
    const url = `${this.webpayBaseUrl()}/webpayment`;
    const currency = this.cfg.currency || 'OUV';

    const body = {
      merchant_key: this.cfg.merchantKey,
      currency,
      order_id: clipOrangeField(orderId, ORDER_ID_MAX_LENGTH),
      amount: Math.round(Number(amount)),
      return_url: returnUrl || this.cfg.returnUrl,
      cancel_url: cancelUrl || this.cfg.cancelUrl,
      notif_url: notifUrl || this.cfg.notifUrl || this.cfg.callbackUrl,
      lang: 'fr',
      reference: clipOrangeField(reference || 'CFLCMACI', REFERENCE_MAX_LENGTH),
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });

    const text = await res.text().catch(() => '');
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }

    if (!res.ok) {
      let detail = text;
      try {
        const errBody = JSON.parse(text);
        if (errBody.code === 50 || /not authorized to access this URI/i.test(errBody.description || '')) {
          detail =
            'Orange Money : accès refusé à cette URI. Vérifiez ORANGE_MONEY_ENV=ci, ORANGE_MONEY_ALLOW_CI=true, l’abonnement WebPay CI et MERCHANT_KEY.';
        } else {
          detail = errBody.description || errBody.message || text;
        }
      } catch {
        // texte brut
      }
      throw new AppError(
        `Orange Money initiation échouée (${res.status}) ${detail}`.trim(),
        502,
        'PAYMENT_REFUSED'
      );
    }

    const payToken = extractPayToken(data);
    const notifToken = extractNotifToken(data);
    const orangePaymentUrl = data.payment_url || resolveCheckoutUrl(data, this.cfg.env);
    if (!orangePaymentUrl) {
      throw new AppError(
        'Orange Money n’a pas renvoyé de payment_url. Vérifiez CLIENT_ID, CLIENT_SECRET et MERCHANT_KEY.',
        502,
        'PAYMENT_REFUSED'
      );
    }

    const paymentUrl = toProxiedCheckoutPath(orangePaymentUrl) || orangePaymentUrl;

    return {
      provider: 'ORANGE',
      status: 'PENDING',
      payToken,
      notifToken,
      referenceExterne: notifToken || payToken || data.txnid || orderId,
      paymentUrl,
      raw: data,
    };
  }

  /**
   * Vérifie le statut auprès d’Orange (order_id + amount + pay_token).
   */
  async checkStatus({ orderId, payToken, amount, pendingAmount, chargedAmount }) {
    if (!orderId || !payToken) {
      throw new AppError(
        'Vérification Orange Money incomplète (order_id, pay_token requis)',
        400
      );
    }

    const amounts = [...new Set(
      [chargedAmount, amount, pendingAmount]
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0)
    )];
    if (!amounts.length) {
      throw new AppError(
        'Vérification Orange Money incomplète (amount requis)',
        400
      );
    }

    const { accessToken } = await this.getAccessToken();
    const url = `${this.webpayBaseUrl()}/transactionstatus`;
    let lastError = '';
    let lastData = {};

    for (const amt of amounts) {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          order_id: orderId,
          amount: amt,
          pay_token: payToken,
        }),
      });
      const text = await res.text().catch(() => '');
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { message: text };
      }
      lastData = data;
      if (!res.ok) {
        lastError = `${res.status} ${text}`.trim();
        continue;
      }
      const status = mapOrangeStatus(data.status || data.payment_status);
      if (status !== 'PENDING' || amounts.length === 1) {
        return { provider: 'ORANGE', status, raw: data };
      }
    }

    if (lastError && !lastData.status && !lastData.payment_status) {
      throw new AppError(
        `Impossible de vérifier le statut Orange Money ${lastError}`.trim(),
        502,
        'PROVIDER_UNAVAILABLE'
      );
    }

    return {
      provider: 'ORANGE',
      status: mapOrangeStatus(lastData.status || lastData.payment_status),
      raw: lastData,
    };
  }

  parseWebhook(body = {}) {
    const nested = body.data && typeof body.data === 'object' ? body.data : {};
    const orderId = body.order_id || body.orderId || nested.order_id || nested.orderId || null;
    const amountRaw = body.amount ?? nested.amount;
    const amount = amountRaw != null ? Number(String(amountRaw).replace(/\s/g, '').replace(',', '.')) : null;
    // Notification WebPay officielle : { status, notif_token, txnid } (sans order_id).
    // On garde tous les identifiants pour retrouver la tentative concernée.
    const identifiers = [
      orderId,
      body.notif_token,
      nested.notif_token,
      body.pay_token,
      nested.pay_token,
      body.txnid,
      nested.txnid,
      body.referenceExterne,
    ]
      .filter(Boolean)
      .map(String);
    return {
      provider: 'ORANGE',
      identifiers: [...new Set(identifiers)],
      idPaiement: body.idPaiement || nested.idPaiement || orderId,
      referenceExterne:
        body.txnid ||
        nested.txnid ||
        body.notif_token ||
        nested.notif_token ||
        body.referenceExterne ||
        body.pay_token ||
        nested.pay_token ||
        orderId ||
        null,
      status: mapOrangeStatus(body.status || body.payment_status || nested.status || nested.payment_status),
      amount: Number.isFinite(amount) ? amount : null,
      raw: body,
    };
  }

  /** WebPay e-commerce : notification JSON (status, order_id, txnid), sans HMAC. */
  verifyWebhookSignature() {
    return true;
  }
}

module.exports = new OrangeMoneyService();
