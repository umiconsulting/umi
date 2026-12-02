import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/config.schema';
import { PgService } from '../database/pg.service';
import { LOYALTY_CARD_STATE_SQL } from './card-state.sql';

/**
 * A STAMP HAS A MAGNITUDE — proven against a real database.
 *
 * `merchant.loyalty_visit` is one row per INTERACTION, and an interaction can be
 * worth up to 50 stamps: the "Agregar sellos" catch-up path credits a customer
 * who arrived from an external loyalty system. Reward maths must therefore read
 * `sum(stamps)`, never `count(*)`.
 *
 * The bug this file exists to prevent already happened, and it is invisible from
 * every direction that normally reports one:
 *
 *   - The customer keeps a card that opens and scans. Only the NUMBER is short.
 *   - `reconcile_v3.sql` balanced, because the backfill invented synthetic rows
 *     to make `count(*)` match the stamp total it had just discarded.
 *   - Measured cost: 18 Kalala customers, 87 stamps, worst card 20 -> 5.
 *
 * A unit test cannot catch it. The formula is SQL, the defect is in what the SQL
 * counts, and a mocked repository returns whatever the mock was told to return.
 * `cash-write.service.spec.ts` mocks the repository and stayed green throughout.
 *
 * WHAT THE ANCHORS ADD (79_cycle_anchor.sql). `visits_this_cycle` is still read off
 * the stamp SUM, and the two magnitude cases below are still the point of this file.
 * But a cycle can start somewhere other than a multiple of the threshold, and a
 * COMPLETED cycle left no row anywhere, so the numerator of `pending_rewards` is now
 * the card's `rewards_earned` anchor rather than `sum / threshold`. The cases that
 * need a completed cycle therefore SET the anchor the scan would have written, and
 * the ones at the end pin the two shapes that motivated the column: an early
 * cash-out (a non-zero anchor) and a canje that consumed the cycle, not a reward.
 *
 * Self-seeding, so it runs against any build-v3 database — including the pristine
 * one CI builds. Every row it writes is removed in afterAll.
 *
 *   PGPORT=5233 DATABASE_URL_APP=... DATABASE_URL_WORKER=... \
 *     npx vitest run --config vitest.integration.config.ts loyalty-stamps
 */

const APP_DSN =
  process.env.DATABASE_URL_APP ??
  'postgresql://api_login:harness_api@127.0.0.1:5233/umi_backfill_v3';
const WORKER_DSN =
  process.env.DATABASE_URL_WORKER ??
  'postgresql://worker_login:harness_worker@127.0.0.1:5233/umi_backfill_v3';

function makeConfig(): ConfigService<AppConfig, true> {
  const env: Record<string, string | undefined> = {
    DATABASE_URL_APP: APP_DSN,
    DATABASE_URL_WORKER: WORKER_DSN,
    PGSSLROOTCERT: undefined,
  };
  return { get: (k: string) => env[k] } as unknown as ConfigService<AppConfig, true>;
}

const MERCHANT = '9f000000-0000-4000-8000-0000000000a1';
const CUSTOMER = '9f000000-0000-4000-8000-0000000000a2';
const CARD = '9f000000-0000-4000-8000-0000000000a3';
/** The cafe needs 10 stamps for one reward. This keeps the arithmetic legible. */
const STAMPS_PER_REWARD = 10;

/**
 * ⚠ `total_visits` CARRIES A KNOWN LIE, and it is kept on purpose.
 *
 * The field holds SUM(stamps), so it is a stamp count, not a visit count.
 * BACKFILL_METHODOLOGY.md finding L3 says to name it `total_stamps`, because
 * "prod's column name was the original lie". The rename is correct and is NOT
 * done here: the name crosses into 10+ files in umi-cash, and umi-cash is
 * frozen. The DDL comment on merchant.loyalty_visit carries the correction.
 */
interface CardState {
  total_visits: number;
  visits_this_cycle: number;
  pending_rewards: number;
  visits_required: number;
  cycle_anchor: number;
  rewards_earned: number;
}

