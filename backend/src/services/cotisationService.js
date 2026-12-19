const prisma = require('../config/prisma');
const { AppError } = require('../utils/errors');
const membreIdService = require('./membreIdService');
const auditService = require('./auditService');
const paymentGateway = require('./payment');
const dashboardService = require('./dashboardService');
const {
  canPollProviderStatus,
  canPollAttempt,
  buildAttemptStatusPayload,
  getPendingAttempts,
  serializeAttempts,
  findAttempt,
  isTerminalPaymentStatus,
  SUCCESS_STATUSES,
  FAILED_STATUSES,
} = require('./payment/pendingStatus');
const {
  resolveVersementIncrement,
  buildIdempotenceKey,
} = require('./payment/versementUtils');
const { assertCanPayActivite } = require('../utils/activiteAccess');
const {
  FRAIS_PAIEMENT_FCFA,
  montantCible,
  assertMontantVersement,
  montantChargeMobileMoney,
} = require('../utils/montantActivite');
const { toPaymentSafeId } = require('../utils/text');
const path = require('path');
const fs = require('fs');
const config = require('../config');

const REFERENCE_MAX_LENGTH = 100;

const VERSEMENTS_INCLUDE = {
  versements: { orderBy: { datePaiement: 'asc' } },
};

const COTISATION_MEMBRE_SELECT = {
  id: true,
  nom: true,
  prenom: true,
  idMembre: true,
  contact: true,
};

const MEMBRE_ACCESS_INCLUDE = {
  role: { select: { nom: true, niveauHierarchique: true } },
  titre: { select: { nom: true, niveauHierarchique: true } },
};

function clipReference(value) {
  if (!value) return null;
  const text = String(value);
  return text.length <= REFERENCE_MAX_LENGTH ? text : text.slice(0, REFERENCE_MAX_LENGTH);
}

function idPaiementFromOrangeOrderId(orderId) {
  if (!orderId) return null;
  const raw = String(orderId);
  const match = raw.match(/^(.*)-(\d{10,})$/);
  return match ? match[1] : raw;
}

async function findCotisationForActivite(membre, activite) {
  const idPaiement = membreIdService.buildPaymentId(
    activite.prefixeIdPaiement,
    membre.idMembre
  );

  let cotisation = await prisma.cotisation.findUnique({
    where: {
      membreId_activiteId: { membreId: membre.id, activiteId: activite.id },
    },
  });

  if (!cotisation) {
    cotisation = await prisma.cotisation.findUnique({ where: { idPaiement } });
  }

  if (cotisation && cotisation.idPaiement !== idPaiement) {
    try {
      cotisation = await prisma.cotisation.update({
        where: { id: cotisation.id },
        data: { idPaiement },
      });
    } catch {
      // conserve l'ancien id si collision unique
    }
  }

  return { cotisation, idPaiement };
}

