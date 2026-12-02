-- Unified loyalty reward engine (ADR: docs/architecture/loyalty-reward-engine.md):
-- 1. Single entitlement engine on merchant.loyalty_reward_entitlement with nullable
--    expires_at (NULL = never expires) and nullable legacy snapshot text columns
--    (reward names resolve via versioned merchant.loyalty_reward FKs).
-- 2. Three orthogonal merchant policy controls on merchant.loyalty_reward_policy:
--    accumulation_policy ('accumulate' | 'block_at_cap'), expiry_days (NULL | 1..365),
--    and require_receipt_on_redeem (boolean). Keeps legacy `mode` synced.
-- 3. Dynamic 1-tier or 2-tier ladder thresholds (never hardcoded 7/9).
-- 4. One-time idempotent backfill of existing unredeemed stamp rewards as non-expiring
--    entitlements, plus a forward-only single-row merchant.set_loyalty_reward_policy().

DO $$
DECLARE
  con record;
  had_accumulation_policy boolean;
BEGIN
  -- 1. Evolve merchant.loyalty_reward_policy to 3 orthogonal rules.
  SELECT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'merchant'
       AND table_name = 'loyalty_reward_policy'
       AND column_name = 'accumulation_policy'
  ) INTO had_accumulation_policy;

  FOR con IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'merchant.loyalty_reward_policy'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%single_cycle%'
       AND pg_get_constraintdef(oid) ILIKE '%started_at%'
  LOOP
    EXECUTE format(
      'ALTER TABLE merchant.loyalty_reward_policy DROP CONSTRAINT IF EXISTS %I',
      con.conname
    );
  END LOOP;

  ALTER TABLE merchant.loyalty_reward_policy
    ADD COLUMN IF NOT EXISTS accumulation_policy text NOT NULL DEFAULT 'accumulate',
    ADD COLUMN IF NOT EXISTS require_receipt_on_redeem boolean NOT NULL DEFAULT false;

  IF NOT had_accumulation_policy THEN
    UPDATE merchant.loyalty_reward_policy
       SET accumulation_policy = CASE
             WHEN mode = 'single_cycle' THEN 'block_at_cap'
             ELSE 'accumulate'
           END,
           require_receipt_on_redeem = (mode = 'single_cycle');
  END IF;

  -- 2. Relax hardcoded 7/9 and source constraints on entitlement & redemption link.
  FOR con IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'merchant.loyalty_reward_redemption_link'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%stamps_consumed%'
  LOOP
    EXECUTE format(
      'ALTER TABLE merchant.loyalty_reward_redemption_link DROP CONSTRAINT IF EXISTS %I',
      con.conname
    );
  END LOOP;

  FOR con IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'merchant.loyalty_reward_entitlement'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%source%'
       AND pg_get_constraintdef(oid) ILIKE '%legacy%'
  LOOP
    EXECUTE format(
      'ALTER TABLE merchant.loyalty_reward_entitlement DROP CONSTRAINT IF EXISTS %I',
      con.conname
    );
  END LOOP;
END $$;

ALTER TABLE merchant.loyalty_reward_policy
  DROP CONSTRAINT IF EXISTS loyalty_reward_policy_accumulation_policy_check;

ALTER TABLE merchant.loyalty_reward_policy
  ADD CONSTRAINT loyalty_reward_policy_accumulation_policy_check
  CHECK (accumulation_policy IN ('accumulate', 'block_at_cap'));

ALTER TABLE merchant.loyalty_reward_entitlement
  ALTER COLUMN expires_at DROP NOT NULL,
  ALTER COLUMN base_reward_name DROP NOT NULL,
  ALTER COLUMN top_reward_name DROP NOT NULL;

ALTER TABLE merchant.loyalty_reward_entitlement
  DROP CONSTRAINT IF EXISTS loyalty_reward_entitlement_source_check;

ALTER TABLE merchant.loyalty_reward_entitlement
  ADD CONSTRAINT loyalty_reward_entitlement_source_check
  CHECK (source IN ('cycle', 'legacy', 'earned'));

