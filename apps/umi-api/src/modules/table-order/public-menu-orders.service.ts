import { projectKitchenOrder } from '../kds/kitchen-projector';
import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  PublicOrderStatus,
  TableOrderPlaced,
  type PlacePickupOrderRequest,
  type ReviewPickupOrderRequest,
} from '@umi/contract';
import { PgService } from '../../shared/database/pg.service';
import { getRequestContext } from '../../shared/database/request-context';
import { writeOrder } from '../../shared/orders/order-writer';
import { IntegrityService } from '../integrity/integrity.service';
import {
  TableOrderRepository,
  hashTableOrderToken,
  type ResolvedTableOrderCredential,
} from './table-order.repository';
import { TableOrderService } from './table-order.service';
import { pickupAvailableNow, PICKUP_MAX_UNITS, PICKUP_REVIEW_MINUTES } from './public-menu-policy';

function pickupFailure(code: string | null) {
  const messages: Record<string, string> = {
    PICKUP_UNAVAILABLE: 'La sucursal no acepta solicitudes para recoger en este horario.',
    PICKUP_CONTACT_LIMIT: 'No puedes enviar otra solicitud por ahora. Consulta al restaurante.',
    PICKUP_LIMIT: 'El pedido supera el límite de unidades para recoger.',
    PICKUP_CONTACT_REQUIRED: 'Confirma que contactaste al cliente antes de aceptar.',
    PICKUP_EXPIRED: 'La solicitud venció. Recházala y pide al cliente que envíe otra.',
    PICKUP_PRICE_CHANGED:
      'El precio cambió. No se envió a cocina. Rechaza la solicitud y pide al cliente que revise el menú.',
    PICKUP_ALREADY_REVIEWED: 'Esta solicitud ya cambió. Actualiza la lista de Pedidos.',
    VARIANT_NOT_AVAILABLE:
      'Una presentación ya no está disponible. Rechaza la solicitud y consulta al cliente.',
    PRODUCT_UNAVAILABLE: 'Un producto ya no está disponible. No se envió a cocina.',
    MODIFIER_SELECTION_INVALID: 'Las opciones del producto cambiaron. No se envió a cocina.',
  };
  return new ConflictException({
    code: code ?? 'PICKUP_UNAVAILABLE',
    message:
      messages[code ?? ''] ?? 'No se pudo confirmar la solicitud. Actualiza y revisa el pedido.',
  });
}

@Injectable()
export class PublicMenuOrdersService {
  constructor(
    private readonly repo: TableOrderRepository,
    private readonly menus: TableOrderService,
    private readonly pg: PgService,
    private readonly integrity: IntegrityService,
  ) {}

