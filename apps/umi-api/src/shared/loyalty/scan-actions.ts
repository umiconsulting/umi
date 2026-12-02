export type ScanActionCode = 'VISIT' | 'REDEEM' | 'REDEEM_BASE' | 'BIRTHDAY_REDEEM';

export type ScanActionTint = 'primary' | 'reward' | 'base' | 'birthday';

export interface AvailableScanAction {
  action: ScanActionCode;
  label: string;
  sublabel: string | null;
  enabled: boolean;
  disabledReason: string | null;
  defaultSelected: boolean;
  exclusiveWith: ScanActionCode[];
  requiresReceipt: boolean;
  maxQuantity: number;
  tint: ScanActionTint;
}

export interface BuildScanActionsInput {
  visitsThisCycle: number;
  visitsRequired: number;
  rewardName: string;
  pendingRewards: number;
  pendingRewardName: string;
  legacyPendingRewards: number;
  cycleRewardAvailable: boolean;
  baseReward: {
    visitsRequired: number;
    rewardName: string;
    ready: boolean;
    canRedeem?: boolean;
  } | null;
  accumulationPolicy: 'accumulate' | 'block_at_cap';
  requireReceiptOnRedeem: boolean;
  visitedToday: boolean;
  visitBlockedReason: 'REDEMPTION_REQUIRED' | null;
  birthdayReward: { id: string; rewardName: string | null } | null;
}

/**
 * Single authoritative builder for the register's scan actions (`POST /admin/scan/preview`).
 * Both `umi-cash` and `umi-dashboard` render directly from this list so eligibility,
 * mutual exclusion, quantity bounds, and receipt requirements never drift between clients.
 */
export function buildAvailableScanActions(input: BuildScanActionsInput): AvailableScanAction[] {
  const actions: AvailableScanAction[] = [];
  const blockAtCap = input.accumulationPolicy === 'block_at_cap';
  const blockedByCap =
    blockAtCap &&
    (Boolean(input.visitBlockedReason) || input.visitsThisCycle >= input.visitsRequired);
  const visitEnabled = !input.visitedToday && !blockedByCap;
  const visitDisabledReason = blockedByCap
    ? 'Canjea la recompensa disponible antes de otra visita'
    : input.visitedToday
      ? 'Ya se registró una visita hoy'
      : null;

  const nextVisits = input.visitsThisCycle + 1;
  actions.push({
    action: 'VISIT',
    label: 'Registrar visita',
    sublabel: visitEnabled
      ? nextVisits >= input.visitsRequired
        ? `Completa ${input.visitsRequired}/${input.visitsRequired} y gana ${input.rewardName}`
        : `${nextVisits}/${input.visitsRequired} visitas`
      : visitDisabledReason,
    enabled: visitEnabled,
    disabledReason: visitDisabledReason,
    defaultSelected: visitEnabled,
    exclusiveWith: blockAtCap ? ['REDEEM', 'REDEEM_BASE'] : [],
    requiresReceipt: false,
    maxQuantity: 1,
    tint: 'primary',
  });

  const canRedeemTopOrBanked = blockAtCap
    ? input.legacyPendingRewards > 0 ||
      (input.cycleRewardAvailable && input.visitsThisCycle >= input.visitsRequired)
    : input.pendingRewards > 0;

  if (canRedeemTopOrBanked) {
    const isLegacyInCap = blockAtCap && input.legacyPendingRewards > 0;
    const maxQuantity = blockAtCap
      ? isLegacyInCap
        ? input.legacyPendingRewards
        : 1
      : input.pendingRewards;
    const label = isLegacyInCap
      ? `Canjear saldo anterior (${input.legacyPendingRewards})`
      : blockAtCap
        ? `Canjear ${input.rewardName}`
        : input.pendingRewards > 1
          ? `Canjear ${input.pendingRewardName} (${input.pendingRewards} disponibles)`
          : `Canjear ${input.pendingRewardName}`;
    const remainingAfterTop = Math.max(0, input.visitsThisCycle - input.visitsRequired);
    const sublabel = isLegacyInCap
      ? 'Consume recompensas acumuladas sin afectar el ciclo actual'
      : blockAtCap
        ? `Consume ${input.visitsRequired} visitas · quedan ${remainingAfterTop}`
        : input.pendingRewards === 1
          ? '1 recompensa lista para canjear'
          : `${input.pendingRewards} recompensas listas para canjear`;

    actions.push({
      action: 'REDEEM',
      label,
      sublabel,
      enabled: true,
      disabledReason: null,
      defaultSelected: !visitEnabled,
      exclusiveWith: blockAtCap ? ['VISIT', 'REDEEM_BASE'] : ['REDEEM_BASE'],
      requiresReceipt: input.requireReceiptOnRedeem,
      maxQuantity: Math.max(1, maxQuantity),
      tint: 'reward',
    });
  }

  const baseCanRedeem = Boolean(
    input.baseReward && (input.baseReward.canRedeem ?? input.baseReward.ready),
  );
  if (input.baseReward && baseCanRedeem) {
    const remaining = Math.max(0, input.visitsThisCycle - input.baseReward.visitsRequired);
    actions.push({
      action: 'REDEEM_BASE',
      label: `Canjear ${input.baseReward.rewardName}`,
      sublabel: `Nivel 1 (${input.baseReward.visitsRequired} visitas) · quedan ${remaining} visita${remaining === 1 ? '' : 's'}`,
      enabled: true,
      disabledReason: null,
      defaultSelected: !visitEnabled && !canRedeemTopOrBanked,
      exclusiveWith: blockAtCap ? ['VISIT', 'REDEEM'] : ['REDEEM'],
      requiresReceipt: input.requireReceiptOnRedeem,
      maxQuantity: 1,
      tint: 'base',
    });
  }

  if (input.birthdayReward) {
    actions.push({
      action: 'BIRTHDAY_REDEEM',
      label: input.birthdayReward.rewardName
        ? `Regalo de cumpleaños: ${input.birthdayReward.rewardName}`
        : 'Canjear regalo de cumpleaños',
      sublabel: 'Regalo activo de cumpleaños',
      enabled: true,
      disabledReason: null,
      defaultSelected: false,
      exclusiveWith: [],
      requiresReceipt: false,
      maxQuantity: 1,
      tint: 'birthday',
    });
  }

  return actions;
}
