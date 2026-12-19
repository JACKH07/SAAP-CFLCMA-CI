const SUCCESS_STATUSES = new Set([
  'SUCCESS',
  'SUCCESSFUL',
  'SUCCEEDED',
  'SUCCESSFULL',
]);
const FAILED_STATUSES = new Set(['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED']);

/** Nombre max de tentatives en attente conservées par cotisation. */
const MAX_PENDING_ATTEMPTS = 10;

function parseNotes(notes) {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // ancien format pending:1234
  }
  const match = String(notes).match(/^pending:(\d+(?:\.\d+)?)$/);
  return match ? { pendingAmount: Number(match[1]) } : {};
}

function isTerminalPaymentStatus(status) {
  const normalized = String(status || '').toUpperCase();
  return SUCCESS_STATUSES.has(normalized) || FAILED_STATUSES.has(normalized);
}

function providerOf(cotisation) {
  return String(cotisation?.provider || 'ORANGE').toUpperCase();
}

/**
 * Tentatives mobile money en attente d’une cotisation.
 * Nouveau format : notes.attempts[] ; ancien format : champs à plat (une seule tentative).
 */
function getPendingAttempts(cotisation) {
  if (!cotisation) return [];
  const notes = parseNotes(cotisation.notes);
  if (Array.isArray(notes.attempts)) {
    return notes.attempts.filter((a) => a && a.pendingAmount != null);
  }
  if (notes.pendingAmount == null) return [];

  const provider = providerOf(cotisation);
  return [
    {
      provider,
      orderId: notes.orangeOrderId || null,
      payToken: notes.payToken || (provider === 'ORANGE' ? cotisation.referenceExterne : null) || null,
      notifToken: notes.notifToken || null,
      sessionId: notes.sessionId || (provider === 'WAVE' ? cotisation.referenceExterne : null) || null,
      transactionId: notes.transactionId || null,
      referenceExterne: cotisation.referenceExterne || null,
      pendingAmount: notes.pendingAmount,
      chargedAmount: notes.chargedAmount ?? null,
      frais: notes.frais ?? null,
      paymentUrl: notes.paymentUrl || null,
      legacy: true,
    },
  ];
}

/**
 * Sérialise les tentatives (null si aucune). Les champs à plat reflètent la
 * dernière tentative, pour compatibilité avec l’ancien format.
 */
function serializeAttempts(attempts) {
  const list = (attempts || []).filter(Boolean).slice(-MAX_PENDING_ATTEMPTS);
  if (!list.length) return null;
  const last = list[list.length - 1];
  return JSON.stringify({
    pendingAmount: last.pendingAmount,
    frais: last.frais ?? null,
    chargedAmount: last.chargedAmount ?? null,
    orangeOrderId: last.orderId || null,
    payToken: last.payToken || null,
    notifToken: last.notifToken || null,
    paymentUrl: last.paymentUrl || null,
    attempts: list.map(({ legacy, ...rest }) => rest),
  });
}

function attemptIdentifiers(attempt) {
  return [
    attempt.orderId,
    attempt.payToken,
    attempt.notifToken,
    attempt.sessionId,
    attempt.transactionId,
    attempt.referenceExterne,
  ]
    .filter(Boolean)
    .map(String);
}

/**
 * Retrouve la tentative visée par une notification / un contrôle de statut.
 * @param {object[]} attempts
 * @param {string[]} identifiers  order_id, notif_token, pay_token, txnid…
 */
function findAttempt(attempts, identifiers = []) {
  const wanted = new Set(identifiers.filter(Boolean).map(String));
  if (!wanted.size) return null;
  return attempts.find((a) => attemptIdentifiers(a).some((id) => wanted.has(id))) || null;
}

function canPollAttempt(attempt) {
  if (!attempt || attempt.pendingAmount == null) return false;
  const provider = String(attempt.provider || 'ORANGE').toUpperCase();
  if (provider === 'WAVE') return Boolean(attempt.sessionId || attempt.transactionId);
  return Boolean(attempt.orderId && attempt.payToken);
}

function canPollProviderStatus(cotisation) {
  if (!cotisation) return false;
  if (cotisation.modePaiement && cotisation.modePaiement !== 'MOBILE_MONEY') return false;
  return getPendingAttempts(cotisation).some(canPollAttempt);
}

function buildAttemptStatusPayload(attempt) {
  const provider = String(attempt.provider || 'ORANGE').toUpperCase();
  if (provider === 'WAVE') {
    return {
      provider,
      sessionId: attempt.sessionId || undefined,
      transactionId: attempt.transactionId || undefined,
    };
  }
  return {
    provider,
    orderId: attempt.orderId,
    payToken: attempt.payToken,
    amount: attempt.chargedAmount != null ? attempt.chargedAmount : attempt.pendingAmount,
    pendingAmount: attempt.pendingAmount,
    chargedAmount: attempt.chargedAmount ?? undefined,
  };
}

/** Charge utile de la dernière tentative (compatibilité). */
function buildStatusCheckPayload(cotisation) {
  const attempts = getPendingAttempts(cotisation);
  if (attempts.length) {
    return buildAttemptStatusPayload({
      ...attempts[attempts.length - 1],
      provider: attempts[attempts.length - 1].provider || providerOf(cotisation),
    });
  }
  const provider = providerOf(cotisation);
  if (provider === 'WAVE') {
    return { provider, sessionId: cotisation.referenceExterne, transactionId: undefined };
  }
  return {
    provider,
    orderId: cotisation.idPaiement,
    payToken: cotisation.referenceExterne,
  };
}

module.exports = {
  MAX_PENDING_ATTEMPTS,
  parseNotes,
  isTerminalPaymentStatus,
  getPendingAttempts,
  serializeAttempts,
  findAttempt,
  canPollAttempt,
  canPollProviderStatus,
  buildAttemptStatusPayload,
  buildStatusCheckPayload,
  SUCCESS_STATUSES,
  FAILED_STATUSES,
};
