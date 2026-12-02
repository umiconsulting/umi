import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CashReadService } from './cash-read.service';

function make() {
  const repo = {
    branding: vi.fn(),
    updateMerchantName: vi.fn().mockResolvedValue(undefined),
    updateProgram: vi.fn().mockResolvedValue(undefined),
    stats: vi.fn(),
    analytics: vi.fn(),
    adminCustomers: vi.fn(),
    rewardConfig: vi.fn(),
    withRewardConfigLock: vi.fn(
      async (_merchantId: string, work: (client: never) => Promise<unknown>) => work({} as never),
    ),
    upsertRewardConfig: vi.fn(),
    upsertRewardPolicy: vi.fn(),
    giftCards: vi.fn(),
    adminCustomerDetail: vi.fn(),
    cardMoneyTotals: vi.fn().mockResolvedValue({ ltvCentavos: 0, topupCentavos: 0 }),
    // A single-reward café with no per-card override: the ladder's null case.
    rewardProfileRows: vi.fn().mockResolvedValue({
      defaultConfig: {
        id: 'rc1',
        visits_required: 10,
        reward_name: 'Café gratis',
        reward_description: null,
      },
      upgradeConfig: null,
      overrideConfig: null,
    }),
    cardRedemptions: vi.fn().mockResolvedValue({ total: 0, rows: [] }),
    adminExportRows: vi.fn().mockResolvedValue([]),
  };
  const cards = {
    cardState: vi.fn(),
    recentVisits: vi.fn().mockResolvedValue([]),
    recentLedger: vi.fn().mockResolvedValue([]),
  };
  return { svc: new CashReadService(repo as never, cards as never), repo, cards };
}

describe('CashReadService.getStats', () => {
  it('formats topups as MXN and counts visits/pending', async () => {
    const h = make();
    h.repo.stats.mockResolvedValue({
      visits: { n: 7 },
      topups: { n: 3, sum: 45000 },
      pending: { sum: 12 },
    });
    const r = await h.svc.getStats('t1');
    expect(r.visitsToday).toBe(7);
    expect(r.topupsTodayCount).toBe(3);
    expect(r.topupsTodayMXN).toContain('450');
    expect(r.pendingRewards).toBe(12);
  });
});

describe('CashReadService.getAnalytics', () => {
  it('builds a 30-day visit series and derives profitability', async () => {
    const h = make();
    h.repo.analytics.mockResolvedValue({
      recentVisits: [],
      topCards: [
        { userId: 'u1', name: 'Ana', cardNumber: 'K1', totalVisits: 9, balanceCentavos: 10000 },
      ],
      recentUsers: [],
      balanceRow: [{ sum: 200000 }],
      topupsRow: [{ sum: 30000 }],
      rewardsRow: [{ n: 4 }],
      activeRow: [{ n: 5 }],
      totalsRow: [{ totalCustomers: 10, totalRevenueCentavos: 1000000, totalAllTimeVisits: 100 }],
      activeRewardConfigRow: [{ visitsRequired: 10, rewardCostCentavos: 5000 }],
      highBalanceRow: [{ n: 3 }],
      birthdayRow: [{ n: 2 }],
    });
    const r = await h.svc.getAnalytics('t1');
    expect(r.visitsByDay).toHaveLength(30);
    expect(r.topCustomers[0].name).toBe('Ana');
    expect(r.retentionRate).toBe(50); // 5/10
    expect(r.avgVisitsPerCustomer).toBe(10); // 100/10
    expect(r.profitability.visitsRequired).toBe(10);
    expect(r.profitability.rewardCostConfigured).toBe(true);
  });

  it('surfaces the member panel the overview reads (count, history, delta, high-balance, birthdays)', async () => {
    const h = make();
    h.repo.analytics.mockResolvedValue({
      recentVisits: [],
      topCards: [],
      recentUsers: [], // no new members in the window
      balanceRow: [{ sum: 0 }],
      topupsRow: [{ sum: 0 }],
      rewardsRow: [{ n: 0 }],
      activeRow: [{ n: 61 }],
      totalsRow: [{ totalCustomers: 471, totalRevenueCentavos: 0, totalAllTimeVisits: 0 }],
      activeRewardConfigRow: [{ visitsRequired: 10, rewardCostCentavos: 0 }],
      highBalanceRow: [{ n: 4 }],
      birthdayRow: [{ n: 7 }],
    });
    const r = await h.svc.getAnalytics('t1');
    expect(r.totalCustomers).toBe(471);
    expect(r.activeCustomersLast30).toBe(61);
    expect(r.memberHistory).toHaveLength(8); // eight weekly buckets
    expect(r.newThisWeek).toBe(0);
    expect(r.memberDeltaPct).toBe(0); // window added 0 on a base of 471 → 0%, never negative
    expect(r.highBalanceCount).toBe(4);
    expect(r.birthdayActivatable).toBe(7);
  });
});

