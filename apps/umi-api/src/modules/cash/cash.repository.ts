import type { PoolClient } from 'pg';
import { Injectable } from '@nestjs/common';
import { PgService } from '../../shared/database/pg.service';
import { EFFECTIVE_VISITS_REQUIRED_SQL } from '../../shared/loyalty/card-state.sql';
import {
  ACTIVE_LADDER_ROWS_SQL,
  CARD_OVERRIDE_ROW_SQL,
} from '../../shared/loyalty/reward-config.sql';
import type { RewardConfigRow } from '../../shared/loyalty/reward-profile';
import { DEFAULT_VISITS_REQUIRED } from '../../shared/loyalty/reward-profile';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export interface AnalyticsWindows {
  thirtyDaysAgo: Date;
  eightWeeksAgo: Date;
  monthStart: Date;
  /** Midnight, (days − 1) ago: the start of the window the range chips select. */
  rangeStart: Date;
  /** The equally long window immediately before `rangeStart`, for the delta. */
  prevRangeStart: Date;
}

/**
 * Cash read surface + admin-config writes (build-v2). All merchant-scoped →
 * withMerchant. DERIVE MODEL: there are no `balance_cents` / `total_visits` /
 * `visits_this_cycle` / `pending_rewards` caches — balance = SUM(card_ledger.delta),
 * visits = COUNT(visit), cycle = visits % visits_required, pending = visits /
 * visits_required − redemptions. The old `loyalty.wallet_transactions` (topup /
 * purchase) is gone: topups = card_ledger reason='topup', revenue = |delta| where
 * reason='purchase'. Loyalty is program-less (config in `merchant.loyalty_program`,
 * one reward threshold in `merchant.loyalty_reward`). Identity phone/email come from
 * `merchant.contact` (flat: channel_id + normalized_value -> customer).
 */
/**
 * The per-customer derived projection: balance / stamps / cycle / pending / LTV
 * from the ledgers, phone and email from the identity spine. One active card per
 * customer.
 *
 * SHARED by the customer LIST and the CSV EXPORT, because they are the same
 * report at two sizes. Two copies would let the file a cafe downloads disagree
 * with the screen it was downloaded from.
 */
const CUST_CTE = `
      vr AS (
        SELECT COALESCE(${EFFECTIVE_VISITS_REQUIRED_SQL}, 10) AS n
      ),
      cust AS (
        SELECT
          cu.id, cu.name, cu.created_at,
          c.id AS card_id, c.card_number,
          COALESCE((SELECT sum(l.delta) FROM merchant.loyalty_stored_value_ledger l
            WHERE l.merchant_id = cu.merchant_id AND l.card_id = c.id), 0)::bigint          AS balance_cents,
          (SELECT COALESCE(sum(v.stamps), 0) FROM merchant.loyalty_visit v
            WHERE v.merchant_id = cu.merchant_id AND v.card_id = c.id)::int                 AS total_visits,
          -- Canjes that still STAND: a reverted one keeps its row for the bitácora
          -- but no longer consumes a reward (see shared/loyalty/card-state.sql.ts).
          (SELECT count(*) FROM merchant.loyalty_redemption r
            WHERE r.merchant_id = cu.merchant_id AND r.card_id = c.id
              AND r.reverted_at IS NULL AND NOT r.cycle_reset)::int                          AS redemptions,
          (SELECT max(v.occurred_at) FROM merchant.loyalty_visit v
            WHERE v.merchant_id = cu.merchant_id AND v.card_id = c.id)                       AS last_visit,
          COALESCE((SELECT sum(abs(l.delta)) FROM merchant.loyalty_stored_value_ledger l
            WHERE l.merchant_id = cu.merchant_id AND l.card_id = c.id AND l.reason = 'purchase'), 0)::bigint AS ltv_centavos,
          (SELECT ct.normalized_value FROM merchant.contact ct
             JOIN umi.channel_type ch ON ch.id = ct.channel_id
            WHERE ct.merchant_id = cu.merchant_id AND ct.customer_id = cu.id
              AND ch.key IN ('phone', 'whatsapp', 'sms')
            ORDER BY ct.is_primary DESC, ct.updated_at DESC LIMIT 1)                     AS phone,
          (SELECT ct.normalized_value FROM merchant.contact ct
             JOIN umi.channel_type ch ON ch.id = ct.channel_id
            WHERE ct.merchant_id = cu.merchant_id AND ct.customer_id = cu.id
              AND ch.key = 'email'
            ORDER BY ct.is_primary DESC, ct.updated_at DESC LIMIT 1)                     AS email,
          -- The phone and OS the customer self-registered from, read off the
          -- User-Agent at sign-up. Display only: nothing branches on them, and a
          -- customer a barista enrolled by hand legitimately has neither.
          cu.device, cu.os,
          -- The two anchors the cycle derives from (79_cycle_anchor.sql). Carried
          -- through the CTE so the list, the export and the count all speak the same
          -- arithmetic as the scan and the pass.
          c.cycle_anchor, c.rewards_earned,rs.visits_this_cycle,rs.pending_rewards,
          rs.reward_policy,
          COALESCE(lp.accumulation_policy, CASE WHEN rs.reward_policy='single_cycle' THEN 'block_at_cap' ELSE 'accumulate' END) AS accumulation_policy,
          COALESCE(lp.require_receipt_on_redeem, rs.reward_policy='single_cycle') AS require_receipt_on_redeem,
          rs.reward_expiry_days,rs.next_reward_expires_at,rs.legacy_pending_rewards,
          rs.cycle_reward_available,rs.visit_blocked_reason,rs.available_rewards,rs.merchant_timezone
        FROM merchant.customer cu
        LEFT JOIN merchant.loyalty_card c
          ON c.merchant_id = cu.merchant_id AND c.customer_id = cu.id AND c.status = 'active'
        LEFT JOIN merchant.loyalty_reward_policy lp
          ON lp.merchant_id = cu.merchant_id
        LEFT JOIN LATERAL merchant.loyalty_reward_card_state(c.merchant_id,c.id) rs ON true
        WHERE cu.merchant_id = $1::uuid
      )`;

@Injectable()
export class CashRepository {
  constructor(private readonly pg: PgService) {}

