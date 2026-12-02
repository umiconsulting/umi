import type { RewardProfile } from './reward-profile';

export type RewardPolicyRow = {
  reward_policy?: string;
  accumulation_policy?: string;
  require_receipt_on_redeem?: boolean;
  reward_expiry_days?: number | null;
  next_reward_expires_at?: Date | string | null;
  legacy_pending_rewards?: number;
  cycle_reward_available?: boolean;
  visit_blocked_reason?: string | null;
  merchant_timezone?: string;
  available_rewards?: { rewardName: string; quantity: number; expiresAt: string | null }[];
  visits_required?: number;
  reward_name?: string | null;
  base_visits_required?: number | null;
  base_reward_name?: string | null;
};

export function cardPolicyFields(row: RewardPolicyRow) {
  const expiry = row.next_reward_expires_at;
  const blockAtCap =
    row.accumulation_policy === 'block_at_cap' ||
    (row.accumulation_policy === undefined && row.reward_policy === 'single_cycle');
  const requireReceiptOnRedeem =
    row.require_receipt_on_redeem ?? row.reward_policy === 'single_cycle';
  return {
    rewardPolicy: blockAtCap ? ('single_cycle' as const) : ('accumulate' as const),
    accumulationPolicy: blockAtCap ? ('block_at_cap' as const) : ('accumulate' as const),
    requireReceiptOnRedeem,
    rewardExpiryDays: row.reward_expiry_days ?? null,
    nextRewardExpiresAt: expiry ? new Date(expiry).toISOString() : null,
    legacyPendingRewards: Number(row.legacy_pending_rewards ?? 0),
    cycleRewardAvailable: row.cycle_reward_available ?? false,
    visitBlockedReason:
      row.visit_blocked_reason === 'REDEMPTION_REQUIRED' ? ('REDEMPTION_REQUIRED' as const) : null,
    merchantTimezone: row.merchant_timezone || 'America/Mexico_City',
    availableRewards: row.available_rewards ?? [],
  };
}

/** Render the entitlement's original tier names and thresholds while it is available. */
export function rewardProfileWithSnapshot(
  profile: RewardProfile,
  row: RewardPolicyRow,
): RewardProfile {
  const blockAtCap =
    row.accumulation_policy === 'block_at_cap' ||
    (row.accumulation_policy === undefined && row.reward_policy === 'single_cycle');
  if (!blockAtCap) return profile;
  const topVisitsRequired =
    row.cycle_reward_available && row.visits_required && row.visits_required > 0
      ? row.visits_required
      : profile.visitsRequired;
  const snapshotBaseVisits =
    row.cycle_reward_available && row.base_visits_required && row.base_visits_required > 0
      ? row.base_visits_required
      : null;
  const hasSnapshotBase = snapshotBaseVisits !== null && snapshotBaseVisits < topVisitsRequired;
  const baseSource =
    profile.baseTier ??
    (hasSnapshotBase
      ? {
          visitsRequired: snapshotBaseVisits,
          rewardName: row.base_reward_name ?? profile.rewardName,
          rewardDescription: profile.rewardDescription,
          configId: profile.redemptionConfigId,
        }
      : null);
  const baseVisitsRequired = baseSource ? (snapshotBaseVisits ?? baseSource.visitsRequired) : null;
  const baseTier =
    baseSource && baseVisitsRequired !== null && baseVisitsRequired < topVisitsRequired
      ? {
          ...baseSource,
          visitsRequired: baseVisitsRequired,
          rewardName: row.cycle_reward_available
            ? (row.base_reward_name ?? baseSource.rewardName)
            : baseSource.rewardName,
        }
      : null;
  return {
    ...profile,
    visitsRequired: topVisitsRequired,
    rewardName: row.cycle_reward_available
      ? (row.reward_name ?? profile.rewardName)
      : profile.rewardName,
    baseTier,
  };
}

export type PolicyPresentation = {
  availableRewards?: { rewardName: string; quantity: number; expiresAt: string | null }[];
  rewardPolicy?: string;
  accumulationPolicy?: string;
  rewardExpiryDays?: number | null;
  nextRewardExpiresAt?: string | null;
  merchantTimezone?: string;
  legacyPendingRewards?: number;
  cycleRewardAvailable?: boolean;
  visitBlockedReason?: string | null;
  visitsThisCycle: number;
  visitsRequired: number;
  rewardName: string;
  baseReward?: { visitsRequired: number; rewardName: string; canRedeem?: boolean } | null;
};

