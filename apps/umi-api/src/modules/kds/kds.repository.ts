import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  deriveKitchenOrderStatus,
  type KitchenItemStatus,
  type KitchenOrderStatus,
  validateKitchenTransition,
} from './kitchen-domain';
import { PgService } from '../../shared/database/pg.service';
import { getRequestContext } from '../../shared/database/request-context';
import { commercialCancellationSql, syncMenuOrderStatus } from './kitchen-commercial-state';
import {
  authorizeUnassigned,
  changeUnassigned,
  readUnassigned,
  type UnassignedAction,
} from './kitchen-unassigned';
import type { PosKitchenOrderQuery, PosKitchenUnassignedCommandRequest } from '@umi/contract';
import type { AuthUser } from '../auth/auth.types';
import {
  type KdsDeviceSession,
  type KitchenStatus,
  randomHex,
  sha256Hex,
} from './dto/kds-contract';

/** The repository enforces the merchant, location, station, and device scope. */

export interface StationRow {
  id: string;
  merchant_id: string;
  location_id: string | null;
  name: string;
}

async function finishKitchenCommand(
  client: PoolClient,
  commandId: string,
  status: 'succeeded' | 'conflict',
  result: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `UPDATE merchant.kitchen_command SET status=$2,result=$3::jsonb,completed_at=clock_timestamp()
      WHERE id=$1::uuid`,
    [commandId, status, JSON.stringify(result)],
  );
}

