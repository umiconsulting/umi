import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CashScanService } from './cash-scan.service';

function make() {
  const qr = {
    verifyQRPayload: vi
      .fn()
      .mockResolvedValue({ cardId: 'card-uuid', qrToken: 'tok', isWalletScan: false }),
    generateRandomToken: vi.fn().mockReturnValue('rotated-token'),
  };
  const cards = {
    findCard: vi.fn(),
    getStaffMemberId: vi.fn().mockResolvedValue('staff-1'),
    getUserPersonId: vi.fn().mockResolvedValue(null),
    findPersonCard: vi.fn().mockResolvedValue(null),
  };
  const repo = {
    findScanTarget: vi.fn(async (_client, _merchant, identifier) =>
      cards.findCard(_merchant, identifier),
    ),
    withLockedCard: vi.fn(async (_merchant, _card, work) => {
      const card = await cards.findCard();
      if (!card) throw new NotFoundException();
      return work({}, card);
    }),
    authenticatedStaff: vi.fn(async () => {
      const id = await cards.getStaffMemberId();
      return id ? { id, name: 'Barista' } : null;
    }),
    merchantConfig: vi.fn().mockResolvedValue({
      name: 'Kala',
      timezone: 'America/Mexico_City',
      lifecycleCopy: {},
      birthdayRewardName: 'Café gratis',
      multiSealEnabled: true,
    }),
    activeRewardConfig: vi
      .fn()
      .mockResolvedValue({ id: 'rc1', visits_required: 10, reward_name: 'Café' }),
    // A single-reward café by default: no upgrade row, no per-card override.
    rewardProfileRows: vi.fn().mockResolvedValue({
      defaultConfig: {
        id: 'rc1',
        visits_required: 10,
        reward_name: 'Café',
        reward_description: null,
      },
      upgradeConfig: null,
      overrideConfig: null,
    }),
    recentVisitWithin: vi.fn().mockResolvedValue(false),
    visitedToday: vi.fn().mockResolvedValue(false),
    lastVisitToday: vi.fn().mockResolvedValue(null),
    recentRedemptionWithin: vi.fn().mockResolvedValue(false),
    activeBirthdayReward: vi.fn().mockResolvedValue(null),
    isAfterHours: vi.fn().mockResolvedValue(false),
    performScan: vi.fn().mockResolvedValue({
      total_visits: 6,
      visits_this_cycle: 4,
      pending_rewards: 0,
      balance_cents: 0,
      card_number: 'KAL-1',
    }),
    creditSeals: vi.fn().mockResolvedValue({
      replayed: false,
      cycleBefore: 3,
      visitsRequired: 10,
      card: {
        total_visits: 11,
        visits_this_cycle: 1,
        pending_rewards: 1,
        balance_cents: 0,
        visits_required: 10,
        card_number: 'KAL-1',
      },
    }),
  };
  const walletPass = { refreshCard: vi.fn().mockResolvedValue(undefined) };
  const email = { send: vi.fn().mockResolvedValue(null) };
  const integrity = {
    execute: vi.fn(async (_input, operation) => ({
      result: (await operation({ client: {}, commandId: 'command-1' })).value,
      duplicate: false,
    })),
  };
  const svc = new CashScanService(
    qr as never,
    cards as never,
    repo as never,
    walletPass as never,
    email as never,
    integrity as never,
  );
  return { svc, qr, cards, repo, walletPass, email, integrity };
}

const CARD = {
  id: 'card-uuid',
  card_number: 'KAL-1',
  qr_token: 'tok',
  total_visits: 5,
  visits_this_cycle: 3,
  pending_rewards: 0,
  balance_cents: 0,
  pending_tier1: 0,
  person_id: 'p1',
  display_name: 'Ana',
  normalized_email: null,
};

