-- Post-cutover parity verification for VPS PostgreSQL 17.
-- Run via: psql -v ON_ERROR_STOP=1 -f deploy/vps/scripts/verify-cutover-parity.sql "$TARGET_DB_URL"
--
-- Checks:
--   1. Pass counts, card counts, stored-value balance sums (centavos), and
--      points balances for kalalacafe, elgranribera, nectarcafe, northwestcafe.
--   2. Asserts combined wallet pass row count across those 4 merchants = 1,126.
--   3. Prints base table row counts across umi, merchant, and runtime.

\echo '=== 1. Per-merchant loyalty pass counts and balances ==='
WITH target_merchants AS (
  SELECT id, handle, name
  FROM merchant.merchant
  WHERE handle IN ('kalalacafe', 'elgranribera', 'nectarcafe', 'northwestcafe')
),
card_counts AS (
  SELECT merchant_id, count(*) AS cards
  FROM merchant.loyalty_card
  GROUP BY merchant_id
),
pass_counts AS (
  SELECT c.merchant_id,
         count(p.id) AS pass_rows,
         count(*) FILTER (WHERE p.platform = 'apple') AS apple_passes,
         count(*) FILTER (WHERE p.platform = 'google') AS google_passes
  FROM merchant.loyalty_wallet_pass p
  JOIN merchant.loyalty_card c ON c.id = p.card_id
  GROUP BY c.merchant_id
),
stored_value_sums AS (
  SELECT merchant_id, COALESCE(SUM(delta), 0)::bigint AS stored_value_centavos
  FROM merchant.loyalty_stored_value_ledger
  GROUP BY merchant_id
),
points_sums AS (
  SELECT merchant_id, COALESCE(SUM(available), 0)::bigint AS points_available
  FROM merchant.loyalty_points_balance
  GROUP BY merchant_id
)
SELECT
  m.handle,
  m.name,
  COALESCE(cc.cards, 0) AS cards,
  COALESCE(pc.pass_rows, 0) AS pass_rows,
  COALESCE(pc.apple_passes, 0) AS apple_passes,
  COALESCE(pc.google_passes, 0) AS google_passes,
  COALESCE(sv.stored_value_centavos, 0) AS stored_value_centavos,
  COALESCE(ps.points_available, 0) AS points_available
FROM target_merchants m
LEFT JOIN card_counts cc ON cc.merchant_id = m.id
LEFT JOIN pass_counts pc ON pc.merchant_id = m.id
LEFT JOIN stored_value_sums sv ON sv.merchant_id = m.id
LEFT JOIN points_sums ps ON ps.merchant_id = m.id
ORDER BY m.handle;

\echo '=== 2. Assertion: combined pass rows for the 4 cafés == 1126 ==='
DO $$
DECLARE
  expected_handles text[] := ARRAY['kalalacafe', 'elgranribera', 'nectarcafe', 'northwestcafe'];
  found_merchants integer;
  total_passes bigint;
BEGIN
  SELECT count(*) INTO found_merchants
  FROM merchant.merchant
  WHERE handle = ANY(expected_handles);

  IF found_merchants <> 4 THEN
    RAISE EXCEPTION 'PARITY FAIL: expected 4 merchants (%), found %', expected_handles, found_merchants;
  END IF;

  SELECT count(*) INTO total_passes
  FROM merchant.loyalty_wallet_pass p
  JOIN merchant.loyalty_card c ON c.id = p.card_id
  JOIN merchant.merchant m ON m.id = c.merchant_id
  WHERE m.handle = ANY(expected_handles);

  IF total_passes <> 1126 THEN
    RAISE EXCEPTION 'PARITY FAIL: expected 1126 loyalty_wallet_pass rows across %, found %',
      expected_handles, total_passes;
  END IF;

  RAISE NOTICE 'PARITY OK: % merchants, % loyalty_wallet_pass rows', found_merchants, total_passes;
END $$;

\echo '=== 3. Table row counts (umi, merchant, runtime) ==='
SELECT
  table_schema,
  table_name,
  (xpath('/row/cnt/text()',
    query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')
  ))[1]::text::bigint AS row_count
FROM information_schema.tables
WHERE table_type = 'BASE TABLE'
  AND table_schema IN ('umi', 'merchant', 'runtime')
ORDER BY table_schema, table_name;

\echo '=== 4. Schema base table totals ==='
SELECT table_schema, count(*) AS table_count
FROM information_schema.tables
WHERE table_type = 'BASE TABLE'
  AND table_schema IN ('umi', 'merchant', 'runtime')
GROUP BY table_schema
ORDER BY table_schema;
