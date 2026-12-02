import { describe, expect, it } from 'vitest';
import { buildAvailableScanActions, type BuildScanActionsInput } from './scan-actions';

const baseInput = (overrides: Partial<BuildScanActionsInput> = {}): BuildScanActionsInput => ({
  visitsThisCycle: 3,
  visitsRequired: 10,
  rewardName: 'Café gratis',
  pendingRewards: 0,
  pendingRewardName: 'Café gratis',
  legacyPendingRewards: 0,
  cycleRewardAvailable: false,
  baseReward: null,
  accumulationPolicy: 'accumulate',
  requireReceiptOnRedeem: false,
  visitedToday: false,
  visitBlockedReason: null,
  birthdayReward: null,
  ...overrides,
});

describe('buildAvailableScanActions', () => {
  it('allows combined visit and redemption without receipt under accumulate default', () => {
    const actions = buildAvailableScanActions(baseInput({ visitsThisCycle: 4, pendingRewards: 2 }));
    expect(actions.map((a) => a.action)).toEqual(['VISIT', 'REDEEM']);
    expect(actions[0]).toMatchObject({
      action: 'VISIT',
      enabled: true,
      defaultSelected: true,
      exclusiveWith: [],
      requiresReceipt: false,
    });
    expect(actions[1]).toMatchObject({
      action: 'REDEEM',
      enabled: true,
      defaultSelected: false,
      exclusiveWith: ['REDEEM_BASE'],
      requiresReceipt: false,
      maxQuantity: 2,
    });
  });

  it('requires receipt independently of accumulation_policy when requireReceiptOnRedeem is true', () => {
    const actions = buildAvailableScanActions(
      baseInput({
        accumulationPolicy: 'accumulate',
        requireReceiptOnRedeem: true,
        pendingRewards: 1,
      }),
    );
    expect(actions[0].exclusiveWith).toEqual([]);
    expect(actions[1]).toMatchObject({
      action: 'REDEEM',
      requiresReceipt: true,
    });
  });

  it('blocks visit at cap and exposes both tier choices with mutual exclusion under block_at_cap', () => {
    const actions = buildAvailableScanActions(
      baseInput({
        accumulationPolicy: 'block_at_cap',
        requireReceiptOnRedeem: true,
        visitsThisCycle: 9,
        visitsRequired: 9,
        rewardName: 'Bebida en las rocas',
        pendingRewards: 1,
        pendingRewardName: 'Bebida en las rocas',
        cycleRewardAvailable: true,
        visitBlockedReason: 'REDEMPTION_REQUIRED',
        baseReward: {
          visitsRequired: 7,
          rewardName: 'Capuccino',
          ready: true,
          canRedeem: true,
        },
      }),
    );
    expect(actions.map((a) => a.action)).toEqual(['VISIT', 'REDEEM', 'REDEEM_BASE']);
    expect(actions[0]).toMatchObject({
      action: 'VISIT',
      enabled: false,
      defaultSelected: false,
      exclusiveWith: ['REDEEM', 'REDEEM_BASE'],
    });
    expect(actions[1]).toMatchObject({
      action: 'REDEEM',
      enabled: true,
      defaultSelected: true,
      exclusiveWith: ['VISIT', 'REDEEM_BASE'],
      requiresReceipt: true,
      maxQuantity: 1,
    });
    expect(actions[2]).toMatchObject({
      action: 'REDEEM_BASE',
      enabled: true,
      defaultSelected: false,
      exclusiveWith: ['VISIT', 'REDEEM'],
      requiresReceipt: true,
      maxQuantity: 1,
    });
    expect(actions[2].sublabel).toContain('quedan 2 visitas');
  });

  it('allows block_at_cap without mandatory receipt when requireReceiptOnRedeem is false', () => {
    const actions = buildAvailableScanActions(
      baseInput({
        accumulationPolicy: 'block_at_cap',
        requireReceiptOnRedeem: false,
        visitsThisCycle: 10,
        visitsRequired: 10,
        pendingRewards: 1,
        cycleRewardAvailable: true,
        visitBlockedReason: 'REDEMPTION_REQUIRED',
      }),
    );
    expect(actions[0].enabled).toBe(false);
    expect(actions[1]).toMatchObject({
      action: 'REDEEM',
      requiresReceipt: false,
      exclusiveWith: ['VISIT', 'REDEEM_BASE'],
    });
  });

  it('emits BIRTHDAY_REDEEM with no exclusions and no receipt requirement', () => {
    const actions = buildAvailableScanActions(
      baseInput({
        birthdayReward: { id: 'bday-1', rewardName: 'Rebanada de pastel' },
      }),
    );
    const birthday = actions.find((a) => a.action === 'BIRTHDAY_REDEEM');
    expect(birthday).toMatchObject({
      action: 'BIRTHDAY_REDEEM',
      label: 'Regalo de cumpleaños: Rebanada de pastel',
      enabled: true,
      exclusiveWith: [],
      requiresReceipt: false,
    });
  });
});