CREATE INDEX IF NOT EXISTS loyalty_reward_due_expiry_idx
  ON merchant.loyalty_reward_entitlement(expires_at)
  WHERE redeemed_at IS NULL AND expired_at IS NULL AND expires_at IS NOT NULL;

ALTER TABLE merchant.loyalty_reward_redemption_link
  DROP CONSTRAINT IF EXISTS loyalty_reward_redemption_link_stamps_consumed_check;

ALTER TABLE merchant.loyalty_reward_redemption_link
  ADD CONSTRAINT loyalty_reward_redemption_link_stamps_consumed_check
  CHECK (stamps_consumed >= 0);

ALTER TABLE merchant.loyalty_reward_redemption_link
  DROP CONSTRAINT IF EXISTS loyalty_reward_claim_anchor_shape;

ALTER TABLE merchant.loyalty_reward_redemption_link
  ADD CONSTRAINT loyalty_reward_claim_anchor_shape
  CHECK (
    (cycle_anchor_before IS NULL) = (cycle_anchor_after IS NULL)
    AND (
      cycle_anchor_before IS NULL
      OR (
        stamps_consumed > 0
        AND cycle_anchor_after = cycle_anchor_before + stamps_consumed
        AND lifetime_total_at_claim >= cycle_anchor_after
      )
    )
    AND (stamps_consumed IS NULL OR claimed_tier IS NOT NULL)
  );

-- Backfill an explicit default policy row for every merchant that has none yet.
INSERT INTO merchant.loyalty_reward_policy (
  merchant_id, mode, accumulation_policy, expiry_days, require_receipt_on_redeem, started_at
)
SELECT m.id, 'accumulate', 'accumulate', NULL, false, NULL
  FROM merchant.merchant m
ON CONFLICT (merchant_id) DO NOTHING;

-- One-time idempotent backfill: materialize every pre-existing unredeemed stamp
-- reward into merchant.loyalty_reward_entitlement with expires_at = NULL so all
-- merchants run on the single unified entitlement engine without losing legacy balances.
DO $$
DECLARE
  ca record;
  std record;
  up record;
  ov record;
  active_redemptions integer;
  open_units integer;
  missing integer;
  base_n integer;
  top_n integer;
  base_id uuid;
  top_id uuid;
  base_fallback text;
  top_fallback text;
  i integer;
BEGIN
  FOR ca IN
    SELECT c.*
      FROM merchant.loyalty_card c
     WHERE c.rewards_earned > 0
     ORDER BY c.merchant_id, c.id
  LOOP
    SELECT count(*)::int INTO active_redemptions
      FROM merchant.loyalty_redemption r
     WHERE r.merchant_id = ca.merchant_id
       AND r.card_id = ca.id
       AND r.reverted_at IS NULL
       AND NOT r.cycle_reset;

    -- Count all unredeemed entitlements (open or already expired) so expired
    -- rewards are never resurrected if this migration is re-run.
    SELECT count(*)::int INTO open_units
      FROM merchant.loyalty_reward_entitlement e
     WHERE e.merchant_id = ca.merchant_id
       AND e.card_id = ca.id
       AND e.redeemed_at IS NULL;

    missing := GREATEST(0, ca.rewards_earned - active_redemptions - open_units);
    IF missing <= 0 THEN
      CONTINUE;
    END IF;

    SELECT * INTO std
      FROM merchant.loyalty_reward
     WHERE merchant_id = ca.merchant_id
       AND active
       AND kind = 'standard'
       AND type = 'stamps_free_item'
     ORDER BY created_at DESC NULLS LAST
     LIMIT 1;

    SELECT * INTO up
      FROM merchant.loyalty_reward
     WHERE merchant_id = ca.merchant_id
       AND active
       AND kind = 'upgrade'
       AND type = 'stamps_free_item'
     ORDER BY created_at DESC NULLS LAST
     LIMIT 1;

    SELECT * INTO ov
      FROM merchant.loyalty_reward
     WHERE merchant_id = ca.merchant_id
       AND id = ca.reward_override_id;

    base_n := COALESCE(std.stamps_required, 10);
    top_n := CASE
      WHEN up.stamps_required IS NOT NULL AND up.stamps_required > base_n
        THEN up.stamps_required
      ELSE base_n
    END;
    base_id := COALESCE(ov.id, std.id);
    top_id := COALESCE(up.id, base_id);
    base_fallback := CASE WHEN base_id IS NULL THEN 'Recompensa' ELSE NULL END;
    top_fallback := CASE WHEN top_id IS NULL THEN 'Recompensa' ELSE NULL END;

    FOR i IN 1..missing LOOP
      INSERT INTO merchant.loyalty_reward_entitlement (
        merchant_id, card_id, source, eligible_at, expires_at, tier,
        base_reward_id, base_reward_name, base_visits_required,
        top_reward_id, top_reward_name, top_visits_required
      ) VALUES (
        ca.merchant_id, ca.id, 'legacy', clock_timestamp(), NULL,
        CASE WHEN i <= ca.pending_tier1 THEN 'base' ELSE 'top' END,
        base_id, base_fallback, base_n,
        top_id, top_fallback, top_n
      );
    END LOOP;
  END LOOP;