describe('CashScanService.scan — visit cycle', () => {
  let h: ReturnType<typeof make>;
  beforeEach(() => {
    h = make();
    h.cards.findCard.mockResolvedValue(CARD);
  });

  it('records a non-earning visit (cycle +1, no reward)', async () => {
    const r = await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.doVisit).toBe(true);
    expect(arg.earnedReward).toBe(false);
    expect(arg.newVisitsThisCycle).toBe(4);
    // A plain mid-cycle visit still leaves a moment: on Apple the lifecycle field
    // is the pass's ONLY notification channel, so an empty slot is not "quiet", it
    // is a customer who is never told about the stamp she just got.
    expect(arg.momentMessage).toBe('Visita registrada ☕ 4/10 hacia tu Café en Kala.');
    expect(r.rewardEarned).toBe(false);
    expect(r.actions).toEqual(['VISIT']);
  });

  it('earns a reward at the threshold visit (>=) and renders reward_earned moment', async () => {
    h.cards.findCard.mockResolvedValue({ ...CARD, visits_this_cycle: 9 });
    h.repo.performScan.mockResolvedValue({
      total_visits: 6,
      visits_this_cycle: 0,
      pending_rewards: 1,
      balance_cents: 0,
      card_number: 'KAL-1',
    });
    const r = await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.earnedReward).toBe(true);
    expect(arg.momentMessage).toContain('Ganaste Café');
    expect(r.rewardEarned).toBe(true);
  });

  it('sorts actions into BIRTHDAY→REDEEM→VISIT regardless of input order', async () => {
    h.cards.findCard.mockResolvedValue({ ...CARD, pending_rewards: 2 });
    h.repo.activeBirthdayReward.mockResolvedValue({ id: 'b1' });
    await h.svc.scan('t1', 'u1', {
      qrPayload: 'jwt',
      actions: ['VISIT', 'BIRTHDAY_REDEEM', 'REDEEM'],
    });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.doBirthday && arg.doRedeem && arg.doVisit).toBe(true);
  });
});

/**
 * El Gran Ribera's ladder, which the register's screens and the customer's pass
 * both read: 7 = capuccino (cash out early) / 9 = latte o frappe (the cycle).
 * Before this port the scan counted to 7 and the upper tier did not exist.
 */
const LADDER_ROWS = {
  defaultConfig: {
    id: 'rc-base',
    visits_required: 7,
    reward_name: 'Capuccino',
    reward_description: null,
  },
  upgradeConfig: {
    id: 'rc-top',
    visits_required: 9,
    reward_name: 'Latte rocas',
    reward_description: null,
  },
  overrideConfig: null,
};