  async messageHistory(merchantId: string, page: number, limit: number, journey: string | null) {
    return this.pg.workerTx(async (c) => {
      const where = 'r.merchant_id = $1::uuid AND ($2::text IS NULL OR r.reminder_type = $2)';
      const events = await c.query(
        `SELECT r.id::text, r.reminder_type AS journey, NULL::text AS body, r.sent_at AS "sentAt",
                json_build_object('cardId', card.id, 'cardNumber', card.card_number,
                  'name', customer.name,
                  'phone', (SELECT contact.normalized_value FROM merchant.contact contact
                    JOIN umi.channel_type channel ON channel.id = contact.channel_id
                    WHERE contact.merchant_id = $1::uuid AND contact.customer_id = customer.id
                      AND channel.key IN ('phone','whatsapp','sms')
                    ORDER BY contact.is_primary DESC, contact.updated_at DESC LIMIT 1)) AS customer
         FROM runtime.reminder_sent r
         JOIN merchant.loyalty_card card ON card.merchant_id = r.merchant_id AND card.id = r.card_id
         JOIN merchant.customer customer ON customer.merchant_id = card.merchant_id AND customer.id = card.customer_id
         WHERE ${where} ORDER BY r.sent_at DESC, r.id DESC LIMIT $3 OFFSET $4`,
        [merchantId, journey, limit, (page - 1) * limit],
      );
      const total = await c.query(
        `SELECT count(*)::int AS total FROM runtime.reminder_sent r WHERE ${where}`,
        [merchantId, journey],
      );
      const counts = await c.query(
        `SELECT reminder_type, count(*)::int AS total FROM runtime.reminder_sent WHERE merchant_id = $1::uuid GROUP BY reminder_type`,
        [merchantId],
      );
      return {
        page,
        limit,
        total: total.rows[0].total,
        counts: Object.fromEntries(counts.rows.map((r) => [r.reminder_type, r.total])),
        events: events.rows,
      };
    });
  }