END $$;

-- Forward-only single-row policy update (O(1), never loops cards or alters existing
-- entitlements). Keeps legacy `mode` synchronized with `accumulation_policy`.
CREATE OR REPLACE FUNCTION merchant.set_loyalty_reward_policy(
  p_merchant uuid,
  p_accumulation_policy text,
  p_expiry_days integer,
  p_require_receipt boolean
)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, merchant
AS $$
DECLARE
  compat_mode text;
  now_ts timestamptz;
BEGIN
  IF p_accumulation_policy NOT IN ('accumulate', 'block_at_cap') THEN
    RAISE EXCEPTION 'Invalid accumulation policy';
  END IF;
  IF p_expiry_days IS NOT NULL AND p_expiry_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'Invalid expiry days';
  END IF;
  IF p_require_receipt IS NULL THEN
    RAISE EXCEPTION 'require_receipt_on_redeem cannot be null';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('loyalty_reward_policy:' || p_merchant::text));
  PERFORM 1 FROM merchant.merchant WHERE id = p_merchant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Merchant does not exist';
  END IF;

  compat_mode := CASE
    WHEN p_accumulation_policy = 'block_at_cap' THEN 'single_cycle'
    ELSE 'accumulate'
  END;
  now_ts := clock_timestamp();

  INSERT INTO merchant.loyalty_reward_policy (
    merchant_id,
    mode,
    accumulation_policy,
    expiry_days,
    require_receipt_on_redeem,
    started_at
  ) VALUES (
    p_merchant,
    compat_mode,
    p_accumulation_policy,
    p_expiry_days,
    p_require_receipt,
    CASE
      WHEN p_accumulation_policy = 'block_at_cap' OR p_expiry_days IS NOT NULL
        THEN now_ts
      ELSE NULL
    END
  )
  ON CONFLICT (merchant_id) DO UPDATE
    SET mode = EXCLUDED.mode,
        accumulation_policy = EXCLUDED.accumulation_policy,
        expiry_days = EXCLUDED.expiry_days,
        require_receipt_on_redeem = EXCLUDED.require_receipt_on_redeem,
        started_at = CASE
          WHEN EXCLUDED.accumulation_policy = 'block_at_cap' OR EXCLUDED.expiry_days IS NOT NULL
            THEN COALESCE(merchant.loyalty_reward_policy.started_at, now_ts)
          ELSE merchant.loyalty_reward_policy.started_at
        END;
END $$;

