import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { RewardProfile } from './reward-profile';

export interface RewardExpiryPolicy {
  mode: 'accumulate' | 'single_cycle';
  days: number | null;
  startedAt: string | null;
}

export interface LoyaltyRewardPolicy {
  accumulationPolicy: 'accumulate' | 'block_at_cap';
  expiryDays: number | null;
  requireReceiptOnRedeem: boolean;
  mode: 'accumulate' | 'single_cycle';
  startedAt: string | null;
}

export interface SyncCycleRewardInput {
  merchantId: string;
  cardId: string;
  lifetimeTotal: number;
  cycleAnchor: number;
  profile: RewardProfile;
}

export interface RedeemRewardEntitlementsInput {
  merchantId: string;
  cardId: string;
  quantity: number;
  staffId: string | null;
  externalReceiptNumber?: string | null;
  commandId?: string | null;
  selection: 'cycle_base' | 'cycle_top' | 'legacy' | 'fifo';
}

export interface RedeemedRewardItem {
  entitlementId: string;
  redemptionId: string;
  rewardName: string;
  isBase: boolean;
  expiresAt: string | null;
}

export interface RewardEntitlementRedemption {
  quantity: number;
  redemptionIds: string[];
  items: RedeemedRewardItem[];
  redeemedAt: string;
}

const iso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

/** Call these helpers in the transaction that holds the card row lock. */
export async function getLoyaltyRewardPolicy(
  c: PoolClient,
  merchantId: string,
): Promise<LoyaltyRewardPolicy> {
  const { rows } = await c.query<{
    mode: 'accumulate' | 'single_cycle';
    accumulation_policy: 'accumulate' | 'block_at_cap' | null;
    expiry_days: number | null;
    require_receipt_on_redeem: boolean | null;
    started_at: Date | null;
  }>(
    `SELECT mode, accumulation_policy, expiry_days, require_receipt_on_redeem, started_at
       FROM merchant.loyalty_reward_policy
      WHERE merchant_id = $1::uuid`,
    [merchantId],
  );
  const row = rows[0];
  if (!row) {
    return {
      accumulationPolicy: 'accumulate',
      expiryDays: null,
      requireReceiptOnRedeem: false,
      mode: 'accumulate',
      startedAt: null,
    };
  }
  const accumulationPolicy =
    row.accumulation_policy ?? (row.mode === 'single_cycle' ? 'block_at_cap' : 'accumulate');
  return {
    accumulationPolicy,
    expiryDays: row.expiry_days,
    requireReceiptOnRedeem: row.require_receipt_on_redeem ?? row.mode === 'single_cycle',
    mode: accumulationPolicy === 'block_at_cap' ? 'single_cycle' : 'accumulate',
    startedAt: row.started_at ? iso(row.started_at) : null,
  };
}

export async function getRewardExpiryPolicy(
  c: PoolClient,
  merchantId: string,
): Promise<RewardExpiryPolicy> {
  const policy = await getLoyaltyRewardPolicy(c, merchantId);
  return {
    mode: policy.mode,
    days: policy.expiryDays,
    startedAt: policy.startedAt,
  };
}

/**
 * Expire any open entitlement whose own deadline has passed (`expires_at <= clock_timestamp()`).
 * Forward-only: governed strictly by the entitlement's `expires_at`, never by current merchant settings.
 */
export async function expireCycleReward(
  c: PoolClient,
  merchantId: string,
  cardId: string,
): Promise<{ changed: boolean; units: number }> {
  const { rows } = await c.query<{
    source: string;
    recovery: boolean;
    cycle_anchor: number | null;
  }>(
    `UPDATE merchant.loyalty_reward_entitlement
        SET expired_at = clock_timestamp(),
            pass_refresh_requested_at = clock_timestamp()
      WHERE merchant_id = $1::uuid
        AND card_id = $2::uuid
        AND redeemed_at IS NULL
        AND expired_at IS NULL
        AND expires_at IS NOT NULL
        AND expires_at <= clock_timestamp()
      RETURNING source, recovery, cycle_anchor`,
    [merchantId, cardId],
  );
  for (const unit of rows) {
    if (unit.source === 'cycle' && !unit.recovery) {
      await c.query(
        `UPDATE merchant.loyalty_card
            SET cycle_anchor = (
                  SELECT COALESCE(sum(stamps), 0)::int
                    FROM merchant.loyalty_visit
                   WHERE merchant_id = $1::uuid AND card_id = $2::uuid
                ),
                updated_at = clock_timestamp()
          WHERE merchant_id = $1::uuid
            AND id = $2::uuid
            AND cycle_anchor = $3`,
        [merchantId, cardId, unit.cycle_anchor],
      );
    }
  }
  return { changed: rows.length > 0, units: rows.length };
}