describe('CashScanService.scan — the two-tier ladder', () => {
  let h: ReturnType<typeof make>;
  beforeEach(() => {
    h = make();
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    h.cards.findCard.mockResolvedValue(CARD);
  });

  it('runs the cycle to the upper tier, not the lower one', async () => {
    // 8 stamps: one more is 9, which earns. Under the standard-only read the cycle
    // would have ended at 7 and this visit would have banked a reward instead.
    h.cards.findCard.mockResolvedValue({ ...CARD, visits_this_cycle: 8, total_visits: 8 });
    const r = await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.earnedReward).toBe(true);
    expect(arg.momentMessage).toContain('Latte rocas');
    expect(r.card.visitsRequired).toBe(9);
  });

  it('announces the lower tier the moment it becomes cashable', async () => {
    // 6 stamps, one more reaches the base tier at 7 — NOT the end of the cycle.
    h.cards.findCard.mockResolvedValue({ ...CARD, visits_this_cycle: 6, total_visits: 6 });
    const r = await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.earnedReward).toBe(false);
    expect(arg.momentMessage).toContain('Capuccino');
    expect(arg.momentMessage).toContain('Latte rocas');
    expect(r.rewardEarned).toBe(false);
  });

  it('hands over the LOWER tier when the card still carries pre-ladder banked rewards', async () => {
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      pending_rewards: 1,
      pending_tier1: 1,
    });
    await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'REDEEM' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.rewardConfigId).toBe('rc-base');
    expect(arg.decrementPendingTier1).toBe(true);
  });

  it('hands over the UPPER tier when nothing is tagged, and leaves the counter alone', async () => {
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      pending_rewards: 1,
      pending_tier1: 0,
    });
    await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'REDEEM' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.rewardConfigId).toBe('rc-top');
    expect(arg.decrementPendingTier1).toBe(false);
  });

  /**
   * THE EARLY CASH-OUT — the action that made the cycle anchor necessary.
   *
   * Reached from the register's customer screen when `baseReward.ready` is true. It
   * hands over the LOWER tier and tears the card off: a different write from a banked
   * canje, and the one that makes `sum % threshold` stop describing the customer's
   * position.
   */
  it('refuses the early cash-out before the lower tier is reached', async () => {
    h.cards.findCard.mockResolvedValue({ ...CARD, visits_this_cycle: 5, total_visits: 5 });
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'REDEEM_BASE' }),
    ).rejects.toMatchObject({
      response: { error: 'Aún no llega a 7 visitas para Capuccino' },
    });
    expect(h.repo.performScan).not.toHaveBeenCalled();
  });

  it('refuses it when the café has no ladder at all', async () => {
    h.repo.rewardProfileRows.mockResolvedValue({
      defaultConfig: LADDER_ROWS.defaultConfig,
      upgradeConfig: null,
      overrideConfig: null,
    });
    h.cards.findCard.mockResolvedValue({ ...CARD, visits_this_cycle: 8, total_visits: 8 });
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'REDEEM_BASE' }),
    ).rejects.toMatchObject({
      response: { error: 'Este café no tiene un segundo nivel activo' },
    });
  });

  it('hands over the LOWER tier, resets the cycle, and consumes no banked reward', async () => {
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      visits_this_cycle: 7,
      total_visits: 7,
      pending_rewards: 0,
    });
    const r = await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'REDEEM_BASE' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.resetCycle).toBe(true);
    expect(arg.rewardConfigId).toBe('rc-base');
    // It consumed the CYCLE, not a reward: the pre-ladder tag must not move.
    expect(arg.decrementPendingTier1).toBe(false);
    expect(r.message).toContain('Capuccino');
    expect(r.message).toContain('tarjeta reiniciada');
  });

  it('lets an early cash-out and the visit it lands on happen in one tap', async () => {
    // The register sends both: the canje resets the cycle and the visit is the first
    // stamp of the new one. umi-cash ordered it that way, and so does this.
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      visits_this_cycle: 7,
      total_visits: 7,
      pending_rewards: 0,
    });
    await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', actions: ['VISIT', 'REDEEM_BASE'] });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.resetCycle).toBe(true);
    expect(arg.doVisit).toBe(true);
    // The visit counted against the FRESH cycle, so it did not complete one.
    expect(arg.earnedReward).toBe(false);
  });

  /**
   * THE TWO LIES THE LIVE REHEARSAL CAUGHT (2026-10-06, production).
   *
   * Both were invisible to every test in this file and both were customer-facing:
   * one told the barista a reward had been won when it had not, and the other left
   * the pass with no line at all after a redemption.
   */
  it('does not claim a reward the early cash-out made impossible', async () => {
    // A card ONE stamp short of the cycle, cashed out early in the same tap. The
    // visit lands on the new cycle, so it earns nothing — but reading the position
    // before the cash-out made 8 + 1 look like the threshold.
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      visits_this_cycle: 8,
      total_visits: 8,
      pending_rewards: 0,
    });
    const r = await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', actions: ['REDEEM_BASE', 'VISIT'] });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.earnedReward).toBe(false);
    // Base tier consumed 7 of 8 visits (keeping 1 surplus stamp) + 1 new visit = 2.
    expect(arg.newVisitsThisCycle).toBe(2);
    expect(r.rewardEarned).toBe(false);
    expect(r.message).not.toContain('ganó una recompensa');
    expect(r.message).toContain('canjeado en nivel 1');
    // The moment stays the one the action produced: the drink that left the bar.
    expect(arg.momentMessage).toContain('Canjeaste tu Capuccino');
  });

  it('leaves a moment behind for a redemption with no visit', async () => {
    h.cards.findCard.mockResolvedValue({ ...CARD, pending_rewards: 1, pending_tier1: 0 });
    await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'REDEEM' });
    const arg = h.repo.performScan.mock.calls[0][0];
    expect(arg.doVisit).toBe(false);
    // umi-cash wrote the field on EVERY scan, clearing a stale moment with null when
    // there was none. A redeem-only scan has one, and it must reach the pass.
    expect(arg.momentMessage).toContain('Canjeaste tu Latte rocas');
  });
});

