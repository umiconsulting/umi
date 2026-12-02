import { activeWindowAt, parseOpenHours } from '../business-hours/open-hours';

export const PICKUP_MAX_UNITS = 20;
export const PICKUP_REVIEW_MINUTES = 15;
export const PICKUP_CUTOFF_MINUTES = 30;

/** Pickup has its own ordering window; it does not reuse the WhatsApp switch. */
export function pickupAvailableNow(
  profile: { pickupEnabled: boolean; timezone: string; hours: unknown },
  now = new Date(),
) {
  if (!profile.pickupEnabled) return false;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: profile.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const value = (type: string) => parts.find((p) => p.type === type)!.value;
  const date = `${value('year')}-${value('month')}-${value('day')}`;
  const minutes = Number(value('hour')) * 60 + Number(value('minute'));
  const window = activeWindowAt(
    parseOpenHours(profile.hours),
    new Date(`${date}T12:00:00Z`).getUTCDay(),
    minutes,
    date,
  );
  return Boolean(window && window.closeMinutes - minutes > PICKUP_CUTOFF_MINUTES);
}