describe('loyalty stamps · a row is not a magnitude', () => {
  let pg: PgService;

  beforeAll(async () => {
    pg = new PgService(makeConfig());
    await pg.onModuleInit();

    await pg.query(`DELETE FROM merchant.merchant WHERE id = $1::uuid`, [MERCHANT]);
    await pg.query(
      `INSERT INTO merchant.merchant (id, name, handle) VALUES ($1::uuid, 'Stamp Test', 'stamptest')`,
      [MERCHANT],
    );
    await pg.query(
      `INSERT INTO merchant.customer (id, merchant_id, name) VALUES ($1::uuid, $2::uuid, 'Ana')`,
      [CUSTOMER, MERCHANT],
    );
    await pg.query(
      `INSERT INTO merchant.loyalty_card (id, merchant_id, customer_id, card_number)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'STAMP-1')`,
      [CARD, MERCHANT, CUSTOMER],
    );
    await pg.query(
      `INSERT INTO merchant.loyalty_reward (merchant_id, name, type, stamps_required, active)
       VALUES ($1::uuid, 'Café gratis', 'stamps_free_item', $2, true)`,
      [MERCHANT, STAMPS_PER_REWARD],
    );
  });

  afterAll(async () => {
    await pg?.query(`DELETE FROM merchant.merchant WHERE id = $1::uuid`, [MERCHANT]);
    await pg?.onModuleDestroy?.();
  });

  const clearVisits = () =>
    pg.query(`DELETE FROM merchant.loyalty_visit WHERE merchant_id = $1::uuid`, [MERCHANT]);

  /**
   * Put the card back to a clean slate: no visits, no canjes, both anchors at zero
   * (the state a café that never changed a threshold and never cut a card short
   * leaves behind).
   */
  const clearCard = async () => {
    await clearVisits();
    await pg.query(
      `DELETE FROM merchant.loyalty_reward_redemption_link WHERE merchant_id = $1::uuid`,
      [MERCHANT],
    );
    await pg.query(`DELETE FROM merchant.loyalty_reward_entitlement WHERE merchant_id = $1::uuid`, [
      MERCHANT,
    ]);
    await pg.query(`DELETE FROM merchant.loyalty_redemption WHERE merchant_id = $1::uuid`, [
      MERCHANT,
    ]);
    await pg.query(
      `UPDATE merchant.loyalty_card SET cycle_anchor = 0, rewards_earned = 0
        WHERE merchant_id = $1::uuid`,
      [MERCHANT],
    );
  };

  /** What the unified loyalty engine writes when a visit completes a cycle. */
  const earnRewards = async (n: number) => {
    await pg.query(
      `UPDATE merchant.loyalty_card SET rewards_earned = rewards_earned + $2
        WHERE merchant_id = $1::uuid`,
      [MERCHANT, n],
    );
    for (let i = 0; i < n; i++) {
      await pg.query(
        `INSERT INTO merchant.loyalty_reward_entitlement
           (merchant_id, card_id, source, eligible_at, expires_at, tier,
            base_reward_id, top_reward_id, base_visits_required, top_visits_required)
         SELECT $1::uuid, $2::uuid, 'earned', clock_timestamp(), NULL, 'top',
                id, id, stamps_required, stamps_required
           FROM merchant.loyalty_reward
          WHERE merchant_id = $1::uuid AND active = true
          LIMIT 1`,
        [MERCHANT, CARD],
      );
    }
  };

  const addVisit = (stamps: number, source = 'scan') =>
    pg.query(
      `INSERT INTO merchant.loyalty_visit (merchant_id, card_id, source, stamps)
       VALUES ($1::uuid, $2::uuid, $3, $4)`,
      [MERCHANT, CARD, source, stamps],
    );

  const state = async (): Promise<CardState> => {
    const { rows } = await pg.query<CardState>(LOYALTY_CARD_STATE_SQL, [MERCHANT, CARD]);
    return rows[0];
  };

  it('a scan defaults to one stamp, so nothing about the ordinary path changed', async () => {
    await clearCard();
    await addVisit(1);
    await addVisit(1);
    await addVisit(1);
    const s = await state();
    expect(s.total_visits).toBe(3);
    expect(s.visits_this_cycle).toBe(3);
    expect(s.pending_rewards).toBe(0);
  });

  it('THE REGRESSION · one bulk credit of 9 is worth 9 stamps, not 1', async () => {
    await clearCard();
    await addVisit(1);
    await addVisit(9, 'manual_bulk');
    // The credit crossed the threshold, so the scan (or the bulk path) wrote the
    // anchor. Without this line the position below is right and the reward is not —
    // which is the whole reason `rewards_earned` is stored.
    await earnRewards(1);

    const s = await state();
    // count(*) would say 2 here, and that is exactly the defect: a customer who
    // was credited 9 stamps for her migrated card would see 2.
    expect(s.total_visits).toBe(10);
    expect(s.visits_this_cycle).toBe(0); // 10 % 10
    expect(s.pending_rewards).toBe(1); // she has earned the reward
    expect(s.rewards_earned).toBe(1);
  });

  it('the worst measured card · 20 stamps must not read as 5', async () => {
    await clearCard();
    // The shape that cost the real customer: four interactions, one of them a
    // large catch-up. count(*) = 5, sum(stamps) = 20.
    await addVisit(1);
    await addVisit(1);
    await addVisit(1);
    await addVisit(1);
    await addVisit(16, 'manual_bulk');
    await earnRewards(2);

    const s = await state();
    expect(s.total_visits).toBe(20);
    expect(s.pending_rewards).toBe(2);
    // And the interaction count is still available and still true.
    const { rows } = await pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM merchant.loyalty_visit
        WHERE merchant_id = $1::uuid AND card_id = $2::uuid`,
      [MERCHANT, CARD],
    );
    expect(rows[0].n).toBe(5);
  });

  it('a card with no visits reads 0, not NULL', async () => {
    await clearCard();
    const s = await state();
    expect(s.total_visits).toBe(0);
    expect(s.pending_rewards).toBe(0);
    expect(s.visits_this_cycle).toBe(0);
  });

  /**
   * THE SHAPES THE ANCHORS EXIST FOR.
   *
   * Both were measured on production before the columns were written: an early
   * cash-out makes the position stop being a modulo of the threshold, and a moved
   * threshold leaves the next cycle starting where the old one left off. In each
   * case the plain `sum % threshold` reads a different number than the till did.
   */
  it('an early cash-out · the cycle restarts where the card was torn off', async () => {
    await clearCard();
    // 7 stamps toward a 10-stamp cycle, then the barista hands over the lower tier
    // and tears the card off. umi-cash read 0/10 afterwards and so must this.
    await addVisit(7);
    await pg.query(
      `UPDATE merchant.loyalty_card SET cycle_anchor = 7 WHERE merchant_id = $1::uuid`,
      [MERCHANT],
    );

    const s = await state();
    expect(s.total_visits).toBe(7);
    expect(s.visits_this_cycle).toBe(0); // NOT 7
    expect(s.pending_rewards).toBe(0); // and no reward was consumed

    // Two more visits put her at 2/10, not at 9/10.
    await addVisit(1);
    await addVisit(1);
    expect((await state()).visits_this_cycle).toBe(2);
  });

  it('the early cash-out canje does not count against pending_rewards', async () => {
    await clearCard();
    await addVisit(7);
    await pg.query(
      `UPDATE merchant.loyalty_card SET cycle_anchor = 7 WHERE merchant_id = $1::uuid`,
      [MERCHANT],
    );
    await pg.query(
      `INSERT INTO merchant.loyalty_redemption
         (merchant_id, card_id, reason, cycle_reset)
       VALUES ($1::uuid, $2::uuid, 'stamps', true)`,
      [MERCHANT, CARD],
    );

    // The same row WITHOUT the flag would have charged her a banked reward, which is
    // the defect the flag exists to prevent: `pending_rewards` would read −1 and the
    // next visit she earned would be swallowed.
    const s = await state();
    expect(s.pending_rewards).toBe(0);
  });

  it('a reverted canje hands the reward back without a counter write', async () => {
    await clearCard();
    await addVisit(10);
    await earnRewards(1);
    const ent = (
      await pg.query<{ id: string }>(
        `SELECT id::text FROM merchant.loyalty_reward_entitlement WHERE merchant_id = $1::uuid LIMIT 1`,
        [MERCHANT],
      )
    ).rows[0].id;
    const red = (
      await pg.query<{ id: string }>(
        `INSERT INTO merchant.loyalty_redemption (merchant_id, card_id, reason)
         VALUES ($1::uuid, $2::uuid, 'stamps') RETURNING id::text`,
        [MERCHANT, CARD],
      )
    ).rows[0].id;
    await pg.query(
      `INSERT INTO merchant.loyalty_reward_redemption_link
         (merchant_id, redemption_id, entitlement_id, claimed_tier, stamps_consumed)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'top', 0)`,
      [MERCHANT, red, ent],
    );
    await pg.query(
      `UPDATE merchant.loyalty_reward_entitlement SET redeemed_at = now()
        WHERE merchant_id = $1::uuid AND id = $2::uuid`,
      [MERCHANT, ent],
    );
    expect((await state()).pending_rewards).toBe(0);

    await pg.query(
      `UPDATE merchant.loyalty_redemption SET reverted_at = now()
        WHERE merchant_id = $1::uuid AND id = $2::uuid`,
      [MERCHANT, red],
    );
    await pg.query(
      `UPDATE merchant.loyalty_reward_entitlement SET redeemed_at = NULL, recovery = true, recovery_tier = 'top'
        WHERE merchant_id = $1::uuid AND id = $2::uuid`,
      [MERCHANT, ent],
    );
    expect((await state()).pending_rewards).toBe(1);
  });

  it('the CHECK bounds the magnitude · 51 is rejected', async () => {
    await clearVisits();
    await expect(addVisit(51, 'manual_bulk')).rejects.toThrow(/loyalty_visit_stamps_check/);
    await expect(addVisit(0)).rejects.toThrow(/loyalty_visit_stamps_check/);
    // 50 is the documented cap and must still be accepted.
    await expect(addVisit(50, 'manual_bulk')).resolves.toBeDefined();
  });

  it("the source CHECK rejects 'migration' · the fabrication label is gone", async () => {
    await clearVisits();
    await expect(addVisit(1, 'migration')).rejects.toThrow(/loyalty_visit_source_check/);
    await expect(addVisit(1, 'manual_bulk')).resolves.toBeDefined();
  });

  it('a retried catch-up credit is idempotent per merchant', async () => {
    await clearVisits();
    const key = 'catchup-retry-1';
    const insert = () =>
      pg.query(
        `INSERT INTO merchant.loyalty_visit
           (merchant_id, card_id, source, stamps, idempotency_key)
         VALUES ($1::uuid, $2::uuid, 'manual_bulk', 5, $3)`,
        [MERCHANT, CARD, key],
      );
    await insert();
    // The second attempt is the retry, and it must not credit another 5 stamps.
    await expect(insert()).rejects.toThrow(/loyalty_visit_idem_uq/);

    const s = await state();
    expect(s.total_visits).toBe(5);
  });

  it('multi_seal_enabled has a typed home, so the bulk gate can be read on build-v3', async () => {
    // The umi-cash endpoint answers 403 when this is off. On build-v3 there is no
    // branding jsonb to read it from, so it must exist as a column or the gate
    // has nowhere to look.
    await pg.query(
      `INSERT INTO merchant.loyalty_program (merchant_id, multi_seal_enabled)
       VALUES ($1::uuid, true)
       ON CONFLICT (merchant_id) DO UPDATE SET multi_seal_enabled = excluded.multi_seal_enabled`,
      [MERCHANT],
    );
    const { rows } = await pg.query<{ multi_seal_enabled: boolean }>(
      `SELECT multi_seal_enabled FROM merchant.loyalty_program WHERE merchant_id = $1::uuid`,
      [MERCHANT],
    );
    expect(rows[0].multi_seal_enabled).toBe(true);
  });
});