describe('CashScanService.scan — guards', () => {
  let h: ReturnType<typeof make>;
  beforeEach(() => {
    h = make();
    h.cards.findCard.mockResolvedValue(CARD);
  });

  it('404 when a hand-typed identifier matches no card', async () => {
    h.qr.verifyQRPayload.mockResolvedValue(null);
    h.cards.findCard.mockResolvedValue(null);
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'KAL-404', action: 'VISIT' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('400 when a verified code is stale', async () => {
    h.qr.verifyQRPayload.mockResolvedValue({
      cardId: 'card-uuid',
      qrToken: 'old',
      isWalletScan: false,
    });
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('404 when the card is not found', async () => {
    h.cards.findCard.mockResolvedValue(null);
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('400 when an in-app QR token no longer matches (already used)', async () => {
    h.cards.findCard.mockResolvedValue({ ...CARD, qr_token: 'rotated-away' });
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('403 when scanning your own card', async () => {
    h.cards.getUserPersonId.mockResolvedValue('p1');
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('429 on a second visit the same day', async () => {
    h.repo.visitedToday.mockResolvedValue(true);
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' }),
    ).rejects.toMatchObject({ status: 429 });
  });

  it('429 on a wallet replay within 60s', async () => {
    h.qr.verifyQRPayload.mockResolvedValue({ cardId: 'KAL-1', qrToken: '', isWalletScan: true });
    h.repo.recentVisitWithin.mockResolvedValue(true);
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' }),
    ).rejects.toMatchObject({ status: 429 });
  });

  it('400 redeem with no pending rewards', async () => {
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'REDEEM' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

/**
 * Preview reads a card and writes nothing. Staff tap it before they commit a
 * visit, so the register can show who the customer is and what the scan will do.
 */
describe('CashScanService.preview', () => {
  let h: ReturnType<typeof make>;
  beforeEach(() => {
    h = make();
    h.cards.findCard.mockResolvedValue({ ...CARD, balance_cents: 12550 });
  });

  it('reads the card and does not write', async () => {
    const r = await h.svc.preview('t1', 'u1', { qrPayload: 'jwt' });

    expect(r.cardId).toBe('card-uuid');
    expect(r.cardNumber).toBe('KAL-1');
    expect(r.customer.name).toBe('Ana');
    expect(r.card.visitsThisCycle).toBe(3);
    expect(r.card.visitsRequired).toBe(10);
    expect(r.card.pendingRewards).toBe(0);
    expect(r.card.balanceCentavos).toBe(12550);
    expect(r.card.rewardName).toBe('Café');
    expect(r.card.visitLimitReached).toBe(false);
    expect(h.repo.performScan).not.toHaveBeenCalled();
    expect(h.walletPass.refreshCard).not.toHaveBeenCalled();
  });

  it('refuses a card that belongs to the staff member reading it', async () => {
    h.cards.getUserPersonId.mockResolvedValue('p1'); // same person as CARD

    await expect(h.svc.preview('t1', 'u1', { qrPayload: 'jwt' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('marks the daily limit and says when the card was last stamped', async () => {
    const at = new Date('2026-08-16T15:04:05.000Z');
    h.repo.lastVisitToday.mockResolvedValue(at);

    const r = await h.svc.preview('t1', 'u1', { qrPayload: 'jwt' });

    expect(r.card.visitLimitReached).toBe(true);
    expect(r.card.lastVisitAt).toBe('2026-08-16T15:04:05.000Z');
  });

  it('surfaces an active birthday reward with the merchant name for it', async () => {
    h.repo.activeBirthdayReward.mockResolvedValue({ id: 'br-1' });

    const r = await h.svc.preview('t1', 'u1', { qrPayload: 'jwt' });

    expect(r.birthdayReward).toEqual({ id: 'br-1', rewardName: 'Café gratis' });
  });

  it('reports no birthday reward when none is active', async () => {
    const r = await h.svc.preview('t1', 'u1', { qrPayload: 'jwt' });

    expect(r.birthdayReward).toBeNull();
  });

  it('reports an unknown card as not found, not as a bad code', async () => {
    h.cards.findCard.mockResolvedValue(null);

    await expect(h.svc.preview('t1', 'u1', { qrPayload: 'KAL-404' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

/**
 * umi-cash shipped this bug and then fixed it with one shared resolver: a phone
 * number previewed fine and then failed on commit, because only the commit
 * demanded a signed payload. Both paths must accept the same input.
 */
describe('CashScanService — preview and commit resolve the same input', () => {
  let h: ReturnType<typeof make>;
  beforeEach(() => {
    h = make();
    h.qr.verifyQRPayload.mockResolvedValue(null); // hand-typed, no signed payload
  });

  it('accepts a card number on both paths', async () => {
    h.cards.findCard.mockResolvedValue(CARD);

    const preview = await h.svc.preview('t1', 'u1', { qrPayload: 'KAL-1' });
    const commit = await h.svc.scan('t1', 'u1', { qrPayload: 'KAL-1', action: 'VISIT' });

    expect(preview.cardId).toBe('card-uuid');
    expect(commit.success).toBe(true);
  });

  it('accepts a phone number on both paths', async () => {
    h.cards.findCard.mockResolvedValueOnce(null).mockResolvedValue(CARD);
    h.cards.findPersonCard.mockResolvedValue({
      personId: 'p9',
      displayName: 'Ana',
      cardId: 'card-uuid',
    });

    const preview = await h.svc.preview('t1', 'u1', { qrPayload: '5512345678' });
    expect(preview.cardId).toBe('card-uuid');

    h.cards.findCard.mockResolvedValueOnce(null).mockResolvedValue(CARD);
    const commit = await h.svc.scan('t1', 'u1', { qrPayload: '5512345678', action: 'VISIT' });
    expect(commit.success).toBe(true);
  });

  it('does not enforce token freshness on hand-typed entry', async () => {
    h.cards.findCard.mockResolvedValue({ ...CARD, qr_token: 'something-else' });

    await expect(h.svc.preview('t1', 'u1', { qrPayload: 'KAL-1' })).resolves.toBeTruthy();
  });
});

/**
 * "Agregar sellos" — the catch-up credit for a customer who arrived from an
 * external loyalty system. It is value-bearing and abuse-prone, so most of what
 * is asserted here is a refusal.
 */
describe('CashScanService.seals', () => {
  let h: ReturnType<typeof make>;
  beforeEach(() => {
    h = make();
    h.cards.findCard.mockResolvedValue(CARD);
  });

  it('refuses when the café does not have the catch-up path enabled', async () => {
    h.repo.merchantConfig.mockResolvedValue({
      name: 'Kala',
      timezone: 'America/Mexico_City',
      lifecycleCopy: {},
      birthdayRewardName: null,
      multiSealEnabled: false,
    });

    await expect(h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8 })).rejects.toThrow(
      ForbiddenException,
    );
    expect(h.repo.creditSeals).not.toHaveBeenCalled();
  });

  it('refuses a card that is not this merchant’s', async () => {
    h.cards.findCard.mockResolvedValue(null);

    await expect(h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8 })).rejects.toThrow(
      NotFoundException,
    );
    expect(h.repo.creditSeals).not.toHaveBeenCalled();
  });

  it('refuses an operator who is not registered staff (credit must be attributable)', async () => {
    h.cards.getStaffMemberId.mockResolvedValue(null);

    await expect(h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8 })).rejects.toThrow(
      ForbiddenException,
    );
    expect(h.repo.creditSeals).not.toHaveBeenCalled();
  });

  it('refuses staff crediting their own card', async () => {
    h.cards.getUserPersonId.mockResolvedValue('p1'); // CARD.person_id

    await expect(h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8 })).rejects.toThrow(
      ForbiddenException,
    );
    expect(h.repo.creditSeals).not.toHaveBeenCalled();
  });

  it('credits one interaction worth N stamps, attributed to the staff member', async () => {
    await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8, idempotencyKey: 'key-1' });

    expect(h.repo.creditSeals).toHaveBeenCalledWith(
      {
        merchantId: 't1',
        cardId: 'card-uuid',
        staffMemberId: 'staff-1',
        seals: 8,
        note: null,
        idempotencyKey: 'key-1',
        // The moment the credit leaves on the card, rendered by the service. It is what
        // the pass shows AND what makes Apple fetch at all — a credit that writes no
        // message and touches no row leaves the phone asking "anything new?" forever.
        // She was at 3 of 10 and the credit is 8: the crossing is the headline, so the
        // moment is `reward_earned` rather than a bare "stamps added".
        momentMessage: expect.stringContaining('Ganaste Café'),
      },
      {},
    );
  });

  it('keeps a client-supplied note and stores none when there is none', async () => {
    await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 2, note: 'Cartilla anterior' });

    expect(h.repo.creditSeals.mock.calls[0][0].note).toBe('Cartilla anterior');
    expect(h.repo.creditSeals.mock.calls[0][0].idempotencyKey).toBeNull();
  });

  it('reports the rewards the credit itself minted', async () => {
    // cycle 3 of 10, +8 stamps -> crosses the threshold once, 1 left over.
    const r = await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8 });

    expect(r.rewardsEarned).toBe(1);
    expect(r.message).toContain('8 sellos agregados');
    expect(r.message).toContain('1 recompensa ganada');
    expect(r.card.visitsThisCycle).toBe(1);
    expect(r.card.pendingRewards).toBe(1);
  });

  it('reports no reward when the credit does not cross the threshold', async () => {
    h.repo.creditSeals.mockResolvedValue({
      replayed: false,
      cycleBefore: 3,
      visitsRequired: 10,
      card: {
        total_visits: 7,
        visits_this_cycle: 5,
        pending_rewards: 0,
        balance_cents: 0,
        visits_required: 10,
        card_number: 'KAL-1',
      },
    });

    const r = await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 2 });

    expect(r.rewardsEarned).toBe(0);
    expect(r.message).toBe('2 sellos agregados');
  });

  it('counts every threshold a large credit crosses', async () => {
    // cycle 3 of 10, +25 stamps -> 2 full cards plus change.
    const r = await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 25 });

    expect(r.rewardsEarned).toBe(2);
    expect(r.message).toContain('2 recompensas ganadas');
  });

  it('says "sello" in the singular for a credit of one', async () => {
    const r = await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 1 });

    expect(r.message).toContain('1 sello agregado');
  });

  it('mints no reward on a replay and says the seals already landed', async () => {
    h.repo.creditSeals.mockResolvedValue({
      replayed: true,
      cycleBefore: 1,
      visitsRequired: 10,
      card: {
        total_visits: 11,
        visits_this_cycle: 1,
        pending_rewards: 1,
        balance_cents: 0,
        visits_required: 10,
        card_number: 'KAL-1',
      },
    });

    const r = await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8, idempotencyKey: 'k' });

    expect(r.rewardsEarned).toBe(0);
    expect(r.message).toBe('Estos sellos ya se habían registrado');
  });

  it('agrees with the noun when a replayed credit was one seal', async () => {
    h.repo.creditSeals.mockResolvedValue({
      replayed: true,
      cycleBefore: 1,
      visitsRequired: 10,
      card: {
        total_visits: 4,
        visits_this_cycle: 4,
        pending_rewards: 0,
        balance_cents: 0,
        visits_required: 10,
        card_number: 'KAL-1',
      },
    });

    const r = await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 1, idempotencyKey: 'k' });

    // umi-cash says "Estos sello", which is not Spanish.
    expect(r.message).toBe('Este sello ya se había registrado');
  });

  it('refreshes the wallet pass so the customer sees the new stamps', async () => {
    await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8 });

    expect(h.walletPass.refreshCard).toHaveBeenCalledWith('card-uuid');
  });

  it('credits even when the card was already stamped today (the daily cap is a scan rule)', async () => {
    h.repo.visitedToday.mockResolvedValue(true);

    const r = await h.svc.seals('t1', 'u1', { cardId: 'card-uuid', seals: 8 });

    expect(r.success).toBe(true);
    expect(h.repo.creditSeals).toHaveBeenCalled();
  });
});