class CotisationService {
  async listMine(membreId) {
    return prisma.cotisation.findMany({
      where: { membreId: Number(membreId) },
      include: {
        activite: true,
        region: { select: { id: true, nom: true } },
        district: { select: { id: true, nom: true } },
        paroisse: { select: { id: true, nom: true } },
        communaute: { select: { id: true, nom: true } },
        ...VERSEMENTS_INCLUDE,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async listAdmin(filters = {}) {
    const {
      page = 1,
      limit = 20,
      activite,
      activiteId,
      regionId,
      districtId,
      paroisseId,
      communauteId,
      statut,
      search,
    } = filters;

    const where = {};
    if (statut) where.statut = statut;
    if (regionId) where.regionId = Number(regionId);
    if (districtId) where.districtId = Number(districtId);
    if (paroisseId) where.paroisseId = Number(paroisseId);
    if (communauteId) where.communauteId = Number(communauteId);
    if (activiteId) where.activiteId = Number(activiteId);

    if (activite) {
      where.activite = {
        OR: [
          { prefixeIdPaiement: activite },
          { nom: { contains: activite } },
        ],
      };
    }

    if (search) {
      where.OR = [
        { idPaiement: { contains: search } },
        { membre: { idMembre: { contains: search } } },
        { membre: { nom: { contains: search } } },
        { membre: { prenom: { contains: search } } },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [items, total] = await Promise.all([
      prisma.cotisation.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: [{ datePaiement: 'desc' }, { updatedAt: 'desc' }],
        include: {
          activite: true,
          membre: {
            select: COTISATION_MEMBRE_SELECT,
          },
          region: { select: { id: true, nom: true } },
          district: { select: { id: true, nom: true } },
          ...VERSEMENTS_INCLUDE,
        },
      }),
      prisma.cotisation.count({ where }),
    ]);

    return { items, total, page: Number(page), limit: Number(limit) };
  }

  async findByPaymentId(idPaiement) {
    const include = {
      activite: true,
      membre: { select: COTISATION_MEMBRE_SELECT },
      region: true,
      district: true,
      paroisse: true,
      communaute: true,
      ...VERSEMENTS_INCLUDE,
    };
    let cotisation = await prisma.cotisation.findUnique({
      where: { idPaiement },
      include,
    });
    const safeId = toPaymentSafeId(idPaiement);
    if (!cotisation && safeId && safeId !== idPaiement) {
      cotisation = await prisma.cotisation.findUnique({
        where: { idPaiement: safeId },
        include,
      });
    }
    if (!cotisation) throw new AppError('Paiement introuvable', 404);
    return cotisation;
  }

  computeStatut(montant, montantPaye) {
    const m = Number(montant);
    const p = Number(montantPaye);
    if (p <= 0) return 'EN_ATTENTE';
    if (p >= m) return 'PAYE';
    return 'PARTIEL';
  }

  cotisationDetailInclude() {
    return {
      activite: true,
      membre: { select: COTISATION_MEMBRE_SELECT },
      ...VERSEMENTS_INCLUDE,
    };
  }

  async refreshCotisationTotals(id, extra = {}) {
    const sum = await prisma.versement.aggregate({
      where: { cotisationId: id },
      _sum: { montant: true },
    });
    const total = Number(sum._sum.montant || 0);
    const current = extra.activite
      ? { activite: extra.activite }
      : await prisma.cotisation.findUnique({
          where: { id },
          select: { activite: { select: { montantDefaut: true } } },
        });
    const cible = montantCible(current?.activite);
    const data = {
      montant: cible != null ? cible : total,
      montantPaye: total,
      statut:
        cible != null
          ? this.computeStatut(cible, total)
          : total > 0
            ? 'PAYE'
            : extra.fallbackStatut || 'EN_ATTENTE',
      datePaiement: total > 0 ? extra.datePaiement || new Date() : null,
    };
    if (extra.notes !== undefined) data.notes = extra.notes;
    else if (extra.clearPendingNotes) data.notes = null;
    if (extra.provider) data.provider = extra.provider;
    if (extra.modePaiement) data.modePaiement = extra.modePaiement;
    if (extra.referenceExterne) {
      data.referenceExterne = clipReference(extra.referenceExterne);
    }
    return prisma.cotisation.update({
      where: { id },
      data,
      include: this.cotisationDetailInclude(),
    });
  }

  async addVersement(cotisation, payload) {
    const increment = resolveVersementIncrement({
      pendingAmount: payload.montant,
      amount: payload.amount,
    });
    if (!increment) {
      throw new AppError('Montant de versement invalide', 400);
    }

    const cleIdempotence = buildIdempotenceKey(cotisation.id, {
      orderId: payload.orderId,
      referenceExterne: payload.referenceExterne,
    });

    if (cleIdempotence) {
      const existing = await prisma.versement.findUnique({ where: { cleIdempotence } });
      if (existing) {
        return this.refreshCotisationTotals(cotisation.id, {
          clearPendingNotes: payload.clearPendingNotes !== false,
          notes: payload.notes,
          provider: payload.provider,
          modePaiement: payload.modePaiement,
          referenceExterne: payload.referenceExterne,
        });
      }
    }

    try {
      await prisma.versement.create({
        data: {
          cotisationId: cotisation.id,
          montant: increment,
          modePaiement: payload.modePaiement || cotisation.modePaiement || 'MOBILE_MONEY',
          provider: payload.provider || cotisation.provider || null,
          referenceExterne: clipReference(payload.referenceExterne || cotisation.referenceExterne),
          cleIdempotence,
          datePaiement: payload.datePaiement || new Date(),
        },
      });
    } catch (err) {
      if (err.code === 'P2002') {
        return this.refreshCotisationTotals(cotisation.id, {
          clearPendingNotes: payload.clearPendingNotes !== false,
          notes: payload.notes,
        });
      }
      throw err;
    }

    return this.refreshCotisationTotals(cotisation.id, {
      clearPendingNotes: payload.clearPendingNotes !== false,
      notes: payload.notes,
      provider: payload.provider,
      modePaiement: payload.modePaiement,
      referenceExterne: payload.referenceExterne,
      datePaiement: payload.datePaiement,
    });
  }

  /**
   * Reconstruit l’historique à partir des journaux d’audit (paiements écrasés).
   */
  async backfillVersementsFromAudit() {
    const cotisations = await prisma.cotisation.findMany({
      where: { montantPaye: { gt: 0 } },
      include: { _count: { select: { versements: true } } },
    });
    const toFill = cotisations.filter((c) => c._count.versements === 0);
    if (!toFill.length) return { created: 0, cotisations: 0 };

    let created = 0;
    for (const cotisation of toFill) {
      const logs = await prisma.auditLog.findMany({
        where: {
          entite: 'Cotisation',
          entiteId: String(cotisation.id),
          action: {
            in: [
              'PAIEMENT_MOBILE_MONEY_VALIDE',
              'WEBHOOK_MOBILE_MONEY',
              'SAISIE_PAIEMENT_MANUEL',
            ],
          },
        },
        orderBy: { createdAt: 'asc' },
      });

      const lines = [];
      for (const log of logs) {
        const details = log.details || {};
        if (log.action === 'WEBHOOK_MOBILE_MONEY') {
          const status = String(details.status || '').toUpperCase();
          if (!SUCCESS_STATUSES.has(status)) continue;
        }
        const montant = Number(details.montant ?? details.montantPaye ?? details.amount);
        if (!Number.isFinite(montant) || montant <= 0) continue;

        const prev = lines[lines.length - 1];
        const at = new Date(log.createdAt);
        if (
          prev &&
          prev.montant === montant &&
          Math.abs(at.getTime() - prev.at.getTime()) < 15_000
        ) {
          continue;
        }

        lines.push({
          montant,
          unique: details.referenceExterne || details.orangeOrderId || null,
          at,
          provider: details.provider || cotisation.provider,
          mode:
            log.action === 'SAISIE_PAIEMENT_MANUEL'
              ? 'MANUEL'
              : cotisation.modePaiement || 'MOBILE_MONEY',
        });
      }

      if (!lines.length) {
        lines.push({
          montant: Number(cotisation.montantPaye),
          unique: cotisation.referenceExterne,
          at: cotisation.datePaiement || cotisation.updatedAt,
          provider: cotisation.provider,
          mode: cotisation.modePaiement || 'MOBILE_MONEY',
        });
      }

      for (const line of lines) {
        const cleIdempotence =
          buildIdempotenceKey(cotisation.id, {
            orderId: line.unique,
            referenceExterne: line.unique,
          }) || `${cotisation.id}:backfill:${line.at.getTime()}:${line.montant}`;
        try {
          await prisma.versement.create({
            data: {
              cotisationId: cotisation.id,
              montant: line.montant,
              modePaiement: line.mode,
              provider: line.provider || null,
              referenceExterne: clipReference(line.unique || cotisation.referenceExterne),
              cleIdempotence,
              datePaiement: line.at,
            },
          });
          created += 1;
        } catch (err) {
          if (err.code !== 'P2002') throw err;
        }
      }

      await this.refreshCotisationTotals(cotisation.id, { clearPendingNotes: false });
    }

    dashboardService.invalidateStatsCache();
    return { created, cotisations: toFill.length };
  }

  /**
   * Saisie manuelle d'un paiement (admin / coordinateur habilité).
   */
  async recordManualPayment(payload, acteurId, meta = {}) {
    const {
      membreId,
      activiteId,
      montantPaye,
      notes,
      justificatifUrl,
      datePaiement,
    } = payload;

    if (!membreId || !activiteId || montantPaye == null) {
      throw new AppError('membreId, activiteId et montantPaye sont requis', 400);
    }

    const membre = await prisma.membre.findUnique({
      where: { id: Number(membreId) },
      include: MEMBRE_ACCESS_INCLUDE,
    });
    if (!membre) throw new AppError('Membre introuvable', 404);

    const activite = await prisma.activite.findUnique({ where: { id: Number(activiteId) } });
    if (!activite) throw new AppError('Activité introuvable', 404);

    const acteur = await prisma.membre.findUnique({
      where: { id: Number(acteurId) },
      include: MEMBRE_ACCESS_INCLUDE,
    });
    assertCanPayActivite({ acteur, payeur: membre, activite });

    const paye = Number(montantPaye);
    if (paye <= 0) throw new AppError('Montant invalide', 400);

    const { cotisation: existing, idPaiement } = await findCotisationForActivite(membre, activite);
    let cotisation = existing;
    assertMontantVersement(activite, cotisation?.montantPaye || 0, paye);

    const cible = montantCible(activite);

    if (!cotisation) {
      cotisation = await prisma.cotisation.create({
        data: {
          membreId: membre.id,
          activiteId: activite.id,
          idPaiement,
          montant: cible != null ? cible : 0,
          montantPaye: 0,
          statut: 'EN_ATTENTE',
          modePaiement: 'MANUEL',
          regionId: membre.regionId,
          districtId: membre.districtId,
          paroisseId: membre.paroisseId,
          communauteId: membre.communauteId,
          saisiParId: acteurId,
          justificatifUrl: justificatifUrl || null,
          notes: notes || null,
        },
      });
    } else {
      cotisation = await prisma.cotisation.update({
        where: { id: cotisation.id },
        data: {
          saisiParId: acteurId,
          justificatifUrl: justificatifUrl || cotisation.justificatifUrl,
          notes: notes || cotisation.notes,
          modePaiement: 'MANUEL',
        },
      });
    }

    cotisation = await this.addVersement(cotisation, {
      montant: paye,
      modePaiement: 'MANUEL',
      datePaiement: datePaiement ? new Date(datePaiement) : new Date(),
      clearPendingNotes: false,
      referenceExterne: `MANUEL-${Date.now()}-${paye}`,
    });

    await auditService.log({
      acteurId,
      action: 'SAISIE_PAIEMENT_MANUEL',
      entite: 'Cotisation',
      entiteId: cotisation.id,
      details: {
        idPaiement: cotisation.idPaiement,
        montantPaye: paye,
        statut: cotisation.statut,
      },
      ipAddress: meta.ip,
    });

    dashboardService.invalidateStatsCache();
    return cotisation;
  }

  /**
   * Initie un paiement mobile money (Orange Money / Wave).
   * Montant libre, sauf activité à montant fixe (ex. Paiement Annuel 150 000 F),
   * payable en une ou plusieurs fois jusqu’au reste dû.
   */
  async initiateMobileMoney({ membreId, activiteId, provider, phone, montant }, acteurId) {
    const membre = await prisma.membre.findUnique({
      where: { id: Number(membreId) },
      include: MEMBRE_ACCESS_INCLUDE,
    });
    if (!membre) throw new AppError('Membre introuvable', 404);

    const activite = await prisma.activite.findUnique({ where: { id: Number(activiteId) } });
    if (!activite) throw new AppError('Activité introuvable', 404);

    const acteur = await prisma.membre.findUnique({
      where: { id: Number(acteurId) },
      include: MEMBRE_ACCESS_INCLUDE,
    });
    assertCanPayActivite({ acteur, payeur: membre, activite });

    const payAmount = Number(montant);
    if (!Number.isFinite(payAmount) || payAmount <= 0) {
      throw new AppError('Indiquez un montant valide (FCFA)', 400);
    }

    if (!phone || String(phone).trim().length < 8) {
      throw new AppError('Numéro de téléphone requis pour le Mobile Money', 400);
    }

    const providerKey = paymentGateway.normalizeProvider(provider);
    if (providerKey === 'WAVE' && !config.wave?.enabled) {
      throw new AppError(
        'Le paiement Wave est momentanément indisponible. Utilisez Orange Money.',
        400,
        'PROVIDER_UNAVAILABLE'
      );
    }
    const { cotisation: existing, idPaiement } = await findCotisationForActivite(membre, activite);
    let cotisation = existing;
    assertMontantVersement(activite, cotisation?.montantPaye || 0, payAmount);
    const cible = montantCible(activite);

    if (!cotisation) {
      cotisation = await prisma.cotisation.create({
        data: {
          membreId: membre.id,
          activiteId: activite.id,
          idPaiement,
          montant: cible != null ? cible : payAmount,
          montantPaye: 0,
          statut: 'EN_ATTENTE',
          modePaiement: 'MOBILE_MONEY',
          provider: providerKey,
          regionId: membre.regionId,
          districtId: membre.districtId,
          paroisseId: membre.paroisseId,
          communauteId: membre.communauteId,
        },
      });
    }

    const dejaPaye = Number(cotisation.montantPaye || 0);
    const chargedAmount = montantChargeMobileMoney(payAmount);
    const returnBase = config.urls.mesCotisations;
    const apiBase = String(config.urls.apiPublic || '').replace(/\/$/, '');
    const orangeCfg = config.orangeMoney || {};
    const waveCfg = config.wave || {};
    const orangeOrderId = `CFL${Date.now().toString(36)}${Math.random()
      .toString(36)
      .slice(2, 6)}`
      .toUpperCase()
      .slice(0, 30);

    const defaultNotifUrl = `${apiBase}/cotisations/webhooks/${
      providerKey === 'WAVE' ? 'wave' : 'orange'
    }`;
    const notifUrl =
      providerKey === 'WAVE'
        ? waveCfg.callbackUrl || defaultNotifUrl
        : orangeCfg.notifUrl || orangeCfg.callbackUrl || defaultNotifUrl;

    const memberReturnBase = String(
      (providerKey === 'ORANGE' && orangeCfg.returnUrl) || returnBase
    )
      .replace(/\/$/, '')
      .split('?')[0];
    const memberCancelBase = String(
      (providerKey === 'ORANGE' && orangeCfg.cancelUrl) || returnBase
    )
      .replace(/\/$/, '')
      .split('?')[0];

    let providerResult;
    try {
      providerResult = await paymentGateway.initiatePayment({
        provider: providerKey,
        amount: chargedAmount,
        orderId: orangeOrderId,
        reference: idPaiement,
        phone: String(phone).trim(),
        returnUrl: `${memberReturnBase}?paiement=ok&id=${encodeURIComponent(idPaiement)}`,
        cancelUrl: `${memberCancelBase}?paiement=annule&id=${encodeURIComponent(idPaiement)}`,
        successUrl: `${memberReturnBase}?paiement=ok&id=${encodeURIComponent(idPaiement)}`,
        errorUrl: `${memberCancelBase}?paiement=echec&id=${encodeURIComponent(idPaiement)}`,
        notifUrl,
      });
    } catch (err) {
      const stillPending = getPendingAttempts(cotisation).length > 0;
      await prisma.cotisation.update({
        where: { id: cotisation.id },
        data: {
          statut:
            dejaPaye > 0
              ? this.computeStatut(cotisation.montant, dejaPaye)
              : stillPending
                ? 'EN_ATTENTE'
                : 'ECHOUE',
          provider: providerKey,
          modePaiement: 'MOBILE_MONEY',
        },
      });
      throw err;
    }

    const status = String(providerResult.status || 'PENDING').toUpperCase();
    const referenceExterne = clipReference(
      providerResult.referenceExterne || `MM-${Date.now()}-${cotisation.id}`
    );
    const newAttempt = {
      provider: providerKey,
      orderId: orangeOrderId,
      payToken: providerResult.payToken || null,
      notifToken: providerResult.notifToken || null,
      sessionId: providerKey === 'WAVE' ? providerResult.referenceExterne || null : null,
      referenceExterne,
      pendingAmount: payAmount,
      frais: FRAIS_PAIEMENT_FCFA,
      chargedAmount,
      paymentUrl: providerResult.paymentUrl || null,
      createdAt: new Date().toISOString(),
    };

    const include = this.cotisationDetailInclude();

    if (status === 'SUCCESS' || status === 'SUCCESSFUL') {
      cotisation = await this.addVersement(cotisation, {
        montant: payAmount,
        modePaiement: 'MOBILE_MONEY',
        provider: providerKey,
        referenceExterne,
        orderId: orangeOrderId,
        notes: serializeAttempts(getPendingAttempts(cotisation)),
      });

      await auditService.log({
        acteurId,
        action: 'PAIEMENT_MOBILE_MONEY_VALIDE',
        entite: 'Cotisation',
        entiteId: cotisation.id,
        details: {
          provider: providerKey,
          phone,
          referenceExterne,
          montant: payAmount,
          frais: FRAIS_PAIEMENT_FCFA,
          chargedAmount,
          totalPaye: Number(cotisation.montantPaye),
          mock: Boolean(providerResult.mock),
        },
      });

      dashboardService.invalidateStatsCache();

      return {
        cotisationId: cotisation.id,
        idPaiement: cotisation.idPaiement,
        referenceExterne,
        montant: payAmount,
        frais: FRAIS_PAIEMENT_FCFA,
        chargedAmount,
        totalPaye: Number(cotisation.montantPaye),
        provider: providerKey,
        status: 'SUCCESS',
        statut: 'PAYE',
        paymentUrl: providerResult.paymentUrl || null,
        payToken: providerResult.payToken || null,
        mock: Boolean(providerResult.mock),
        message:
          providerResult.message ||
          `Paiement de ${payAmount.toLocaleString('fr-FR')} FCFA validé pour ${activite.nom} (frais ${FRAIS_PAIEMENT_FCFA.toLocaleString('fr-FR')} F).`,
        cotisation,
      };
    }

    if (status === 'FAILED') {
      cotisation = await prisma.cotisation.update({
        where: { id: cotisation.id },
        data: {
          statut: dejaPaye > 0 ? this.computeStatut(cotisation.montant, dejaPaye) : 'ECHOUE',
          modePaiement: 'MOBILE_MONEY',
          provider: providerKey,
          referenceExterne,
        },
        include,
      });

      await auditService.log({
        acteurId,
        action: 'PAIEMENT_MOBILE_MONEY_ECHOUE',
        entite: 'Cotisation',
        entiteId: cotisation.id,
        details: { provider: providerKey, phone, referenceExterne, montant: payAmount },
      });

      throw new AppError(
        providerResult.message || 'Paiement refusé par l’opérateur',
        402,
        'PAYMENT_REFUSED'
      );
    }

    // PENDING — en attente webhook / confirmation opérateur.
    // Les tentatives précédentes restent suivies : un membre qui relance le
    // paiement ne doit pas perdre une tentative payée entre-temps.
    const fresh = await prisma.cotisation.findUnique({ where: { id: cotisation.id } });
    const pendingNotes = serializeAttempts([...getPendingAttempts(fresh), newAttempt]);
    cotisation = await prisma.cotisation.update({
      where: { id: cotisation.id },
      data: {
        statut: dejaPaye > 0 ? this.computeStatut(cotisation.montant, dejaPaye) : 'EN_ATTENTE',
        modePaiement: 'MOBILE_MONEY',
        provider: providerKey,
        referenceExterne,
        notes: pendingNotes,
      },
      include,
    });

    await auditService.log({
      acteurId,
      action: 'PAIEMENT_MOBILE_MONEY_INITIE',
      entite: 'Cotisation',
      entiteId: cotisation.id,
      details: {
        provider: providerKey,
        phone,
        orderId: orangeOrderId,
        referenceExterne,
        montant: payAmount,
        frais: FRAIS_PAIEMENT_FCFA,
        chargedAmount,
        mock: Boolean(providerResult.mock),
      },
    });

    return {
      cotisationId: cotisation.id,
      idPaiement: cotisation.idPaiement,
      referenceExterne,
      montant: payAmount,
      frais: FRAIS_PAIEMENT_FCFA,
      chargedAmount,
      totalPaye: dejaPaye,
      provider: providerKey,
      status: 'PENDING',
      statut: cotisation.statut,
        paymentUrl: providerResult.paymentUrl || null,
        payToken: providerResult.payToken || null,
        mock: Boolean(providerResult.mock),
        message:
          providerResult.message ||
          `Paiement ${providerKey} initié. Confirmez sur la page Orange Money.`,
      cotisation,
    };
  }

  async findForWebhook({ idPaiement, referenceExterne, identifiers = [] }) {
    if (idPaiement) {
      const exact = await prisma.cotisation.findUnique({ where: { idPaiement } });
      if (exact) return exact;

      const safeId = toPaymentSafeId(idPaiement);
      if (safeId && safeId !== idPaiement) {
        const bySafe = await prisma.cotisation.findUnique({ where: { idPaiement: safeId } });
        if (bySafe) return bySafe;
      }

      const resolved = idPaiementFromOrangeOrderId(idPaiement);
      if (resolved && resolved !== idPaiement) {
        const byPrefix = await prisma.cotisation.findUnique({ where: { idPaiement: resolved } });
        if (byPrefix) return byPrefix;
      }
    }

    // order_id, notif_token, pay_token, txnid… : chacun peut identifier la tentative.
    const refs = [...new Set([idPaiement, referenceExterne, ...identifiers].filter(Boolean).map(String))];
    for (const ref of refs) {
      const byNotes = await prisma.cotisation.findFirst({
        where: { notes: { contains: `"${ref}"` } },
      });
      if (byNotes) return byNotes;
    }

    for (const ref of refs) {
      const byRef = await prisma.cotisation.findFirst({ where: { referenceExterne: ref } });
      if (byRef) return byRef;

      const byVersement = await prisma.versement.findFirst({
        where: { referenceExterne: ref },
        include: { cotisation: true },
      });
      if (byVersement?.cotisation) return byVersement.cotisation;
    }

    return null;
  }

  /**
   * Applique le statut final d’UNE tentative (webhook ou contrôle de statut).
   * Seule la tentative concernée est retirée : les autres restent suivies.
   */
  async applyAttemptOutcome(cotisationId, attempt, { status, referenceExterne, provider }) {
    const statusUp = String(status || '').toUpperCase();
    const current = await prisma.cotisation.findUnique({ where: { id: cotisationId } });
    if (!current) return null;

    const attempts = getPendingAttempts(current);
    const target = findAttempt(attempts, [
      attempt.orderId,
      attempt.payToken,
      attempt.notifToken,
      attempt.sessionId,
    ]);
    const remaining = attempts.filter((a) => a !== target);
    const notes = serializeAttempts(remaining);

    if (SUCCESS_STATUSES.has(statusUp)) {
      return this.addVersement(current, {
        montant: attempt.pendingAmount,
        modePaiement: 'MOBILE_MONEY',
        provider: attempt.provider || provider || current.provider,
        referenceExterne: referenceExterne || attempt.referenceExterne || attempt.payToken || attempt.orderId,
        orderId: attempt.orderId,
        notes,
      });
    }

    if (FAILED_STATUSES.has(statusUp)) {
      const dejaPaye = Number(current.montantPaye || 0);
      return prisma.cotisation.update({
        where: { id: current.id },
        data: {
          statut:
            dejaPaye > 0
              ? this.computeStatut(current.montant, dejaPaye)
              : remaining.length
                ? 'EN_ATTENTE'
                : 'ECHOUE',
          notes,
        },
        include: this.cotisationDetailInclude(),
      });
    }

    return current;
  }

  /**
   * Après retour WebPay : interroge transactionstatus pour chaque tentative en attente.
   */
  async verifyMobileMoney(idPaiement, acteur) {
    let cotisation = await prisma.cotisation.findUnique({ where: { idPaiement } });
    const safeId = toPaymentSafeId(idPaiement);
    if (!cotisation && safeId && safeId !== idPaiement) {
      cotisation = await prisma.cotisation.findUnique({ where: { idPaiement: safeId } });
    }
    if (!cotisation) throw new AppError('Cotisation introuvable', 404);

    if (acteur && !acteur.isAdmin && cotisation.membreId !== acteur.id) {
      throw new AppError('Vous ne pouvez vérifier que votre propre paiement', 403);
    }

    const attempts = getPendingAttempts(cotisation).filter((a) =>
      canPollAttempt({ ...a, provider: a.provider || cotisation.provider })
    );
    if (!attempts.length) return cotisation;

    let changed = false;
    let firstError = null;
    let checkedOk = 0;
    for (const attempt of attempts) {
      const att = { ...attempt, provider: attempt.provider || cotisation.provider || 'ORANGE' };
      let result;
      try {
        result = await paymentGateway.checkStatus(buildAttemptStatusPayload(att));
        checkedOk += 1;
      } catch (err) {
        firstError = firstError || err;
        continue;
      }
      if (!isTerminalPaymentStatus(result.status)) continue;

      await this.applyAttemptOutcome(cotisation.id, att, {
        status: result.status,
        provider: att.provider,
      });
      await auditService.log({
        action: 'STATUT_MOBILE_MONEY_VERIFIE',
        entite: 'Cotisation',
        entiteId: cotisation.id,
        details: {
          status: String(result.status).toUpperCase(),
          orderId: att.orderId,
          amount: att.pendingAmount,
          provider: att.provider,
          idPaiement: cotisation.idPaiement,
        },
      });
      changed = true;
    }

    if (!checkedOk && firstError) throw firstError;
    if (!changed) return cotisation;

    dashboardService.invalidateStatsCache();
    return prisma.cotisation.findUnique({
      where: { id: cotisation.id },
      include: this.cotisationDetailInclude(),
    });
  }

  /**
   * Interroge Orange/Wave pour les cotisations encore en attente.
   * Parcours tournant (curseur sur l’id) : des tentatives abandonnées qui restent
   * « en attente » chez l’opérateur ne bloquent pas la vérification des suivantes.
   */
  async syncPendingMobileMoney({ maxAgeMs, batchSize } = {}) {
    const maxAge = maxAgeMs ?? config.payment.statusPollMaxAgeMs;
    const take = batchSize ?? config.payment.statusPollBatchSize;
    const since = new Date(Date.now() - maxAge);
    const cursor = this._pollCursor || 0;

    const rows = await prisma.cotisation.findMany({
      where: {
        id: { gt: cursor },
        modePaiement: 'MOBILE_MONEY',
        notes: { contains: 'pendingAmount' },
        OR: [{ updatedAt: { gte: since } }, { statut: { in: ['EN_ATTENTE', 'PARTIEL'] } }],
      },
      orderBy: { id: 'asc' },
      take,
    });
    this._pollCursor = rows.length < take ? 0 : rows[rows.length - 1].id;

    let checked = 0;
    let updated = 0;

    for (const row of rows) {
      if (!canPollProviderStatus(row)) continue;
      checked += 1;
      try {
        const after = await this.verifyMobileMoney(row.idPaiement);
        if (
          after.statut !== row.statut ||
          Number(after.montantPaye) !== Number(row.montantPaye) ||
          after.notes !== row.notes
        ) {
          updated += 1;
        }
      } catch (err) {
        console.warn(`[payments] statut ${row.idPaiement} : ${err.message}`);
      }
    }

    return { checked, updated };
  }

  /**
   * Confirmation webhook mobile money.
   * La notification ne s’applique qu’à la tentative qu’elle identifie
   * (order_id / notif_token / pay_token…). Une notification qui ne correspond à
   * aucune tentative en attente est ignorée : le contrôle de statut s’en charge.
   */
  async confirmWebhook({ idPaiement, referenceExterne, identifiers = [], status, amount, provider }) {
    const cotisation = await this.findForWebhook({ idPaiement, referenceExterne, identifiers });
    if (!cotisation) throw new AppError('Cotisation introuvable pour ce webhook', 404);

    const statusUp = String(status || '').toUpperCase();
    const attempts = getPendingAttempts(cotisation);
    const attempt = findAttempt(attempts, [idPaiement, referenceExterne, ...identifiers]);

    let result = cotisation;
    let applied = false;
    if (attempt && isTerminalPaymentStatus(statusUp)) {
      result = await this.applyAttemptOutcome(cotisation.id, attempt, {
        status: statusUp,
        referenceExterne,
        provider,
      });
      applied = true;
    }

    await auditService.log({
      action: 'WEBHOOK_MOBILE_MONEY',
      entite: 'Cotisation',
      entiteId: cotisation.id,
      details: {
        status: statusUp,
        amount: applied && attempt ? attempt.pendingAmount : amount,
        provider,
        idPaiement: cotisation.idPaiement,
        orderId: attempt?.orderId || null,
        ignored: applied ? undefined : 'aucune tentative en attente correspondante',
      },
    });

    if (applied) dashboardService.invalidateStatsCache();
    return result;
  }

  /**
   * Supprime un paiement / cotisation (admin uniquement).
   */
  async remove(id, acteurId, meta = {}) {
    const cotisationId = Number(id);
    const existing = await prisma.cotisation.findUnique({
      where: { id: cotisationId },
      include: {
        membre: { select: { id: true, nom: true, prenom: true, idMembre: true } },
        activite: { select: { id: true, nom: true } },
      },
    });
    if (!existing) throw new AppError('Paiement introuvable', 404);

    await prisma.cotisation.delete({ where: { id: cotisationId } });

    await auditService.log({
      acteurId,
      action: 'SUPPRESSION_PAIEMENT',
      entite: 'Cotisation',
      entiteId: cotisationId,
      details: {
        idPaiement: existing.idPaiement,
        montantPaye: existing.montantPaye,
        membreId: existing.membreId,
        idMembre: existing.membre?.idMembre,
        activite: existing.activite?.nom,
      },
      ipAddress: meta.ip,
    });

    dashboardService.invalidateStatsCache();
    return {
      id: cotisationId,
      idPaiement: existing.idPaiement,
      deleted: true,
    };
  }

  ensureUploadDir() {
    const dir = config.upload.dir;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
}

module.exports = new CotisationService();