async function auditKitchenConfiguration(
  client: PoolClient,
  input: {
    merchantId: string;
    locationId: string | null;
    eventType: string;
    entityType: string;
    entityId: string;
    publicData?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO merchant.audit_event
       (merchant_id,location_id,actor_user_id,command_id,event_type,entity_type,entity_id,
        outcome,public_data,correlation_id,event_hash)
     VALUES ($1::uuid,$2::uuid,$3::uuid,gen_random_uuid(),$4,$5,$6::uuid,
             'success',$7::jsonb,'kds-config-'||$6::text,'')`,
    [
      input.merchantId,
      input.locationId,
      getRequestContext()?.userId ?? null,
      input.eventType,
      input.entityType,
      input.entityId,
      JSON.stringify(input.publicData ?? {}),
    ],
  );
}

function kitchenEventKind(commandType: string): string {
  if (commandType === 'recall') return 'order_recalled';
  if (commandType === 'change_priority') return 'priority_changed';
  if (commandType === 'cancel_ack') return 'order_cancelled';
  if (commandType === 'mark_item_ready') return 'item_updated';
  return 'order_updated';
}

function commandTarget(
  commandType: string,
  _current: KitchenOrderStatus,
): KitchenOrderStatus | null {
  if (commandType === 'start_preparation' || commandType === 'recall') return 'in_preparation';
  if (commandType === 'mark_item_ready' || commandType === 'mark_order_ready') return 'ready';
  if (commandType === 'complete') return 'completed';
  if (commandType === 'cancel_ack') return 'cancelled';
  if (commandType === 'change_priority') return null;
  return null;
}

function mapCanonicalKitchenStatus(status: KitchenOrderStatus): KitchenStatus {
  switch (status) {
    case 'queued':
      return 'new';
    case 'in_preparation':
      return 'preparing';
    case 'partially_ready':
      return 'partial_cancelled';
    case 'ready':
    case 'completed':
    case 'cancelled':
      return status;
    case 'exception':
      return 'new';
  }
}

export interface PairingRow {
  id: string;
  merchant_id: string;
  location_id: string | null;
  station_id: string | null;
  device_name: string;
  status: string;
  expires_at: string;
  created_at: string;
}

export interface PairingPollRow {
  id: string;
  pin_hash: string;
  pin_salt: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  expires_at: string;
}

export interface PairingStatusRow {
  id: string;
  merchant_id: string;
  location_id: string | null;
  station_id: string | null;
  device_name: string;
  requested_name: string | null;
  status: string;
  expires_at: string;
  used_at: string | null;
}

export interface SessionRow {
  id: string;
  merchant_id: string;
  station_id: string | null;
  device_name: string | null;
  is_active: boolean;
  metadata: Record<string, unknown>;
}

export interface OrderScopeRow {
  id: string;
  merchant_id: string;
  source_order_id?: string;
  location_id: string | null;
  station_id: string | null;
  station_ids?: string[];
  kitchen_status: KitchenStatus | null;
  kitchen_order_status?: KitchenOrderStatus;
  version?: number;
  person_id: string | null;
  source_transaction_id: string | null;
  public_reference?: string;
}

/** A preparation-safe kitchen row for the iPad and dashboard adapters. */
export interface TicketRow {
  alert_settings?: Record<string, unknown>;
  ticket_id: string;
  source_transaction_id: string | null;
  public_reference?: string;
  merchant_id: string;
  source_channel: string | null;
  fulfillment_type?: string | null;
  location_id?: string;
  priority?: string;
  business_date?: string;
  preparation_started_at?: string | null;
  version?: number;
  status: KitchenStatus | KitchenOrderStatus;
  station_id: string | null;
  station_name: string | null;
  created_at: string;
  updated_at: string;
  last_event_sequence: string | number;
  /**
   * §8H step 4. How far this ticket has been fired: every item of course <= this value
   * is on the rail, everything above it is held. The view returns it as a SMALLINT, so
   * the pg driver may hand it back as a number; `kds.service` coerces it either way.
   */
  fired_through_course?: number | string | null;
  items: unknown;
}

export interface KitchenAllDayRow {
  productName: string;
  variantName: string | null;
  ordered: number;
  outstanding: number;
}

export interface EventRow {
  sequence: string | number;
  ticket_id: string;
  merchant_id: string;
  source_transaction_id: string | null;
  kind: string | null;
  status: string | null;
  occurred_at: string;
  source: string | null;
  payload: unknown;
  location_id?: string;
  station_id?: string | null;
  aggregate_version?: number;
  correlation_id?: string;
}

export interface DeviceListRow {
  device_id: string;
  device_registry_id: string | null;
  device_type: string | null;
  location_id: string | null;
  location_name: string | null;
  station_id: string | null;
  station_name: string | null;
  device_name: string | null;
  last_used_at: string | null;
  is_active: boolean;
  metadata: Record<string, unknown>;
}

@Injectable()
export class KdsRepository {
  async searchProducts(merchantId: string, search: string) {
    const result = await this.pg.query<{ id: string; name: string; categoryId: string | null }>(
      `SELECT id::text, name, category_id::text AS "categoryId"
         FROM merchant.product WHERE merchant_id=$1::uuid AND active=true
          AND name ILIKE '%' || $2 || '%' ORDER BY name,id LIMIT 50`,
      [merchantId, search],
    );
    return result.rows;
  }
  constructor(private readonly pg: PgService) {}

  unassignedBoard(user: AuthUser, merchantId: string, query: PosKitchenOrderQuery) {
    return this.pg.runWithMerchant(
      merchantId,
      user.id,
      async (client) => {
        await authorizeUnassigned(client, user, merchantId, query);
        return readUnassigned(client, merchantId, query.locationId);
      },
      query.locationId,
    );
  }

  authorizeUnassigned(
    user: AuthUser,
    merchantId: string,
    query: PosKitchenOrderQuery,
    action: UnassignedAction,
  ) {
    return this.pg.runWithMerchant(
      merchantId,
      user.id,
      (client) => authorizeUnassigned(client, user, merchantId, query, action),
      query.locationId,
    );
  }

  changeUnassigned(
    client: PoolClient,
    user: AuthUser,
    merchantId: string,
    dto: PosKitchenUnassignedCommandRequest,
    action: UnassignedAction,
  ) {
    return changeUnassigned(client, user, merchantId, dto, action);
  }

  async dashboardLocationAllowed(userId: string, merchantId: string, locationId: string) {
    const { rowCount } = await this.pg.query(
      `SELECT 1 FROM merchant.staff
        WHERE user_id=$1::uuid AND merchant_id=$2::uuid AND location_id=$3::uuid
          AND status='active'
        LIMIT 1`,
      [userId, merchantId, locationId],
    );
    return (rowCount ?? 0) === 1;
  }

  async merchantLocationExists(merchantId: string, locationId: string): Promise<boolean> {
    const { rowCount } = await this.pg.query(
      `SELECT 1 FROM merchant.location
        WHERE merchant_id=$1::uuid AND id=$2::uuid AND status='active'
        LIMIT 1`,
      [merchantId, locationId],
    );
    return (rowCount ?? 0) === 1;
  }

  async dashboardResourceLocation(
    merchantId: string,
    resource: {
      stationId?: string;
      routeId?: string;
      deviceId?: string;
      pairingId?: string;
      ticketId?: string;
    },
  ): Promise<{ found: boolean; locationId: string | null }> {
    const entries = Object.entries(resource).filter((entry) => entry[1]);
    if (entries.length !== 1) return { found: false, locationId: null };
    const [kind, id] = entries[0];
    const queries: Record<string, string> = {
      stationId: `SELECT location_id::text FROM merchant.station
                   WHERE merchant_id=$1::uuid AND id::text=$2`,
      routeId: `SELECT location_id::text FROM merchant.kitchen_route
                 WHERE merchant_id=$1::uuid AND id::text=$2`,
      deviceId: `SELECT metadata->>'location_id' AS location_id FROM runtime.session
                  WHERE merchant_id=$1::uuid AND id::text=$2 AND principal_type='device'`,
      pairingId: `SELECT location_id::text FROM runtime.pairing
                   WHERE merchant_id=$1::uuid AND id::text=$2`,
      ticketId: `SELECT location_id::text FROM merchant.kitchen_order
                  WHERE merchant_id=$1::uuid AND (id::text=$2 OR public_reference=$2)`,
    };
    const sql = queries[kind];
    if (!sql) return { found: false, locationId: null };
    const { rows } = await this.pg.query<{ location_id: string | null }>(sql, [merchantId, id]);
    return rows[0]
      ? { found: true, locationId: rows[0].location_id }
      : { found: false, locationId: null };
  }

  async authorizePos(
    userId: string,
    sessionId: string,
    deviceId: string,
    merchantId: string,
    locationId: string,
    operatorSessionId: string,
  ): Promise<{ allowed: boolean; permissions: string[] }> {
    return this.pg.runWithMerchant(
      merchantId,
      userId,
      async (client) => {
        // The verdict travels WITH the session's own permissions. A kitchen
        // command needs `kitchen.read` to see the board and its own permission to
        // act (`kitchen.ready`, `kitchen.complete`, `kitchen.recall`), and a bare
        // boolean cannot tell "not authorised at all" from "authorised, but not
        // for this command" — which is the difference between asking an operator
        // to sign in again and telling them which permission the role is missing
        // (defect D33).
        const result = await client.query<{ permissions: string[] }>(
          `SELECT os.permissions FROM runtime.operator_session os
            JOIN merchant.device d ON d.id=os.device_id
           WHERE os.id=$6::uuid AND os.durable_session_id=$2::uuid
             AND os.user_id=$1::uuid AND os.device_id=$3::uuid
             AND os.merchant_id=$4::uuid AND os.location_id=$5::uuid
             AND os.state='active' AND os.expires_at>now() AND d.status='active'
             AND EXISTS (
               SELECT 1 FROM jsonb_array_elements(os.entitlements) e
                WHERE e->>'featureKey'='pos'
                  AND coalesce((e->>'enabled')::boolean,false)
             )`,
          [userId, sessionId, deviceId, merchantId, locationId, operatorSessionId],
        );
        const row = result.rows[0];
        if (!row) return { allowed: false, permissions: [] as string[] };
        const permissions = Array.isArray(row.permissions) ? row.permissions : [];
        return {
          allowed: permissions.includes('kitchen.read') || permissions.includes('*'),
          permissions,
        };
      },
      locationId,
    );
  }

  /**
   * Prove that a LAN peer which authored a journalled kitchen command is still
   * an active device of this merchant and location. The local hub pairs the
   * device first; this is the server's own second check before replay.
   */
  async replayKitchenActor(
    merchantId: string,
    locationId: string,
    deviceId: string,
  ): Promise<{ kind: 'kds' | 'pos_terminal'; stationId: string | null } | null> {
    const { rows } = await this.pg.query<{
      kind: 'kds' | 'pos_terminal';
      stationId: string | null;
    }>(
      `SELECT kind,station_id::text AS "stationId"
         FROM merchant.device
        WHERE id=$1::uuid AND merchant_id=$2::uuid AND location_id=$3::uuid
          AND status='active'`,
      [deviceId, merchantId, locationId],
    );
    return rows[0] ?? null;
  }

  async posKitchenStatus(merchantId: string, locationId: string, sourceOrderId: string) {
    const { rows } = await this.pg.query<{
      kitchen_order_id: string;
      source_order_id: string;
      public_reference: string;
      status: KitchenOrderStatus;
      priority: string;
      version: string;
      station_ids: string[];
      updated_at: string;
      items: Array<{ sourceOrderItemId: string; status: string }>;
      ready_items: Array<{ id: string; sound: string | null }>;
    }>(
      `SELECT ko.id::text AS kitchen_order_id,ko.source_order_id::text,
              ko.public_reference,ko.status,ko.priority,ko.version::text,
              array_agg(DISTINCT i.station_id::text) FILTER (WHERE i.station_id IS NOT NULL)
                AS station_ids,
              ko.updated_at,
              coalesce(jsonb_agg(jsonb_build_object(
                'sourceOrderItemId',i.source_order_item_id::text,
                'status',i.status) order by i.display_order,i.id),'[]'::jsonb) as items,
              coalesce(jsonb_agg(jsonb_build_object(
                'id',i.id::text,'sound',case when (s.alert_settings->>'soundsEnabled')::boolean
                  then s.alert_settings->>'readySound' else null end))
                filter (where i.status='ready'),'[]'::jsonb) as ready_items
         FROM merchant.kitchen_order ko
         JOIN merchant.kitchen_order_item i
           ON i.merchant_id=ko.merchant_id AND i.kitchen_order_id=ko.id
         LEFT JOIN merchant.station s ON s.id=i.station_id AND s.merchant_id=ko.merchant_id
        WHERE ko.merchant_id=$1::uuid AND ko.location_id=$2::uuid
          AND ko.source_order_id=$3::uuid
        GROUP BY ko.id`,
      [merchantId, locationId, sourceOrderId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      kitchenOrderId: row.kitchen_order_id,
      sourceOrderId: row.source_order_id,
      publicReference: row.public_reference,
      status: row.status,
      priority: row.priority,
      version: Number(row.version),
      stationIds: row.station_ids ?? [],
      items: row.items ?? [],
      readyItems: row.ready_items ?? [],
      updatedAt: row.updated_at,
    };
  }

  async ownsPosOrder(
    merchantId: string,
    locationId: string,
    sourceOrderId: string,
    operatorSessionId: string,
  ) {
    const result = await this.pg.query(
      `SELECT 1 FROM merchant.pos_cart WHERE merchant_id=$1::uuid AND location_id=$2::uuid
         AND fired_order_id=$3::uuid AND operator_session_id=$4::uuid`,
      [merchantId, locationId, sourceOrderId, operatorSessionId],
    );
    return result.rows.length > 0;
  }

  // ── Stations (merchant.station; location_id -> location_id) ─────────────────────

  /** Active station within the merchant (+ optional location scope). */
  async loadStation(
    merchantId: string,
    locationId: string | null,
    stationId: string,
  ): Promise<StationRow | null> {
    // A missing locationId means "unscoped" (match the station at any location) —
    // NOT "root-location only". listStations() returns all-location stations, so
    // forcing location_id IS NULL here would reject a valid dashboard selection.
    const locClause = locationId ? 'AND location_id = $3' : '';
    const params = locationId ? [stationId, merchantId, locationId] : [stationId, merchantId];
    const { rows } = await this.pg.query<StationRow>(
      `SELECT id, merchant_id, location_id AS location_id, name
         FROM merchant.station
        WHERE id = $1 AND merchant_id = $2 AND status = 'active' ${locClause}
        LIMIT 1`,
      params,
    );
    return rows[0] ?? null;
  }

  async listStations(
    merchantId: string,
    locationId: string | null,
  ): Promise<
    Array<{
      id: string;
      station_key: string;
      name: string;
      status: string;
      sort_order: number;
      location_id: string | null;
      alert_settings: Record<string, unknown>;
    }>
  > {
    const locClause = locationId ? 'AND location_id = $2' : '';
    const params = locationId ? [merchantId, locationId] : [merchantId];
    const { rows } = await this.pg.query(
      `SELECT id, key AS station_key, name, status, sort_order, location_id AS location_id, alert_settings
         FROM merchant.station
        WHERE merchant_id = $1 AND status = 'active' ${locClause}
        ORDER BY sort_order ASC, name ASC`,
      params,
    );
    return rows as Array<{
      id: string;
      station_key: string;
      name: string;
      status: string;
      sort_order: number;
      location_id: string | null;
      alert_settings: Record<string, unknown>;
    }>;
  }

  /**
   * Active (non-archived) station with this key in the same location scope.
   * `IS NOT DISTINCT FROM` makes the location match NULL-safe, so this closes
   * the merchant-wide (`location_id IS NULL`) gap that the DB's
   * partial-unique indexes handle only when non-null.
   */
  async findActiveStationByKey(
    merchantId: string,
    locationId: string | null,
    stationKey: string,
  ): Promise<{ id: string } | null> {
    const { rows } = await this.pg.query<{ id: string }>(
      `SELECT id
         FROM merchant.station
        WHERE merchant_id = $1
          AND key = $2
          AND location_id IS NOT DISTINCT FROM $3
          AND status <> 'archived'
        LIMIT 1`,
      [merchantId, stationKey, locationId],
    );
    return rows[0] ?? null;
  }

  /** Create an active station. `sort_order` defaults to 0 (DB default). */
  async createStation(input: {
    merchantId: string;
    locationId: string | null;
    name: string;
    stationKey: string;
  }): Promise<{
    id: string;
    station_key: string;
    name: string;
    status: string;
    sort_order: number;
    location_id: string | null;
  }> {
    return this.pg.workerTx(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO merchant.station (merchant_id, location_id, key, name, alert_settings)
           VALUES ($1, $2, $3, $4, jsonb_build_object('overdueSeconds',case when $3='barra' then 300 else 900 end,
             'soundsEnabled',true,'arrivalSound','arrival','overdueSound','overdue','readySound','ready'))
         RETURNING id, key AS station_key, name, status, sort_order, location_id AS location_id`,
        [input.merchantId, input.locationId, input.stationKey, input.name],
      );
      const station = rows[0] as {
        id: string;
        station_key: string;
        name: string;
        status: string;
        sort_order: number;
        location_id: string | null;
      };
      await auditKitchenConfiguration(client, {
        merchantId: input.merchantId,
        locationId: input.locationId,
        eventType: 'kitchen_station_changed',
        entityType: 'kitchen_station',
        entityId: station.id,
        publicData: { action: 'created', stationKey: input.stationKey },
      });
      return station;
    });
  }

  /** Rename an active/disabled station. Returns null if not found. */
  async updateStation(input: {
    merchantId: string;
    stationId: string;
    name: string;
    alertSettings?: Record<string, unknown>;
  }): Promise<{
    id: string;
    station_key: string;
    name: string;
    status: string;
    sort_order: number;
    location_id: string | null;
  } | null> {
    return this.pg.workerTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE merchant.station
          SET name = $3, alert_settings = coalesce($4::jsonb, alert_settings), updated_at = now()
        WHERE id = $1 AND merchant_id = $2 AND status <> 'archived'
      RETURNING id, key AS station_key, name, status, sort_order, location_id AS location_id, alert_settings`,
        [
          input.stationId,
          input.merchantId,
          input.name,
          input.alertSettings ? JSON.stringify(input.alertSettings) : null,
        ],
      );
      const station =
        (rows[0] as {
          id: string;
          station_key: string;
          name: string;
          status: string;
          sort_order: number;
          location_id: string | null;
        }) ?? null;
      if (station) {
        await auditKitchenConfiguration(client, {
          merchantId: input.merchantId,
          locationId: station.location_id,
          eventType: 'kitchen_station_changed',
          entityType: 'kitchen_station',
          entityId: station.id,
          publicData: { action: 'renamed' },
        });
      }
      return station;
    });
  }

  /**
   * Soft-delete a station (status → 'archived'). Never a hard DELETE: devices,
   * pairings and orders reference `station_id`, so archiving keeps history intact
   * while hiding it from the active list. Returns false if not found / already
   * archived.
   */
  async archiveStation(merchantId: string, stationId: string): Promise<boolean> {
    return this.pg.workerTx(async (client) => {
      const { rows } = await client.query<{ location_id: string | null }>(
        `UPDATE merchant.station
          SET status = 'archived', updated_at = now()
        WHERE id = $1 AND merchant_id = $2 AND status <> 'archived'
        RETURNING location_id`,
        [stationId, merchantId],
      );
      if (!rows[0]) return false;
      await auditKitchenConfiguration(client, {
        merchantId,
        locationId: rows[0].location_id,
        eventType: 'kitchen_station_changed',
        entityType: 'kitchen_station',
        entityId: stationId,
        publicData: { action: 'archived' },
      });
      return true;
    });
  }

  async listRoutes(merchantId: string, locationId: string) {
    const { rows } = await this.pg.query(
      `SELECT r.id,r.location_id,r.product_id,r.category_id,r.station_id,
              r.requires_preparation,r.route_priority,r.target_seconds,r.active,r.version,
              s.name AS station_name
         FROM merchant.kitchen_route r
         JOIN merchant.station s ON s.merchant_id=r.merchant_id AND s.id=r.station_id
        WHERE r.merchant_id=$1::uuid AND r.location_id=$2::uuid
        ORDER BY r.route_priority,r.id`,
      [merchantId, locationId],
    );
    return rows;
  }

  async createRoute(input: {
    merchantId: string;
    locationId: string;
    productId: string | null;
    categoryId: string | null;
    stationId: string;
    routePriority: number;
    targetSeconds: number | null;
  }) {
    return this.pg.workerTx(async (client) => {
      const station = await client.query(
        `SELECT 1 FROM merchant.station
          WHERE merchant_id=$1::uuid AND location_id=$2::uuid AND id=$3::uuid AND status='active'`,
        [input.merchantId, input.locationId, input.stationId],
      );
      if (!station.rowCount) return null;
      const { rows } = await client.query(
        `INSERT INTO merchant.kitchen_route
           (merchant_id,location_id,product_id,category_id,station_id,route_priority,target_seconds)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7)
         RETURNING id,location_id,product_id,category_id,station_id,requires_preparation,
                   route_priority,target_seconds,active,version`,
        [
          input.merchantId,
          input.locationId,
          input.productId,
          input.categoryId,
          input.stationId,
          input.routePriority,
          input.targetSeconds,
        ],
      );
      const route = rows[0] ?? null;
      if (route) {
        await auditKitchenConfiguration(client, {
          merchantId: input.merchantId,
          locationId: input.locationId,
          eventType: 'kitchen_station_changed',
          entityType: 'kitchen_route',
          entityId: route.id,
          publicData: { action: 'route_created', stationId: input.stationId },
        });
      }
      return route;
    });
  }

  async updateRoute(input: {
    merchantId: string;
    routeId: string;
    stationId: string;
    active: boolean;
    routePriority: number;
    targetSeconds: number | null;
    expectedVersion: number;
  }) {
    return this.pg.workerTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE merchant.kitchen_route r
          SET station_id=$3::uuid,active=$4,route_priority=$5,target_seconds=$6,
              version=version+1,updated_at=clock_timestamp()
        WHERE r.merchant_id=$1::uuid AND r.id=$2::uuid AND r.version=$7
          AND EXISTS (
            SELECT 1 FROM merchant.station s
             WHERE s.merchant_id=r.merchant_id AND s.location_id=r.location_id
               AND s.id=$3::uuid AND s.status='active'
          )
      RETURNING id,location_id,product_id,category_id,station_id,requires_preparation,
                route_priority,target_seconds,active,version`,
        [
          input.merchantId,
          input.routeId,
          input.stationId,
          input.active,
          input.routePriority,
          input.targetSeconds,
          input.expectedVersion,
        ],
      );
      const route = rows[0] ?? null;
      if (route) {
        await auditKitchenConfiguration(client, {
          merchantId: input.merchantId,
          locationId: route.location_id,
          eventType: 'kitchen_station_changed',
          entityType: 'kitchen_route',
          entityId: route.id,
          publicData: { action: 'route_updated', stationId: input.stationId },
        });
      }
      return route;
    });
  }

  // ── Pairing (runtime.pairing) ──────────────────────────────────────────────

  async insertPairingRequest(input: {
    merchantId: string;
    locationId: string | null;
    stationId: string;
    deviceName: string;
    pinHash: string;
    pinSalt: string;
    maxAttempts: number;
    expiresAt: string;
  }): Promise<PairingRow> {
    return this.pg.workerTx(async (client) => {
      const { rows } = await client.query<PairingRow>(
        `INSERT INTO runtime.pairing
         (merchant_id, location_id, station_id, device_name,
          pin_hash, pin_salt, status, max_attempts, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)
       RETURNING id, merchant_id, location_id, station_id, device_name,
                 status, expires_at, created_at`,
        [
          input.merchantId,
          input.locationId,
          input.stationId,
          input.deviceName,
          input.pinHash,
          input.pinSalt,
          input.maxAttempts,
          input.expiresAt,
        ],
      );
      await auditKitchenConfiguration(client, {
        merchantId: input.merchantId,
        locationId: input.locationId,
        eventType: 'kitchen_station_changed',
        entityType: 'kds_pairing',
        entityId: rows[0].id,
        publicData: { action: 'pairing_created', stationId: input.stationId },
      });
      return rows[0];
    });
  }

  async listPairingRequests(
    merchantId: string,
    locationId: string | null,
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const locClause = locationId ? 'AND location_id = $2' : 'AND location_id IS NULL';
    const params = locationId ? [merchantId, locationId, limit] : [merchantId, limit];
    const limitParam = locationId ? '$3' : '$2';
    const { rows } = await this.pg.query(
      `SELECT id, merchant_id, location_id, station_id, device_name, requested_name,
              status, attempt_count, max_attempts, expires_at,
              approved_by, approved_at, used_at, denied_at, created_at
         FROM runtime.pairing
        WHERE merchant_id = $1 AND status IN ('pending', 'approved') ${locClause}
        ORDER BY created_at DESC
        LIMIT ${limitParam}`,
      params,
    );
    return rows;
  }

  /** Set a pairing pending→approved/denied. Returns null if not still pending. */
  async dispositionPairing(
    pairingId: string,
    merchantId: string,
    action: 'approve' | 'deny',
    adminUserId: string | null,
  ): Promise<{ id: string; status: string } | null> {
    const patch =
      action === 'approve'
        ? `status = 'approved', approved_by = $3, approved_at = now(), updated_at = now()`
        : `status = 'denied', denied_at = now(), updated_at = now()`;
    const params =
      action === 'approve' ? [pairingId, merchantId, adminUserId] : [pairingId, merchantId];
    // Approve requires a still-valid window. Deny is a dismissal, so it also
    // clears pending requests already past expires_at — those linger in the
    // list (status is still 'pending' until dismissed) and would otherwise be
    // impossible to remove.
    const freshnessClause = action === 'approve' ? `AND expires_at > now()` : '';
    return this.pg.workerTx(async (client) => {
      const { rows } = await client.query<{
        id: string;
        status: string;
        location_id: string | null;
      }>(
        `UPDATE runtime.pairing
          SET ${patch}
        WHERE id = $1 AND merchant_id = $2 AND status = 'pending'
          ${freshnessClause}
        RETURNING id,status,location_id`,
        params,
      );
      const pairing = rows[0] ?? null;
      if (pairing) {
        await auditKitchenConfiguration(client, {
          merchantId,
          locationId: pairing.location_id,
          eventType: 'kitchen_station_changed',
          entityType: 'kds_pairing',
          entityId: pairing.id,
          publicData: { action },
        });
      }
      return pairing;
    });
  }

  /** Newest pending non-expired requests, for the global PIN match (kds_start). */
  async findPendingPairingsForPin(limit: number): Promise<PairingPollRow[]> {
    const { rows } = await this.pg.query<PairingPollRow>(
      `SELECT id, pin_hash, pin_salt, status, attempt_count, max_attempts, expires_at
         FROM runtime.pairing
        WHERE status = 'pending' AND expires_at > now()
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit],
    );
    return rows;
  }

  /** Record the device name after a PIN match. */
  async setPairingRequestedName(pairingId: string, requestedName: string): Promise<void> {
    await this.pg.query(
      `UPDATE runtime.pairing
          SET requested_name = $2, updated_at = now()
        WHERE id = $1 AND status = 'pending'`,
      [pairingId, requestedName],
    );
  }

  /** Read one pairing for the iPad status request. */
  async getPairing(pairingId: string): Promise<PairingStatusRow | null> {
    const { rows } = await this.pg.query<PairingStatusRow>(
      `SELECT id, merchant_id, location_id, station_id, device_name, requested_name,
              status, expires_at, used_at
         FROM runtime.pairing
        WHERE id = $1
        LIMIT 1`,
      [pairingId],
    );
    return rows[0] ?? null;
  }

  async expirePairing(pairingId: string): Promise<void> {
    await this.pg.query(
      `UPDATE runtime.pairing
          SET status = 'expired', updated_at = now()
        WHERE id = $1 AND status = 'pending'`,
      [pairingId],
    );
  }

  /** Claim an approved pairing once and record its device. */
  async claimPairing(pairingId: string, deviceRegistryId: string): Promise<boolean> {
    const { rows } = await this.pg.query<{ id: string }>(
      `UPDATE runtime.pairing
          SET status = 'used', used_at = now(), device_id = $2, updated_at = now()
        WHERE id = $1 AND status = 'approved' AND used_at IS NULL
        RETURNING id`,
      [pairingId, deviceRegistryId],
    );
    return rows.length > 0;
  }

  /** Create the registry device and its runtime session in one transaction. */
  async createDeviceSession(input: {
    merchantId: string;
    locationId: string | null;
    stationId: string | null;
    deviceName: string;
  }): Promise<{
    id: string;
    merchant_id: string;
    station_id: string | null;
    device_name: string | null;
    token: string;
    device_registry_id: string;
  }> {
    const token = randomHex(32);
    const tokenHash = sha256Hex(token);
    return this.pg.workerTx(async (client) => {
      const dev = await client.query<{ id: string }>(
        `INSERT INTO merchant.device
           (merchant_id, location_id, station_id, name, kind, status)
         VALUES ($1, $2, $3, $4, 'kds', 'active')
         RETURNING id`,
        [input.merchantId, input.locationId, input.stationId, input.deviceName],
      );
      const deviceRegistryId = dev.rows[0].id;
      const sess = await client.query<{
        id: string;
        merchant_id: string;
        station_id: string | null;
        device_name: string | null;
      }>(
        `INSERT INTO runtime.session
           (merchant_id, principal_type, principal_id, station_id, device_name,
            token_hash, is_active, metadata)
         VALUES ($1, 'device', $2, $3, $4, $5, true,
                 jsonb_build_object(
                   'location_id', $6::text,
                   'permissions', jsonb_build_array(
                     'kitchen.read','kitchen.prepare','kitchen.ready','kitchen.complete',
                     'kitchen.recall','kitchen.cancel_ack'
                   )
                 ))
         RETURNING id, merchant_id, station_id, device_name`,
        [
          input.merchantId,
          deviceRegistryId,
          input.stationId,
          input.deviceName,
          tokenHash,
          input.locationId,
        ],
      );
      if (input.locationId && input.stationId) {
        await client.query(
          `INSERT INTO merchant.kitchen_device_station
             (merchant_id,location_id,device_id,station_id)
           VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid)`,
          [input.merchantId, input.locationId, deviceRegistryId, input.stationId],
        );
      }
      await auditKitchenConfiguration(client, {
        merchantId: input.merchantId,
        locationId: input.locationId,
        eventType: 'kitchen_station_changed',
        entityType: 'kds_device',
        entityId: deviceRegistryId,
        publicData: { action: 'registered', stationId: input.stationId },
      });
      return { ...sess.rows[0], token, device_registry_id: deviceRegistryId };
    });
  }

  /**
   * Cleanup for a lost claim race — delete the registry row + its session. In
   * build-v2 the session's `principal_id` is a SOFT ref (NO FK), so the delete no
   * longer cascades; both rows are removed explicitly in one transaction.
   */
  async deleteDevice(deviceRegistryId: string): Promise<void> {
    await this.pg.workerTx(async (client) => {
      await client.query(
        `DELETE FROM runtime.session
          WHERE principal_type = 'device' AND principal_id = $1`,
        [deviceRegistryId],
      );
      await client.query(`DELETE FROM merchant.device WHERE id = $1`, [deviceRegistryId]);
    });
  }

  /** Device-auth lookup by token hash (the token itself is never stored). */
  async findSessionByToken(tokenHash: string): Promise<SessionRow | null> {
    const { rows } = await this.pg.query<SessionRow>(
      `SELECT s.id,s.merchant_id,coalesce(a.station_id,s.station_id) AS station_id,
              s.device_name,s.is_active,s.metadata
         FROM runtime.session s
         JOIN merchant.device d
           ON d.id=s.principal_id AND d.merchant_id=s.merchant_id AND d.status='active'
         LEFT JOIN merchant.kitchen_device_station a
           ON a.device_id=d.id AND a.merchant_id=d.merchant_id
          AND a.station_id=s.station_id AND a.active
        WHERE s.token_hash = $1 AND s.principal_type = 'device'
          AND (s.station_id IS NULL OR a.device_id IS NOT NULL)
        LIMIT 1`,
      [tokenHash],
    );
    return rows[0] ?? null;
  }

  /** Liveness touch on every board/command poll (the prod heartbeat signal). */
  async touchSession(sessionId: string): Promise<void> {
    await this.pg.query(`UPDATE runtime.session SET last_used_at = now() WHERE id = $1`, [
      sessionId,
    ]);
  }

  /** Last heartbeat timestamp for a session, or null. Reads BEFORE the touch so a
   * caller can detect a status transition. */
  async sessionLastUsedAt(sessionId: string, merchantId: string): Promise<string | null> {
    const { rows } = await this.pg.query<{ last_used_at: string | null }>(
      `SELECT last_used_at FROM runtime.session
        WHERE id = $1::uuid AND merchant_id = $2::uuid AND is_active = true`,
      [sessionId, merchantId],
    );
    return rows[0]?.last_used_at ?? null;
  }

  /** Heartbeat endpoint: touch + record source ip in metadata. */
  async heartbeatTouch(sessionId: string, merchantId: string, ip: string | null): Promise<boolean> {
    const { rowCount } = await this.pg.query(
      `UPDATE runtime.session
          SET last_used_at = now(),
              metadata = metadata || jsonb_build_object('ip', $2::text)
        WHERE id = $1::uuid AND merchant_id=$3::uuid AND is_active = true`,
      [sessionId, ip, merchantId],
    );
    return (rowCount ?? 0) > 0;
  }

  async listDevices(merchantId: string, locationId: string | null): Promise<DeviceListRow[]> {
    const locClause = locationId
      ? `AND COALESCE(dv.location_id::text, s.metadata->>'location_id') = $2`
      : '';
    const params = locationId ? [merchantId, locationId] : [merchantId];
    const { rows } = await this.pg.query<DeviceListRow>(
      `SELECT s.id AS device_id, s.principal_id AS device_registry_id,
              dv.kind AS device_type,
              COALESCE(dv.location_id::text, s.metadata->>'location_id') AS location_id,
              loc.name AS location_name, s.station_id, st.name AS station_name,
              s.device_name, s.last_used_at, s.is_active, s.metadata
         FROM runtime.session s
         LEFT JOIN merchant.device dv
           ON dv.merchant_id = s.merchant_id AND dv.id = s.principal_id
         LEFT JOIN merchant.station st
           ON st.merchant_id = s.merchant_id AND st.id = s.station_id
         LEFT JOIN merchant.location loc
           ON loc.merchant_id = s.merchant_id AND loc.id = dv.location_id
        WHERE s.merchant_id = $1 AND s.is_active = true
          AND s.principal_type = 'device' ${locClause}
          -- POS terminals also hold a principal_type='device' session, and they used to
          -- surface here as nameless cards with no station and no order count: this view
          -- reads a KDS session, and a POS session has none of what it renders. The POS
          -- registry has its own route. Two guards, because a session can outlive the
          -- device row the join reaches for.
          AND COALESCE(dv.kind, 'kds') <> 'pos_terminal'
          AND COALESCE(s.metadata->>'app', 'kds') <> 'pos'
        ORDER BY s.last_used_at DESC NULLS LAST, s.created_at DESC`,
      params,
    );
    return rows;
  }

  /**
   * Deactivate the session and archive its registry device row (one tx).
   *
   * ⚠️ `revoked_at` IS NOT OPTIONAL. `session_revocation_ck` asserts
   * `is_active = (revoked_at is null)`, so clearing `is_active` alone raises 23514
   * and the device keeps its live session. The DDL trigger
   * `runtime.revoke_device_sessions` writes all three columns; this statement did
   * not, and no test reached it. The trigger does not cover this path either — it
   * fires on status `revoked`/`replaced`/`rotated`, and a retire is none of those.
   *
   * `coalesce` keeps a second revoke idempotent, exactly as the trigger does: the
   * row stays revoked, the original timestamp and reason survive, and the caller
   * still gets a row back — so re-revoking answers `ok`, not `device_not_found`.
   */
  async revokeSession(merchantId: string, deviceId: string): Promise<boolean> {
    return this.pg.workerTx(async (client) => {
      const sess = await client.query(
        `UPDATE runtime.session
            SET is_active = false,
                revoked_at = coalesce(revoked_at, now()),
                revoked_reason = coalesce(revoked_reason, 'device_retired')
          WHERE id = $1 AND merchant_id = $2
        RETURNING principal_id,metadata->>'location_id' AS location_id`,
        [deviceId, merchantId],
      );
      if (sess.rowCount === 0) return false;
      const registryId = sess.rows[0]?.principal_id;
      if (registryId) {
        await client.query(
          `UPDATE merchant.device SET status = 'retired', updated_at = now()
            WHERE id = $1 AND merchant_id = $2`,
          [registryId, merchantId],
        );
      }
      await auditKitchenConfiguration(client, {
        merchantId,
        locationId: sess.rows[0]?.location_id ?? null,
        eventType: 'kitchen_station_changed',
        entityType: 'kds_device',
        entityId: registryId,
        publicData: { action: 'revoked' },
      });
      return true;
    });
  }

  /** Update the session's display fields and keep the registry row in sync. */
  async updateSession(
    merchantId: string,
    deviceId: string,
    patch: { deviceName?: string | null; stationId?: string | null },
  ): Promise<boolean> {
    // stationId === undefined → the PATCH omitted station_id, so leave it
    // untouched (a rename must not wipe the assignment). An explicit null clears.
    const setStation = patch.stationId !== undefined;
    return this.pg.workerTx(async (client) => {
      const sess = await client.query<{ principal_id: string; location_id: string | null }>(
        `UPDATE runtime.session
            SET device_name = COALESCE($3, device_name),
                station_id  = CASE WHEN $5 THEN $4 ELSE station_id END
          WHERE id = $1 AND merchant_id = $2
        RETURNING principal_id,metadata->>'location_id' AS location_id`,
        [deviceId, merchantId, patch.deviceName ?? null, patch.stationId ?? null, setStation],
      );
      if (sess.rowCount === 0) return false;
      const registryId = sess.rows[0]?.principal_id;
      if (registryId) {
        await client.query(
          `UPDATE merchant.device
              SET name = COALESCE($3, name),
                  station_id = CASE WHEN $5 THEN $4 ELSE station_id END,
                  updated_at = now()
            WHERE id = $1 AND merchant_id = $2`,
          [registryId, merchantId, patch.deviceName ?? null, patch.stationId ?? null, setStation],
        );
        if (setStation) {
          await client.query(
            `UPDATE merchant.kitchen_device_station
                SET active=false,configuration_version=configuration_version+1,
                    updated_at=clock_timestamp()
              WHERE merchant_id=$1::uuid AND device_id=$2::uuid AND active`,
            [merchantId, registryId],
          );
          const locationId = sess.rows[0]?.location_id;
          if (patch.stationId && locationId) {
            await client.query(
              `INSERT INTO merchant.kitchen_device_station
                 (merchant_id,location_id,device_id,station_id,active)
               VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,true)
               ON CONFLICT (device_id,station_id) DO UPDATE SET
                 active=true,configuration_version=merchant.kitchen_device_station.configuration_version+1,
                 updated_at=clock_timestamp()`,
              [merchantId, locationId, registryId, patch.stationId],
            );
          }
        }
      }
      await auditKitchenConfiguration(client, {
        merchantId,
        locationId: sess.rows[0]?.location_id ?? null,
        eventType: 'kitchen_station_changed',
        entityType: 'kds_device',
        entityId: registryId,
        publicData: {
          action: 'updated',
          assignmentChanged: setStation,
          stationId: patch.stationId ?? null,
        },
      });
      return true;
    });
  }

  // ── Exact station board and ordered event feed ─────────────────────────────
  async boardSnapshot(
    merchantId: string,
    locationId: string,
    stationIds: string[],
  ): Promise<TicketRow[]> {
    const { rows } = await this.pg.query<TicketRow>(
      `SELECT ko.id::text AS ticket_id,ko.source_order_id::text AS source_transaction_id,
              ko.public_reference,ko.fulfillment_type,
              ko.merchant_id::text AS merchant_id,ko.source AS source_channel,
              CASE WHEN cancellation.cancelled THEN 'cancelled' ELSE ko.status END AS status,
              ko.location_id::text,ko.priority,ko.business_date::text,
              ko.preparation_started_at,ko.version,
              i.station_id::text AS station_id,s.name AS station_name,
              s.alert_settings,
              ko.queued_at AS created_at,
              ko.updated_at AS updated_at,
              coalesce(e.last_event_sequence,0) AS last_event_sequence,
              -- §8.5 and D8: compose the station ticket items and allergen labels
              -- directly from merchant.kitchen_order_item in a single pass.
              coalesce(jsonb_agg(jsonb_build_object(
                'id',i.id::text,'sourceOrderItemId',i.source_order_item_id::text,
                'status',CASE WHEN cancellation.cancelled THEN 'cancelled' ELSE i.status END,
                'productName',i.product_name,'variantName',i.variant_name,
                'modifiers',i.modifiers,'quantity',i.quantity,'preparationNote',i.preparation_note,
                'displayOrder',i.display_order,'targetSeconds',i.target_seconds,'version',i.version,
                'courseNumber',i.course_number,
                'fired',(i.course_number <= ko.fired_through_course),
                'allergens',case when i.product_id is null then '[]'::jsonb else coalesce((
                  select jsonb_agg(jsonb_build_object('code',a.code,'label',a.label)
                                   order by a.code)
                    from merchant.product_allergen_labels(ko.merchant_id,i.product_id,null) a
                ),'[]'::jsonb) end
              ) order by i.display_order,i.id) filter (where i.id is not null),'[]'::jsonb) AS items,
              ko.fired_through_course
         FROM merchant.kitchen_order ko
         JOIN merchant.kitchen_order_item i
           ON i.kitchen_order_id=ko.id AND i.merchant_id=ko.merchant_id
         JOIN merchant.station s ON s.id=i.station_id AND s.merchant_id=ko.merchant_id
         LEFT JOIN LATERAL (
           SELECT max(event.sequence) AS last_event_sequence
             FROM merchant.kitchen_event event
            WHERE event.kitchen_order_id=ko.id AND event.merchant_id=ko.merchant_id
         ) e ON true
         CROSS JOIN LATERAL (SELECT ${commercialCancellationSql('ko')} OR ko.status='cancelled' AS cancelled) cancellation
        WHERE ko.merchant_id=$1::uuid AND ko.location_id=$2::uuid
          AND i.station_id=ANY($3::uuid[])
          AND ko.status IN ('queued','in_preparation','partially_ready','ready','exception','cancelled')
          AND EXISTS (SELECT 1 FROM merchant.kitchen_order_item pending
            WHERE pending.merchant_id=ko.merchant_id AND pending.kitchen_order_id=ko.id
              AND pending.station_id=i.station_id
              AND (cancellation.cancelled OR pending.status<>'cancelled')
              AND pending.station_completed_at IS NULL)
        GROUP BY ko.id,i.station_id,s.id,e.last_event_sequence,cancellation.cancelled
        ORDER BY CASE ko.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
                 ko.queued_at,ko.id`,
      [merchantId, locationId, stationIds],
    );
    return rows;
  }

  /**
   * The trading day an all-day count is for (§8H step 6).
   *
   * Three answers, in order of authority: the day the caller named; otherwise the
   * newest day that has orders at this location — the day the kitchen is actually
   * on; otherwise the day the merchant's own clock is in, derived exactly as
   * `merchant.tg_business_date` derives it (timezone, then the day-start offset
   * subtracted before the cast). The last one matters because a kitchen with no
   * orders yet still has to be told which day it is counting, and midnight is not
   * the answer — an 01:00 order belongs to the previous trading day when the café
   * opens at 07:00 and its day starts at 06:00.
   */
  async allDayBusinessDate(
    merchantId: string,
    locationId: string,
    businessDate: string | null,
  ): Promise<string | null> {
    const { rows } = await this.pg.query<{ businessDate: string | null }>(
      `SELECT coalesce(
                $3::date,
                (SELECT max(ko.business_date) FROM merchant.kitchen_order ko
                  WHERE ko.merchant_id=$1::uuid AND ko.location_id=$2::uuid),
                ((now() AT TIME ZONE m.timezone) - m.business_day_start::interval)::date
              )::text AS "businessDate"
         FROM merchant.merchant m
        WHERE m.id=$1::uuid`,
      [merchantId, locationId, businessDate],
    );
    return rows[0]?.businessDate ?? null;
  }

  /**
   * Every item the kitchen was asked for that day, counted (§8H step 6).
   *
   * Two counts because they answer different questions: `ordered` is the day's
   * whole demand, `outstanding` is what has not been marked ready. A cancelled
   * ORDER and a cancelled ITEM are both excluded from `ordered` — neither was
   * cooked — and an item of a cancelled order is excluded from `outstanding` too.
   */
  async allDayCounts(
    merchantId: string,
    locationId: string,
    businessDate: string,
  ): Promise<KitchenAllDayRow[]> {
    const { rows } = await this.pg.query<KitchenAllDayRow>(
      `SELECT i.product_name AS "productName",
              i.variant_name AS "variantName",
              coalesce(sum(i.quantity) FILTER (
                WHERE ko.status <> 'cancelled' AND NOT ${commercialCancellationSql('ko')}
                  AND i.status <> 'cancelled'), 0)::int
                AS "ordered",
              coalesce(sum(i.quantity) FILTER (
                WHERE ko.status <> 'cancelled' AND NOT ${commercialCancellationSql('ko')}
                  AND i.status NOT IN ('ready','cancelled')), 0)::int
                AS "outstanding"
         FROM merchant.kitchen_order ko
         JOIN merchant.kitchen_order_item i ON i.kitchen_order_id = ko.id
        WHERE ko.merchant_id=$1::uuid
          AND ko.location_id=$2::uuid
          AND ko.business_date=$3::date
        GROUP BY i.product_name, i.variant_name
        ORDER BY i.product_name, i.variant_name NULLS FIRST`,
      [merchantId, locationId, businessDate],
    );
    return rows;
  }

  async ticketEvents(
    merchantId: string,
    locationId: string,
    stationIds: string[],
    afterSequence: number,
    limit: number,
  ): Promise<EventRow[]> {
    const { rows } = await this.pg.query<EventRow>(
      `SELECT e.sequence,e.kitchen_order_id::text AS ticket_id,
              e.merchant_id::text AS merchant_id,ko.source_order_id::text AS source_transaction_id,
              e.kind,e.status,e.occurred_at::text AS occurred_at,'umi_api'::text AS source,
              e.safe_payload AS payload,e.location_id::text,e.station_id::text,
              e.aggregate_version,e.correlation_id
         FROM merchant.kitchen_event e
         JOIN merchant.kitchen_order ko ON ko.id=e.kitchen_order_id AND ko.merchant_id=e.merchant_id
        WHERE e.merchant_id=$1::uuid AND e.location_id=$2::uuid
          AND e.sequence > $4
          AND (e.station_id=ANY($3::uuid[]) OR EXISTS (
            SELECT 1 FROM merchant.kitchen_order_item i
             WHERE i.merchant_id=e.merchant_id AND i.kitchen_order_id=e.kitchen_order_id
               AND i.station_id=ANY($3::uuid[])
          ))
        ORDER BY e.sequence ASC
        LIMIT LEAST(GREATEST($5, 1), 500)`,
      [merchantId, locationId, stationIds, afterSequence, limit],
    );
    return rows;
  }

  /** Most-recent events for the dashboard ticker. */
  async recentEvents(merchantId: string, limit: number): Promise<EventRow[]> {
    const { rows } = await this.pg.query<EventRow>(
      `SELECT e.sequence,e.kitchen_order_id AS ticket_id,e.merchant_id,
              ko.source_order_id AS source_transaction_id,e.kind,e.status,
              e.occurred_at,'umi_api'::text AS source,e.safe_payload AS payload
         FROM merchant.kitchen_event e
         JOIN merchant.kitchen_order ko
           ON ko.merchant_id=e.merchant_id AND ko.id=e.kitchen_order_id
        WHERE e.merchant_id = $1::uuid
        ORDER BY e.sequence DESC
        LIMIT LEAST(GREATEST($2, 1), 200)`,
      [merchantId, limit],
    );
    return rows;
  }

  /** Dashboard order list (status filter + recent window). */
  async listOrders(
    merchantId: string,
    statuses: KitchenStatus[] | null,
    locationId: string | null,
    sinceHours: number,
  ): Promise<TicketRow[]> {
    const params: unknown[] = [merchantId, sinceHours];
    let statusClause = '';
    if (statuses && statuses.length) {
      const canonical = statuses.flatMap((status) => {
        if (status === 'new' || status === 'accepted') return ['queued'];
        if (status === 'preparing') return ['in_preparation'];
        if (status === 'partial_cancelled') return ['partially_ready'];
        return [status];
      });
      params.push([...new Set(canonical)]);
      statusClause = `AND ko.status = ANY($${params.length}::text[])`;
    }
    let locClause = '';
    if (locationId) {
      params.push(locationId);
      locClause = `AND ko.location_id = $${params.length}::uuid`;
    }
    const { rows } = await this.pg.query<TicketRow>(
      `SELECT ko.id AS ticket_id,ko.source_order_id AS source_transaction_id,
              ko.public_reference,
              ko.merchant_id,ko.source AS source_channel,ko.status,
              NULL::uuid AS station_id,NULL::text AS station_name,
              ko.created_at,ko.updated_at,
              coalesce(e.last_event_sequence,0) AS last_event_sequence,
              ko.fired_through_course,
              coalesce(jsonb_agg(jsonb_build_object(
                'id',i.id::text,'productName',i.product_name,'variantName',i.variant_name,
                'modifiers',i.modifiers,'quantity',i.quantity,'preparationNote',i.preparation_note,
                'displayOrder',i.display_order,'targetSeconds',i.target_seconds,
                'status',i.status,'version',i.version,
                -- §8H step 4, derived with the same rule as boardSnapshot: a held
                -- item is returned with fired=false, never filtered out.
                'courseNumber',i.course_number,
                'fired',(i.course_number <= ko.fired_through_course),
                -- §8.5, and D8: the list is DERIVED from the product's recipe on every
                -- read, never stored on the ticket. A line whose product_id is null has
                -- no recipe to explode, so it says an empty list, which means "no
                -- ingredient is recorded", which is the honest answer.
                'allergens',case when i.product_id is null then '[]'::jsonb else coalesce((
                  select jsonb_agg(jsonb_build_object('code',a.code,'label',a.label)
                                   order by a.code)
                    from merchant.product_allergen_labels(ko.merchant_id,i.product_id,null) a
                ),'[]'::jsonb) end
              ) order by i.display_order,i.id) filter (where i.id is not null),'[]'::jsonb) AS items
         FROM merchant.kitchen_order ko
         JOIN merchant.kitchen_order_item i
           ON i.merchant_id=ko.merchant_id AND i.kitchen_order_id=ko.id
         LEFT JOIN LATERAL (
           SELECT max(event.sequence) AS last_event_sequence
             FROM merchant.kitchen_event event
            WHERE event.merchant_id=ko.merchant_id AND event.kitchen_order_id=ko.id
         ) e ON true
        WHERE ko.merchant_id = $1::uuid
          AND ko.created_at >= now() - make_interval(hours => $2)
          ${statusClause}
          ${locClause}
        GROUP BY ko.id,e.last_event_sequence
        ORDER BY ko.created_at DESC`,
      params,
    );
    return rows;
  }

  // ── Command writes (transition / partial cancel) ───────────────────────────

  /** Load an order for the device-scope check (merchant-scoped; by id or source tx). */
  async loadOrderForScope(
    merchantId: string,
    ticketId: string,
    ticketUuid: string | null,
  ): Promise<OrderScopeRow | null> {
    const { rows } = await this.pg.query<
      OrderScopeRow & { status: KitchenOrderStatus; station_ids: string[]; version: string }
    >(
      `SELECT ko.id,ko.merchant_id,ko.location_id,ko.source_order_id::text,
              min(i.station_id::text) AS station_id,
              array_agg(DISTINCT i.station_id::text) FILTER (WHERE i.station_id IS NOT NULL)
                AS station_ids,
              ko.status,ko.version::text,co.customer_id AS person_id,
              coalesce(co.external_ref,co.id::text) AS source_transaction_id
         FROM merchant.kitchen_order ko
         JOIN merchant.customer_order co ON co.id=ko.source_order_id AND co.merchant_id=ko.merchant_id
         JOIN merchant.kitchen_order_item i ON i.kitchen_order_id=ko.id AND i.merchant_id=ko.merchant_id
        WHERE ko.merchant_id=$3::uuid
          AND (($2::uuid IS NOT NULL AND ko.id=$2::uuid)
               OR ko.public_reference=$1 OR co.external_ref=$1)
        GROUP BY ko.id,co.id
        LIMIT 1`,
      [ticketId, ticketUuid, merchantId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      ...row,
      version: Number(row.version),
      kitchen_order_status: row.status,
      kitchen_status: mapCanonicalKitchenStatus(row.status),
    };
  }

  /**
   * Resolve a cart id that existed only on the till.
   *
   * A cart opened in the offline journal gets a server cart id when replay
   * accepts `pos.cart.open`. The LAN KDS knows the provisional id, so the
   * accepted replay ledger is the durable bridge between the two identities.
   */
  async resolveReplayCartId(merchantId: string, provisionalCartId: string): Promise<string | null> {
    const { rows } = await this.pg.query<{ official_id: string | null }>(
      `SELECT result->>'officialId' AS official_id
         FROM merchant.offline_replay_command
        WHERE merchant_id=$1::uuid
          AND command_type='pos.cart.open'
          AND payload->>'cartId'=$2
          AND result->>'status'='accepted'
        ORDER BY device_sequence DESC
        LIMIT 1`,
      [merchantId, provisionalCartId],
    );
    return rows[0]?.official_id ?? null;
  }

  /**
   * Resolve the local cart-line ids a LAN KDS command used to the official
   * kitchen-order item ids.
   *
   * A ticket that was fired while the WAN was down is built from the cart's
   * local lines, so its item ids are cart-line ids. The replay ledger has
   * already turned those lines into kitchen-order items; `lineMap` carries the
   * display order the host showed the cook. Without this translation a KDS
   * command writes a `kitchen_command` row with an id that does not exist in
   * `kitchen_order_item`, and PostgreSQL refuses the whole replay batch with
   * `kitchen_command_item_fk`.
   */
  async resolveReplayOrderItemIds(
    merchantId: string,
    cartId: string,
    kitchenOrderId: string,
    itemIds: string[],
    lineMap: Record<string, number>,
  ): Promise<string[] | null> {
    if (itemIds.length === 0) return [];
    const { rows } = await this.pg.query<{
      id: string;
      orderItemId: string | null;
    }>(
      `SELECT line.id::text, koi.id::text AS "orderItemId"
         FROM merchant.pos_cart_line line
         JOIN merchant.kitchen_order_item koi
           ON koi.merchant_id=line.merchant_id
          AND koi.source_order_item_id=line.order_item_id
          AND koi.kitchen_order_id=$3::uuid
        WHERE line.merchant_id=$1::uuid AND line.cart_id=$2::uuid
          AND line.order_item_id IS NOT NULL
        ORDER BY line.created_at, line.id`,
      [merchantId, cartId, kitchenOrderId],
    );
    const resolved: string[] = [];
    for (const itemId of itemIds) {
      const displayOrder = lineMap[itemId];
      if (displayOrder == null) return null;
      const line = rows[displayOrder];
      if (!line?.orderItemId) return null;
      resolved.push(line.orderItemId);
    }
    return [...new Set(resolved)];
  }

  async executeKitchenCommand(input: {
    session: Omit<KdsDeviceSession, 'deviceId'> & { deviceId: string | null };
    actorUserId?: string | null;
    order: OrderScopeRow;
    commandId: string;
    idempotencyKey: string;
    correlationId: string;
    expectedVersion: number;
    commandType:
      | 'start_preparation'
      | 'mark_item_ready'
      | 'mark_order_ready'
      | 'complete'
      | 'recall'
      | 'cancel_ack'
      | 'change_priority'
      | 'fire_course';
    targetStatus: KitchenOrderStatus | null;
    itemIds: string[];
    reasonCode: string | null;
    reasonNote: string | null;
    priority: 'normal' | 'high' | 'urgent' | null;
    /**
     * §8H step 4. The course a `fire_course` command fires through, 1..20; the service
     * has already refused anything outside that range with a 400. Read by no other
     * command type, which is why it is optional: `start_preparation` and the rest carry
     * no course at all.
     */
    courseNumber?: number | null;
    payloadFingerprint: string;
    /**
     * The stations this command may act on. A paired iPad acts for its own single
     * station (`session.stationId`, the default here, unchanged). A POS-role device
     * has no station at all — `merchant.kitchen_device_station` is empty for it and
     * every POS session resolves to `station_id = null` — so it acts for the
     * stations of the ticket that belong to its own location, which is exactly the
     * set the board read shows it (defect D33, §8H step 3).
     */
    stationScope?: string[];
  }): Promise<{ status: 'succeeded' | 'conflict'; result: Record<string, unknown> }> {
    return this.pg.workerTx(async (client) => {
      const replay = await client.query<{
        id: string;
        idempotency_key: string;
        payload_fingerprint: string;
        status: string;
        result: Record<string, unknown> | null;
      }>(
        `SELECT id::text,idempotency_key,payload_fingerprint,status,result
           FROM merchant.kitchen_command
          WHERE merchant_id=$1::uuid AND (idempotency_key=$2 OR id=$3::uuid)
          FOR UPDATE`,
        [input.order.merchant_id, input.idempotencyKey, input.commandId],
      );
      if (replay.rows[0]) {
        if (
          replay.rows[0].id !== input.commandId ||
          replay.rows[0].idempotency_key !== input.idempotencyKey ||
          replay.rows[0].payload_fingerprint !== input.payloadFingerprint
        ) {
          return { status: 'conflict', result: { code: 'KITCHEN_FINGERPRINT_CONFLICT' } };
        }
        return {
          status: replay.rows[0].status === 'succeeded' ? 'succeeded' : 'conflict',
          result: replay.rows[0].result ?? { code: 'KITCHEN_COMMAND_CONFLICT' },
        };
      }

      const locked = await client.query<{
        id: string;
        status: KitchenOrderStatus;
        version: string;
        location_id: string;
        fired_through_course: number | string;
        updated_at: Date | string;
        commercially_cancelled: boolean;
      }>(
        `SELECT ko.id::text,ko.status,ko.version::text,ko.location_id::text,
                ko.fired_through_course,ko.updated_at,
                ${commercialCancellationSql('ko')} AS commercially_cancelled
           FROM merchant.kitchen_order ko
          WHERE ko.id=$1::uuid AND ko.merchant_id=$2::uuid AND ko.location_id=$3::uuid
          FOR UPDATE OF ko`,
        [input.order.id, input.order.merchant_id, input.session.locationId],
      );
      const current = locked.rows[0];
      const stationScope = input.stationScope?.length
        ? input.stationScope
        : input.session.stationId
          ? [input.session.stationId]
          : [];
      if (!current || stationScope.length === 0 || !input.session.locationId) {
        return { status: 'conflict', result: { code: 'KITCHEN_SCOPE_CONFLICT' } };
      }
      // One station did it, or it spans the ticket's routing and no single station
      // owns it. The event column is a single uuid and the item rows keep the real
      // routing either way, so null here reads as "the ticket", not as "nowhere".
      const eventStationId = stationScope.length === 1 ? stationScope[0] : null;
      const assigned = await client.query(
        `SELECT 1 FROM merchant.kitchen_order_item i
          WHERE i.merchant_id=$1::uuid AND i.kitchen_order_id=$2::uuid
            AND i.station_id=ANY($3::uuid[]) LIMIT 1`,
        [input.order.merchant_id, input.order.id, stationScope],
      );
      if (!assigned.rows[0]) {
        return { status: 'conflict', result: { code: 'KITCHEN_STATION_SCOPE_CONFLICT' } };
      }

      const command = await client.query(
        `INSERT INTO merchant.kitchen_command
           (id,merchant_id,location_id,device_id,actor_user_id,kitchen_order_id,kitchen_order_item_id,
            command_type,idempotency_key,payload_fingerprint,expected_version,status,
            correlation_id)
         VALUES ($1::uuid,$2::uuid,$3::uuid,
                 (SELECT s.principal_id FROM runtime.session s
                   WHERE s.id=$11::uuid AND s.merchant_id=$2::uuid AND s.is_active),
                 $12::uuid,$4::uuid,$5::uuid,$6,$7,$8,$9,'pending',$10)
         ON CONFLICT DO NOTHING`,
        [
          input.commandId,
          input.order.merchant_id,
          input.session.locationId,
          input.order.id,
          input.itemIds[0] ?? null,
          input.commandType,
          input.idempotencyKey,
          input.payloadFingerprint,
          input.expectedVersion,
          input.correlationId,
          input.session.deviceId,
          input.actorUserId ?? null,
        ],
      );
      if ((command.rowCount ?? 0) !== 1) {
        const winner = await client.query<{
          id: string;
          idempotency_key: string;
          payload_fingerprint: string;
          status: string;
          result: Record<string, unknown> | null;
        }>(
          `SELECT id::text,idempotency_key,payload_fingerprint,status,result
             FROM merchant.kitchen_command
            WHERE merchant_id=$1::uuid AND (idempotency_key=$2 OR id=$3::uuid)`,
          [input.order.merchant_id, input.idempotencyKey, input.commandId],
        );
        const recovered = winner.rows[0];
        if (
          recovered?.id === input.commandId &&
          recovered.idempotency_key === input.idempotencyKey &&
          recovered.payload_fingerprint === input.payloadFingerprint
        ) {
          return {
            status: recovered.status === 'succeeded' ? 'succeeded' : 'conflict',
            result: recovered.result ?? { code: 'KITCHEN_COMMAND_CONFLICT' },
          };
        }
        return { status: 'conflict', result: { code: 'KITCHEN_FINGERPRINT_CONFLICT' } };
      }

      // §8H step 4: `fire_course` is a MONOTONE advance. Asking for a course the ticket
      // has already fired through — a late retry, or two tills tapping the same button —
      // is neither an invalid transition nor a second firing. It answers with the
      // ticket's CURRENT state (current status, current version, current latest event
      // sequence), writes no bump, no event and no nudge, and leaves the version check
      // out of it: nothing was written, so a stale `expectedVersion` is not a conflict.
      const requestedCourse =
        input.commandType === 'fire_course' ? (input.courseNumber ?? null) : null;
      const cancelled = current.commercially_cancelled || current.status === 'cancelled';
      if (cancelled && input.commandType !== 'cancel_ack') {
        const result = { code: 'KITCHEN_INVALID_TRANSITION', currentStatus: 'cancelled' };
        await finishKitchenCommand(client, input.commandId, 'conflict', result);
        return { status: 'conflict', result };
      }
      const currentFiredThroughCourse = Number(current.fired_through_course ?? 1);
      // The service refuses a course outside 1..20 with a 400 before it gets here. This is
      // the last line of defence, not a second copy of that check: a `fire_course` that
      // names no course at all would otherwise bump the version and write an event without
      // firing anything, which is the one outcome no caller could diagnose from the reply.
      if (
        input.commandType === 'fire_course' &&
        (requestedCourse === null || requestedCourse < 1 || requestedCourse > 20)
      ) {
        const result = { code: 'KITCHEN_COURSE_INVALID', courseNumber: requestedCourse };
        await finishKitchenCommand(client, input.commandId, 'conflict', result);
        return { status: 'conflict', result };
      }
      if (
        input.commandType === 'fire_course' &&
        requestedCourse !== null &&
        requestedCourse <= currentFiredThroughCourse
      ) {
        const latest = await client.query<{ sequence: string | null }>(
          `SELECT max(sequence)::text AS sequence FROM merchant.kitchen_event
            WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid`,
          [input.order.merchant_id, input.order.id],
        );
        const result = {
          kitchenOrderId: input.order.id,
          status: current.status,
          version: Number(current.version),
          sequence: Number(latest.rows[0]?.sequence ?? 0),
          updatedAt: new Date(current.updated_at).toISOString(),
        };
        await finishKitchenCommand(client, input.commandId, 'succeeded', result);
        return { status: 'succeeded', result };
      }

      if (Number(current.version) !== input.expectedVersion) {
        const result = {
          code: 'KITCHEN_VERSION_CONFLICT',
          expectedVersion: input.expectedVersion,
          currentVersion: Number(current.version),
        };
        await finishKitchenCommand(client, input.commandId, 'conflict', result);
        return { status: 'conflict', result };
      }

      const requestedStatus = commandTarget(input.commandType, current.status);
      if (
        requestedStatus &&
        !(cancelled && input.commandType === 'cancel_ack') &&
        !(
          input.commandType === 'complete' &&
          input.itemIds.length > 0 &&
          ['queued', 'in_preparation', 'partially_ready', 'ready', 'exception'].includes(
            current.status,
          )
        ) &&
        !(
          current.status === 'exception' &&
          ['mark_item_ready', 'mark_order_ready'].includes(input.commandType)
        ) &&
        !(
          requestedStatus === current.status &&
          ['start_preparation', 'mark_item_ready', 'mark_order_ready'].includes(input.commandType)
        ) &&
        validateKitchenTransition(current.status, requestedStatus, input.commandType === 'recall')
      ) {
        const result = { code: 'KITCHEN_INVALID_TRANSITION', currentStatus: current.status };
        await finishKitchenCommand(client, input.commandId, 'conflict', result);
        return { status: 'conflict', result };
      }

      let effectCount = 1;
      let newlyReadyItemIds: string[] = [];
      if (input.commandType === 'cancel_ack' && cancelled) {
        // Descartar confirma el aviso sólo para los ítems de esta estación.
        const effect = await client.query(
          `UPDATE merchant.kitchen_order_item SET status='cancelled',version=version+1,
                  cancelled_at=coalesce(cancelled_at,clock_timestamp()),
                  station_completed_at=clock_timestamp(),updated_at=clock_timestamp()
            WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
              AND station_id=ANY($3::uuid[])
              AND (cardinality($4::uuid[])=0 OR id=ANY($4::uuid[]))
              AND station_completed_at IS NULL`,
          [input.order.merchant_id, input.order.id, stationScope, input.itemIds],
        );
        effectCount = effect.rowCount ?? 0;
      } else if (input.commandType === 'start_preparation' || input.commandType === 'recall') {
        const effect = await client.query(
          `UPDATE merchant.kitchen_order_item SET status='preparing',version=version+1,
                  station_completed_at=NULL,
                  preparation_started_at=coalesce(preparation_started_at,clock_timestamp()),
                  updated_at=clock_timestamp()
            WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
              AND station_id=ANY($3::uuid[])
              AND (cardinality($4::uuid[])=0 OR id=ANY($4::uuid[]))
              AND course_number <= $6
              AND (status='queued' OR ($5='recall' AND status='ready'))`,
          [
            input.order.merchant_id,
            input.order.id,
            stationScope,
            input.itemIds,
            input.commandType,
            currentFiredThroughCourse,
          ],
        );
        effectCount = effect.rowCount ?? 0;
      } else if (input.commandType === 'mark_item_ready') {
        if (input.itemIds.length === 0) {
          effectCount = 0;
        } else {
          const eligible = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM merchant.kitchen_order_item
              WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
                AND station_id=ANY($3::uuid[])
                AND id=ANY($4::uuid[]) AND status IN ('queued','preparing')
                AND course_number <= $5`,
            [
              input.order.merchant_id,
              input.order.id,
              stationScope,
              input.itemIds,
              currentFiredThroughCourse,
            ],
          );
          if (Number(eligible.rows[0]?.count ?? 0) !== input.itemIds.length) {
            effectCount = 0;
          } else {
            const effect = await client.query<{ id: string }>(
              `UPDATE merchant.kitchen_order_item SET status='ready',version=version+1,
                  ready_at=clock_timestamp(),updated_at=clock_timestamp()
                WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
                  AND station_id=ANY($3::uuid[])
                  AND id=ANY($4::uuid[]) AND status IN ('queued','preparing')
                  AND course_number <= $5
                RETURNING id::text`,
              [
                input.order.merchant_id,
                input.order.id,
                stationScope,
                input.itemIds,
                currentFiredThroughCourse,
              ],
            );
            effectCount = effect.rowCount ?? 0;
            newlyReadyItemIds = effect.rows.map((row) => row.id);
          }
        }
      } else if (input.commandType === 'complete') {
        // La comanda incluye las rondas anteriores. Valida todos los productos
        // seleccionados, pero cierra sólo los que aún no tienen confirmación.
        const eligible = await client.query<{ count: string; pending_count: string }>(
          `SELECT count(*)::text AS count,
                  count(*) FILTER (WHERE station_completed_at IS NULL)::text AS pending_count
           FROM merchant.kitchen_order_item
           WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
             AND station_id=ANY($3::uuid[]) AND (cardinality($4::uuid[])=0 OR id=ANY($4::uuid[]))
             AND status='ready'`,
          [input.order.merchant_id, input.order.id, stationScope, input.itemIds],
        );
        const count = Number(eligible.rows[0]?.count ?? 0);
        const pendingCount = Number(eligible.rows[0]?.pending_count ?? 0);
        if (pendingCount === 0 || (input.itemIds.length > 0 && count !== input.itemIds.length)) {
          effectCount = 0;
        } else {
          const effect = await client.query(
            `UPDATE merchant.kitchen_order_item SET station_completed_at=clock_timestamp(),
               version=version+1,updated_at=clock_timestamp()
             WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
               AND station_id=ANY($3::uuid[]) AND (cardinality($4::uuid[])=0 OR id=ANY($4::uuid[]))
               AND status='ready' AND station_completed_at IS NULL`,
            [input.order.merchant_id, input.order.id, stationScope, input.itemIds],
          );
          effectCount = effect.rowCount ?? 0;
        }
      } else if (input.commandType === 'mark_order_ready') {
        const effect = await client.query<{ id: string }>(
          `UPDATE merchant.kitchen_order_item SET status='ready',version=version+1,
                  ready_at=clock_timestamp(),updated_at=clock_timestamp()
            WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
              AND station_id=ANY($3::uuid[])
              AND status IN ('queued','preparing') AND course_number <= $4
            RETURNING id::text`,
          [input.order.merchant_id, input.order.id, stationScope, currentFiredThroughCourse],
        );
        effectCount = effect.rowCount ?? 0;
        newlyReadyItemIds = effect.rows.map((row) => row.id);
      } else if (input.commandType === 'cancel_ack') {
        const eligible =
          input.itemIds.length === 0
            ? null
            : await client.query<{ count: string }>(
                `SELECT count(*)::text AS count FROM merchant.kitchen_order_item
                  WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
                    AND station_id=ANY($3::uuid[]) AND id=ANY($4::uuid[])
                    AND status NOT IN ('cancelled','ready')`,
                [input.order.merchant_id, input.order.id, stationScope, input.itemIds],
              );
        if (eligible && Number(eligible.rows[0]?.count ?? 0) !== input.itemIds.length) {
          effectCount = 0;
        } else {
          const effect = await client.query(
            `UPDATE merchant.kitchen_order_item SET status='cancelled',version=version+1,
                  cancelled_at=clock_timestamp(),updated_at=clock_timestamp()
              WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid
                AND station_id=ANY($3::uuid[])
                AND (cardinality($4::uuid[])=0 OR id=ANY($4::uuid[]))
                AND status NOT IN ('cancelled','ready')`,
            [input.order.merchant_id, input.order.id, stationScope, input.itemIds],
          );
          effectCount = effect.rowCount ?? 0;
        }
      }
      if (effectCount === 0) {
        const result = { code: 'KITCHEN_INVALID_TRANSITION', currentStatus: current.status };
        await finishKitchenCommand(client, input.commandId, 'conflict', result);
        return { status: 'conflict', result };
      }

      const itemRows = await client.query<{
        status: KitchenItemStatus;
        station_completed_at: Date | null;
      }>(
        `SELECT status,station_completed_at FROM merchant.kitchen_order_item
          WHERE merchant_id=$1::uuid AND kitchen_order_id=$2::uuid`,
        [input.order.merchant_id, input.order.id],
      );
      let nextStatus: KitchenOrderStatus;
      if (cancelled) nextStatus = 'cancelled';
      else if (input.commandType === 'complete')
        nextStatus = itemRows.rows.every(
          (row) =>
            row.status === 'cancelled' ||
            (row.status === 'ready' && row.station_completed_at !== null),
        )
          ? 'completed'
          : deriveKitchenOrderStatus(itemRows.rows.map((row) => row.status));
      // `fire_course` fires a course, it does not move the ticket: the status passes
      // through exactly as `change_priority` passes it, rather than being recomputed
      // from the item rows, which a course never touches.
      else if (input.commandType === 'change_priority' || input.commandType === 'fire_course')
        nextStatus = current.status;
      else nextStatus = deriveKitchenOrderStatus(itemRows.rows.map((row) => row.status));
      const nextVersion = Number(current.version) + 1;
      const updated = await client.query<{ updated_at: Date | string }>(
        `UPDATE merchant.kitchen_order
            SET status=$3,priority=coalesce($4,priority),version=$5,
                fired_through_course=CASE WHEN $8::smallint IS NULL THEN fired_through_course
                  ELSE greatest(fired_through_course,$8::smallint) END,
                preparation_started_at=CASE WHEN $3='in_preparation'
                  THEN coalesce(preparation_started_at,clock_timestamp()) ELSE preparation_started_at END,
                ready_at=CASE WHEN $3='ready' THEN clock_timestamp() ELSE ready_at END,
                completed_at=CASE WHEN $3='completed' THEN clock_timestamp() ELSE completed_at END,
                cancelled_at=CASE WHEN $3='cancelled' THEN clock_timestamp() ELSE cancelled_at END,
                cancellation_code=coalesce($6,cancellation_code),
                cancellation_note=coalesce($7,cancellation_note),updated_at=clock_timestamp()
          WHERE id=$1::uuid AND merchant_id=$2::uuid
          RETURNING updated_at`,
        [
          input.order.id,
          input.order.merchant_id,
          nextStatus,
          input.priority,
          nextVersion,
          input.reasonCode,
          input.reasonNote,
          requestedCourse,
        ],
      );
      if (input.order.source_order_id) {
        await syncMenuOrderStatus(
          client,
          input.order.merchant_id,
          input.order.source_order_id,
          nextStatus,
        );
      }
      const kind = kitchenEventKind(input.commandType);
      const event = await client.query<{ event_id: string; sequence: string }>(
        `INSERT INTO merchant.kitchen_event
           (event_id,merchant_id,location_id,kitchen_order_id,kitchen_order_item_id,
            station_id,kind,aggregate_version,status,safe_payload,correlation_id)
         VALUES (gen_random_uuid(),$1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8,
                 jsonb_build_object('reasonCode',$9::text)
                   || CASE WHEN $11::smallint IS NULL THEN '{}'::jsonb
                           ELSE jsonb_build_object('firedThroughCourse',$11::smallint) END,$10)
         RETURNING event_id::text,sequence::text`,
        [
          input.order.merchant_id,
          input.session.locationId,
          input.order.id,
          input.itemIds[0] ?? null,
          eventStationId,
          kind,
          nextVersion,
          nextStatus,
          input.reasonCode,
          input.correlationId,
          requestedCourse,
        ],
      );
      const fcmProjectId = process.env.FCM_PROJECT_ID;
      const environment = process.env.UMI_ENVIRONMENT;
      if (
        fcmProjectId &&
        environment &&
        input.order.source_order_id &&
        newlyReadyItemIds.length > 0
      ) {
        const orderReady = nextStatus === 'ready';
        const itemIdsToNotify = orderReady ? newlyReadyItemIds.slice(0, 1) : newlyReadyItemIds;
        const pushType = orderReady ? 'kitchen_order_ready' : 'kitchen_item_ready';
        for (const itemId of itemIdsToNotify) {
          await client.query(
            `INSERT INTO runtime.outbox_event
               (merchant_id,topic,aggregate_id,idempotency_key,payload)
             VALUES ($1::uuid,$5,$2::uuid,$3,$4::jsonb)
             ON CONFLICT (merchant_id,idempotency_key) DO NOTHING`,
            [
              input.order.merchant_id,
              input.order.id,
              `pos.${pushType}:${event.rows[0].event_id}:${itemId}`,
              JSON.stringify({
                type: pushType,
                merchantId: input.order.merchant_id,
                kitchenOrderId: input.order.id,
                sourceOrderId: input.order.source_order_id,
                itemId,
                eventId: event.rows[0].event_id,
                environment,
                projectId: fcmProjectId,
              }),
              `pos.${pushType}`,
            ],
          );
        }
      }
      await client.query(
        `INSERT INTO merchant.audit_event
           (merchant_id,location_id,actor_user_id,command_id,event_type,entity_type,entity_id,outcome,
            public_data,correlation_id,event_hash)
         VALUES ($1::uuid,$2::uuid,$9::uuid,$3::uuid,$4,'kitchen_order',$5::uuid,'success',
                 jsonb_build_object('stationId',$6::text,'status',$7::text),$8,'')`,
        [
          input.order.merchant_id,
          input.session.locationId,
          input.commandId,
          `kitchen.${input.commandType}`,
          input.order.id,
          eventStationId,
          nextStatus,
          input.correlationId,
          input.actorUserId ?? null,
        ],
      );
      const result = {
        kitchenOrderId: input.order.id,
        status: nextStatus,
        version: nextVersion,
        sequence: Number(event.rows[0]?.sequence ?? 0),
        updatedAt: new Date(updated.rows[0].updated_at).toISOString(),
      };
      await finishKitchenCommand(client, input.commandId, 'succeeded', result);
      // The board's wake-up, inside the same transaction as the write that caused it. Postgres
      // delivers NOTIFY at COMMIT, so a cook's board is never woken to a change that rolled back,
      // and every path that moves a ticket — a bump, a ticket move, a recall, a priority change —
      // reaches this one line because they all execute a kitchen command.
      await client.query(`SELECT pg_notify('umi_kitchen_board', $1::text)`, [
        JSON.stringify({
          merchant_id: input.order.merchant_id,
          location_id: input.session.locationId,
          kitchen_order_id: input.order.id,
        }),
      ]);
      return { status: 'succeeded', result };
    });
  }
}