-- Legacy activation helper preserved for existing cutover & integration suites,
-- updated to use each merchant's dynamic thresholds and set the orthogonal flags.
CREATE OR REPLACE FUNCTION merchant.activate_single_cycle_reward_policy(
  p_merchant uuid,
  p_days integer DEFAULT 30
)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, merchant
AS $$
DECLARE
  ca record;
  rd record;
  std record;
  up record;
  ov record;
  existing_mode text;
  started timestamptz;
  deadline timestamptz;
  total integer;
  pos integer;
  anchor integer;
  pending integer;
  open_units integer;
  threshold integer;
  unit uuid;
  i integer;
  base_id uuid;
  base_name text;
  base_desc text;
  top_id uuid;
  top_name text;
  top_desc text;
  base_n integer;
  cycle_tier text;
BEGIN
  IF p_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'Invalid expiry days';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('loyalty_reward_policy:' || p_merchant::text));
  PERFORM 1 FROM merchant.merchant WHERE id = p_merchant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Merchant does not exist';
  END IF;

  SELECT mode, started_at
    INTO existing_mode, started
    FROM merchant.loyalty_reward_policy
   WHERE merchant_id = p_merchant;

  IF existing_mode = 'single_cycle' AND started IS NOT NULL THEN
    UPDATE merchant.loyalty_reward_policy
       SET accumulation_policy = 'block_at_cap',
           expiry_days = p_days,
           require_receipt_on_redeem = true
     WHERE merchant_id = p_merchant;
    RETURN;
  END IF;

  SELECT * INTO std
    FROM merchant.loyalty_reward
   WHERE merchant_id = p_merchant
     AND active
     AND kind = 'standard'
     AND type = 'stamps_free_item'
   ORDER BY created_at DESC NULLS LAST
   LIMIT 1;

  SELECT * INTO up
    FROM merchant.loyalty_reward
   WHERE merchant_id = p_merchant
     AND active
     AND kind = 'upgrade'
     AND type = 'stamps_free_item'
   ORDER BY created_at DESC NULLS LAST
   LIMIT 1;

  base_n := COALESCE(std.stamps_required, 10);
  threshold := CASE
    WHEN up.stamps_required IS NOT NULL AND up.stamps_required > base_n
      THEN up.stamps_required
    ELSE base_n
  END;

  IF base_n < 1 OR threshold < base_n THEN
    RAISE EXCEPTION 'Invalid reward threshold configuration';
  END IF;

  started := COALESCE(started, clock_timestamp());
  deadline := started + make_interval(days => p_days);

  INSERT INTO merchant.loyalty_reward_policy (
    merchant_id, mode, accumulation_policy, expiry_days, require_receipt_on_redeem, started_at
  ) VALUES (
    p_merchant, 'single_cycle', 'block_at_cap', p_days, true, started
  )
  ON CONFLICT (merchant_id) DO UPDATE
    SET mode = EXCLUDED.mode,
        accumulation_policy = EXCLUDED.accumulation_policy,
        expiry_days = EXCLUDED.expiry_days,
        require_receipt_on_redeem = EXCLUDED.require_receipt_on_redeem,
        started_at = COALESCE(merchant.loyalty_reward_policy.started_at, EXCLUDED.started_at);

  FOR ca IN
    SELECT * FROM merchant.loyalty_card WHERE merchant_id = p_merchant ORDER BY id FOR UPDATE
  LOOP
    SELECT COALESCE(sum(stamps), 0)::int INTO total
      FROM merchant.loyalty_visit
     WHERE merchant_id = p_merchant AND card_id = ca.id;
    pos := GREATEST(0, total - ca.cycle_anchor) % threshold;
    anchor := total - pos;

    SELECT count(*)::int INTO open_units
      FROM merchant.loyalty_reward_entitlement e
     WHERE e.merchant_id = p_merchant
       AND e.card_id = ca.id
       AND e.redeemed_at IS NULL
       AND e.expired_at IS NULL
       AND (e.expires_at IS NULL OR e.expires_at > started);

    SELECT GREATEST(0, ca.rewards_earned - count(*) - open_units)::int INTO pending
      FROM merchant.loyalty_redemption
     WHERE merchant_id = p_merchant
       AND card_id = ca.id
       AND reverted_at IS NULL
       AND NOT cycle_reset;

    SELECT * INTO ov
      FROM merchant.loyalty_reward
     WHERE merchant_id = p_merchant AND id = ca.reward_override_id;

    base_id := COALESCE(ov.id, std.id);
    base_name := COALESCE(ov.name, std.name, 'Recompensa de temporada');
    base_desc := COALESCE(ov.description, std.description);
    top_id := COALESCE(up.id, base_id);
    top_name := COALESCE(up.name, base_name);
    top_desc := COALESCE(up.description, base_desc);

    INSERT INTO merchant.loyalty_reward_activation_audit
    VALUES (p_merchant, ca.id, started, ca.cycle_anchor, total, anchor, pending)
    ON CONFLICT (merchant_id, card_id) DO NOTHING;

    UPDATE merchant.loyalty_card
       SET cycle_anchor = anchor
     WHERE merchant_id = p_merchant AND id = ca.id;

    FOR i IN 1..pending LOOP
      INSERT INTO merchant.loyalty_reward_entitlement (
        merchant_id, card_id, source, activated_at, expires_at, tier,
        base_reward_id, base_reward_name, base_reward_description, base_visits_required,
        top_reward_id, top_reward_name, top_reward_description, top_visits_required
      ) VALUES (
        p_merchant, ca.id, 'legacy', started, deadline,
        CASE WHEN i <= ca.pending_tier1 THEN 'base' ELSE 'top' END,
        base_id, base_name, base_desc, base_n,
        top_id, top_name, top_desc, threshold
      );
    END LOOP;

    FOR rd IN
      SELECT r.*, rr.name AS reward_name
        FROM merchant.loyalty_redemption r
        LEFT JOIN merchant.loyalty_reward rr
          ON rr.merchant_id = r.merchant_id AND rr.id = r.reward_id
       WHERE r.merchant_id = p_merchant
         AND r.card_id = ca.id
         AND r.reason = 'stamps'
         AND r.reverted_at IS NULL
         AND NOT EXISTS (
           SELECT 1
             FROM merchant.loyalty_reward_redemption_link l
            WHERE l.merchant_id = r.merchant_id AND l.redemption_id = r.id
         )
    LOOP
      INSERT INTO merchant.loyalty_reward_entitlement (
        merchant_id, card_id, source, activated_at, expires_at, tier, redeemed_at,
        base_reward_id, base_reward_name, base_reward_description, base_visits_required,
        top_reward_id, top_reward_name, top_reward_description, top_visits_required
      ) VALUES (
        p_merchant, ca.id, 'legacy', started, deadline,
        CASE WHEN rd.cycle_reset OR rd.reward_id = base_id THEN 'base' ELSE 'top' END,
        rd.occurred_at,
        rd.reward_id, COALESCE(rd.reward_name, base_name), base_desc, base_n,
        rd.reward_id, COALESCE(rd.reward_name, top_name), top_desc, threshold
      ) RETURNING id INTO unit;

      INSERT INTO merchant.loyalty_reward_redemption_link (
        merchant_id, redemption_id, entitlement_id, claimed_tier
      ) VALUES (
        p_merchant, rd.id, unit,
        CASE WHEN rd.cycle_reset OR rd.reward_id = base_id THEN 'base' ELSE 'top' END
      )
      ON CONFLICT (merchant_id, redemption_id) DO NOTHING;
    END LOOP;

    IF pos >= base_n AND NOT EXISTS (
      SELECT 1
        FROM merchant.loyalty_reward_entitlement e
       WHERE e.merchant_id = p_merchant
         AND e.card_id = ca.id
         AND e.source = 'cycle'
         AND NOT e.recovery
         AND e.redeemed_at IS NULL
         AND e.expired_at IS NULL
    ) THEN
      cycle_tier := CASE WHEN pos >= threshold THEN 'top' ELSE 'base' END;
      INSERT INTO merchant.loyalty_reward_entitlement (
        merchant_id, card_id, source, cycle_anchor, eligible_at, activated_at, expires_at, tier,
        base_reward_id, base_reward_name, base_reward_description, base_visits_required,
        top_reward_id, top_reward_name, top_reward_description, top_visits_required
      ) VALUES (
        p_merchant, ca.id, 'cycle', anchor, NULL, started, deadline, cycle_tier,
        base_id, base_name, base_desc, base_n,
        top_id, top_name, top_desc, threshold
      );
    END IF;
  END LOOP;
