import type { PoolClient } from 'pg';
import type { KitchenOrderStatus } from './kitchen-domain';

/** Cobrar conserva el trabajo pendiente. Sólo una cancelación comercial lo detiene. */
export function commercialCancellationSql(order: string): string {
  return `(EXISTS (
    SELECT 1 FROM merchant.customer_order co
    WHERE co.id=${order}.source_order_id AND co.merchant_id=${order}.merchant_id
      AND co.status='canceled'
  ) OR (EXISTS (
    SELECT 1 FROM merchant.pos_cart c
    WHERE c.merchant_id=${order}.merchant_id AND c.fired_order_id=${order}.source_order_id
      AND c.status='abandoned' AND c.lifecycle_state='cancelled'
  ) AND NOT EXISTS (
    SELECT 1 FROM merchant.pos_committed_sale sale
    WHERE sale.merchant_id=${order}.merchant_id AND sale.order_id=${order}.source_order_id
  )))`;
}
/** El recibo del menú conserva el estado comercial del trabajo de cocina. */
export async function syncMenuOrderStatus(
  client: PoolClient,
  merchantId: string,
  orderId: string,
  kitchenStatus: KitchenOrderStatus,
): Promise<void> {
  const statuses: Partial<Record<KitchenOrderStatus, string>> = {
    in_preparation: 'preparing',
    partially_ready: 'preparing',
    ready: 'ready',
    // El pedido entregado sigue disponible para cobro hasta que el POS lo liquide.
    completed: 'ready',
    cancelled: 'canceled',
  };
  const status = statuses[kitchenStatus];
  if (!status) return;

  // El cobro del POS tiene su propio ciclo. Sólo se sincroniza la entrada del menú.
  await client.query(
    `WITH changed AS (
      UPDATE merchant.customer_order o
      SET status=$3,updated_at=clock_timestamp(),
          cancel_reason=CASE WHEN $3='canceled' THEN 'kitchen_cancelled' ELSE cancel_reason END
      WHERE o.id=$1::uuid AND o.merchant_id=$2::uuid AND o.source='web'
        AND o.status NOT IN ('completed','canceled') AND o.status<>$3
        AND (EXISTS (
          SELECT 1 FROM merchant.table_order t
          WHERE t.order_id=o.id AND t.merchant_id=o.merchant_id
        ) OR EXISTS (
          SELECT 1 FROM merchant.menu_pickup_order p
          WHERE p.order_id=o.id AND p.merchant_id=o.merchant_id AND p.accepted_at IS NOT NULL
        ))
      RETURNING o.id,o.status
    )
    INSERT INTO merchant.order_event(order_id,kind,status)
    SELECT id,'status_changed',status FROM changed`,
    [orderId, merchantId, status],
  );
}
