import { BadRequestException } from '@nestjs/common';

/**
 * Read model for the staff "Xin phép" request history
 * (GET /stores/:storeId/employees/:empId/requests).
 *
 * One flat shape merges four tables (leave, bonus-work, shift-change and
 * shift-assignment registrations) so the app renders a single list. It carries
 * NO approver field of any kind: the staff list must never leak who approved or
 * rejected a request (same reason getShiftChangeRequestsByEmployee strips it).
 */

export type RequestKind =
  | 'LEAVE'
  | 'LATE'
  | 'EARLY'
  | 'OVERTIME'
  | 'BONUS_WORK'
  | 'SHIFT_CHANGE'
  | 'SHIFT_REGISTER';

export type RequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface RequestHistoryItem {
  id: string;
  kind: RequestKind;
  title: string;
  /** Target date "YYYY-MM-DD" (start date / request date / work date) or null. */
  date: string | null;
  status: RequestStatus;
  /** ISO-8601 of created_at (millisecond precision, the keyset cursor value). */
  createdAt: string;
  reason: string | null;
  rejectionReason: string | null;
  /** "HH:mm" start / end when the request carries them, else null. */
  startTime: string | null;
  endTime: string | null;
  /** End date of a multi-day leave (null when same as `date`). */
  endDate: string | null;
}

export interface RequestHistoryResult {
  items: RequestHistoryItem[];
  nextCursor: string | null;
}

/** Decoded keyset cursor: the created_at instant plus the tie-break id. */
export interface RequestCursor {
  createdAt: Date;
  id: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MIN_LIMIT = 1;

/**
 * Clamp the `limit` query param to 1..50, default 20. A non-numeric or missing
 * value falls back to the default instead of failing the request.
 */
export const parseRequestLimit = (raw?: string | null): number => {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LIMIT;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, parsed));
};

/**
 * Opaque cursor "base64url(<iso>|<id>)". The id is appended after the LAST `|`
 * so an ISO string (which never contains `|`) round-trips verbatim.
 */
export const encodeRequestCursor = (createdAt: Date, id: string): string =>
  Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64url');

/**
 * Decode and validate a cursor. Any malformed input (bad base64, missing id,
 * unparseable ISO, non-uuid id) is a 400 "Con trỏ không hợp lệ" — never a 500,
 * since the value comes straight from the client.
 */
export const decodeRequestCursor = (raw: string): RequestCursor => {
  const invalid = () => new BadRequestException('Con trỏ không hợp lệ');
  let decoded: string;
  try {
    decoded = Buffer.from(raw, 'base64url').toString('utf8');
  } catch {
    throw invalid();
  }
  const sep = decoded.lastIndexOf('|');
  if (sep <= 0 || sep >= decoded.length - 1) throw invalid();
  const iso = decoded.slice(0, sep);
  const id = decoded.slice(sep + 1);
  if (!UUID_RE.test(id)) throw invalid();
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw invalid();
  // Reject a value that is not a clean ISO round-trip (e.g. "2026-13-40").
  const createdAt = new Date(ms);
  if (createdAt.toISOString() !== iso) throw invalid();
  return { createdAt, id };
};
