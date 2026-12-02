import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PgService } from '../../shared/database/pg.service';
import {
  EFFECTIVE_VISITS_REQUIRED_SQL,
  BASE_REWARD_BLOCKED_BY_HISTORY_SQL,
  type LoyaltyCardState,
} from '../../shared/loyalty/card-state.sql';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export type WalletTxnType = 'topup' | 'purchase' | 'adjustment' | 'gift_card_redeem';

export interface WalletDelta {
  merchantId: string;
  cardId: string;
  /** signed centavos: positive = credit, negative = debit */
  deltaCents: number;
  type: WalletTxnType;
  idempotencyKey: string;
  reason?: string;
  staffMemberId?: string | null;
  description?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
}

export interface CardRow extends LoyaltyCardState {
  id: string;
  customer_id: string | null;
  card_number: string;
  balance_cents: number;
  total_visits: number;
  visits_this_cycle: number;
  pending_rewards: number;
  /** Banked rewards owed as the LOWER tier of the café's ladder (see card-state.sql.ts). */
  pending_tier1: number;
  /** Lifetime stamps at which the current cycle began (79_cycle_anchor.sql). */
  cycle_anchor: number;
  /** Cycles this card has completed in its life — the numerator of pending_rewards. */
  rewards_earned: number;
  qr_token: string | null;
  person_id: string | null;
  display_name: string | null;
  normalized_email: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Customer-facing cash writes on the canonical `merchant.*` schema. Money moves
 * ONLY through `applyWalletDelta`, which appends to the insert-only
 * `merchant.loyalty_stored_value_ledger` (idempotency_key + UNIQUE(merchant_id, idempotency_key)
 * make retries safe) — there is NO balance cache to keep in sync. Balance is
 * always `SUM(card_ledger.delta)`; visit/reward counts derive from
 * `merchant.loyalty_visit` / `merchant.loyalty_redemption` (identity-only card).
 */
@Injectable()
export class CashWriteRepository {
  constructor(private readonly pg: PgService) {}

  /** The operational staff row for the authed login (audit attribution). */
  async getStaffMemberId(merchantId: string, userId: string): Promise<string | null> {
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<{ id: string }>(
        `SELECT id::text AS id FROM merchant.staff
         WHERE merchant_id = $1::uuid AND user_id = $2::uuid AND status = 'active'
         LIMIT 1`,
        [merchantId, userId],
      ),
    );
    return rows[0]?.id ?? null;
  }

  /**
   * The customer id behind the authed principal (self-card guard). In build-v3 the
   * umi-cash session `sub` IS the `merchant.customer.id` (customer-session.service:
   * principal_type='person'), so "the person" is just that id — there is no
   * `contact_id` indirection (build-v2 had one; build-v3's customer does not, which
   * is why the earlier `customer.contact_id` guard could never resolve). `findCard`
   * exposes the card owner as the same `customer_id`, and the guard compares the two.
   * A staff `userId` (a `umi.user.id`) matches no customer row → null → not-self.
   */
  async getUserPersonId(userId: string): Promise<string | null> {
    const { rows } = await this.pg.query<{ id: string }>(
      `SELECT id::text AS id FROM merchant.customer WHERE id = $1::uuid LIMIT 1`,
      [userId],
    );
    return rows[0]?.id ?? null;
  }