describe('CashReadService.updateRewardConfig', () => {
  let h: ReturnType<typeof make>;
  beforeEach(() => (h = make()));

  it('rejects when required fields are missing', async () => {
    await expect(
      h.svc.updateRewardConfig('t1', { rewardName: 'Free coffee' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the merchant has no loyalty program', async () => {
    h.repo.branding.mockResolvedValue({ programId: null });
    await expect(
      h.svc.updateRewardConfig('t1', { visitsRequired: 10, rewardName: 'X' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('deactivates + inserts a new config when valid', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    h.repo.upsertRewardConfig.mockResolvedValue({ id: 'rc2', isActive: true });
    const r = await h.svc.updateRewardConfig('t1', {
      visitsRequired: '8',
      rewardName: 'Free coffee',
    });
    expect(h.repo.upsertRewardConfig).toHaveBeenCalledWith('t1', 'prog1', {
      visitsRequired: 8,
      rewardName: 'Free coffee',
      rewardDescription: null,
      rewardCostCentavos: 0,
      // No `upgrade` in the body means a single reward: the row that turns a
      // café's existing ladder OFF, so the absence is passed through as null.
      upgrade: null,
    });
    expect(r.ok).toBe(true);
    expect(h.repo.withRewardConfigLock).not.toHaveBeenCalled();
  });

  it('PATCH keeps the stored description and second tier when the body omits them', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    h.repo.rewardConfig.mockResolvedValue({
      active: [
        {
          visitsRequired: 7,
          rewardName: 'Capuccino',
          rewardDescription: 'Con crema',
          rewardCostCentavos: 4500,
        },
      ],
      upgrade: [
        {
          visitsRequired: 9,
          rewardName: 'Latte rocas',
          rewardDescription: 'Con leche',
          rewardCostCentavos: 6000,
        },
      ],
      history: [],
    });
    h.repo.upsertRewardConfig.mockResolvedValue({ id: 'rc2', isActive: true });

    await h.svc.updateRewardConfig(
      't1',
      { visitsRequired: 7, rewardName: 'Capuccino', rewardCostCentavos: 5000 },
      'patch',
    );

    expect(h.repo.upsertRewardConfig).toHaveBeenCalledWith(
      't1',
      'prog1',
      {
        visitsRequired: 7,
        rewardName: 'Capuccino',
        rewardDescription: 'Con crema',
        rewardCostCentavos: 5000,
        upgrade: {
          visitsRequired: 9,
          rewardName: 'Latte rocas',
          rewardDescription: 'Con leche',
          rewardCostCentavos: 6000,
        },
      },
      expect.anything(),
    );
    // The read and the write share one advisory-lock transaction.
    expect(h.repo.withRewardConfigLock).toHaveBeenCalledWith('t1', expect.any(Function));
    expect(h.repo.rewardConfig).toHaveBeenCalledWith('t1', expect.anything());
  });

  it('PATCH with an explicit null still turns the ladder off', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    h.repo.rewardConfig.mockResolvedValue({
      active: [{ rewardDescription: 'Con crema', rewardCostCentavos: 4500 }],
      upgrade: [{ visitsRequired: 9, rewardName: 'Latte rocas' }],
      history: [],
    });
    h.repo.upsertRewardConfig.mockResolvedValue({ id: 'rc2', isActive: true });

    await h.svc.updateRewardConfig(
      't1',
      { visitsRequired: 7, rewardName: 'Capuccino', upgrade: null },
      'patch',
    );

    expect(h.repo.upsertRewardConfig).toHaveBeenCalledWith(
      't1',
      'prog1',
      expect.objectContaining({ upgrade: null }),
      expect.anything(),
    );
  });

  it('PATCH keeps an omitted upgrade description and cost', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    h.repo.rewardConfig.mockResolvedValue({
      active: [{ rewardDescription: null, rewardCostCentavos: 0 }],
      upgrade: [
        {
          visitsRequired: 9,
          rewardName: 'Latte rocas',
          rewardDescription: 'Con leche',
          rewardCostCentavos: 6000,
        },
      ],
      history: [],
    });
    h.repo.upsertRewardConfig.mockResolvedValue({ id: 'rc2', isActive: true });

    await h.svc.updateRewardConfig(
      't1',
      {
        visitsRequired: 7,
        rewardName: 'Capuccino',
        upgrade: { visitsRequired: 10, rewardName: 'Latte rocas' },
      },
      'patch',
    );

    expect(h.repo.upsertRewardConfig).toHaveBeenCalledWith(
      't1',
      'prog1',
      expect.objectContaining({
        upgrade: {
          visitsRequired: 10,
          rewardName: 'Latte rocas',
          rewardDescription: 'Con leche',
          rewardCostCentavos: 6000,
        },
      }),
      expect.anything(),
    );
  });

  it('carries the second rung of a ladder through to the writer', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    h.repo.upsertRewardConfig.mockResolvedValue({ id: 'rc2', isActive: true });
    await h.svc.updateRewardConfig('t1', {
      visitsRequired: 7,
      rewardName: 'Capuccino',
      upgrade: { visitsRequired: 9, rewardName: 'Latte rocas' },
    });
    expect(h.repo.upsertRewardConfig).toHaveBeenCalledWith(
      't1',
      'prog1',
      expect.objectContaining({
        visitsRequired: 7,
        upgrade: {
          visitsRequired: 9,
          rewardName: 'Latte rocas',
          rewardDescription: null,
          rewardCostCentavos: 0,
        },
      }),
    );
  });

  it('refuses a second rung that is not above the first', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    await expect(
      h.svc.updateRewardConfig('t1', {
        visitsRequired: 9,
        rewardName: 'Capuccino',
        upgrade: { visitsRequired: 7, rewardName: 'Latte rocas' },
      }),
    ).rejects.toThrow('El segundo nivel debe requerir más visitas que el primero');
  });

  it('persists reward policy on PUT and supports policy-only PATCH', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    h.repo.upsertRewardConfig.mockResolvedValue({ id: 'rc3', isActive: true });
    await h.svc.updateRewardConfig('t1', {
      visitsRequired: 10,
      rewardName: 'Bebida gratis',
      policy: { mode: 'single_cycle', expiryDays: 45 },
    });
    expect(h.repo.upsertRewardConfig).toHaveBeenCalledWith(
      't1',
      'prog1',
      expect.objectContaining({
        visitsRequired: 10,
        policy: {
          mode: 'single_cycle',
          accumulationPolicy: 'block_at_cap',
          expiryDays: 45,
          requireReceiptOnRedeem: true,
        },
      }),
    );

    h.repo.upsertRewardPolicy.mockResolvedValue({
      mode: 'accumulate',
      accumulationPolicy: 'accumulate',
      expiryDays: 60,
      requireReceiptOnRedeem: true,
      startedAt: '2026-12-01T00:00:00.000Z',
    });
    const patchedWithExpiry = await h.svc.updateRewardConfig(
      't1',
      {
        policy: {
          accumulationPolicy: 'accumulate',
          expiryDays: 60,
          requireReceiptOnRedeem: true,
        },
      },
      'patch',
    );
    expect(h.repo.upsertRewardPolicy).toHaveBeenCalledWith(
      't1',
      {
        mode: 'accumulate',
        accumulationPolicy: 'accumulate',
        expiryDays: 60,
        requireReceiptOnRedeem: true,
      },
      expect.anything(),
    );
    expect(patchedWithExpiry.ok).toBe(true);

    h.repo.upsertRewardPolicy.mockResolvedValue({
      mode: 'single_cycle',
      accumulationPolicy: 'block_at_cap',
      expiryDays: null,
      requireReceiptOnRedeem: false,
      startedAt: '2026-12-01T00:00:00.000Z',
    });
    const patchedBlockNoExpiryNoReceipt = await h.svc.updateRewardConfig(
      't1',
      {
        policy: {
          accumulationPolicy: 'block_at_cap',
          expiryDays: null,
          requireReceiptOnRedeem: false,
        },
      },
      'patch',
    );
    expect(h.repo.upsertRewardPolicy).toHaveBeenCalledWith(
      't1',
      {
        mode: 'single_cycle',
        accumulationPolicy: 'block_at_cap',
        expiryDays: null,
        requireReceiptOnRedeem: false,
      },
      expect.anything(),
    );
    expect(patchedBlockNoExpiryNoReceipt.ok).toBe(true);
  });

  it('rejects invalid reward policy mode or expiryDays', async () => {
    h.repo.branding.mockResolvedValue({ programId: 'prog1' });
    await expect(
      h.svc.updateRewardConfig('t1', { policy: { mode: 'bogus' } }, 'patch'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      h.svc.updateRewardConfig('t1', { policy: { mode: 'single_cycle', expiryDays: 0 } }, 'patch'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      h.svc.updateRewardConfig('t1', { policy: { mode: 'accumulate', expiryDays: 400 } }, 'patch'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('CashReadService.updateSettings', () => {
  it('updates the merchant name and builds the column-keyed program patch', async () => {
    const h = make();
    await h.svc.updateSettings('t1', { name: 'New Cafe', primaryColor: '#000', cardPrefix: 'NC' });
    expect(h.repo.updateMerchantName).toHaveBeenCalledWith('t1', 'New Cafe');
    const arg = h.repo.updateProgram.mock.calls[0][1];
    expect(arg.card_prefix).toBe('NC');
    expect(arg.primary_color).toBe('#000');
  });

  it('persists the Cash-only switches on merchant.loyalty_program', async () => {
    const h = make();
    await h.svc.updateSettings('t1', {
      passStyle: 'stamps',
      selfRegistration: true,
      topupEnabled: false,
      multiSealEnabled: true,
    });
    const arg = h.repo.updateProgram.mock.calls[0][1];
    expect(arg.pass_style).toBe('stamps');
    expect(arg.self_registration).toBe(true);
    expect(arg.topup_enabled).toBe(false);
    expect(arg.multi_seal_enabled).toBe(true);
  });

  it('skips the program update when only the name changes', async () => {
    const h = make();
    await expect(h.svc.updateSettings('t1', { name: 'Only Name' })).resolves.toBe(true);
    expect(h.repo.updateProgram).not.toHaveBeenCalled();
  });

  it('reports no change for an empty body', async () => {
    const h = make();
    await expect(h.svc.updateSettings('t1', {})).resolves.toBe(false);
    expect(h.repo.updateProgram).not.toHaveBeenCalled();
    expect(h.repo.updateMerchantName).not.toHaveBeenCalled();
  });
});

describe('CashReadService.getCustomers contact projection', () => {
  const ROW = {
    id: 'cust-1',
    name: 'Ana',
    phone: '+5215512345678',
    email: 'ana@example.com',
    device: null,
    os: null,
    cardId: 'card-1',
    cardNumber: 'KAL-1',
    balanceCentavos: 12550,
    totalVisits: 13,
    visitsThisCycle: 3,
    pendingRewards: 1,
    lastVisit: new Date('2026-10-04T18:00:00.000Z'),
    createdAt: new Date('2026-01-05T18:00:00.000Z'),
    ltvCentavos: 48000,
  };

  it('keeps the row but masks phone and email without customer.contact.read', async () => {
    const h = make();
    h.repo.adminCustomers.mockResolvedValue({ rows: [ROW], total: 1 });

    const r = await h.svc.getCustomers('t1', {});

    expect(r.customers[0]).toMatchObject({
      id: 'cust-1',
      name: 'Ana',
      phone: null,
      email: null,
      contactRestricted: true,
      cardNumber: 'KAL-1',
      balanceCentavos: 12550,
      totalVisits: 13,
    });
    expect(h.repo.adminCustomers).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ includeContact: false }),
    );
  });

  it('returns phone and email with customer.contact.read', async () => {
    const h = make();
    h.repo.adminCustomers.mockResolvedValue({ rows: [ROW], total: 1 });

    const r = await h.svc.getCustomers('t1', {}, { includeContact: true });

    expect(r.customers[0]).toMatchObject({
      phone: '+5215512345678',
      email: 'ana@example.com',
      contactRestricted: false,
    });
    expect(h.repo.adminCustomers).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ includeContact: true }),
    );
  });

  it('masks a phone search and passes the contact restriction to the query', async () => {
    const h = make();
    h.repo.adminCustomers.mockResolvedValue({ rows: [ROW], total: 1 });

    const r = await h.svc.getCustomers('t1', { search: '551234' });

    expect(h.repo.adminCustomers).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ search: '551234', includeContact: false }),
    );
    expect(r.customers[0].phone).toBeNull();
  });
});

