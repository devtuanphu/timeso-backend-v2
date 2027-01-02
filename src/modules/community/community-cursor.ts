/**
 * Con trỏ phân trang opaque theo `seq` (bigserial) — KHÔNG theo timestamp.
 * `created_at` có độ phân giải micro giây ở PostgreSQL nhưng chỉ mili giây ở JS
 * Date, nên keyset (created_at, id) sẽ nhảy hàng. `seq` đơn điệu, duy nhất.
 *
 * Cursor = base64url của {"s":"<seq digits>"}. `decodeCursor` chỉ chấp nhận
 * chuỗi số 1..19 ký tự (bigint 64-bit dương vừa khít 19 chữ số); mọi thứ khác
 * (rác, âm, phi số, JSON hỏng) → null → coi như trang đầu.
 */

const SEQ_PATTERN = /^\d{1,19}$/;

export function encodeCursor(seq: string): string {
  return Buffer.from(JSON.stringify({ s: seq }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor?: string | null): string | null {
  if (typeof cursor !== 'string' || cursor.length === 0) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { s?: unknown }).s !== 'string'
  ) {
    return null;
  }
  const seq = (parsed as { s: string }).s;
  if (!SEQ_PATTERN.test(seq)) return null;
  // Chặn "0" và số 0 ở đầu để chuẩn hoá (seq luôn >= 1).
  if (seq === '0' || (seq.length > 1 && seq.startsWith('0'))) return null;
  return seq;
}
