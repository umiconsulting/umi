import { i18n } from '@lingui/core';
import { plural } from '@lingui/core/macro';
/** Keep the original command after an uncertain response. */
export class LoyaltyOperation {
  request = null;
  constructor(key = () => crypto.randomUUID()) {
    this.key = key;
  }
  get pending() {
    return this.request !== null;
  }
  begin(request) {
    if (!this.request) this.request = Object.freeze({ ...request, idempotencyKey: this.key() });
    return this.request;
  }
  finish(status) {
    if (
      (status >= 200 && status < 300) ||
      (status >= 400 && status < 500 && ![408, 425, 429].includes(status))
    )
      this.request = null;
  }
}
export function rewardExpiryLabel(expiresAt, timezone = 'America/Mexico_City') {
  return expiresAt
    ? new Intl.DateTimeFormat(i18n.locale === 'en' ? 'en-US' : 'es-MX', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: timezone,
      }).format(new Date(expiresAt))
    : null;
}

export function rewardVisitCostLabel(visits, cost) {
  const remaining = Math.max(0, visits - cost);
  return `${plural(cost, { one: '# visita', other: '# visitas' })} · ${plural(remaining, { one: '# visita restante', other: '# visitas restantes' })}`;
}

export function defaultActionsFromServer(availableActions, fallbackCard) {
  if (Array.isArray(availableActions) && availableActions.length > 0) {
    return new Set(
      availableActions
        .filter((item) => item.enabled && item.defaultSelected)
        .map((item) => item.action),
    );
  }
  const blocked = Boolean(
    fallbackCard?.visitBlockedReason ||
    fallbackCard?.visitLimitReached ||
    ((fallbackCard?.accumulationPolicy === 'block_at_cap' ||
      fallbackCard?.rewardPolicy === 'single_cycle') &&
      Number(fallbackCard?.visitsRequired) > 0 &&
      Number(fallbackCard?.visitsThisCycle ?? 0) >= Number(fallbackCard?.visitsRequired)),
  );
  return new Set(blocked ? [] : ['VISIT']);
}

export function toggleServerAction(actions, key, availableActions) {
  if (!Array.isArray(availableActions) || availableActions.length === 0) {
    const next = new Set(actions);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  }
  const target = availableActions.find((item) => item.action === key);
  if (!target || !target.enabled) return actions;
  const next = new Set(actions);
  if (next.has(key)) {
    next.delete(key);
    return next;
  }
  for (const excluded of target.exclusiveWith || []) next.delete(excluded);
  for (const other of availableActions) {
    if ((other.exclusiveWith || []).includes(target.action)) next.delete(other.action);
  }
  next.add(key);
  return next;
}

export function selectedRequiresReceipt(actions, availableActions, fallbackRequireReceipt = false) {
  if (Array.isArray(availableActions) && availableActions.length > 0) {
    return availableActions.some((item) => actions.has(item.action) && item.requiresReceipt);
  }
  return Boolean(fallbackRequireReceipt && (actions.has('REDEEM') || actions.has('REDEEM_BASE')));
}

export function selectedMaxRedeemQuantity(actions, availableActions, fallbackMax = 1) {
  if (!actions.has('REDEEM')) return 1;
  if (Array.isArray(availableActions) && availableActions.length > 0) {
    const redeemAction = availableActions.find((item) => item.action === 'REDEEM');
    return Math.max(1, Number(redeemAction?.maxQuantity) || 1);
  }
  return Math.max(1, Number(fallbackMax) || 1);
}