/**
 * The staff view of one customer. Everything on this screen is either PII or
 * money, so the tests are about reading the right person's numbers — and about
 * what build-v3 no longer keeps.
 */
describe('CashReadService.getCustomer', () => {
  let h: ReturnType<typeof make>;

  const DETAIL = {
    id: 'cust-1',
    name: 'Ana',
    phone: '+5215512345678',
    email: 'ana@example.com',
    birthday: new Date('1990-04-12T00:00:00.000Z'),
    createdAt: new Date('2026-01-05T18:00:00.000Z'),
    cardId: 'card-1',
    cardNumber: 'KAL-1',
    cardCreatedAt: new Date('2026-01-06T18:00:00.000Z'),
  };

  beforeEach(() => {
    h = make();
    h.repo.adminCustomerDetail.mockResolvedValue(DETAIL);
    h.cards.cardState.mockResolvedValue({
      card_number: 'KAL-1',
      total_visits: 13,
      visits_this_cycle: 3,
      pending_rewards: 1,
      balance_cents: 12550,
      visits_required: 10,
    });
  });

  it('masks contact fields when the caller lacks customer.contact.read', async () => {
    const r = await h.svc.getCustomer('t1', 'cust-1');

    expect(r.phone).toBeNull();
    expect(r.email).toBeNull();
    expect(r.birthDate).toBeNull();
    expect(r.contactRestricted).toBe(true);
    expect(r.name).toBe('Ana');
    expect(r.cardNumber).toBe('KAL-1');
  });

  it('reports her identity, her card and her derived state', async () => {
    const r = await h.svc.getCustomer('t1', 'cust-1', null, { includeContact: true });

    expect(r.id).toBe('cust-1');
    expect(r.name).toBe('Ana');
    expect(r.phone).toBe('+5215512345678');
    expect(r.email).toBe('ana@example.com');
    expect(r.cardId).toBe('card-1');
    expect(r.cardNumber).toBe('KAL-1');
    expect(r.totalVisits).toBe(13);
    expect(r.visitsThisCycle).toBe(3);
    expect(r.visitsRequired).toBe(10);
    expect(r.pendingRewards).toBe(1);
    expect(r.balanceCentavos).toBe(12550);
    expect(r.balanceMXN).toBe('$125.50');
  });

  it('renders the birthday as a plain date, not a timestamp', async () => {
    const r = await h.svc.getCustomer('t1', 'cust-1', null, { includeContact: true });

    expect(r.birthDate).toBe('1990-04-12');
  });

  it('reports no birthday when she gave none', async () => {
    h.repo.adminCustomerDetail.mockResolvedValue({ ...DETAIL, birthday: null });

    const r = await h.svc.getCustomer('t1', 'cust-1', null, { includeContact: true });

    expect(r.birthDate).toBeNull();
  });

  it('sums what she spent and what she loaded, spend as a positive figure', async () => {
    // Spend is stored negative; the screen says "lifetime value", not "drawdown".
    h.repo.cardMoneyTotals.mockResolvedValue({ ltvCentavos: 48000, topupCentavos: 60000 });

    const r = await h.svc.getCustomer('t1', 'cust-1');

    expect(r.ltvCentavos).toBe(48000);
    expect(r.ltvMXN).toBe('$480.00');
    expect(r.totalTopupCentavos).toBe(60000);
    expect(r.totalTopupMXN).toBe('$600.00');
  });

  it('takes the last visit from the most recent one, and null when there are none', async () => {
    h.cards.recentVisits.mockResolvedValue([
      { id: 'v1', occurred_at: new Date('2026-08-10T18:00:00.000Z') },
      { id: 'v2', occurred_at: new Date('2026-08-03T18:00:00.000Z') },
    ]);

    const r = await h.svc.getCustomer('t1', 'cust-1');

    expect(r.lastVisit).toBe('2026-08-10T18:00:00.000Z');
    expect(r.recentVisits).toHaveLength(2);

    h.cards.recentVisits.mockResolvedValue([]);
    expect((await h.svc.getCustomer('t1', 'cust-1')).lastVisit).toBeNull();
  });

  it('falls back to the card date when the customer row carries none', async () => {
    h.repo.adminCustomerDetail.mockResolvedValue({ ...DETAIL, createdAt: null });

    const r = await h.svc.getCustomer('t1', 'cust-1');

    expect(r.createdAt).toBe('2026-01-06T18:00:00.000Z');
  });

  it('maps a ledger entry to the shape the screen already reads', async () => {
    h.cards.recentLedger.mockResolvedValue([
      {
        id: 'l1',
        reason: 'purchase',
        delta: -4500,
        note: 'Latte',
        created_at: new Date('2026-08-10T18:00:00.000Z'),
      },
    ]);

    const r = await h.svc.getCustomer('t1', 'cust-1');

    expect(r.recentTransactions).toEqual([
      {
        id: 'l1',
        type: 'purchase',
        amountCentavos: -4500,
        description: 'Latte',
        createdAt: '2026-08-10T18:00:00.000Z',
      },
    ]);
  });

  /**
   * umi-cash reads `device` and `os` off `people.metadata`, written from the
   * User-Agent at sign-up. build-v3 drops that column and umi-api's registration
   * already discards the header, so there is nothing left to report. Null is the
   * honest answer; inventing one would be worse.
   */
  it('reports no device or OS, because build-v3 keeps neither', async () => {
    const r = await h.svc.getCustomer('t1', 'cust-1');

    expect(r.device).toBeNull();
    expect(r.os).toBeNull();
  });

  it('404s a customer this café does not have', async () => {
    h.repo.adminCustomerDetail.mockResolvedValue(null);

    await expect(h.svc.getCustomer('t1', 'nope')).rejects.toThrow(NotFoundException);
    expect(h.cards.cardState).not.toHaveBeenCalled();
  });
});