  async publicLocations(merchantId: string): Promise<Row[]> {
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<Row>(
        `SELECT id::text, name, address, lat::float8 AS latitude, lng::float8 AS longitude,
              true AS "isActive"
       FROM merchant.location WHERE merchant_id = $1::uuid AND status = 'active'
       ORDER BY created_at, id`,
        [merchantId],
      ),
    );
    return rows;
  }

  /** Branding/program composite for settings (server.js getMerchant), by id. */
  async branding(merchantId: string): Promise<Row | null> {
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<Row>(
        `SELECT
           t.id::text, t.handle, t.name, t.timezone, t.status,
           t.city,
           t.open_hours                  AS "businessHours",
           -- The program is keyed BY the merchant (merchant_id is its primary key), so
           -- the merchant id IS the program id. Callers only test it for null — "does
           -- this café run loyalty at all" — and the LEFT JOIN keeps that answer honest.
           p.merchant_id::text            AS "programId",
           p.card_prefix                  AS "cardPrefix",
           p.pass_style                   AS "passStyle",
           p.self_registration            AS "selfRegistration",
           p.topup_enabled                AS "topupEnabled",
           p.multi_seal_enabled           AS "multiSealEnabled",
           p.birthday_reward_enabled      AS "birthdayRewardEnabled",
           p.birthday_reward_name         AS "birthdayRewardName",
           -- Typed columns, not a branding jsonb blob. The blob was replaced when the
           -- program branding layer landed; this reader kept addressing the old shape
           -- and no gate could see it, because a statement reports only its FIRST
           -- unresolved name and a dead join upstream was answering first.
           p.primary_color                AS "primaryColor",
           p.secondary_color              AS "secondaryColor",
           p.logo_url                     AS "logoUrl",
           p.strip_image_url              AS "stripImageUrl",
           p.promo_message                AS "promoMessage",
           p.promo_starts_at              AS "promoStartsAt",
           p.promo_ends_at                AS "promoEndsAt",
           p.promo_days                   AS "promoDays",
           -- Per-journey copy overrides. The Settings screen renders one textarea
           -- per journey and counts how many the café has overridden, so it needs
           -- the raw map, not a resolved string.
           p.lifecycle_copy               AS "lifecycleCopy"
         -- city used to come from a second table: ops.businesses, the CHILD row that
         -- carried a tenant's trading details. build-v3 dissolved that child into the
         -- merchant itself, and the rename sweep turned the join into merchant.merchant
         -- joined to merchant.merchant on a column that never existed. Read t.city.
         FROM merchant.merchant AS t
         LEFT JOIN merchant.loyalty_program AS p ON p.merchant_id = t.id
         WHERE t.id = $1::uuid
         LIMIT 1`,
        [merchantId],
      ),
    );
    return rows[0] ?? null;
  }

  async updateMerchantName(merchantId: string, name: string): Promise<void> {
    await this.pg.withMerchant((c) =>
      c.query(`UPDATE merchant.merchant SET name = $2, updated_at = now() WHERE id = $1::uuid`, [
        merchantId,
        name,
      ]),
    );
  }

  async updateProgram(merchantId: string, patch: Record<string, unknown>): Promise<void> {
    // One column-keyed jsonb patch, fixed columns: a key PRESENT in the patch is written
    // (present-but-null clears the column), an ABSENT key is left untouched. The statement
    // stays STATIC (preflight can PREPARE it) while preserving the settings form's
    // partial-update + clear-a-field semantics the old branding jsonb merge had.
    await this.pg.withMerchant((c) =>
      c.query(
        `UPDATE merchant.loyalty_program p SET
           card_prefix             = CASE WHEN pt.j ? 'card_prefix'             THEN pt.j->>'card_prefix'                     ELSE p.card_prefix END,
           pass_style              = CASE WHEN pt.j ? 'pass_style'              THEN pt.j->>'pass_style'                      ELSE p.pass_style END,
           self_registration       = CASE WHEN pt.j ? 'self_registration'       THEN (pt.j->>'self_registration')::boolean   ELSE p.self_registration END,
           topup_enabled           = CASE WHEN pt.j ? 'topup_enabled'           THEN (pt.j->>'topup_enabled')::boolean        ELSE p.topup_enabled END,
           multi_seal_enabled      = CASE WHEN pt.j ? 'multi_seal_enabled'      THEN (pt.j->>'multi_seal_enabled')::boolean   ELSE p.multi_seal_enabled END,
           birthday_reward_enabled = CASE WHEN pt.j ? 'birthday_reward_enabled' THEN (pt.j->>'birthday_reward_enabled')::boolean ELSE p.birthday_reward_enabled END,
           birthday_reward_name    = CASE WHEN pt.j ? 'birthday_reward_name'    THEN pt.j->>'birthday_reward_name'            ELSE p.birthday_reward_name END,
           primary_color           = CASE WHEN pt.j ? 'primary_color'           THEN pt.j->>'primary_color'                   ELSE p.primary_color END,
           secondary_color         = CASE WHEN pt.j ? 'secondary_color'         THEN pt.j->>'secondary_color'                 ELSE p.secondary_color END,
           logo_url                = CASE WHEN pt.j ? 'logo_url'                THEN pt.j->>'logo_url'                        ELSE p.logo_url END,
           strip_image_url         = CASE WHEN pt.j ? 'strip_image_url'         THEN pt.j->>'strip_image_url'                 ELSE p.strip_image_url END,
           promo_message           = CASE WHEN pt.j ? 'promo_message'           THEN pt.j->>'promo_message'                   ELSE p.promo_message END,
           promo_starts_at         = CASE WHEN pt.j ? 'promo_starts_at'         THEN (pt.j->>'promo_starts_at')::timestamptz  ELSE p.promo_starts_at END,
           promo_ends_at           = CASE WHEN pt.j ? 'promo_ends_at'           THEN (pt.j->>'promo_ends_at')::timestamptz    ELSE p.promo_ends_at END,
           promo_days              = CASE WHEN pt.j ? 'promo_days'              THEN pt.j->>'promo_days'                      ELSE p.promo_days END,
           lifecycle_copy          = CASE WHEN pt.j ? 'lifecycle_copy'          THEN pt.j->'lifecycle_copy'                   ELSE p.lifecycle_copy END,
           updated_at              = now()
         FROM (SELECT $2::jsonb AS j) pt
         WHERE p.merchant_id = $1::uuid`,
        [merchantId, JSON.stringify(patch)],
      ),
    );
  }

  async stats(merchantId: string, dayStart: Date): Promise<Row> {
    return this.pg.withMerchant(async (c) => {
      const [visits, topups, pending] = await Promise.all([
        c.query<Row>(
          // count(*), NOT sum(stamps): this is "how many times did someone come
          // in today", an activity counter. A bulk catch-up credit is ONE
          // interaction worth many stamps. Card progress reads sum(stamps).
          `SELECT count(*)::int AS n FROM merchant.loyalty_visit
           WHERE merchant_id = $1::uuid AND occurred_at >= $2`,
          [merchantId, dayStart],
        ),
        c.query<Row>(
          `SELECT count(*)::int AS n, COALESCE(sum(delta), 0)::bigint AS sum
           FROM merchant.loyalty_stored_value_ledger
           WHERE merchant_id = $1::uuid AND reason = 'topup' AND created_at >= $2`,
          [merchantId, dayStart],
        ),
        // Sum the same unexpired count that each card surface shows.
        c.query<Row>(
          `SELECT COALESCE(sum(pend), 0)::int AS sum FROM (
             SELECT rs.pending_rewards AS pend
             FROM merchant.loyalty_card c
             CROSS JOIN LATERAL merchant.loyalty_reward_card_state(c.merchant_id,c.id) rs
             WHERE c.merchant_id = $1::uuid AND c.status = 'active'
           ) s WHERE pend > 0`,
          [merchantId],
        ),
      ]);
      return {
        visits: visits.rows[0],
        topups: topups.rows[0],
        pending: pending.rows[0],
      };
    });
  }

  async analytics(merchantId: string, w: AnalyticsWindows): Promise<Row> {
    return this.pg.withMerchant(async (c) => {
      const [
        recentVisits,
        topCards,
        recentUsers,
        balanceRow,
        topupsRow,
        rewardsRow,
        activeRow,
        totalsRow,
        activeRewardConfigRow,
        highBalanceRow,
        birthdayRow,
        prevPeriodVisits,
        rewardsInRange,
        redemptionLog,
      ] = await Promise.all([
        c.query<Row>(
          `SELECT occurred_at AS "scannedAt" FROM merchant.loyalty_visit
           WHERE merchant_id = $1::uuid AND occurred_at >= $2`,
          [merchantId, w.rangeStart],
        ),
        c.query<Row>(
          `SELECT ca.customer_id::text AS "userId", cu.name AS name,
                  ca.card_number AS "cardNumber",
                  agg.total_visits::int   AS "totalVisits",
                  agg.balance_cents::int  AS "balanceCentavos"
           FROM merchant.loyalty_card AS ca
           LEFT JOIN merchant.customer AS cu ON cu.merchant_id = ca.merchant_id AND cu.id = ca.customer_id
           CROSS JOIN LATERAL (
             SELECT
               (SELECT COALESCE(sum(v.stamps), 0) FROM merchant.loyalty_visit v
                 WHERE v.merchant_id = ca.merchant_id AND v.card_id = ca.id) AS total_visits,
               COALESCE((SELECT sum(l.delta) FROM merchant.loyalty_stored_value_ledger l
                 WHERE l.merchant_id = ca.merchant_id AND l.card_id = ca.id), 0) AS balance_cents
           ) AS agg
           WHERE ca.merchant_id = $1::uuid
           ORDER BY agg.total_visits DESC NULLS LAST LIMIT 10`,
          [merchantId],
        ),
        c.query<Row>(
          `SELECT created_at AS "createdAt" FROM merchant.customer
           WHERE merchant_id = $1::uuid AND created_at >= $2`,
          [merchantId, w.eightWeeksAgo],
        ),
        c.query<Row>(
          `SELECT COALESCE(sum(delta), 0)::bigint AS sum FROM merchant.loyalty_stored_value_ledger
           WHERE merchant_id = $1::uuid`,
          [merchantId],
        ),
        c.query<Row>(
          `SELECT COALESCE(sum(delta), 0)::bigint AS sum FROM merchant.loyalty_stored_value_ledger
           WHERE merchant_id = $1::uuid AND reason = 'topup' AND created_at >= $2`,
          [merchantId, w.monthStart],
        ),
        c.query<Row>(
          `SELECT count(*)::int AS n FROM merchant.loyalty_redemption
           WHERE merchant_id = $1::uuid AND occurred_at >= $2`,
          [merchantId, w.monthStart],
        ),
        c.query<Row>(
          `SELECT count(DISTINCT card_id)::int AS n FROM merchant.loyalty_visit
           WHERE merchant_id = $1::uuid AND occurred_at >= $2`,
          [merchantId, w.thirtyDaysAgo],
        ),
        c.query<Row>(
          `SELECT
             (SELECT count(*)::int FROM merchant.customer WHERE merchant_id = $1::uuid) AS "totalCustomers",
             (SELECT COALESCE(sum(abs(delta)), 0)::bigint FROM merchant.loyalty_stored_value_ledger
                WHERE merchant_id = $1::uuid AND reason = 'purchase') AS "totalRevenueCentavos",
             -- count(*), NOT sum(stamps): all-time INTERACTIONS. ⚠ This number
             -- changes at the cutover, and the new one is the true one: the old
             -- backfill invented 87 synthetic rows so that count(*) matched a
             -- stamp total, so this read 624 where the customers had actually
             -- come in 537 times.
             (SELECT count(*)::bigint FROM merchant.loyalty_visit
                WHERE merchant_id = $1::uuid) AS "totalAllTimeVisits"`,
          [merchantId],
        ),
        c.query<Row>(
          `SELECT stamps_required AS "visitsRequired", value AS "rewardCostCentavos"
           FROM merchant.loyalty_reward
           WHERE merchant_id = $1::uuid AND active = true AND type = 'stamps_free_item'
           ORDER BY created_at DESC NULLS LAST LIMIT 1`,
          [merchantId],
        ),
        // Cards whose wallet balance (SUM of the value ledger) is over $1,000.
        // Grouped per card, then counted, so a card with many ledger rows counts once.
        c.query<Row>(
          `SELECT count(*)::int AS n FROM (
             SELECT ca.id, COALESCE(sum(l.delta), 0) AS bal
             FROM merchant.loyalty_card AS ca
             LEFT JOIN merchant.loyalty_stored_value_ledger AS l
               ON l.merchant_id = ca.merchant_id AND l.card_id = ca.id
             WHERE ca.merchant_id = $1::uuid
             GROUP BY ca.id
           ) AS t WHERE t.bal > 100000`,
          [merchantId],
        ),
        // Birthday rewards a customer can still redeem: an 'active' grant whose
        // window has not closed. 'redeemed'/'expired' and past-window grants drop out.
        c.query<Row>(
          `SELECT count(*)::int AS n FROM merchant.loyalty_birthday_grant
           WHERE merchant_id = $1::uuid AND status = 'active' AND expires_at > now()`,
          [merchantId],
        ),
        // Visits in the window BEFORE the selected range. The range chips are a
        // comparison, and the "vs periodo anterior" delta has nothing to compare
        // against without this.
        c.query<Row>(
          `SELECT count(*)::int AS n FROM merchant.loyalty_visit
           WHERE merchant_id = $1::uuid AND occurred_at >= $2 AND occurred_at < $3`,
          [merchantId, w.prevRangeStart, w.rangeStart],
        ),
        // Canjes inside the selected range. umi-cash counted
        // `reward_redemptions`; the events table is the same rows after the carry.
        c.query<Row>(
          `SELECT count(*)::int AS n FROM merchant.loyalty_redemption
           WHERE merchant_id = $1::uuid AND occurred_at >= $2`,
          [merchantId, w.rangeStart],
        ),
        // Bitácora de canjes: who redeemed, when, and whether it was reverted — so
        // a register cut can be reconciled days later against named redemptions.
        c.query<Row>(
          `SELECT r.id::text AS id, r.occurred_at AS "redeemedAt",
                  cu.name AS name, ca.customer_id::text AS "customerId",
                  ca.card_number AS "cardNumber", r.reverted_at AS "revertedAt"
             FROM merchant.loyalty_redemption r
             JOIN merchant.loyalty_card ca
               ON ca.merchant_id = r.merchant_id AND ca.id = r.card_id
             LEFT JOIN merchant.customer cu
               ON cu.merchant_id = r.merchant_id AND cu.id = ca.customer_id
            WHERE r.merchant_id = $1::uuid AND r.occurred_at >= $2
            ORDER BY r.occurred_at DESC
            LIMIT 50`,
          [merchantId, w.rangeStart],
        ),
      ]);
      return {
        recentVisits: recentVisits.rows,
        topCards: topCards.rows,
        recentUsers: recentUsers.rows,
        balanceRow: balanceRow.rows,
        topupsRow: topupsRow.rows,
        rewardsRow: rewardsRow.rows,
        activeRow: activeRow.rows,
        totalsRow: totalsRow.rows,
        activeRewardConfigRow: activeRewardConfigRow.rows,
        highBalanceRow: highBalanceRow.rows,
        birthdayRow: birthdayRow.rows,
        prevPeriodVisits: prevPeriodVisits.rows,
        rewardsInRange: rewardsInRange.rows,
        redemptionLog: redemptionLog.rows,
      };
    });
  }

  async adminCustomers(
    merchantId: string,
    opts: { search: string; sort: string; limit: number; skip: number; includeContact: boolean },
  ): Promise<{ rows: Row[]; total: number }> {
    const like = `%${opts.search}%`;
    const order =
      opts.sort === 'visits'
        ? 'total_visits DESC NULLS LAST'
        : opts.sort === 'balance'
          ? 'balance_cents DESC NULLS LAST'
          : opts.sort === 'inactive'
            ? 'last_visit ASC NULLS FIRST'
            : opts.sort === 'ltv'
              ? 'ltv_centavos DESC NULLS LAST'
              : 'created_at DESC';
    // A caller without `customer.contact.read` may search by name or card only.
    // Matching phone or email would still answer "is this person a member?" even
    // when the response masks the field: a search oracle. The same filter feeds
    // the page query and the count query, so `total` cannot diverge from the rows.
    const filterWithContact = `($2 = '' OR name ILIKE $3 OR phone ILIKE $3 OR email ILIKE $3 OR card_number ILIKE $3)`;
    const filterWithoutContact = `($2 = '' OR name ILIKE $3 OR card_number ILIKE $3)`;
    const filter = opts.includeContact ? filterWithContact : filterWithoutContact;
    return this.pg.withMerchant(async (c) => {
      const rows = (
        await c.query<Row>(
          `WITH ${CUST_CTE}, vr_n AS (SELECT n FROM vr)
           SELECT id::text AS id, name, phone, email, created_at AS "createdAt",
                  device, os,
                  card_id::text AS "cardId", card_number AS "cardNumber",
                  balance_cents AS "balanceCentavos", total_visits AS "totalVisits",
                  COALESCE(visits_this_cycle,0)
                                                                                   AS "visitsThisCycle",
                  COALESCE(pending_rewards,0)                 AS "pendingRewards",
                  reward_policy,accumulation_policy,require_receipt_on_redeem,reward_expiry_days,next_reward_expires_at,legacy_pending_rewards,
                  cycle_reward_available,visit_blocked_reason,available_rewards,merchant_timezone,
                  last_visit AS "lastVisit", ltv_centavos AS "ltvCentavos"
           FROM cust
           WHERE ${filter}
           ORDER BY ${order}
           LIMIT $4 OFFSET $5`,
          [merchantId, opts.search, like, opts.limit, opts.skip],
        )
      ).rows;
      const total = (
        await c.query<Row>(
          opts.includeContact
            ? `WITH ${CUST_CTE}
               SELECT count(*)::int AS n FROM cust WHERE ${filterWithContact}`
            : `WITH ${CUST_CTE}
               SELECT count(*)::int AS n FROM cust WHERE ${filterWithoutContact}`,
          [merchantId, opts.search, like],
        )
      ).rows[0]?.n;
      return { rows, total: Number(total ?? 0) };
    });
  }

  /**
   * The café's reward ladder, in the shape the frozen umi-cash Rewards screen reads.
   *
   * THREE ANSWERS, NOT ONE. umi-cash kept a ladder as two active rows of
   * `loyalty.reward_configs` distinguished by `kind`: the standard reward (the lower
   * tier, e.g. capuccino at 7) and the optional `upgrade` tier above it (bebida en
   * las rocas at 9). build-v3 carried `kind` verbatim into `merchant.loyalty_reward`
   * and this reader used to ignore it, so the panel drew a ladder as one reward and
   * the second tier was invisible. El Gran Ribera sells that second tier.
   *
   * `history` stays standard-only, exactly as umi-cash's read did: it is the
   * "previous single rewards" list, and retired `upgrade` rows were never in it.
   *
   * `rewardCostCentavos` is cast to a NUMBER here. `value` is a bigint column, so
   * node-postgres hands it back as a string ("0") — umi-cash sent the number 0, and
   * the panel's cost field reads it numerically.
   */
  async rewardConfig(
    merchantId: string,
    client?: PoolClient,
  ): Promise<{
    active: Row[];
    upgrade: Row[];
    history: Row[];
    policy: {
      mode: 'accumulate' | 'single_cycle';
      accumulationPolicy: 'accumulate' | 'block_at_cap';
      expiryDays: number | null;
      requireReceiptOnRedeem: boolean;
      startedAt: string | null;
    };
  }> {
    // Maps build-v3's loyalty_reward onto the frozen umi-cash response names.
    // activated_at was dropped — each config save inserts a NEW row, so created_at
    // IS the activation moment; both "activatedAt" and "createdAt" read from it.
    const select = `
      id::text, merchant_id::text AS "merchantId", NULL::text AS "programId",
      stamps_required AS "visitsRequired", name AS "rewardName",
      description AS "rewardDescription", value AS "rewardCostCentavos",
      active AS "isActive", created_at AS "activatedAt", created_at AS "createdAt"`;
    const toApi = (r: Row): Row => ({
      ...r,
      rewardCostCentavos: Number(r.rewardCostCentavos ?? 0),
    });
    const work = async (c: PoolClient) => {
      const [active, upgrade, history, policyRows] = await Promise.all([
        c.query<Row>(
          `SELECT ${select} FROM merchant.loyalty_reward
           WHERE merchant_id = $1::uuid AND active = true AND type = 'stamps_free_item'
             AND kind = 'standard'
           ORDER BY created_at DESC NULLS LAST LIMIT 1`,
          [merchantId],
        ),
        c.query<Row>(
          `SELECT ${select} FROM merchant.loyalty_reward
           WHERE merchant_id = $1::uuid AND active = true AND type = 'stamps_free_item'
             AND kind = 'upgrade'
           ORDER BY created_at DESC NULLS LAST LIMIT 1`,
          [merchantId],
        ),
        c.query<Row>(
          `SELECT ${select} FROM merchant.loyalty_reward
           WHERE merchant_id = $1::uuid AND active = false AND type = 'stamps_free_item'
             AND kind = 'standard'
           ORDER BY created_at DESC NULLS LAST LIMIT 10`,
          [merchantId],
        ),
        c.query<{
          mode: string;
          accumulation_policy: string | null;
          expiry_days: number | null;
          require_receipt_on_redeem: boolean | null;
          started_at: Date | string | null;
        }>(
          `SELECT mode, accumulation_policy, expiry_days, require_receipt_on_redeem, started_at
             FROM merchant.loyalty_reward_policy
            WHERE merchant_id = $1::uuid`,
          [merchantId],
        ),
      ]);
      const policyRow = policyRows.rows[0];
      const accumulationPolicy =
        policyRow?.accumulation_policy === 'block_at_cap' ||
        (policyRow?.accumulation_policy == null && policyRow?.mode === 'single_cycle')
          ? ('block_at_cap' as const)
          : ('accumulate' as const);
      const requireReceiptOnRedeem =
        policyRow?.require_receipt_on_redeem ?? policyRow?.mode === 'single_cycle';
      return {
        active: active.rows.map(toApi),
        upgrade: upgrade.rows.map(toApi),
        history: history.rows.map(toApi),
        policy: {
          mode:
            accumulationPolicy === 'block_at_cap'
              ? ('single_cycle' as const)
              : ('accumulate' as const),
          accumulationPolicy,
          expiryDays:
            policyRow?.expiry_days !== null && policyRow?.expiry_days !== undefined
              ? Number(policyRow.expiry_days)
              : null,
          requireReceiptOnRedeem,
          startedAt: policyRow?.started_at ? new Date(policyRow.started_at).toISOString() : null,
        },
      };
    };
    return client ? work(client) : this.pg.withMerchant(work);
  }

  async upsertRewardPolicy(
    merchantId: string,
    policy: {
      accumulationPolicy: 'accumulate' | 'block_at_cap';
      expiryDays: number | null;
      requireReceiptOnRedeem: boolean;
    },
    client?: PoolClient,
  ): Promise<{
    mode: 'accumulate' | 'single_cycle';
    accumulationPolicy: 'accumulate' | 'block_at_cap';
    expiryDays: number | null;
    requireReceiptOnRedeem: boolean;
    startedAt: string | null;
  }> {
    const work = async (c: PoolClient) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`reward_config:${merchantId}`]);
      await c.query(
        `SELECT merchant.set_loyalty_reward_policy($1::uuid, $2::text, $3::int, $4::boolean)`,
        [
          merchantId,
          policy.accumulationPolicy,
          policy.expiryDays ?? null,
          policy.requireReceiptOnRedeem,
        ],
      );
      const { rows } = await c.query<{
        mode: string;
        accumulation_policy: string | null;
        expiry_days: number | null;
        require_receipt_on_redeem: boolean | null;
        started_at: Date | string | null;
      }>(
        `SELECT mode, accumulation_policy, expiry_days, require_receipt_on_redeem, started_at
           FROM merchant.loyalty_reward_policy
          WHERE merchant_id = $1::uuid`,
        [merchantId],
      );
      const row = rows[0];
      const accumulationPolicy =
        row?.accumulation_policy === 'block_at_cap'
          ? ('block_at_cap' as const)
          : ('accumulate' as const);
      return {
        mode:
          accumulationPolicy === 'block_at_cap'
            ? ('single_cycle' as const)
            : ('accumulate' as const),
        accumulationPolicy,
        expiryDays:
          row?.expiry_days !== null && row?.expiry_days !== undefined
            ? Number(row.expiry_days)
            : null,
        requireReceiptOnRedeem: row?.require_receipt_on_redeem ?? false,
        startedAt: row?.started_at ? new Date(row.started_at).toISOString() : null,
      };
    };
    return client ? work(client) : this.pg.withMerchant(work);
  }

  /**
   * The three rows `resolveRewardProfile` needs for one card: the café's active
   * standard reward, the café's active `upgrade` tier, and this card's own override.
   *
   * All three live in `merchant.loyalty_reward`, so the ladder and the per-card
   * override are one shape of query rather than three code paths.
   */
  async rewardProfileRows(
    merchantId: string,
    cardId: string | null,
  ): Promise<{
    defaultConfig: RewardConfigRow | null;
    upgradeConfig: RewardConfigRow | null;
    overrideConfig: RewardConfigRow | null;
  }> {
    return this.pg.withMerchant(async (c) => {
      const [rows, override] = await Promise.all([
        c.query<Row>(ACTIVE_LADDER_ROWS_SQL, [merchantId]),
        cardId
          ? c.query<Row>(CARD_OVERRIDE_ROW_SQL, [merchantId, cardId])
          : Promise.resolve({ rows: [] as Row[] }),
      ]);
      // Newest row wins within a kind: this query is already ordered by created_at
      // DESC, and a save inserts rather than updates.
      return {
        defaultConfig: (rows.rows.find((r) => r.kind === 'standard') as RewardConfigRow) ?? null,
        upgradeConfig: (rows.rows.find((r) => r.kind === 'upgrade') as RewardConfigRow) ?? null,
        overrideConfig: (override.rows[0] as RewardConfigRow) ?? null,
      };
    });
  }

  /**
   * Point one card at a per-customer reward, or clear the pointer.
   *
   * The override is a `merchant.loyalty_reward` row with `kind='override'` and
   * `active=false`. The inactive flag is deliberate: the ladder reader selects
   * active rows only, so an override can never enter another card's ladder.
   * The card reaches its override through `loyalty_card.reward_override_id`.
   *
   * The threshold on the override row is informational. `resolveRewardProfile`
   * always takes `visitsRequired` from the café default.
   *
   * The card row is locked first. Two saves for one card then serialize, and an
   * identical-name reuse cannot insert two rows at the same time.
   */
  async setCardRewardOverride(
    merchantId: string,
    cardId: string,
    reward: { name: string; description: string | null } | null,
  ): Promise<{
    cardId: string;
    customReward: { name: string; description: string | null } | null;
  } | null> {
    return this.pg.withMerchant(async (c) => {
      const card = await c.query(
        `SELECT id::text FROM merchant.loyalty_card
          WHERE merchant_id = $1::uuid AND id = $2::uuid
          FOR UPDATE`,
        [merchantId, cardId],
      );
      if (!card.rowCount) return null;

      if (!reward) {
        await c.query(
          `UPDATE merchant.loyalty_card
              SET reward_override_id = NULL, updated_at = now()
            WHERE merchant_id = $1::uuid AND id = $2::uuid`,
          [merchantId, cardId],
        );
        return { cardId, customReward: null };
      }

      const existing = await c.query<{ id: string }>(
        `SELECT id::text FROM merchant.loyalty_reward
          WHERE merchant_id = $1::uuid AND kind = 'override'
            AND type = 'stamps_free_item' AND active = false
            AND name = $2 AND description IS NOT DISTINCT FROM $3::text
          ORDER BY created_at DESC NULLS LAST LIMIT 1`,
        [merchantId, reward.name, reward.description],
      );
      let overrideId = existing.rows[0]?.id;
      if (!overrideId) {
        const standard = await c.query<{ stamps_required: number | null }>(
          `SELECT stamps_required FROM merchant.loyalty_reward
            WHERE merchant_id = $1::uuid AND type = 'stamps_free_item'
              AND kind = 'standard' AND active = true
            ORDER BY created_at DESC NULLS LAST LIMIT 1`,
          [merchantId],
        );
        const created = await c.query<{ id: string }>(
          `INSERT INTO merchant.loyalty_reward
             (merchant_id, name, description, type, kind, stamps_required, active)
           VALUES ($1::uuid, $2, $3::text, 'stamps_free_item', 'override', $4, false)
           RETURNING id::text`,
          [
            merchantId,
            reward.name,
            reward.description,
            standard.rows[0]?.stamps_required ?? DEFAULT_VISITS_REQUIRED,
          ],
        );
        overrideId = created.rows[0].id;
      }

      await c.query(
        `UPDATE merchant.loyalty_card
            SET reward_override_id = $3::uuid, updated_at = now()
          WHERE merchant_id = $1::uuid AND id = $2::uuid`,
        [merchantId, cardId, overrideId],
      );
      return { cardId, customReward: reward };
    });
  }

  /**
   * Admin-config write (not the inert customer-facing path) — see preflight §4.
   *
   * ⚠️ THE `kind` FILTER IS THE POINT OF THIS FUNCTION. Its first version retired
   * EVERY active reward row and inserted one `kind='standard'` row, so saving the
   * Rewards screen at a café with a ladder silently deleted the upper tier: El Gran
   * Ribera runs 7 = capuccino / 9 = latte o frappe, and a manager opening
   * Settings → Rewards and pressing save would have turned a sold two-tier program
   * into a single one, with no error and no audit. `kind IN ('standard','upgrade')`
   * retires exactly the rows this write replaces and leaves `kind='override'` rows
   * (per-card rewards) alone — they are inactive by design and must survive a
   * café-level save.
   *
   * Ported from umi-cash `admin/reward-config/route.ts` PUT, including the
   * pending-tier tag: turning a ladder ON tags every card that already holds a
   * banked reward, because those rewards were earned under the old single threshold
   * and must be handed over as the LOWER tier first (see
   * shared/loyalty/reward-tiers.ts, `bankedReward`).
   */
  /**
   * Run a reward read-modify-write under the same advisory lock as the writer.
   *
   * `upsertRewardConfig` already serializes the deactivate-then-insert. A PATCH
   * also READS the current tier before it builds the new one. Without this lock
   * the read can see the state before a concurrent PUT and then overwrite that
   * PUT with the old description or tier. The lock is transaction-scoped, so the
   * caller must do the read and the write inside `work`.
   */
  async withRewardConfigLock<T>(
    merchantId: string,
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.pg.withMerchant(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`reward_config:${merchantId}`]);
      return work(c);
    });
  }

  async upsertRewardConfig(
    merchantId: string,
    _programId: string,
    data: {
      visitsRequired: number;
      rewardName: string;
      rewardDescription: string | null;
      rewardCostCentavos: number;
      upgrade: {
        visitsRequired: number;
        rewardName: string;
        rewardDescription: string | null;
        rewardCostCentavos: number;
      } | null;
      policy?: {
        accumulationPolicy: 'accumulate' | 'block_at_cap';
        expiryDays: number | null;
        requireReceiptOnRedeem: boolean;
      };
    },
    client?: PoolClient,
  ): Promise<Row> {
    const insert = (kind: string) => ({
      text: `INSERT INTO merchant.loyalty_reward
               (merchant_id, type, kind, stamps_required, name, description, value, active)
             VALUES ($1::uuid, 'stamps_free_item', $2, $3, $4, $5, $6, true)
             RETURNING id::text, merchant_id::text AS "merchantId", NULL::text AS "programId",
                       stamps_required AS "visitsRequired", name AS "rewardName",
                       description AS "rewardDescription", value AS "rewardCostCentavos",
                       active AS "isActive", created_at AS "activatedAt"`,
      kind,
    });
    const work = async (c: PoolClient) => {
      // Serialize concurrent reward-rule saves per merchant so the
      // deactivate-then-insert can't interleave into two active rows of one kind.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`reward_config:${merchantId}`]);

      // Read the state the save is replacing BEFORE it is retired: the threshold in
      // force (which sizes the pending-tier tag below) and whether a ladder was
      // already on (an OFF→ON flip is the only time cards get tagged).
      const before = await c.query<Row>(
        `SELECT
           (SELECT stamps_required FROM merchant.loyalty_reward
             WHERE merchant_id = $1::uuid AND active = true AND type = 'stamps_free_item'
               AND kind = 'standard'
             ORDER BY created_at DESC NULLS LAST LIMIT 1) AS n,
           -- The tier the CYCLE was running to before this save. A card mid-cycle
           -- keeps its position across a threshold change (umi-cash kept it because
           -- the position was a stored column), and re-anchoring is how that is
           -- expressed once the position is derived.
           COALESCE(
             CASE WHEN (SELECT stamps_required FROM merchant.loyalty_reward
                         WHERE merchant_id = $1::uuid AND active = true
                           AND type = 'stamps_free_item' AND kind = 'upgrade'
                         ORDER BY created_at DESC NULLS LAST LIMIT 1)
                     > (SELECT stamps_required FROM merchant.loyalty_reward
                         WHERE merchant_id = $1::uuid AND active = true
                           AND type = 'stamps_free_item' AND kind = 'standard'
                         ORDER BY created_at DESC NULLS LAST LIMIT 1)
                  THEN (SELECT stamps_required FROM merchant.loyalty_reward
                         WHERE merchant_id = $1::uuid AND active = true
                           AND type = 'stamps_free_item' AND kind = 'upgrade'
                         ORDER BY created_at DESC NULLS LAST LIMIT 1)
             END,
             (SELECT stamps_required FROM merchant.loyalty_reward
               WHERE merchant_id = $1::uuid AND active = true AND type = 'stamps_free_item'
                 AND kind = 'standard'
               ORDER BY created_at DESC NULLS LAST LIMIT 1),
             10
           ) AS "cycleThreshold",
           EXISTS (SELECT 1 FROM merchant.loyalty_reward
             WHERE merchant_id = $1::uuid AND active = true AND type = 'stamps_free_item'
               AND kind = 'upgrade') AS "hadUpgrade"`,
        [merchantId],
      );
      const previousThreshold = Number(before.rows[0]?.n ?? 0);
      const hadUpgrade = before.rows[0]?.hadUpgrade === true;
      const previousCycleThreshold = Number(before.rows[0]?.cycleThreshold ?? 10) || 10;

      // Retire the running tiers — every active STANDARD and UPGRADE row. Per-card
      // overrides are inactive and are deliberately not matched here.
      await c.query(
        `UPDATE merchant.loyalty_reward SET active = false, updated_at = now()
         WHERE merchant_id = $1::uuid AND active = true AND type = 'stamps_free_item'
           AND kind IN ('standard','upgrade')`,
        [merchantId],
      );

      const standard = insert('standard');
      const { rows } = await c.query<Row>(standard.text, [
        merchantId,
        standard.kind,
        data.visitsRequired,
        data.rewardName,
        data.rewardDescription,
        data.rewardCostCentavos,
      ]);

      if (data.upgrade) {
        const upgrade = insert('upgrade');
        await c.query(upgrade.text, [
          merchantId,
          upgrade.kind,
          data.upgrade.visitsRequired,
          data.upgrade.rewardName,
          data.upgrade.rewardDescription,
          data.upgrade.rewardCostCentavos,
        ]);

        // Switching a ladder ON: every reward banked so far was earned under the
        // single standard threshold, so it must keep being handed over as the
        // standard reward — not the new upper tier the cycle banks from now on.
        // Re-tagging on a later OFF→ON flip is right too: while the ladder was off
        // every banked reward was, again, the standard one.
        if (!hadUpgrade && previousThreshold > 0) {
          // pending_rewards, derived the way LOYALTY_CARD_STATE_SQL derives it:
          // rewards earned under the threshold that was in force, minus the ones
          // already handed over. umi-cash read this off a cache column; build-v3 has
          // no cache, so it is computed here.
          await c.query(
            `UPDATE merchant.loyalty_card ca
                SET pending_tier1 = d.pending, updated_at = now()
               FROM (
                 SELECT c.id,
                        COALESCE((SELECT SUM(v.stamps) FROM merchant.loyalty_visit v
                                   WHERE v.merchant_id = c.merchant_id AND v.card_id = c.id), 0)::int
                          / $2::int
                        - (SELECT COUNT(*) FROM merchant.loyalty_redemption r
                            WHERE r.merchant_id = c.merchant_id AND r.card_id = c.id
                              AND r.reverted_at IS NULL) AS pending
                   FROM merchant.loyalty_card c
                  WHERE c.merchant_id = $1::uuid
               ) AS d
              WHERE ca.merchant_id = $1::uuid AND ca.id = d.id AND d.pending > 0
                AND NOT EXISTS(SELECT 1 FROM merchant.loyalty_reward_policy rp WHERE rp.merchant_id=ca.merchant_id AND rp.mode='single_cycle')`,
            [merchantId, previousThreshold],
          );
        }
      }

      // RE-ANCHOR EVERY CARD to keep its cycle position across the new threshold.
      // Without this, a card sitting at 8/10 would silently become 8/9 the moment the
      // café renames its reward — and then complete a cycle it had not earned. The
      // position is preserved by moving the anchor to "where this cycle would have
      // started under the new threshold"; `rewards_earned` does not move, because how
      // many cycles a card has completed is history, not arithmetic.
      const nextThreshold = Number(data.upgrade?.visitsRequired ?? data.visitsRequired) || 1;
      await c.query(
        `UPDATE merchant.loyalty_card ca
            SET cycle_anchor = MOD(
                  GREATEST(
                    0,
                    d.total - MOD(GREATEST(0, d.total - ca.cycle_anchor), $2::int)
                  ),
                  $3::int
                ),
                updated_at = now()
           FROM (
             SELECT c.id,
                    COALESCE((SELECT SUM(v.stamps) FROM merchant.loyalty_visit v
                               WHERE v.merchant_id = c.merchant_id AND v.card_id = c.id), 0)::int
                      AS total
               FROM merchant.loyalty_card c
              WHERE c.merchant_id = $1::uuid
           ) AS d
          WHERE ca.merchant_id = $1::uuid AND ca.id = d.id
            AND NOT EXISTS(SELECT 1 FROM merchant.loyalty_reward_policy rp WHERE rp.merchant_id=ca.merchant_id AND rp.mode='single_cycle')`,
        [merchantId, Math.max(1, previousCycleThreshold), Math.max(1, nextThreshold)],
      );

      if (data.policy) {
        await this.upsertRewardPolicy(merchantId, data.policy, c);
      }

      return {
        ...rows[0],
        rewardCostCentavos: Number(rows[0]?.rewardCostCentavos ?? 0),
      };
    };
    return client ? work(client) : this.pg.withMerchant(work);
  }

  async giftCards(
    merchantId: string,
    limit: number,
    skip: number,
  ): Promise<{ rows: Row[]; total: number }> {
    return this.pg.withMerchant(async (c) => {
      const rows = (
        await c.query<Row>(
          `SELECT id::text, masked_code AS code,
                  amount_cents AS "amountCentavos", sender_name AS "senderName",
                  recipient_name AS "recipientName", recipient_email AS "recipientEmail",
                  recipient_phone AS "recipientPhone", message,
                  (redeemed_at IS NOT NULL) AS "isRedeemed",
                  redeemed_at AS "redeemedAt", expires_at AS "expiresAt", created_at AS "createdAt"
           FROM merchant.loyalty_gift_card
           WHERE merchant_id = $1::uuid
           ORDER BY created_at DESC
           LIMIT $2 OFFSET $3`,
          [merchantId, limit, skip],
        )
      ).rows;
      const total = (
        await c.query<Row>(
          `SELECT count(*)::int AS n FROM merchant.loyalty_gift_card WHERE merchant_id = $1::uuid`,
          [merchantId],
        )
      ).rows[0]?.n;
      return { rows, total: Number(total ?? 0) };
    });
  }

  /**
   * One customer, for the staff detail screen. The identity spine holds the
   * phone and the email — `merchant.customer` carries neither — and the same
   * primary-then-newest rule the list uses picks which one to show.
   *
   * The card is the customer's ACTIVE card, newest first. A customer with no
   * card reads as not found: umi-cash answers `Cliente no encontrado` for both,
   * because a customer without a card has nothing this screen can show.
   */
  async adminCustomerDetail(merchantId: string, customerId: string): Promise<Row | null> {
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<Row>(
        `SELECT cu.id::text AS id, cu.name, cu.birthday, cu.created_at AS "createdAt",
                cu.device, cu.os,
                c.id::text AS "cardId", c.card_number AS "cardNumber",
                c.created_at AS "cardCreatedAt",
                (SELECT ct.normalized_value FROM merchant.contact ct
                   JOIN umi.channel_type ch ON ch.id = ct.channel_id
                  WHERE ct.merchant_id = cu.merchant_id AND ct.customer_id = cu.id
                    AND ch.key IN ('phone', 'whatsapp', 'sms')
                  ORDER BY ct.is_primary DESC, ct.updated_at DESC LIMIT 1) AS phone,
                (SELECT ct.normalized_value FROM merchant.contact ct
                   JOIN umi.channel_type ch ON ch.id = ct.channel_id
                  WHERE ct.merchant_id = cu.merchant_id AND ct.customer_id = cu.id
                    AND ch.key = 'email'
                  ORDER BY ct.is_primary DESC, ct.updated_at DESC LIMIT 1) AS email
           FROM merchant.customer cu
           JOIN merchant.loyalty_card c
             ON c.merchant_id = cu.merchant_id AND c.customer_id = cu.id AND c.status = 'active'
        LEFT JOIN LATERAL merchant.loyalty_reward_card_state(c.merchant_id,c.id) rs ON true
          WHERE cu.merchant_id = $1::uuid AND cu.id = $2::uuid
          ORDER BY c.created_at DESC
          LIMIT 1`,
        [merchantId, customerId],
      ),
    );
    return rows[0] ?? null;
  }

  /**
   * What she has spent here, and what she has loaded.
   *
   * Spend is stored as a NEGATIVE delta, so it is summed as an absolute value —
   * the screen shows "lifetime value", not "how far the balance fell".
   */
  async cardMoneyTotals(merchantId: string, cardId: string): Promise<Row> {
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<Row>(
        `SELECT COALESCE(sum(abs(delta)) FILTER (WHERE reason = 'purchase'), 0)::bigint AS "ltvCentavos",
                COALESCE(sum(delta)      FILTER (WHERE reason = 'topup'),    0)::bigint AS "topupCentavos"
           FROM merchant.loyalty_stored_value_ledger
          WHERE merchant_id = $1::uuid AND card_id = $2::uuid`,
        [merchantId, cardId],
      ),
    );
    return rows[0] ?? { ltvCentavos: 0, topupCentavos: 0 };
  }

  /**
   * This card's canjes: the count, and the most recent `limit` of them.
   *
   * BOTH, from one place, because the detail screen shows a footer when the list
   * is shorter than the count ("y N más") — two queries that disagree make that
   * footer lie. Reverted canjes are INCLUDED: a reversal is an audit fact, and the
   * row stays in the bitácora with its `revertedAt` set.
   */
  async cardRedemptions(
    merchantId: string,
    cardId: string,
    limit: number,
  ): Promise<{ total: number; rows: Row[] }> {
    return this.pg.withMerchant(async (c) => {
      const [rows, count] = await Promise.all([
        c.query<Row>(
          // `note` is always null: build-v3's loyalty_redemption has no note column.
          // Only ONE row in production ever carried one — the early cash-out marker
          // ("Canje anticipado con 7/9 visitas") — and carrying it is part of the
          // cycle-anchor work in REGISTER_FLIP_PARITY.md, not a string this reader
          // can invent. The key stays so the frozen client's shape is intact.
          `SELECT id::text AS id, occurred_at AS "redeemedAt", NULL::text AS note,
                  reverted_at AS "revertedAt"
             FROM merchant.loyalty_redemption
            WHERE merchant_id = $1::uuid AND card_id = $2::uuid
            ORDER BY occurred_at DESC
            LIMIT $3`,
          [merchantId, cardId, limit],
        ),
        c.query<Row>(
          `SELECT count(*)::int AS n FROM merchant.loyalty_redemption
            WHERE merchant_id = $1::uuid AND card_id = $2::uuid`,
          [merchantId, cardId],
        ),
      ]);
      return { total: Number(count.rows[0]?.n ?? 0), rows: rows.rows };
    });
  }

  /**
   * Every customer at this cafe, for the CSV. Same projection as the list — no
   * paging, no search, and the registration date already rendered in the cafe's
   * own timezone.
   *
   * FORMATTED IN SQL on purpose. `toLocaleDateString('es-MX')` in Node renders
   * against the SERVER's clock, so a card created late in the evening in Mexico
   * City exports with the next day's date. `AT TIME ZONE` puts the date in the
   * zone the cafe actually keeps, and `FMDD/FMMM/YYYY` is the unpadded d/m/yyyy
   * that es-MX produces.
   */
  async adminExportRows(merchantId: string, timezone: string): Promise<Row[]> {
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<Row>(
        `WITH ${CUST_CTE}, vr_n AS (SELECT n FROM vr)
         SELECT name, phone, email, card_number AS "cardNumber",
                balance_cents AS "balanceCentavos",
                total_visits AS "totalVisits",
                COALESCE(visits_this_cycle,0)
                                                                        AS "visitsThisCycle",
                COALESCE(pending_rewards,0)         AS "pendingRewards",
                reward_policy,accumulation_policy,require_receipt_on_redeem,reward_expiry_days,next_reward_expires_at,legacy_pending_rewards,
                cycle_reward_available,visit_blocked_reason,available_rewards,merchant_timezone,
                to_char(created_at AT TIME ZONE $2, 'FMDD/FMMM/YYYY')    AS "registeredOn"
           FROM cust
          ORDER BY created_at DESC`,
        [merchantId, timezone],
      ),
    );
    return rows;
  }
}