describe('single cycle scan guards', () => {
  it('refuses both stamp redemption actions for every merchant', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({ ...CARD, visits_this_cycle: 7, pending_rewards: 1 });
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', actions: ['REDEEM', 'REDEEM_BASE'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses visit plus cycle redemption under the enabled policy', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 7,
      pending_rewards: 1,
    });
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', actions: ['VISIT', 'REDEEM_BASE'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('requires an external receipt for enabled stamp redemption', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 7,
      pending_rewards: 1,
    });
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    await expect(
      h.svc.scan('t1', 'u1', {
        qrPayload: 'jwt',
        action: 'REDEEM_BASE',
        idempotencyKey: 'receipt-test-key',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses an upper reward at seven visits without legacy units', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      legacy_pending_rewards: 0,
      cycle_reward_available: true,
      visits_this_cycle: 7,
      pending_rewards: 1,
    });
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    await expect(
      h.svc.scan('t1', 'u1', {
        qrPayload: 'jwt',
        action: 'REDEEM',
        externalReceiptNumber: 'R-1',
        idempotencyKey: 'upper-test-key',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('scan transaction guards', () => {
  it('checks visit capacity using the card under its row lock', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 8,
    });
    h.repo.withLockedCard.mockImplementation(async (_m, _c, work) =>
      work(
        {},
        {
          ...CARD,
          reward_policy: 'single_cycle',
          visits_this_cycle: 9,
          visit_blocked_reason: 'REDEMPTION_REQUIRED',
        },
      ),
    );
    await expect(
      h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('single cycle credit guards', () => {
  it('refuses excess stamps beyond the merchant threshold without a partial credit', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 8,
    });
    // Default merchant has visits_required = 10: 8 + 3 = 11 exceeds capacity.
    await expect(h.svc.seals('t1', 'u1', { cardId: CARD.id, seals: 3 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    // For a 7/9 ladder merchant, 8 + 2 = 10 exceeds capacity (9).
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    await expect(h.svc.seals('t1', 'u1', { cardId: CARD.id, seals: 2 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
  it('allows reaching a 10-stamp merchant threshold under single_cycle', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 9,
    });
    const res = await h.svc.scan('t1', 'u1', { qrPayload: 'jwt', action: 'VISIT' });
    expect(res.success).toBe(true);
  });
  it('refuses credits while legacy rewards block visits', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 3,
      visit_blocked_reason: 'REDEMPTION_REQUIRED',
    });
    await expect(h.svc.seals('t1', 'u1', { cardId: CARD.id, seals: 1 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('redemption reversal replay', () => {
  it('returns the unchanged result for a repeated reversal', async () => {
    const h = make();
    Object.assign(h.repo, {
      findRedemption: vi.fn().mockResolvedValue({
        id: 'redemption',
        cardId: CARD.id,
        rewardId: 'rc1',
        revertedAt: new Date(),
        cycleReset: false,
      }),
      revertRedemption: vi
        .fn()
        .mockResolvedValue({ alreadyReverted: true, card: { ...CARD, pending_rewards: 1 } }),
    });
    await expect(h.svc.revertRedemption('t1', 'u1', 'redemption')).resolves.toMatchObject({
      success: true,
      pendingRewards: 1,
    });
  });
});

describe('committed command replay', () => {
  it('returns a committed response without resolving an expired QR', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue(null);
    h.qr.verifyQRPayload.mockResolvedValue(null);
    h.integrity.execute.mockResolvedValue({
      duplicate: true,
      result: {
        success: true,
        actions: ['REDEEM_BASE'],
        message: 'Committed',
        rewardEarned: false,
        afterHours: false,
        customer: { name: 'Ana', displayIdentifier: 'KAL-1' },
        card: { visitsThisCycle: 0, visitsRequired: 9, pendingRewards: 0, balanceMXN: '$0.00' },
        birthdayReward: null,
        redemption: {
          operationId: 'op',
          quantity: 1,
          remainingRewards: 0,
          externalReceiptNumber: 'R-1',
          operator: { id: 'staff-1', name: 'Barista' },
          redeemedAt: '2026-10-07T12:00:00.000Z',
          replayed: false,
          items: [{ rewardName: 'Base', quantity: 1 }],
        },
        targetId: CARD.id,
        recipientEmail: null,
      },
    });
    const r = await h.svc.scan('t1', 'u1', {
      qrPayload: 'expired',
      action: 'REDEEM_BASE',
      idempotencyKey: 'committed-key',
      externalReceiptNumber: 'R-1',
    });
    expect(r.customer.cardNumber).toBe('KAL-1');
    expect(r.redemption?.replayed).toBe(true);
    expect(h.walletPass.refreshCard).not.toHaveBeenCalled();
  });
});

describe('single cycle quantities', () => {
  it('refuses multiple units when only the current cycle is available', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 9,
      pending_rewards: 1,
      legacy_pending_rewards: 0,
      cycle_reward_available: true,
    });
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    await expect(
      h.svc.scan('t1', 'u1', {
        qrPayload: 'jwt',
        action: 'REDEEM',
        redeemQuantity: 2,
        externalReceiptNumber: 'QTY',
        idempotencyKey: 'quantity-command',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('historical reward order', () => {
  it('requires an earlier historical unit before the current base cycle', async () => {
    const h = make();
    h.cards.findCard.mockResolvedValue({
      ...CARD,
      reward_policy: 'single_cycle',
      visits_this_cycle: 7,
      pending_rewards: 2,
      legacy_pending_rewards: 1,
      cycle_reward_available: true,
      base_reward_blocked_by_history: true,
    });
    h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
    await expect(
      h.svc.scan('t1', 'u1', {
        qrPayload: 'jwt',
        action: 'REDEEM_BASE',
        externalReceiptNumber: 'ORDER',
        idempotencyKey: 'order-command',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('selected reward visit consumption', () => {
  it.each([7, 8, 9])(
    'returns the committed retained visits for a base choice at %i',
    async (progress) => {
      const h = make();
      h.cards.findCard.mockResolvedValue({
        ...CARD,
        total_visits: progress,
        reward_policy: 'single_cycle',
        visits_this_cycle: progress,
        pending_rewards: 1,
        cycle_reward_available: true,
      });
      h.repo.rewardProfileRows.mockResolvedValue(LADDER_ROWS);
      Object.assign(h.repo, { writeLifecycleMessage: vi.fn().mockResolvedValue(undefined) });
      h.repo.performScan.mockResolvedValue({
        ...CARD,
        total_visits: progress,
        reward_policy: 'single_cycle',
        visits_this_cycle: progress - 7,
        pending_rewards: 0,
        redemptionResult: {
          quantity: 1,
          redemptionIds: ['redemption'],
          items: [
            {
              entitlementId: 'unit',
              redemptionId: 'redemption',
              rewardName: 'Capuccino',
              isBase: true,
              expiresAt: '2026-11-07T00:00:00.000Z',
            },
          ],
          redeemedAt: '2026-10-08T00:00:00.000Z',
        },
      });
      const result = await h.svc.scan('t1', 'u1', {
        qrPayload: 'jwt',
        action: 'REDEEM_BASE',
        externalReceiptNumber: 'SELECTED-BASE',
        idempotencyKey: 'selected-base-command',
      });
      expect(result.card.visitsThisCycle).toBe(progress - 7);
      expect(result.redemption?.items).toEqual([{ rewardName: 'Capuccino', quantity: 1 }]);
      expect(result.message).toContain(
        progress - 7 === 1 ? 'Queda 1 visita.' : `Quedan ${progress - 7} visitas.`,
      );
    },
  );
});
