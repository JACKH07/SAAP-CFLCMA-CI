/**
 * Scénario réel (16/12/2026) : un membre relance plusieurs fois le paiement Orange.
 * Un échec arrivant pour une ancienne tentative ne doit pas effacer la tentative
 * en cours, et la notification officielle (notif_token sans order_id) doit être prise en compte.
 */

const mockDb = { cotisations: [], versements: [], audit: [] };
const mockSeq = { n: 0 };

function mockMatchWhere(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && 'contains' in cond) {
      return String(row[key] || '').includes(cond.contains);
    }
    if (key === 'membreId_activiteId') {
      return row.membreId === cond.membreId && row.activiteId === cond.activiteId;
    }
    return row[key] === cond;
  });
}

jest.mock('../../config/prisma', () => ({
  cotisation: {
    findUnique: jest.fn(async ({ where, select }) => {
      const row = mockDb.cotisations.find((c) => mockMatchWhere(c, where)) || null;
      if (row && select?.activite) return { activite: { montantDefaut: 10000 } };
      return row ? { ...row } : null;
    }),
    findFirst: jest.fn(async ({ where }) => {
      const row = mockDb.cotisations.find((c) => mockMatchWhere(c, where));
      return row ? { ...row } : null;
    }),
    create: jest.fn(async ({ data }) => {
      const row = { id: mockDb.cotisations.length + 1, notes: null, referenceExterne: null, ...data };
      mockDb.cotisations.push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }) => {
      const row = mockDb.cotisations.find((c) => c.id === where.id);
      Object.assign(row, data);
      return { ...row };
    }),
  },
  versement: {
    findUnique: jest.fn(async ({ where }) =>
      mockDb.versements.find((v) => v.cleIdempotence === where.cleIdempotence) || null
    ),
    findFirst: jest.fn(async () => null),
    create: jest.fn(async ({ data }) => {
      if (data.cleIdempotence && mockDb.versements.some((v) => v.cleIdempotence === data.cleIdempotence)) {
        const err = new Error('dup');
        err.code = 'P2002';
        throw err;
      }
      mockDb.versements.push(data);
      return data;
    }),
    aggregate: jest.fn(async ({ where }) => ({
      _sum: {
        montant: mockDb.versements
          .filter((v) => v.cotisationId === where.cotisationId)
          .reduce((s, v) => s + Number(v.montant), 0),
      },
    })),
  },
  membre: {
    findUnique: jest.fn(async ({ where }) => ({ id: where.id, idMembre: 'DIND19930210' })),
  },
  activite: {
    findUnique: jest.fn(async () => ({ id: 5, prefixeIdPaiement: 'JN', montantDefaut: 10000, nom: 'JN' })),
  },
  auditLog: { create: jest.fn(async ({ data }) => mockDb.audit.push(data)) },
}));

jest.mock('../dashboardService', () => ({ invalidateStatsCache: jest.fn() }));
jest.mock('../../utils/activiteAccess', () => ({ assertCanPayActivite: jest.fn() }));
jest.mock('../payment', () => {
  return {
    normalizeProvider: (p) => String(p || 'ORANGE').toUpperCase(),
    initiatePayment: jest.fn(async () => {
      mockSeq.n += 1;
      const n = mockSeq.n;
      return {
        provider: 'ORANGE',
        status: 'PENDING',
        payToken: `pay-${n}`,
        notifToken: `notif-${n}`,
        referenceExterne: `notif-${n}`,
        paymentUrl: `/sx/mpayment/abstract/${n}`,
      };
    }),
    checkStatus: jest.fn(),
  };
});

const paymentGateway = require('../payment');
const cotisationService = require('../cotisationService');
const { getPendingAttempts } = require('../payment/pendingStatus');

function cot() {
  return mockDb.cotisations[0];
}

async function initiate() {
  return cotisationService.initiateMobileMoney(
    { membreId: 1, activiteId: 5, provider: 'ORANGE', phone: '0700000000', montant: 10000 },
    1
  );
}

beforeEach(() => {
  mockDb.cotisations.length = 0;
  mockDb.versements.length = 0;
  mockDb.audit.length = 0;
  mockSeq.n = 0;
  paymentGateway.checkStatus.mockReset();
});

