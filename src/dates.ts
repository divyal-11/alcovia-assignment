const IST_OFFSET_MS = 330 * 60 * 1000;

// Validates that year, month (1-12), and day (1-31) form a real Gregorian calendar date.
// Guards against JS Date silently rolling invalid dates like 2026-02-30 forward to March.
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

// Strict YYYY-MM-DD calendar date check for query parameters like `from` and `to`.
export function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  return isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

// Normalizes YYYY-MM-DD or DD/MM/YYYY dates found in progress_logs.json into YYYY-MM-DD.
export function normalizeLogDate(value: string): string {
  const trimmed = value.trim();
  if (isValidIsoDate(trimmed)) {
    return trimmed;
  }

  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (isRealCalendarDate(year, month, day)) {
      return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    }
  }

  throw new Error(`Invalid date in dataset: ${value}`);
}

export interface ParsedInstant {
  ms: number;
  hasTimezone: boolean;
}

// Parses an ISO-8601 datetime string and validates both calendar validity and timezone offset.
// Returns `{ hasTimezone: false }` when a valid local datetime omits its timezone offset,
// so callers can respond with `needs_clarification` instead of guessing IST vs UTC.
export function parseIsoDatetime(value: string): ParsedInstant | null {
  const trimmed = value.trim();
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(
      trimmed
    );
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const tz = match[7];

  if (!isRealCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  if (!tz) {
    return { ms: Number.NaN, hasTimezone: false };
  }

  if (tz !== "Z") {
    const tzMatch = /^[+-](\d{2}):(\d{2})$/.exec(tz);
    if (!tzMatch) return null;
    const tzHour = Number(tzMatch[1]);
    const tzMinute = Number(tzMatch[2]);
    if (tzHour > 23 || tzMinute > 59) return null;
  }

  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;

  return { ms, hasTimezone: true };
}

// Formats an epoch millisecond timestamp as an ISO-8601 string in +05:30 (IST),
// independent of the host OS timezone.
export function formatIstIso(ms: number): string {
  const shifted = new Date(ms + IST_OFFSET_MS);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const min = String(shifted.getUTCMinutes()).padStart(2, "0");
  const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+05:30`;
}

// Returns the YYYY-MM-DD calendar date in IST (+05:30) for an epoch millisecond timestamp.
export function getIstDateKey(ms: number): string {
  return formatIstIso(ms).slice(0, 10);
}

// Returns the YYYY-MM month key in IST (+05:30) for an epoch millisecond timestamp.
export function getIstMonthKey(ms: number): string {
  return formatIstIso(ms).slice(0, 7);
}