  /**
   * Find a card by uuid id or card_number, scoped to merchant, with its owner and
   * DERIVED loyalty state (balance = SUM(card_ledger); visits = COUNT(visit);
   * cycle/pending computed against the active reward_rule threshold).
   */
  async findCard(merchantId: string, identifier: string): Promise<CardRow | null> {
    const isUuid = UUID_RE.test(identifier);
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<CardRow>(
        `WITH vr AS (
           SELECT COALESCE(${EFFECTIVE_VISITS_REQUIRED_SQL}, 10) AS n
         )
         SELECT c.id::text, c.customer_id::text, c.card_number, c.qr_token,
                agg.balance_cents::int                                   AS balance_cents,
                agg.total_visits::int                                    AS total_visits,
                rs.visits_this_cycle,
                rs.pending_rewards,
                c.pending_tier1, c.cycle_anchor, c.rewards_earned, rs.visits_required,
                rs.reward_policy,
                COALESCE(lp.accumulation_policy, CASE WHEN rs.reward_policy='single_cycle' THEN 'block_at_cap' ELSE 'accumulate' END) AS accumulation_policy,
                COALESCE(lp.require_receipt_on_redeem, rs.reward_policy='single_cycle') AS require_receipt_on_redeem,
                rs.reward_expiry_days,rs.next_reward_expires_at,rs.legacy_pending_rewards,
                rs.cycle_reward_available,rs.visit_blocked_reason,rs.available_rewards,rs.merchant_timezone,
                rs.reward_name,rs.base_reward_name,rs.base_visits_required,
                ${BASE_REWARD_BLOCKED_BY_HISTORY_SQL} AS base_reward_blocked_by_history,
                cu.id::text                                              AS person_id,
                cu.name                                                  AS display_name,
                NULL::text                                               AS normalized_email
                -- email reachability lives in merchant.contact (channel_type 'email')
         FROM merchant.loyalty_card AS c
         LEFT JOIN merchant.customer AS cu
           ON cu.merchant_id = c.merchant_id AND cu.id = c.customer_id
         LEFT JOIN merchant.loyalty_reward_policy lp
           ON lp.merchant_id = c.merchant_id
         CROSS JOIN vr
         CROSS JOIN LATERAL merchant.loyalty_reward_card_state(c.merchant_id,c.id) rs
         CROSS JOIN LATERAL (
           SELECT
             (SELECT COALESCE(SUM(v.stamps), 0) FROM merchant.loyalty_visit v
               WHERE v.merchant_id = c.merchant_id AND v.card_id = c.id)              AS total_visits,
             -- Canjes that still STAND: a reverted one no longer consumes a reward,
             -- and an early cash-out never did (it consumed the cycle).
             (SELECT COUNT(*) FROM merchant.loyalty_redemption r
               WHERE r.merchant_id = c.merchant_id AND r.card_id = c.id
                 AND r.reverted_at IS NULL AND NOT r.cycle_reset)                     AS redemptions,
             COALESCE((SELECT SUM(l.delta) FROM merchant.loyalty_stored_value_ledger l
               WHERE l.merchant_id = c.merchant_id AND l.card_id = c.id), 0)         AS balance_cents
         ) AS agg
         WHERE c.merchant_id = $1::uuid
           AND (c.card_number = $2 ${isUuid ? 'OR c.id = $2::uuid' : ''})
         LIMIT 1`,
        [merchantId, identifier],
      ),
    );
    return rows[0] ?? null;
  }

  /**
   * Whether this café sells stored value. The public config already reports this
   * flag, so the write path must enforce it too: a client that ignores the hidden
   * button must not be able to load value at a café that turned top-up off.
   *
   * A missing loyalty program is a strict `false`. The column defaults to false in
   * `db/20_merchant.sql`, and the safe default for money is "do not accept it".
   */
  async topupEnabled(merchantId: string): Promise<boolean> {
    const { rows } = await this.pg.withMerchant((c) =>
      c.query<{ enabled: boolean }>(
        `SELECT COALESCE(lp.topup_enabled, false) AS enabled
           FROM merchant.merchant AS m
           LEFT JOIN merchant.loyalty_program AS lp ON lp.merchant_id = m.id
          WHERE m.id = $1::uuid
          LIMIT 1`,
        [merchantId],
      ),
    );
    return rows[0]?.enabled === true;
  }

  /** Today's top-up aggregates for the anti-fraud limits (from the ledger). */
  async topupGuards(
    merchantId: string,
    cardId: string,
    staffMemberId: string | null,
    dayStart: Date,
  ): Promise<{ staffSum: number; cardSum: number; cardCount: number }> {
    return this.pg.withMerchant(async (c) => {
      const staff = staffMemberId
        ? (
            await c.query<Row>(
              `SELECT COALESCE(sum(delta),0)::bigint AS s
               FROM merchant.loyalty_stored_value_ledger
               WHERE merchant_id=$1::uuid AND staff_id=$2::uuid AND reason='topup' AND created_at>=$3`,
              [merchantId, staffMemberId, dayStart],
            )
          ).rows[0].s
        : 0;
      const card = (
        await c.query<Row>(
          `SELECT COALESCE(sum(delta),0)::bigint AS s, count(*)::int AS n
           FROM merchant.loyalty_stored_value_ledger
           WHERE merchant_id=$1::uuid AND card_id=$2::uuid AND reason='topup' AND created_at>=$3`,
          [merchantId, cardId, dayStart],
        )
      ).rows[0];
      return {
        staffSum: Number(staff),
        cardSum: Number(card.s),
        cardCount: Number(card.n),
      };
    });
  }

  /**
   * Append a wallet delta on an existing transaction client; returns new balance.
   * Insert-only: writes ONE card_ledger row; balance is SUM(delta), never cached.
   */
  private async applyWalletDelta(c: PoolClient, d: WalletDelta): Promise<number> {
    await c.query("SELECT set_config('app.current_merchant',$1,true)", [d.merchantId]);
    const ledger = await c.query(
      // Every parameter inside jsonb_build_object is cast: Postgres cannot infer a
      // bare parameter's type from a variadic "any" argument list, and PREPARE
      // (sql-preflight) fails on it exactly as the live call does.
      `SELECT merchant.append_stored_value_fact($1::uuid,$2::uuid,jsonb_build_object(
        'staffId',$3::text,'delta',$4::bigint,'reason',$5::text,'externalRef',$6::text,
        'idempotencyKey',$7::text,'sourceType','umi_cash'))`,
      [
        d.merchantId,
        d.cardId,
        d.staffMemberId ?? null,
        d.deltaCents,
        d.reason ?? d.type,
        // external_ref = the payment ref (e.g. Zettle uuid). The old source_type
        // discriminator is dropped: 'zettle' vs 'manual' is implied by whether
        // external_ref is present, and `reason` already carries topup/purchase/etc.
        d.sourceId ?? null,
        d.idempotencyKey,
      ],
    );
    // Whether newly inserted or an idempotent replay, the balance is the current
    // SUM — no wallet_transactions / balances / cards.balance_cents to reconcile.
    const { rows } = await c.query<Row>(
      `SELECT COALESCE(sum(delta),0)::int AS balance
       FROM merchant.loyalty_stored_value_ledger WHERE merchant_id=$1::uuid AND card_id=$2::uuid`,
      [d.merchantId, d.cardId],
    );
    void ledger;
    return Number(rows[0].balance);
  }

  /** Credit a wallet in its own transaction (top-up). */
  creditWallet(d: WalletDelta): Promise<number> {
    return this.pg.withMerchant((c) => this.applyWalletDelta(c, d));
  }

  /** Debit for a purchase: lock the card, check balance, debit, rotate QR. */
  async purchase(d: WalletDelta & { amountCents: number; newQrToken: string }): Promise<number> {
    return this.pg.withMerchant(async (c) => {
      // Lock the card row so concurrent purchases on the same card serialize.
      const locked = await c.query<Row>(
        `SELECT id FROM merchant.loyalty_card
         WHERE merchant_id=$1::uuid AND id=$2::uuid FOR UPDATE`,
        [d.merchantId, d.cardId],
      );
      if (!locked.rows[0]) throw new CardNotFoundError();

      // Idempotent replay: if this idempotencyKey already produced a ledger row the
      // debit already committed. Return the current balance WITHOUT re-checking funds
      // (a later spend could drop the balance below amountCents and throw a false
      // InsufficientBalanceError on a retry) or re-rotating qr_token (which would
      // invalidate the QR the original call already issued).
      const replay = await c.query<Row>(
        `SELECT 1 AS balance FROM merchant.loyalty_stored_value_ledger
         WHERE merchant_id=$1::uuid AND idempotency_key=$2 LIMIT 1`,
        [d.merchantId, d.idempotencyKey],
      );
      if (replay.rows[0]) {
        const { rows } = await c.query<Row>(
          `SELECT COALESCE(sum(delta),0)::int AS balance
           FROM merchant.loyalty_stored_value_ledger WHERE merchant_id=$1::uuid AND card_id=$2::uuid`,
          [d.merchantId, d.cardId],
        );
        return Number(rows[0].balance);
      }

      const available = Number(
        (
          await c.query<Row>(
            `SELECT COALESCE(sum(delta),0)::int AS balance
             FROM merchant.loyalty_stored_value_ledger WHERE merchant_id=$1::uuid AND card_id=$2::uuid`,
            [d.merchantId, d.cardId],
          )
        ).rows[0].balance,
      );
      if (available < d.amountCents) throw new InsufficientBalanceError(available);

      const balance = await this.applyWalletDelta(c, d);
      await c.query(
        `UPDATE merchant.loyalty_card SET qr_token=$3, qr_issued_at=now()
         WHERE merchant_id=$1::uuid AND id=$2::uuid`,
        [d.merchantId, d.cardId, d.newQrToken],
      );
      return balance;
    });
  }

  /** Insert a gift card + seed its ledger (+amount). Throws on code collision (23505). */
  async insertGiftCard(input: {
    merchantId: string;
    code: string;
    amountCents: number;
    staffMemberId: string | null;
    senderName: string | null;
    message: string | null;
    recipientEmail: string | null;
    recipientPhone: string | null;
    recipientName: string | null;
  }): Promise<{ id: string; code: string; amount_cents: number }> {
    return this.pg.withMerchant(async (c) => {
      const { rows } = await c.query<{ id: string; amount_cents: number }>(
        // The code is bearer value. Store only its digest and a display-safe suffix.
        // Remaining value = SUM(gift_card_ledger.delta); amount_cents is face value.
        `INSERT INTO merchant.loyalty_gift_card
           (merchant_id, code_hash, masked_code, amount_cents, created_by_staff_id,
            sender_name, message, recipient_email, recipient_phone, recipient_name)
         VALUES ($1::uuid, extensions.digest($2, 'sha256'), '••••-' || right($2, 4),
                 $3, $4::uuid, $5, $6, $7, $8, $9)
         RETURNING id::text, amount_cents`,
        [
          input.merchantId,
          input.code,
          input.amountCents,
          input.staffMemberId,
          input.senderName,
          input.message,
          input.recipientEmail,
          input.recipientPhone,
          input.recipientName,
        ],
      );
      const gc = { ...rows[0], code: input.code };
      await c.query(
        // 'load' is the Build v3 issue event. The runtime integration test executes
        // this call because PREPARE cannot evaluate a CHECK constraint.
        //
        // Through the fact function, not a direct INSERT: since the UmiPOS integration
        // every value-ledger write goes through one SECURITY DEFINER boundary (90_rls
        // revokes api's DML on the four ledgers), and the register is no exception.
        // The row is the same one — delta, reason, source, idempotency key — and the
        // ledger's prepare trigger derives the POS fact columns from it.
        `SELECT merchant.append_gift_card_fact($1::uuid, $2::uuid, jsonb_build_object(
           'delta', $3::bigint, 'reason', 'load', 'sourceType', 'gift_card',
           'sourceId', $2::text, 'idempotencyKey', $4::text))`,
        [input.merchantId, gc.id, input.amountCents, `giftissue_${gc.id}`],
      );
      return gc;
    });
  }

  /** Minimal-leak gift-card info for the PUBLIC GET (no amount/sender exposure). */
  async giftCardInfo(
    merchantId: string,
    code: string,
  ): Promise<{ code: string; isRedeemed: boolean; hasMessage: boolean } | null> {
    const { rows } = await this.pg.workerTx((c) =>
      c.query<Row>(
        `SELECT masked_code AS code,
                (redeemed_at IS NOT NULL) AS is_redeemed,
                (message IS NOT NULL) AS has_message
         FROM merchant.loyalty_gift_card
         WHERE merchant_id=$1::uuid AND code_hash=extensions.digest($2, 'sha256') LIMIT 1`,
        [merchantId, code],
      ),
    );
    const r = rows[0];
    if (!r) return null;
    return { code: r.code, isRedeemed: r.is_redeemed, hasMessage: r.has_message };
  }

  async findGiftCardByCode(merchantId: string, code: string): Promise<Row | null> {
    const { rows } = await this.pg.workerTx((c) =>
      c.query<Row>(
        `SELECT g.id::text, g.amount_cents, g.sender_name, g.redeemed_at, g.expires_at,
                COALESCE(SUM(l.delta), 0)::bigint AS balance_cents
         FROM merchant.loyalty_gift_card g
         LEFT JOIN merchant.loyalty_gift_card_ledger l
           ON l.merchant_id=g.merchant_id AND l.gift_card_id=g.id
         WHERE g.merchant_id=$1::uuid
           AND g.code_hash=extensions.digest($2, 'sha256')
         GROUP BY g.id
         LIMIT 1`,
        [merchantId, code],
      ),
    );
    return rows[0] ?? null;
  }

  /**
   * Resolve a customer + their card by phone (normalized) or email over the
   * flat identity model: `merchant.contact` → `merchant.customer` →
   * `merchant.loyalty_card` by `customer_id`. Phone matches across the e164 family (a
   * WhatsApp-only contact resolves the same customer); email matches the `email`
   * channel. `personId` is the `merchant.customer.id`.
   */
  async findPersonCard(
    merchantId: string,
    by: { phone?: string; email?: string },
  ): Promise<{ personId: string; displayName: string | null; cardId: string } | null> {
    return this.pg.workerTx(async (c) => {
      let customer: Row | undefined;
      if (by.phone) {
        const norm = (await c.query<Row>(`SELECT merchant.normalize_phone($1) AS n`, [by.phone]))
          .rows[0]?.n;
        if (!norm) return null;
        customer = (
          await c.query<Row>(
            `SELECT cu.id::text AS id, cu.name AS display_name
               FROM merchant.contact ct
               JOIN umi.channel_type ch ON ch.id = ct.channel_id
               JOIN merchant.customer cu ON cu.id = ct.customer_id
              WHERE ct.merchant_id = $1::uuid AND ct.normalized_value = $2
                AND ch.key IN ('phone', 'whatsapp', 'sms')
              ORDER BY ct.is_primary DESC, ct.updated_at DESC LIMIT 1`,
            [merchantId, norm],
          )
        ).rows[0];
      } else if (by.email) {
        customer = (
          await c.query<Row>(
            `SELECT cu.id::text AS id, cu.name AS display_name
               FROM merchant.contact ct
               JOIN umi.channel_type ch ON ch.id = ct.channel_id
               JOIN merchant.customer cu ON cu.id = ct.customer_id
              WHERE ct.merchant_id = $1::uuid AND ct.normalized_value = $2 AND ch.key = 'email'
              ORDER BY ct.is_primary DESC, ct.updated_at DESC LIMIT 1`,
            [merchantId, by.email.trim().toLowerCase()],
          )
        ).rows[0];
      }
      if (!customer) return null;
      const card = (
        await c.query<Row>(
          `SELECT id::text FROM merchant.loyalty_card
            WHERE merchant_id=$1::uuid AND customer_id=$2::uuid AND status='active'
            ORDER BY created_at LIMIT 1`,
          [merchantId, customer.id],
        )
      ).rows[0];
      if (!card) return null;
      return { personId: customer.id, displayName: customer.display_name, cardId: card.id };
    });
  }

  /**
   * Redeem a gift card → credit the recipient's wallet. Atomically claims the
   * card (`redeemed_at IS NULL` guard) so it can't be double-redeemed, then
   * debits the gift ledger and credits the wallet in one transaction.
   */
  async redeemGiftCard(args: {
    merchantId: string;
    giftCardId: string;
    cardId: string;
    amountCents: number;
    senderName: string | null;
  }): Promise<number> {
    return this.pg.workerTx(async (c) => {
      await c.query("SELECT set_config('app.current_merchant',$1,true)", [args.merchantId]);
      const claim = await c.query<Row>(
        `UPDATE merchant.loyalty_gift_card
         SET redeemed_at=now(), redeemed_card_id=$3::uuid
         WHERE merchant_id=$1::uuid AND id=$2::uuid AND redeemed_at IS NULL
         RETURNING id`,
        [args.merchantId, args.giftCardId, args.cardId],
      );
      if (!claim.rows[0]) throw new GiftCardAlreadyRedeemedError();

      await c.query(
        // gift_card_ledger.reason='redeem'; the wallet credit below uses card_ledger
        // reason 'gift_card_redeem' (its own CHECK allows it).
        `SELECT merchant.append_gift_card_fact($1::uuid,$2::uuid,jsonb_build_object(
          'delta',$3::bigint,'reason','redeem','sourceType','loyalty_card','sourceId',$4::text,
          'idempotencyKey',$5::text))`,
        [
          args.merchantId,
          args.giftCardId,
          -args.amountCents,
          args.cardId,
          `giftledger_${args.giftCardId}`,
        ],
      );

      return this.applyWalletDelta(c, {
        merchantId: args.merchantId,
        cardId: args.cardId,
        deltaCents: args.amountCents,
        type: 'gift_card_redeem',
        idempotencyKey: `giftredeem_${args.giftCardId}`,
        sourceType: 'gift_card',
        sourceId: args.giftCardId,
        description: args.senderName
          ? `Tarjeta de regalo de ${args.senderName}`
          : 'Tarjeta de regalo',
      });
    });
  }
}

export class CardNotFoundError extends Error {}
export class InsufficientBalanceError extends Error {
  constructor(public availableCents: number) {
    super('Saldo insuficiente');
  }
}
export class GiftCardAlreadyRedeemedError extends Error {}