describe('tentatives Mobile Money multiples', () => {
  test('relancer un paiement conserve les tentatives précédentes', async () => {
    await initiate();
    await initiate();
    await initiate();
    const attempts = getPendingAttempts(cot());
    expect(attempts).toHaveLength(3);
    expect(new Set(attempts.map((a) => a.orderId)).size).toBe(3);
    expect(cot().statut).toBe('EN_ATTENTE');
  });

  test('un échec sur une ancienne tentative ne bloque pas la tentative en cours', async () => {
    await initiate(); // tentative 1 (abandonnée)
    await initiate(); // tentative 2 (celle que le membre paie)

    // Orange : la tentative 1 expire
    await cotisationService.confirmWebhook({
      identifiers: ['notif-1', 'MP-TXN-1'],
      referenceExterne: 'MP-TXN-1',
      status: 'FAILED',
      provider: 'ORANGE',
    });
    expect(getPendingAttempts(cot())).toHaveLength(1);
    expect(cot().statut).toBe('EN_ATTENTE');

    // Orange : la tentative 2 réussit (notification officielle, sans order_id)
    await cotisationService.confirmWebhook({
      identifiers: ['notif-2', 'MP-TXN-2'],
      referenceExterne: 'MP-TXN-2',
      status: 'SUCCESS',
      provider: 'ORANGE',
    });
    expect(Number(cot().montantPaye)).toBe(10000);
    expect(cot().statut).toBe('PAYE');
    expect(cot().notes).toBe(null);
    expect(mockDb.versements).toHaveLength(1);
    expect(mockDb.versements[0].referenceExterne).toBe('MP-TXN-2');
  });

  test('notification en double : un seul versement', async () => {
    await initiate();
    const notif = {
      identifiers: ['notif-1'],
      referenceExterne: 'MP-TXN-1',
      status: 'SUCCESS',
      provider: 'ORANGE',
    };
    await cotisationService.confirmWebhook(notif);
    await cotisationService.confirmWebhook(notif);
    expect(mockDb.versements).toHaveLength(1);
  });

  test('notification qui ne correspond à aucune tentative : ignorée', async () => {
    await initiate();
    await cotisationService.confirmWebhook({
      idPaiement: cot().idPaiement,
      identifiers: ['autre-token'],
      status: 'FAILED',
      provider: 'ORANGE',
    });
    expect(getPendingAttempts(cot())).toHaveLength(1);
    expect(cot().statut).toBe('EN_ATTENTE');
  });

  test('le contrôle de statut vérifie chaque tentative', async () => {
    await initiate();
    await initiate();
    paymentGateway.checkStatus.mockImplementation(async ({ payToken }) => ({
      provider: 'ORANGE',
      status: payToken === 'pay-1' ? 'SUCCESS' : 'PENDING',
    }));
    await cotisationService.verifyMobileMoney(cot().idPaiement);
    expect(paymentGateway.checkStatus).toHaveBeenCalledTimes(2);
    expect(Number(cot().montantPaye)).toBe(10000);
    // la tentative 2 reste suivie
    expect(getPendingAttempts(cot()).map((a) => a.payToken)).toEqual(['pay-2']);
  });

  test('Wave désactivé : aucun paiement lancé', async () => {
    paymentGateway.initiatePayment.mockClear();
    await expect(
      cotisationService.initiateMobileMoney(
        { membreId: 1, activiteId: 5, provider: 'WAVE', phone: '0700000000', montant: 1000 },
        1
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(paymentGateway.initiatePayment).not.toHaveBeenCalled();
    expect(mockDb.cotisations).toHaveLength(0);
  });

  test('ancien format de notes (avant correctif) toujours confirmé', async () => {
    mockDb.cotisations.push({
      id: 1,
      membreId: 1,
      activiteId: 5,
      idPaiement: 'JN-OLD',
      montant: 10000,
      montantPaye: 0,
      statut: 'EN_ATTENTE',
      modePaiement: 'MOBILE_MONEY',
      provider: 'ORANGE',
      referenceExterne: 'notif-old',
      notes: JSON.stringify({
        pendingAmount: 10000,
        chargedAmount: 10200,
        orangeOrderId: 'CFLOLD',
        payToken: 'pay-old',
        notifToken: 'notif-old',
      }),
    });
    await cotisationService.confirmWebhook({
      identifiers: ['notif-old', 'MP-OLD'],
      referenceExterne: 'MP-OLD',
      status: 'SUCCESS',
      provider: 'ORANGE',
    });
    expect(Number(cot().montantPaye)).toBe(10000);
    expect(cot().notes).toBe(null);
  });
});
