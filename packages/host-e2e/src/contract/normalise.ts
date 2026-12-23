// Browser-safe (no Node imports): the contract add-on bundles this for the real host's sandbox.
// Both hosts answer the same facts in different shapes (numbers as strings or numbers, dates as
// strings or `Date`, ids that differ on every run), so scenarios reduce what they read to these.

const DAY = 86_400_000;

/** The UTC calendar day, `YYYY-MM-DD`. UTC on both sides keeps a scenario the same in every time zone. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** A number the host sent as a number or as a string; null for nothing. */
export function toNumber(value: unknown): number | null {
  return value === null || value === undefined || value === "" ? null : Number(value);
}

/** How many days before `today` a stored date is (a `Date`, or an ISO string); null when it isn't a date. */
export function daysBeforeToday(value: unknown, today: Date): number | null {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return Math.round((Date.parse(utcDay(today)) - Date.parse(utcDay(date))) / DAY);
}
