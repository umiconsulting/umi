import type { AvailableScanAction } from '@/types/api';

export type ScanRequest = { qrPayload: string; actions: string[]; redeemQuantity?: number; externalReceiptNumber?: string; idempotencyKey?: string };

/** Keep an uncertain command unchanged until the server returns a definite result. */
export class LoyaltyOperation {
  private request: ScanRequest | null = null;
  constructor(private key: () => string = () => crypto.randomUUID()) {}
  get pending() { return this.request !== null; }
  begin(request: ScanRequest): ScanRequest {
    if (!this.request) this.request = Object.freeze({ ...request, actions: Object.freeze([...request.actions]) as unknown as string[], idempotencyKey: this.key() });
    return this.request;
  }
  finish(status: number) {
    if ((status >= 200 && status < 300) || (status >= 400 && status < 500 && ![408, 425, 429].includes(status))) this.request = null;
  }
}

export function toggleLoyaltyAction(actions: Set<string>, key: string, singleCycle: boolean): Set<string> {
  const next = new Set(actions);
  if (next.has(key)) { next.delete(key); return next; }
  if (key === 'REDEEM') next.delete('REDEEM_BASE');
  if (key === 'REDEEM_BASE') next.delete('REDEEM');
  if (singleCycle && ['VISIT', 'REDEEM', 'REDEEM_BASE'].includes(key)) {
    for (const action of ['VISIT', 'REDEEM', 'REDEEM_BASE']) next.delete(action);
  }
  next.add(key);
  return next;
}

export function rewardExpiryLabel(expiresAt: string | null | undefined, timezone = 'America/Mexico_City') {
  return expiresAt ? new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium', timeStyle: 'short', timeZone: timezone }).format(new Date(expiresAt)) : null;
}

export function loyaltyResponseMessage(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (Array.isArray(payload)) return payload.filter((item) => typeof item === 'string').join('. ') || 'No se pudo completar la operación.';
  if (payload && typeof payload === 'object') {
    const value = payload as { message?: unknown; error?: unknown };
    if (value.message !== undefined) return loyaltyResponseMessage(value.message);
    if (value.error !== undefined) return loyaltyResponseMessage(value.error);
  }
  return 'No se pudo completar la operación.';
}

export function rewardVisitCostLabel(visits: number, cost: number) {
  return `${cost} visitas · quedan ${Math.max(0, visits - cost)}`;
}

export function defaultLoyaltyActions(card: { visitLimitReached?: boolean; visitBlockedReason?: string | null; rewardPolicy?: string; visitsThisCycle?: number; visitsRequired?: number }) {
  const blocked =
    card.visitLimitReached ||
    card.visitBlockedReason ||
    (card.rewardPolicy === 'single_cycle' &&
      typeof card.visitsRequired === 'number' &&
      (card.visitsThisCycle ?? 0) >= card.visitsRequired);
  return new Set<string>(blocked ? [] : ['VISIT']);
}

export function defaultActionsFromServer(
  availableActions: AvailableScanAction[] | undefined,
  fallbackCard?: { visitLimitReached?: boolean; visitBlockedReason?: string | null; rewardPolicy?: string; visitsThisCycle?: number; visitsRequired?: number },
): Set<string> {
  if (Array.isArray(availableActions) && availableActions.length > 0) {
    return new Set(
      availableActions
        .filter((item) => item.enabled && item.defaultSelected)
        .map((item) => item.action),
    );
  }
  return fallbackCard ? defaultLoyaltyActions(fallbackCard) : new Set<string>();
}

export function toggleServerAction(
  actions: Set<string>,
  key: string,
  availableActions: AvailableScanAction[] | undefined,
  fallbackSingleCycle = false,
): Set<string> {
  if (!Array.isArray(availableActions) || availableActions.length === 0) {
    return toggleLoyaltyAction(actions, key, fallbackSingleCycle);
  }
  const target = availableActions.find((item) => item.action === key);
  if (!target || !target.enabled) return actions;
  const next = new Set(actions);
  if (next.has(key)) {
    next.delete(key);
    return next;
  }
  for (const excluded of target.exclusiveWith) next.delete(excluded);
  for (const other of availableActions) {
    if (other.exclusiveWith.includes(target.action)) next.delete(other.action);
  }
  next.add(key);
  return next;
}

export function selectedRequiresReceipt(
  actions: Set<string>,
  availableActions: AvailableScanAction[] | undefined,
  fallbackRequireReceipt = false,
): boolean {
  if (Array.isArray(availableActions) && availableActions.length > 0) {
    return availableActions.some((item) => actions.has(item.action) && item.requiresReceipt);
  }
  return fallbackRequireReceipt && (actions.has('REDEEM') || actions.has('REDEEM_BASE'));
}

export function selectedMaxRedeemQuantity(
  actions: Set<string>,
  availableActions: AvailableScanAction[] | undefined,
  fallbackMax = 1,
): number {
  if (!actions.has('REDEEM')) return 1;
  if (Array.isArray(availableActions) && availableActions.length > 0) {
    const redeemAction = availableActions.find((item) => item.action === 'REDEEM');
    return Math.max(1, redeemAction?.maxQuantity ?? 1);
  }
  return Math.max(1, fallbackMax);
}

export function customerRedemptionDestination(rewardPolicy: string | undefined, slug: string): string | null {
  return rewardPolicy === 'single_cycle' ? `/${encodeURIComponent(slug)}/admin/scan` : null;
}
