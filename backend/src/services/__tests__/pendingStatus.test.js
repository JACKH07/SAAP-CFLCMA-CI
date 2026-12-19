const {
  isTerminalPaymentStatus,
  canPollProviderStatus,
  buildStatusCheckPayload,
  getPendingAttempts,
  serializeAttempts,
  findAttempt,
} = require('../payment/pendingStatus');
const orangeMoneyService = require('../payment/orangeMoneyService');

describe('pendingStatus', () => {
  test('détecte un statut opérateur final', () => {
    expect(isTerminalPaymentStatus('SUCCESS')).toBe(true);
    expect(isTerminalPaymentStatus('failed')).toBe(true);
    expect(isTerminalPaymentStatus('PENDING')).toBe(false);
    expect(isTerminalPaymentStatus('')).toBe(false);
  });

  test('ne poll que les paiements mobile money en attente avec jetons', () => {
    const pending = {
      statut: 'EN_ATTENTE',
      modePaiement: 'MOBILE_MONEY',
      provider: 'ORANGE',
      idPaiement: 'SOC-ABC',
      referenceExterne: 'tok-1',
      notes: JSON.stringify({
        pendingAmount: 10,
        orangeOrderId: 'CFLABC',
        payToken: 'tok-1',
      }),
    };
    expect(canPollProviderStatus(pending)).toBe(true);
    expect(canPollProviderStatus({ ...pending, statut: 'PAYE' })).toBe(true);
    expect(canPollProviderStatus({ ...pending, statut: 'PAYE', notes: null })).toBe(false);
    expect(canPollProviderStatus({ ...pending, notes: null, referenceExterne: null })).toBe(
      false
    );
  });

  test('construit la charge utile Orange et Wave', () => {
    expect(
      buildStatusCheckPayload({
        provider: 'ORANGE',
        idPaiement: 'SOC-ABC',
        referenceExterne: 'tok-1',
        notes: JSON.stringify({
          pendingAmount: 10,
          chargedAmount: 210,
          orangeOrderId: 'CFLABC',
          payToken: 'tok-1',
        }),
      })
    ).toEqual({
      provider: 'ORANGE',
      orderId: 'CFLABC',
      payToken: 'tok-1',
      amount: 210,
      pendingAmount: 10,
      chargedAmount: 210,
    });

    expect(
      buildStatusCheckPayload({
        provider: 'WAVE',
        referenceExterne: 'sess-9',
        notes: null,
      })
    ).toEqual({
      provider: 'WAVE',
      sessionId: 'sess-9',
      transactionId: undefined,
    });
  });

  test('lit l’ancien format (une tentative à plat)', () => {
    const attempts = getPendingAttempts({
      provider: 'ORANGE',
      referenceExterne: 'notif-1',
      notes: JSON.stringify({ pendingAmount: 500, orangeOrderId: 'CFLA', payToken: 'pay-1' }),
    });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ orderId: 'CFLA', payToken: 'pay-1', pendingAmount: 500 });
  });

  test('conserve plusieurs tentatives et retrouve la bonne', () => {
    const a1 = { provider: 'ORANGE', orderId: 'CFLA', payToken: 'p1', notifToken: 'n1', pendingAmount: 1000 };
    const a2 = { provider: 'ORANGE', orderId: 'CFLB', payToken: 'p2', notifToken: 'n2', pendingAmount: 1000 };
    const notes = serializeAttempts([a1, a2]);
    const cot = { provider: 'ORANGE', modePaiement: 'MOBILE_MONEY', statut: 'EN_ATTENTE', notes };
    const attempts = getPendingAttempts(cot);
    expect(attempts.map((a) => a.orderId)).toEqual(['CFLA', 'CFLB']);
    expect(findAttempt(attempts, ['n1']).orderId).toBe('CFLA');
    expect(findAttempt(attempts, ['txn-x', 'p2']).orderId).toBe('CFLB');
    expect(findAttempt(attempts, ['inconnu'])).toBe(null);
    expect(canPollProviderStatus(cot)).toBe(true);
    // champs à plat = dernière tentative (compatibilité)
    expect(JSON.parse(notes)).toMatchObject({ orangeOrderId: 'CFLB', pendingAmount: 1000 });
    expect(serializeAttempts([])).toBe(null);
  });

  test('webhook Orange officiel (sans order_id) : notif_token exploitable', () => {
    const parsed = orangeMoneyService.parseWebhook({
      status: 'SUCCESS',
      notif_token: 'n1',
      txnid: 'MP2612.1234.A',
    });
    expect(parsed.status).toBe('SUCCESS');
    expect(parsed.identifiers).toEqual(expect.arrayContaining(['n1', 'MP2612.1234.A']));
  });
});