  private async resolve(handle: string, locationId: string) {
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(handle)) throw new NotFoundException();
    const merchant = await this.repo.publicMerchant(handle);
    if (!merchant) throw new NotFoundException();
    const ctx = getRequestContext();
    if (!ctx) throw new Error('Public menu requires request context');
    ctx.merchantId = merchant.id;
    ctx.locationId = null;
    const branch = (await this.repo.publicLocations(merchant.id)).find((l) => l.id === locationId);
    if (!branch) throw new NotFoundException();
    ctx.locationId = locationId;
    return merchant;
  }

  async placePickup(handle: string, dto: PlacePickupOrderRequest) {
    dto = { ...dto, guestPhone: `+${dto.guestPhone.replace(/\D/g, '')}` };
    const merchant = await this.resolve(handle, dto.locationId);
    const result = await this.integrity.execute<ReturnType<typeof TableOrderPlaced.parse>>(
      {
        merchantId: merchant.id,
        locationId: dto.locationId,
        commandId: randomUUID(),
        idempotencyKey: dto.idempotencyKey,
        commandType: 'menu_pickup.place',
        payload: dto,
      },
      async (transaction) => {
        const { client } = transaction;
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `pickup:${merchant.id}:${dto.locationId}:${dto.guestPhone}`,
        ]);
        const profile = await this.repo.publicProfile(merchant.id, dto.locationId);
        if (!profile || !pickupAvailableNow(profile))
          return {
            ok: false,
            code: 'PICKUP_UNAVAILABLE',
            failureClass: 'conflict',
            retryable: true,
          };
        const count = dto.lines.reduce((sum, line) => sum + line.quantity, 0);
        if (count > PICKUP_MAX_UNITS)
          return { ok: false, code: 'PICKUP_LIMIT', failureClass: 'validation', retryable: false };
        const recent = await client.query<{ pending: number; recent: number }>(
          `SELECT count(*) FILTER (WHERE o.status='placed' AND p.accepted_at IS NULL AND p.expires_at>now())::int AS pending, count(*)::int AS recent
        FROM merchant.menu_pickup_order p JOIN merchant.customer_order o ON o.id=p.order_id AND o.merchant_id=p.merchant_id
        WHERE p.merchant_id=$1::uuid AND p.location_id=$2::uuid AND p.guest_phone=$3 AND p.created_at>now()-interval '1 hour'`,
          [merchant.id, dto.locationId, dto.guestPhone],
        );
        if (recent.rows[0].pending > 0 || recent.rows[0].recent >= 3)
          return {
            ok: false,
            code: 'PICKUP_CONTACT_LIMIT',
            failureClass: 'conflict',
            retryable: true,
          };
        const priced = await this.menus.priceGuestLines(
          client,
          merchant.id,
          dto.locationId,
          merchant.currency,
          dto.lines,
        );
        if (!priced.ok) return priced;
        const reference = `RECOGER · ${dto.idempotencyKey.replace(/-/g, '').slice(-10).toUpperCase()}`;
        const written = await writeOrder(client, {
          merchantId: merchant.id,
          locationId: dto.locationId,
          source: 'web',
          fulfillmentType: 'pickup',
          externalRef: reference,
          pickupPerson: dto.guestName,
          notes: dto.note,
          projectKitchen: false,
          lines: priced.value.map((line) => ({
            productId: line.productId,
            name: line.name,
            variantName: line.variantName,
            quantity: line.quantity,
            unitPriceCents: line.unitPriceCents,
            notes: line.note,
            modifiers: line.modifiers,
          })),
        });
        if (!written.created)
          return {
            ok: false,
            code: 'PICKUP_REFERENCE_CONFLICT',
            failureClass: 'conflict',
            retryable: false,
          };
        const intake = await client.query<{ expiresAt: Date }>(
          `INSERT INTO merchant.menu_pickup_order(order_id,merchant_id,location_id,request_key_hash,guest_phone,expires_at,requested_lines)
        VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,now()+($6::int*interval '1 minute'),$7::jsonb) RETURNING expires_at AS "expiresAt"`,
          [
            written.orderId,
            merchant.id,
            dto.locationId,
            hashTableOrderToken(dto.idempotencyKey),
            dto.guestPhone,
            PICKUP_REVIEW_MINUTES,
            JSON.stringify(dto.lines.map((line) => ({ ...line, note: null }))),
          ],
        );
        const total = await this.repo.orderTotal(client, written.orderId);
        await transaction.appendAudit({
          eventType: 'menu_pickup.requested',
          entityType: 'customer_order',
          entityId: written.orderId,
          outcome: 'success',
          publicData: { unitCount: count, requiresStaffAcceptance: true },
        });
        return {
          ok: true,
          value: {
            orderId: written.orderId,
            reference,
            status: 'placed',
            total: { minorUnits: total, currency: merchant.currency },
            unitCount: count,
            placedAt: new Date().toISOString(),
            created: true,
            trackingSupported: true,
            requiresStaffAcceptance: true,
            reviewExpiresAt: intake.rows[0].expiresAt.toISOString(),
          },
        };
      },
    );
    if (result.status !== 'succeeded' || !result.result) throw pickupFailure(result.failureCode);
    return TableOrderPlaced.parse({ ...result.result, created: !result.duplicate });
  }

  async reviewPickup(
    merchantId: string,
    orderId: string,
    allowedLocations: string[] | null,
    dto: ReviewPickupOrderRequest,
  ) {
    const result = await this.integrity.execute<{ orderId: string; status: string }>(
      {
        merchantId,
        locationId: allowedLocations?.length === 1 ? allowedLocations[0] : null,
        commandId: randomUUID(),
        idempotencyKey: dto.idempotencyKey,
        commandType: 'menu_pickup.review',
        payload: { orderId, ...dto },
      },
      async (transaction) => {
        const { client } = transaction;
        const data = await client.query<{
          locationId: string;
          status: string;
          acceptedAt: Date | null;
          expiresAt: Date;
          requestedLines: PlacePickupOrderRequest['lines'];
        }>(
          `SELECT o.location_id::text AS "locationId",o.status,p.accepted_at AS "acceptedAt",p.expires_at AS "expiresAt",p.requested_lines AS "requestedLines"
        FROM merchant.customer_order o JOIN merchant.menu_pickup_order p ON p.order_id=o.id AND p.merchant_id=o.merchant_id
        WHERE o.id=$1::uuid AND o.merchant_id=$2::uuid AND ($3::uuid[] IS NULL OR o.location_id=ANY($3::uuid[])) FOR UPDATE OF o,p`,
          [orderId, merchantId, allowedLocations],
        );
        const order = data.rows[0];
        if (!order)
          return {
            ok: false,
            code: 'RESOURCE_NOT_FOUND',
            failureClass: 'authorization',
            retryable: false,
          };
        if (order.status !== 'placed' || order.acceptedAt) {
          if (dto.decision === 'accept' && order.acceptedAt && order.status !== 'canceled')
            return { ok: true, value: { orderId, status: order.status } };
          if (dto.decision === 'reject' && order.status === 'canceled')
            return { ok: true, value: { orderId, status: order.status } };
          return {
            ok: false,
            code: 'PICKUP_ALREADY_REVIEWED',
            failureClass: 'conflict',
            retryable: false,
          };
        }
        if (dto.decision === 'accept') {
          if (!dto.contactConfirmed)
            return {
              ok: false,
              code: 'PICKUP_CONTACT_REQUIRED',
              failureClass: 'validation',
              retryable: false,
            };
          if (order.expiresAt <= new Date())
            return {
              ok: false,
              code: 'PICKUP_EXPIRED',
              failureClass: 'conflict',
              retryable: false,
            };
          const profile = await this.repo.publicProfile(merchantId, order.locationId);
          if (!profile || !pickupAvailableNow(profile))
            return {
              ok: false,
              code: 'PICKUP_UNAVAILABLE',
              failureClass: 'conflict',
              retryable: true,
            };
          const currency = (await this.repo.context(merchantId, order.locationId))?.currency;
          if (!currency)
            return {
              ok: false,
              code: 'PICKUP_UNAVAILABLE',
              failureClass: 'conflict',
              retryable: false,
            };
          const repriced = await this.menus.priceGuestLines(
            client,
            merchantId,
            order.locationId,
            currency,
            order.requestedLines,
          );
          if (!repriced.ok) return repriced;
          const currentTotal = repriced.value.reduce(
            (sum, line) => sum + line.quantity * line.unitPriceCents,
            0,
          );
          if (currentTotal !== (await this.repo.orderTotal(client, orderId)))
            return {
              ok: false,
              code: 'PICKUP_PRICE_CHANGED',
              failureClass: 'conflict',
              retryable: false,
            };
          await client.query(
            'UPDATE merchant.menu_pickup_order SET accepted_at=now() WHERE order_id=$1::uuid AND merchant_id=$2::uuid',
            [orderId, merchantId],
          );
          await projectKitchenOrder(client, merchantId, orderId);
        }
        const status = dto.decision === 'accept' ? 'preparing' : 'canceled';
        await client.query(
          `UPDATE merchant.customer_order SET status=$3,updated_at=now(),cancel_reason=CASE WHEN $3='canceled' THEN 'pickup_request_rejected' ELSE cancel_reason END WHERE id=$1::uuid AND merchant_id=$2::uuid`,
          [orderId, merchantId, status],
        );
        await client.query(
          "INSERT INTO merchant.order_event(order_id,kind,status) VALUES($1::uuid,'status_changed',$2)",
          [orderId, status],
        );
        await transaction.appendAudit({
          eventType: `menu_pickup.${dto.decision === 'accept' ? 'accepted' : 'rejected'}`,
          entityType: 'customer_order',
          entityId: orderId,
          outcome: 'success',
          publicData: { contactConfirmed: dto.decision === 'accept' && dto.contactConfirmed },
        });
        return { ok: true, value: { orderId, status } };
      },
    );
    if (result.status !== 'succeeded' || !result.result) throw pickupFailure(result.failureCode);
    return result.result;
  }

  async pickupStatus(handle: string, locationId: string, orderId: string, receiptKey: string) {
    const merchant = await this.resolve(handle, locationId);
    return this.status(merchant.id, locationId, orderId, receiptKey, null);
  }

  async tableStatus(credential: ResolvedTableOrderCredential, orderId: string, receiptKey: string) {
    return this.status(
      credential.merchantId,
      credential.locationId,
      orderId,
      receiptKey,
      credential,
    );
  }

  private async status(
    merchantId: string,
    locationId: string,
    orderId: string,
    receiptKey: string,
    credential: ResolvedTableOrderCredential | null,
  ) {
    const result = await this.pg.tquery<{
      orderId: string;
      reference: string;
      status: 'placed' | 'preparing' | 'ready' | 'completed' | 'canceled' | 'expired';
      requiresStaffAcceptance: boolean;
      fulfillmentType: 'pickup' | 'dine_in';
      total: { minorUnits: number; currency: string };
      lines: unknown[];
      updatedAt: Date;
    }>(
      merchantId,
      `SELECT o.id::text AS "orderId",o.external_ref AS reference,
      CASE WHEN o.status='canceled' THEN 'canceled'
        WHEN p.accepted_at IS NULL AND p.expires_at<now() AND o.status='placed' THEN 'expired'
        WHEN k.status='cancelled' THEN 'canceled'
        WHEN k.status='completed' THEN 'completed'
        WHEN k.status='ready' THEN 'ready'
        WHEN k.status IN ('in_preparation','partially_ready') THEN 'preparing'
        WHEN k.status IN ('queued','exception') THEN CASE WHEN p.accepted_at IS NOT NULL THEN 'preparing' ELSE 'placed' END
        ELSE o.status END AS status,
      (p.order_id IS NOT NULL AND p.accepted_at IS NULL AND o.status='placed' AND p.expires_at>now()) AS "requiresStaffAcceptance",
      o.fulfillment_type AS "fulfillmentType", jsonb_build_object('minorUnits',ot.total,'currency',m.currency) AS total,
      o.updated_at AS "updatedAt",
      coalesce((SELECT jsonb_agg(jsonb_build_object('name',i.name,'variantName',i.variant_name,'quantity',i.quantity,'total',jsonb_build_object('minorUnits',i.quantity*i.unit_price,'currency',m.currency),'note',i.notes,
        'modifiers',coalesce((SELECT jsonb_agg(im.name ORDER BY im.created_at) FROM merchant.order_item_modifier im WHERE im.order_item_id=i.id),'[]'::jsonb)) ORDER BY i.display_order,i.created_at) FROM merchant.order_item i WHERE i.order_id=o.id AND i.voided_at IS NULL),'[]'::jsonb) AS lines
      FROM merchant.customer_order o JOIN merchant.merchant m ON m.id=o.merchant_id JOIN merchant.order_total ot ON ot.order_id=o.id
      LEFT JOIN merchant.menu_pickup_order p ON p.order_id=o.id AND p.merchant_id=o.merchant_id
      LEFT JOIN merchant.table_order t ON t.order_id=o.id AND t.merchant_id=o.merchant_id
      LEFT JOIN merchant.kitchen_order k ON k.source_order_id=o.id AND k.merchant_id=o.merchant_id
      WHERE o.id=$1::uuid AND o.merchant_id=$2::uuid AND o.location_id=$3::uuid
      AND (($5::uuid IS NULL AND p.request_key_hash=$4) OR ($5::uuid IS NOT NULL AND t.credential_id=$5::uuid AND t.table_id=$6::uuid AND t.tracking_key_hash=$4))`,
      [
        orderId,
        merchantId,
        locationId,
        hashTableOrderToken(receiptKey),
        credential?.credentialId ?? null,
        credential?.tableId ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundException();
    return PublicOrderStatus.parse({ ...row, updatedAt: row.updatedAt.toISOString() });
  }
}