export function policyRewardCopy(
  data: PolicyPresentation,
): { header: string; body: string } | null {
  if (data.rewardPolicy !== 'single_cycle') return null;
  const lines: string[] = [];
  if (data.legacyPendingRewards)
    lines.push(
      `Saldo anterior: ${data.legacyPendingRewards} recompensas. Canjea antes de otra visita.`,
    );
  if (data.legacyPendingRewards && data.visitBlockedReason) {
    lines.push('Canjea primero el saldo anterior.');
  } else if (data.cycleRewardAvailable !== false && data.visitsThisCycle >= data.visitsRequired) {
    lines.push(
      `Elige ${data.baseReward && data.baseReward.canRedeem !== false ? `${data.baseReward.rewardName} (${data.baseReward.visitsRequired} visitas · quedan ${Math.max(0, data.visitsThisCycle - data.baseReward.visitsRequired)}) o ` : ''}${data.rewardName} (${data.visitsRequired} visitas · quedan ${Math.max(0, data.visitsThisCycle - data.visitsRequired)}). Canjea antes de otra visita.`,
    );
  } else if (
    data.cycleRewardAvailable !== false &&
    data.baseReward &&
    data.baseReward.canRedeem !== false &&
    data.visitsThisCycle >= data.baseReward.visitsRequired
  ) {
    lines.push(
      `${data.baseReward.rewardName} listo (${data.baseReward.visitsRequired} visitas · quedan ${Math.max(0, data.visitsThisCycle - data.baseReward.visitsRequired)}). Puedes continuar hasta ${data.visitsRequired} visitas para ${data.rewardName}.`,
    );
  } else {
    const next =
      data.baseReward && data.visitsThisCycle < data.baseReward.visitsRequired
        ? data.baseReward
        : { visitsRequired: data.visitsRequired, rewardName: data.rewardName };
    lines.push(
      `${Math.max(0, next.visitsRequired - data.visitsThisCycle)} visitas para ${next.rewardName}.`,
    );
  }
  if (data.nextRewardExpiresAt)
    lines.push(
      `Vence: ${new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium', timeStyle: 'short', timeZone: data.merchantTimezone || 'America/Mexico_City' }).format(new Date(data.nextRewardExpiresAt))} (${data.merchantTimezone || 'America/Mexico_City'}).`,
    );
  for (const item of data.availableRewards ?? []) {
    if (item.expiresAt) {
      const expiry = new Intl.DateTimeFormat('es-MX', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: data.merchantTimezone || 'America/Mexico_City',
      }).format(new Date(item.expiresAt));
      lines.push(`${item.quantity} × ${item.rewardName}. Vence: ${expiry}.`);
    } else {
      lines.push(`${item.quantity} × ${item.rewardName}.`);
    }
  }
  const triggerVisits = data.baseReward ? data.baseReward.visitsRequired : data.visitsRequired;
  if (data.rewardExpiryDays != null) {
    lines.push(
      `Conservas las visitas que sobren. El plazo de ${data.rewardExpiryDays} días empieza al llegar a ${triggerVisits}.`,
    );
  } else {
    lines.push('Conservas las visitas que sobren.');
  }
  return { header: 'TU RECOMPENSA', body: lines.join(' ') };
}

/** Compact alternatives for a fully eligible Apple pass. */
export function policyReadyFrontFields(data: PolicyPresentation) {
  if (data.rewardPolicy === 'single_cycle' && data.legacyPendingRewards && data.visitBlockedReason)
    return [{ key: 'historyFirst', label: 'SALDO ANTERIOR', value: 'Canjea antes de otra visita' }];
  if (
    data.rewardPolicy !== 'single_cycle' ||
    data.cycleRewardAvailable === false ||
    data.visitsThisCycle < data.visitsRequired
  )
    return null;
  const fields = [];
  if (data.baseReward && data.baseReward.canRedeem !== false)
    fields.push({
      key: 'baseChoice',
      label: `ELIGE · ${data.baseReward.visitsRequired} VISITAS`,
      value: `${data.baseReward.rewardName} · quedan ${Math.max(0, data.visitsThisCycle - data.baseReward.visitsRequired)}`,
    });
  fields.push({
    key: 'topChoice',
    label: `O · ${data.visitsRequired} VISITAS`,
    value: `${data.rewardName} · quedan ${Math.max(0, data.visitsThisCycle - data.visitsRequired)}`,
  });
  return fields;
}
