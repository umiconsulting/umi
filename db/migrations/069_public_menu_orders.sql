\set ON_ERROR_STOP on

-- Public pickup remains disabled until the owner enables it for a branch.
ALTER TABLE merchant.location ADD COLUMN IF NOT EXISTS menu_pickup_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE merchant.table_order ADD COLUMN IF NOT EXISTS tracking_key_hash text
  CHECK (tracking_key_hash IS NULL OR tracking_key_hash ~ '^[0-9a-f]{64}$');

CREATE TABLE IF NOT EXISTS merchant.menu_pickup_order (
  order_id uuid PRIMARY KEY,
  merchant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  request_key_hash text NOT NULL CHECK (request_key_hash ~ '^[0-9a-f]{64}$'),
  guest_phone text NOT NULL,
  requested_lines jsonb NOT NULL CHECK (jsonb_typeof(requested_lines)='array'),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (merchant_id,order_id) REFERENCES merchant.customer_order(merchant_id,id),
  FOREIGN KEY (merchant_id,location_id) REFERENCES merchant.location(merchant_id,id),
  UNIQUE (merchant_id,location_id,request_key_hash)
);
CREATE INDEX IF NOT EXISTS menu_pickup_contact_idx ON merchant.menu_pickup_order(merchant_id,location_id,guest_phone,created_at);
ALTER TABLE merchant.menu_pickup_order ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant.menu_pickup_order FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS merchant_isolation ON merchant.menu_pickup_order;
CREATE POLICY merchant_isolation ON merchant.menu_pickup_order
  USING (merchant_id = (select umi.current_merchant()) AND ((select umi.current_location()) IS NULL OR location_id=(select umi.current_location())))
  WITH CHECK (merchant_id = (select umi.current_merchant()) AND ((select umi.current_location()) IS NULL OR location_id=(select umi.current_location())));
GRANT SELECT,INSERT,UPDATE ON merchant.menu_pickup_order TO api,worker;
GRANT SELECT ON merchant.menu_pickup_order TO readonly;
COMMENT ON TABLE merchant.menu_pickup_order IS 'Public pickup intake. No kitchen projection until staff confirms contact and accepts. Phone is unverified.';

ALTER TABLE merchant.location ADD COLUMN IF NOT EXISTS public_phone text CHECK (public_phone IS NULL OR public_phone ~ '^\+[1-9][0-9]{6,14}$');
ALTER TABLE merchant.location ADD COLUMN IF NOT EXISTS public_instagram_handle text CHECK (public_instagram_handle IS NULL OR public_instagram_handle ~ '^[A-Za-z0-9._]{1,30}$');

CREATE TABLE IF NOT EXISTS merchant.table_service_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  table_id uuid NOT NULL,
  table_label text NOT NULL,
  party_seated_at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('help','bill')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  FOREIGN KEY(merchant_id,location_id) REFERENCES merchant.location(merchant_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS table_service_one_pending_idx ON merchant.table_service_request(merchant_id,location_id,table_id,party_seated_at,kind) WHERE resolved_at IS NULL;
ALTER TABLE merchant.table_service_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant.table_service_request FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS merchant_isolation ON merchant.table_service_request;
CREATE POLICY merchant_isolation ON merchant.table_service_request
  USING (merchant_id=(select umi.current_merchant()) AND ((select umi.current_location()) IS NULL OR location_id=(select umi.current_location())))
  WITH CHECK (merchant_id=(select umi.current_merchant()) AND ((select umi.current_location()) IS NULL OR location_id=(select umi.current_location())));
GRANT SELECT,INSERT,UPDATE ON merchant.table_service_request TO api,worker;
GRANT SELECT ON merchant.table_service_request TO readonly;

ALTER TABLE merchant.location ADD COLUMN IF NOT EXISTS menu_table_service_enabled boolean NOT NULL DEFAULT false;