export async function syncCycleReward(
  c: PoolClient,
  input: SyncCycleRewardInput,
): Promise<{ changed: boolean; entitlementId: string | null }> {
  const policy = await getLoyaltyRewardPolicy(c, input.merchantId);
  if (policy.accumulationPolicy !== 'block_at_cap') {
    return { changed: false, entitlementId: null };
  }
  await expireCycleReward(c, input.merchantId, input.cardId);
  const { rows: cards } = await c.query<{ cycle_anchor: number; total: number }>(
    `SELECT cycle_anchor,
            (
              SELECT COALESCE(sum(stamps), 0)::int
                FROM merchant.loyalty_visit
               WHERE merchant_id = $1::uuid AND card_id = $2::uuid
            ) AS total
       FROM merchant.loyalty_card
      WHERE merchant_id = $1::uuid AND id = $2::uuid`,
    [input.merchantId, input.cardId],
  );
  const card = cards[0];
  if (!card) throw new Error('Card not found');
  const progress = card.total - card.cycle_anchor;
  const { rows: existing } = await c.query<{
    id: string;
    tier: string;
    top_visits_required: number;
  }>(
    `SELECT id::text, tier, top_visits_required
       FROM merchant.loyalty_reward_entitlement
      WHERE merchant_id = $1::uuid
        AND card_id = $2::uuid
        AND source = 'cycle'
        AND NOT recovery
        AND redeemed_at IS NULL
        AND expired_at IS NULL
        AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
    [input.merchantId, input.cardId],
  );
  if (existing[0]) {
    const unit = existing[0];
    const changed = progress >= unit.top_visits_required && unit.tier !== 'top';
    if (changed) {
      await c.query(
        `UPDATE merchant.loyalty_reward_entitlement
            SET tier = 'top'
          WHERE merchant_id = $1::uuid AND id = $2::uuid`,
        [input.merchantId, unit.id],
      );
    }
    return { changed, entitlementId: unit.id };
  }
  const topRequired = input.profile.visitsRequired;
  const base = input.profile.baseTier;
  const baseRequired = base?.visitsRequired ?? topRequired;
  if (progress < baseRequired) return { changed: false, entitlementId: null };
  if (progress > topRequired) throw new BadRequestException('Single cycle capacity exceeded');

  const baseId = base?.configId ?? input.profile.redemptionConfigId ?? null;
  const topId = input.profile.redemptionConfigId ?? baseId;
  const baseFallbackName = baseId ? null : (base?.rewardName ?? input.profile.rewardName);
  const topFallbackName = topId ? null : input.profile.rewardName;

  const { rows } = await c.query<{ id: string }>(
    `INSERT INTO merchant.loyalty_reward_entitlement(
      merchant_id, card_id, source, cycle_anchor, eligible_at, expires_at, tier,
      base_reward_id, base_reward_name, base_visits_required,
      top_reward_id, top_reward_name, top_visits_required
    ) VALUES (
      $1::uuid, $2::uuid, 'cycle', $3, statement_timestamp(),
      CASE WHEN $4::int IS NULL THEN NULL ELSE statement_timestamp() + make_interval(days => $4::int) END,
      $5, $6::uuid, $7, $8, $9::uuid, $10, $11
    ) RETURNING id::text`,
    [
      input.merchantId,
      input.cardId,
      card.cycle_anchor,
      policy.expiryDays,
      progress >= topRequired ? 'top' : 'base',
      baseId,
      baseFallbackName,
      baseRequired,
      topId,
      topFallbackName,
      topRequired,
    ],
  );
  await c.query(
    `UPDATE merchant.loyalty_card
        SET rewards_earned = rewards_earned + 1
      WHERE merchant_id = $1::uuid AND id = $2::uuid`,
    [input.merchantId, input.cardId],
  );
  return { changed: true, entitlementId: rows[0].id };
}

/**
 * Grant one or more banked stamp entitlements in `accumulate` mode.
 * Always creates unified entitlement rows: `expires_at` is NULL when the merchant
 * has no expiry limit, or `now + expiryDays` when configured.
 */
export async function grantAccumulatedRewards(
  c: PoolClient,
  input: {
    merchantId: string;
    cardId: string;
    count: number;
    profile: RewardProfile;
  },
): Promise<number> {
  if (input.count <= 0) return 0;
  const policy = await getLoyaltyRewardPolicy(c, input.merchantId);
  if (policy.accumulationPolicy !== 'accumulate') return 0;

  const topRequired = input.profile.visitsRequired;
  const base = input.profile.baseTier;
  const baseRequired = base?.visitsRequired ?? topRequired;
  const baseId = base?.configId ?? input.profile.redemptionConfigId ?? null;
  const topId = input.profile.redemptionConfigId ?? baseId;
  const baseFallbackName = baseId ? null : (base?.rewardName ?? input.profile.rewardName);
  const topFallbackName = topId ? null : input.profile.rewardName;

  for (let i = 0; i < input.count; i++) {
    await c.query(
      `INSERT INTO merchant.loyalty_reward_entitlement(
        merchant_id, card_id, source, eligible_at, expires_at, tier,
        base_reward_id, base_reward_name, base_visits_required,
        top_reward_id, top_reward_name, top_visits_required
      ) VALUES (
        $1::uuid, $2::uuid, 'earned', statement_timestamp(),
        CASE WHEN $3::int IS NULL THEN NULL ELSE statement_timestamp() + make_interval(days => $3::int) END,
        'top', $4::uuid, $5, $6, $7::uuid, $8, $9
      )`,
      [
        input.merchantId,
        input.cardId,
        policy.expiryDays,
        baseId,
        baseFallbackName,
        baseRequired,
        topId,
        topFallbackName,
        topRequired,
      ],
    );
  }
  return input.count;
}

/**
 * Unified FIFO redemption engine for all merchants (`accumulate` and `block_at_cap`).
 * Consumes earliest-expiring entitlements first (`expires_at ASC NULLS LAST, created_at, id`).
 */
export async function redeemRewardEntitlements(
  c: PoolClient,
  input: RedeemRewardEntitlementsInput,
): Promise<RewardEntitlementRedemption> {
  const policy = await getLoyaltyRewardPolicy(c, input.merchantId);
  if (
    !Number.isInteger(input.quantity) ||
    input.quantity < 1 ||
    (input.selection !== 'legacy' && input.selection !== 'fifo' && input.quantity !== 1)
  ) {
    throw new BadRequestException('Invalid redemption quantity');
  }
  const receipt = input.externalReceiptNumber?.trim() || null;
  if (policy.requireReceiptOnRedeem && (!receipt || !input.staffId)) {
    throw new BadRequestException('Receipt and staff are required');
  }
  await expireCycleReward(c, input.merchantId, input.cardId);

  const { rows } = await c.query<{
    id: string;
    tier: string;
    source: string;
    recovery: boolean;
    recovery_tier: string | null;
    card_anchor: number;
    lifetime_total: number;
    base_visits_required: number;
    top_visits_required: number;
    cycle_anchor: number | null;
    expires_at: Date | null;
    base_reward_id: string | null;
    top_reward_id: string | null;
    resolved_base_name: string;
    resolved_top_name: string;
  }>(
    `SELECT e.*,
            COALESCE(e.base_reward_name, br.name, 'Recompensa') AS resolved_base_name,
            COALESCE(e.top_reward_name, tr.name, br.name, 'Recompensa') AS resolved_top_name,
            ca.cycle_anchor AS card_anchor,
            (
              SELECT COALESCE(sum(stamps), 0)::int
                FROM merchant.loyalty_visit
               WHERE merchant_id = $1::uuid AND card_id = $2::uuid
            ) AS lifetime_total
       FROM merchant.loyalty_reward_entitlement e
       JOIN merchant.loyalty_card ca
         ON ca.merchant_id = e.merchant_id AND ca.id = e.card_id
       LEFT JOIN merchant.loyalty_reward br
         ON br.merchant_id = e.merchant_id AND br.id = e.base_reward_id
       LEFT JOIN merchant.loyalty_reward tr
         ON tr.merchant_id = e.merchant_id AND tr.id = e.top_reward_id
      WHERE e.merchant_id = $1::uuid
        AND e.card_id = $2::uuid
        AND e.redeemed_at IS NULL
        AND e.expired_at IS NULL
        AND (e.expires_at IS NULL OR e.expires_at > clock_timestamp())
        AND (
          CASE
            WHEN $3 = 'fifo' THEN true
            WHEN $3 = 'legacy' THEN e.source IN ('legacy', 'earned') OR e.recovery
            WHEN $3 = 'cycle_base' THEN e.source = 'cycle' AND NOT e.recovery AND e.cycle_anchor = ca.cycle_anchor
            ELSE e.source IN ('legacy', 'earned') OR e.recovery
              OR (e.source = 'cycle' AND NOT e.recovery AND e.tier = 'top' AND e.cycle_anchor = ca.cycle_anchor)
          END
        )
      ORDER BY e.expires_at ASC NULLS LAST, e.created_at ASC, e.id ASC
      LIMIT $4
      FOR UPDATE OF e`,
    [input.merchantId, input.cardId, input.selection, input.quantity],
  );

  if (rows.length !== input.quantity) {
    throw new BadRequestException('Insufficient unexpired rewards');
  }

  if (input.selection === 'cycle_base') {
    const historical = await c.query<{ blocked: boolean }>(
      `SELECT EXISTS(
         SELECT 1
           FROM merchant.loyalty_reward_entitlement h
           JOIN merchant.loyalty_reward_entitlement target
             ON target.merchant_id = $1::uuid AND target.id = $3::uuid
          WHERE h.merchant_id = $1::uuid
            AND h.card_id = $2::uuid
            AND (h.source IN ('legacy', 'earned') OR h.recovery)
            AND h.redeemed_at IS NULL
            AND h.expired_at IS NULL
            AND (h.expires_at IS NULL OR h.expires_at > clock_timestamp())
            AND (
              (h.expires_at IS NOT NULL AND (target.expires_at IS NULL OR h.expires_at <= target.expires_at))
              OR (h.expires_at IS NULL AND target.expires_at IS NULL)
            )
       ) AS blocked`,
      [input.merchantId, input.cardId, rows[0].id],
    );
    if (historical.rows[0].blocked) {
      throw new BadRequestException('Redeem historical rewards first');
    }
  }

  const redeemedAt = iso((await c.query<{ ts: Date }>(`SELECT clock_timestamp() ts`)).rows[0].ts);
  const items: RedeemedRewardItem[] = [];

  for (const unit of rows) {
    const liveCycle =
      unit.source === 'cycle' &&
      !unit.recovery &&
      unit.cycle_anchor === unit.card_anchor &&
      unit.lifetime_total - unit.card_anchor <= unit.top_visits_required;

    const chosenTier = liveCycle
      ? input.selection === 'cycle_base'
        ? 'base'
        : 'top'
      : unit.recovery
        ? (unit.recovery_tier ?? unit.tier)
        : unit.tier;

    const isBase = chosenTier === 'base';
    const consumed = liveCycle
      ? isBase
        ? unit.base_visits_required
        : unit.top_visits_required
      : 0;
    const anchorBefore = liveCycle ? unit.card_anchor : null;
    const anchorAfter = liveCycle ? unit.card_anchor + consumed : null;

    if (
      liveCycle &&
      (unit.lifetime_total - unit.card_anchor < consumed ||
        unit.lifetime_total - unit.card_anchor > unit.top_visits_required)
    ) {
      throw new BadRequestException('Selected reward visits are unavailable');
    }

    const { rows: redemptions } = await c.query<{ id: string }>(
      `INSERT INTO merchant.loyalty_redemption(
        merchant_id, card_id, reward_id, reason, staff_id, occurred_at, cycle_reset
      ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'stamps', $4::uuid, $5::timestamptz, $6)
      RETURNING id::text`,
      [
        input.merchantId,
        input.cardId,
        isBase ? unit.base_reward_id : unit.top_reward_id,
        input.staffId,
        redeemedAt,
        liveCycle,
      ],
    );
    const redemptionId = redemptions[0].id;

    await c.query(
      `INSERT INTO merchant.loyalty_reward_redemption_link(
        merchant_id, redemption_id, entitlement_id, command_id, external_receipt_number,
        claimed_tier, stamps_consumed, cycle_anchor_before, cycle_anchor_after, lifetime_total_at_claim
      ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10)`,
      [
        input.merchantId,
        redemptionId,
        unit.id,
        input.commandId ?? null,
        receipt,
        chosenTier,
        consumed,
        anchorBefore,
        anchorAfter,
        unit.lifetime_total,
      ],
    );

    await c.query(
      `UPDATE merchant.loyalty_reward_entitlement
          SET redeemed_at = $3::timestamptz
        WHERE merchant_id = $1::uuid AND id = $2::uuid`,
      [input.merchantId, unit.id, redeemedAt],
    );

    if (liveCycle) {
      const update = await c.query(
        `UPDATE merchant.loyalty_card
            SET cycle_anchor = $4, updated_at = clock_timestamp()
          WHERE merchant_id = $1::uuid AND id = $2::uuid AND cycle_anchor = $3
          RETURNING id`,
        [input.merchantId, input.cardId, anchorBefore, anchorAfter],
      );
      if (update.rowCount !== 1) throw new BadRequestException('Cycle changed before redemption');
    }

    items.push({
      entitlementId: unit.id,
      redemptionId,
      rewardName: isBase ? unit.resolved_base_name : unit.resolved_top_name,
      isBase,
      expiresAt: unit.expires_at ? iso(unit.expires_at) : null,
    });
  }

  return {
    quantity: items.length,
    redemptionIds: items.map((item) => item.redemptionId),
    items,
    redeemedAt,
  };
}

/**
 * Early cash-out of the base tier on a 2-tier ladder under `accumulate` mode.
 * Consumes `baseVisitsRequired` stamps (retaining any surplus stamps for the next cycle)
 * and records an auditable, reversible entitlement + redemption link.
 */
export async function redeemAccumulateBaseReward(
  c: PoolClient,
  input: {
    merchantId: string;
    cardId: string;
    staffId: string | null;
    profile: RewardProfile;
    externalReceiptNumber?: string | null;
    commandId?: string | null;
  },
): Promise<RewardEntitlementRedemption> {
  const base = input.profile.baseTier;
  if (!base) {
    throw new BadRequestException({ error: 'Este café no tiene un segundo nivel activo' });
  }
  const policy = await getLoyaltyRewardPolicy(c, input.merchantId);
  const receipt = input.externalReceiptNumber?.trim() || null;
  if (policy.requireReceiptOnRedeem && (!receipt || !input.staffId)) {
    throw new BadRequestException('Receipt and staff are required');
  }

  const { rows: cards } = await c.query<{ cycle_anchor: number; total: number }>(
    `SELECT cycle_anchor,
            (
              SELECT COALESCE(sum(stamps), 0)::int
                FROM merchant.loyalty_visit
               WHERE merchant_id = $1::uuid AND card_id = $2::uuid
            ) AS total
       FROM merchant.loyalty_card
      WHERE merchant_id = $1::uuid AND id = $2::uuid`,
    [input.merchantId, input.cardId],
  );
  const card = cards[0];
  if (!card) throw new BadRequestException('Card not found');

  const topRequired = input.profile.visitsRequired;
  const rawProgress = card.total >= card.cycle_anchor ? card.total - card.cycle_anchor : card.total;
  const cyclePos = rawProgress % topRequired;
  if (cyclePos < base.visitsRequired) {
    throw new BadRequestException({
      error: `Aún no llega a ${base.visitsRequired} visitas para ${base.rewardName}`,
    });
  }

  const anchorBefore = card.total - cyclePos;
  const anchorAfter = anchorBefore + base.visitsRequired;
  const redeemedAt = iso((await c.query<{ ts: Date }>(`SELECT clock_timestamp() ts`)).rows[0].ts);

  const baseId = base.configId ?? null;
  const topId = input.profile.redemptionConfigId ?? baseId;
  const baseFallbackName = baseId ? null : base.rewardName;
  const topFallbackName = topId ? null : input.profile.rewardName;

  const { rows: entitlements } = await c.query<{ id: string; expires_at: Date | null }>(
    `INSERT INTO merchant.loyalty_reward_entitlement(
      merchant_id, card_id, source, eligible_at, expires_at, redeemed_at, tier,
      base_reward_id, base_reward_name, base_visits_required,
      top_reward_id, top_reward_name, top_visits_required
    ) VALUES (
      $1::uuid, $2::uuid, 'earned', $3::timestamptz,
      CASE WHEN $4::int IS NULL THEN NULL ELSE $3::timestamptz + make_interval(days => $4::int) END,
      $3::timestamptz, 'base', $5::uuid, $6, $7, $8::uuid, $9, $10
    ) RETURNING id::text, expires_at`,
    [
      input.merchantId,
      input.cardId,
      redeemedAt,
      policy.expiryDays,
      baseId,
      baseFallbackName,
      base.visitsRequired,
      topId,
      topFallbackName,
      topRequired,
    ],
  );
  const entitlement = entitlements[0];

  const { rows: redemptions } = await c.query<{ id: string }>(
    `INSERT INTO merchant.loyalty_redemption(
      merchant_id, card_id, reward_id, reason, staff_id, occurred_at, cycle_reset
    ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'stamps', $4::uuid, $5::timestamptz, true)
    RETURNING id::text`,
    [input.merchantId, input.cardId, baseId, input.staffId, redeemedAt],
  );
  const redemptionId = redemptions[0].id;

  await c.query(
    `INSERT INTO merchant.loyalty_reward_redemption_link(
      merchant_id, redemption_id, entitlement_id, command_id, external_receipt_number,
      claimed_tier, stamps_consumed, cycle_anchor_before, cycle_anchor_after, lifetime_total_at_claim
    ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'base', $6, $7, $8, $9)`,
    [
      input.merchantId,
      redemptionId,
      entitlement.id,
      input.commandId ?? null,
      receipt,
      base.visitsRequired,
      anchorBefore,
      anchorAfter,
      card.total,
    ],
  );

  await c.query(
    `UPDATE merchant.loyalty_card
        SET cycle_anchor = $3, updated_at = clock_timestamp()
      WHERE merchant_id = $1::uuid AND id = $2::uuid`,
    [input.merchantId, input.cardId, anchorAfter],
  );

  return {
    quantity: 1,
    redemptionIds: [redemptionId],
    items: [
      {
        entitlementId: entitlement.id,
        redemptionId,
        rewardName: base.rewardName,
        isBase: true,
        expiresAt: entitlement.expires_at ? iso(entitlement.expires_at) : null,
      },
    ],
    redeemedAt,
  };
}

export async function restoreRewardEntitlement(
  c: PoolClient,
  merchantId: string,
  redemptionId: string,
): Promise<{ linked: boolean; expired: boolean; changed: boolean }> {
  const { rows } = await c.query<{
    id: string;
    restored_at: Date | null;
    expired: boolean;
    claimed_tier: string;
  }>(
    `SELECT e.id,
            l.restored_at,
            COALESCE(l.claimed_tier, e.tier) AS claimed_tier,
            (e.expires_at IS NOT NULL AND e.expires_at <= clock_timestamp()) AS expired
       FROM merchant.loyalty_reward_redemption_link l
       JOIN merchant.loyalty_reward_entitlement e
         ON e.merchant_id = l.merchant_id AND e.id = l.entitlement_id
      WHERE l.merchant_id = $1::uuid AND l.redemption_id = $2::uuid
      FOR UPDATE OF l, e`,
    [merchantId, redemptionId],
  );
  const row = rows[0];
  if (!row) return { linked: false, expired: false, changed: false };
  if (row.restored_at) return { linked: true, expired: row.expired, changed: false };
  await c.query(
    `UPDATE merchant.loyalty_reward_redemption_link
        SET restored_at = clock_timestamp()
      WHERE merchant_id = $1::uuid AND redemption_id = $2::uuid`,
    [merchantId, redemptionId],
  );
  await c.query(
    `UPDATE merchant.loyalty_reward_entitlement
        SET redeemed_at = NULL,
            recovery = true,
            recovery_tier = $3,
            reminder_enqueued_at = CASE WHEN reminder_sent_at IS NULL THEN NULL ELSE reminder_enqueued_at END,
            expired_at = CASE WHEN expires_at IS NOT NULL AND expires_at <= clock_timestamp() THEN clock_timestamp() ELSE NULL END,
            pass_refresh_requested_at = clock_timestamp()
      WHERE merchant_id = $1::uuid AND id = $2::uuid`,
    [merchantId, row.id, row.claimed_tier],
  );
  return { linked: true, expired: row.expired, changed: true };
}