END $$;

-- Single unified card-state reader for every merchant.
-- Pending rewards ALWAYS derive from open unexpired entitlements (expires_at IS NULL
-- or expires_at > statement_timestamp()). Reward names resolve via versioned
-- merchant.loyalty_reward FKs with fallback to legacy inline columns.
CREATE OR REPLACE FUNCTION merchant.loyalty_reward_card_state(p_merchant uuid, p_card uuid)
RETURNS TABLE(
  visits_this_cycle integer,
  pending_rewards integer,
  reward_policy text,
  reward_expiry_days integer,
  next_reward_expires_at timestamptz,
  legacy_pending_rewards integer,
  cycle_reward_available boolean,
  visit_blocked_reason text,
  available_rewards jsonb,
  merchant_timezone text,
  reward_name text,
  visits_required integer,
  base_reward_name text,
  base_visits_required integer
)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, merchant
AS $$
 WITH policy AS (
   SELECT COALESCE(
            p.accumulation_policy,
            CASE WHEN p.mode = 'single_cycle' THEN 'block_at_cap' ELSE 'accumulate' END
          ) AS accumulation_policy,
          CASE
            WHEN COALESCE(
              p.accumulation_policy,
              CASE WHEN p.mode = 'single_cycle' THEN 'block_at_cap' ELSE 'accumulate' END
            ) = 'block_at_cap' THEN 'single_cycle'
            ELSE 'accumulate'
          END AS mode,
          p.expiry_days
     FROM merchant.merchant m
     LEFT JOIN merchant.loyalty_reward_policy p ON p.merchant_id = m.id
    WHERE m.id = p_merchant
 ),
 card AS (
   SELECT c.*,
          COALESCE((
            SELECT sum(stamps)
              FROM merchant.loyalty_visit v
             WHERE v.merchant_id = p_merchant AND v.card_id = p_card
          ), 0)::int AS total
     FROM merchant.loyalty_card c
    WHERE c.merchant_id = p_merchant AND c.id = p_card
 ),
 ladder AS (
   SELECT COALESCE((
            SELECT stamps_required
              FROM merchant.loyalty_reward
             WHERE merchant_id = p_merchant AND active AND kind = 'upgrade' AND type = 'stamps_free_item'
             ORDER BY created_at DESC LIMIT 1
          ), 0) AS up,
          COALESCE((
            SELECT stamps_required
              FROM merchant.loyalty_reward
             WHERE merchant_id = p_merchant AND active AND kind = 'standard' AND type = 'stamps_free_item'
             ORDER BY created_at DESC LIMIT 1
          ), 10) AS base
 ),
 units AS (
   SELECT e.*,
          COALESCE(e.base_reward_name, br.name, 'Recompensa') AS resolved_base_name,
          COALESCE(e.top_reward_name, tr.name, br.name, 'Recompensa') AS resolved_top_name,
          CASE
            WHEN (CASE WHEN e.recovery THEN COALESCE(e.recovery_tier, e.tier) ELSE e.tier END) = 'base'
              THEN COALESCE(e.base_reward_name, br.name, 'Recompensa')
            ELSE COALESCE(e.top_reward_name, tr.name, br.name, 'Recompensa')
          END AS display_name
     FROM merchant.loyalty_reward_entitlement e
     LEFT JOIN merchant.loyalty_reward br
       ON br.merchant_id = e.merchant_id AND br.id = e.base_reward_id
     LEFT JOIN merchant.loyalty_reward tr
       ON tr.merchant_id = e.merchant_id AND tr.id = e.top_reward_id
    WHERE e.merchant_id = p_merchant
      AND e.card_id = p_card
      AND e.redeemed_at IS NULL
      AND e.expired_at IS NULL
      AND (e.expires_at IS NULL OR e.expires_at > statement_timestamp())
 ),
 active_cycle AS (
   SELECT e.*
     FROM units e, card c
    WHERE e.source = 'cycle'
      AND NOT e.recovery
      AND e.cycle_anchor = c.cycle_anchor
    LIMIT 1
 ),
 grouped AS (
   SELECT display_name, expires_at, count(*)::int AS qty
     FROM units
    GROUP BY display_name, expires_at
 ),
 progress AS (
   SELECT CASE
            WHEN c.total >= c.cycle_anchor THEN c.total - c.cycle_anchor
            ELSE c.total
          END AS raw_progress,
          GREATEST(l.base, l.up) AS top_threshold
     FROM card c, ladder l
 )
 SELECT CASE
          WHEN p.accumulation_policy = 'block_at_cap' THEN
            CASE
              WHEN EXISTS (
                SELECT 1
                  FROM merchant.loyalty_reward_entitlement e
                 WHERE e.merchant_id = p_merchant
                   AND e.card_id = p_card
                   AND e.source = 'cycle'
                   AND NOT e.recovery
                   AND e.cycle_anchor = c.cycle_anchor
                   AND e.redeemed_at IS NULL
                   AND e.expires_at IS NOT NULL
                   AND e.expires_at <= statement_timestamp()
              ) THEN 0
              WHEN EXISTS (SELECT 1 FROM active_cycle) THEN pr.raw_progress
              ELSE pr.raw_progress % pr.top_threshold
            END
          ELSE pr.raw_progress % pr.top_threshold
        END::int,
        (SELECT count(*) FROM units)::int,
        p.mode,
        p.expiry_days,
        (SELECT min(expires_at) FROM units WHERE expires_at IS NOT NULL),
        (SELECT count(*)::int FROM units WHERE source IN ('legacy', 'earned') OR recovery),
        EXISTS(SELECT 1 FROM active_cycle),
        CASE
          WHEN p.accumulation_policy = 'block_at_cap' AND (
            EXISTS(SELECT 1 FROM units WHERE source IN ('legacy', 'earned') OR recovery)
            OR EXISTS(SELECT 1 FROM active_cycle WHERE tier = 'top')
          ) THEN 'REDEMPTION_REQUIRED'
          ELSE NULL
        END,
        COALESCE(
          (
            SELECT jsonb_agg(
                     jsonb_build_object('rewardName', display_name, 'quantity', qty, 'expiresAt', expires_at)
                     ORDER BY expires_at NULLS LAST, display_name
                   )
              FROM grouped
          ),
          '[]'::jsonb
        ),
        COALESCE((SELECT timezone FROM merchant.merchant WHERE id = p_merchant), 'America/Mexico_City'),
        (SELECT resolved_top_name FROM active_cycle),
        COALESCE((SELECT top_visits_required FROM active_cycle), pr.top_threshold),
        (SELECT resolved_base_name FROM active_cycle),
        (SELECT base_visits_required FROM active_cycle)
   FROM policy p, card c, ladder l, progress pr
$$;

GRANT INSERT, UPDATE ON merchant.loyalty_reward_policy TO api;
REVOKE ALL ON FUNCTION merchant.set_loyalty_reward_policy(uuid, text, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION merchant.set_loyalty_reward_policy(uuid, text, integer, boolean) TO api, worker;
REVOKE ALL ON FUNCTION merchant.activate_single_cycle_reward_policy(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION merchant.activate_single_cycle_reward_policy(uuid, integer) TO api, worker;
REVOKE ALL ON FUNCTION merchant.loyalty_reward_card_state(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION merchant.loyalty_reward_card_state(uuid, uuid) TO api, worker;