/**
 * The customers CSV. It is the one surface a café takes away with it, so what
 * matters is that the file is well formed and that the numbers in it match the
 * screen it was downloaded from.
 */
describe('CashReadService.exportCustomersCsv', () => {
  let h: ReturnType<typeof make>;

  const ROW = {
    name: 'Ana',
    phone: '+5215512345678',
    email: 'ana@example.com',
    cardNumber: 'KAL-1',
    balanceCentavos: 12550,
    totalVisits: 13,
    visitsThisCycle: 3,
    pendingRewards: 1,
    registeredOn: '5/1/2026',
  };

  beforeEach(() => {
    h = make();
    h.repo.adminExportRows.mockResolvedValue([ROW]);
  });

  it('writes the header row the café expects, then one line per customer', async () => {
    const csv = await h.svc.exportCustomersCsv('t1', 'America/Mexico_City');
    const lines = csv.split('\n');

    expect(lines[0]).toBe(
      'Nombre,Teléfono,Email,Tarjeta,Saldo MXN,Visitas totales,Visitas ciclo,Recompensas pendientes,Registrado',
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('Ana,+5215512345678,ana@example.com,KAL-1,$125.50,13,3,1,5/1/2026');
  });

  it('quotes a field containing a comma, and doubles an embedded quote', async () => {
    h.repo.adminExportRows.mockResolvedValue([
      { ...ROW, name: 'Ana, la del 5', email: 'a"b@example.com' },
    ]);

    const line = (await h.svc.exportCustomersCsv('t1', 'America/Mexico_City')).split('\n')[1];

    expect(line).toContain('"Ana, la del 5"');
    expect(line).toContain('"a""b@example.com"');
  });

  it('quotes a field containing a newline, so one customer stays one line', async () => {
    h.repo.adminExportRows.mockResolvedValue([{ ...ROW, name: 'Ana\nGómez' }]);

    const csv = await h.svc.exportCustomersCsv('t1', 'America/Mexico_City');

    expect(csv.split('\n')).toHaveLength(3); // header + the wrapped field's two lines
    expect(csv).toContain('"Ana\nGómez"');
  });

  it('writes an empty field rather than the word null', async () => {
    h.repo.adminExportRows.mockResolvedValue([{ ...ROW, phone: null, email: null, name: null }]);

    const line = (await h.svc.exportCustomersCsv('t1', 'America/Mexico_City')).split('\n')[1];

    expect(line.startsWith(',,,KAL-1,')).toBe(true);
  });

  it('asks for the dates in the café’s own timezone', async () => {
    await h.svc.exportCustomersCsv('t1', 'America/Mexico_City');

    expect(h.repo.adminExportRows).toHaveBeenCalledWith('t1', 'America/Mexico_City');
  });

  it('still produces a usable file when the café has no customers', async () => {
    h.repo.adminExportRows.mockResolvedValue([]);

    const csv = await h.svc.exportCustomersCsv('t1', 'America/Mexico_City');

    expect(csv.split('\n')).toHaveLength(1);
    expect(csv.startsWith('Nombre,')).toBe(true);
  });
});
