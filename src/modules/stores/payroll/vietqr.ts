/**
 * VietQR (EMVCo merchant-presented QR, NAPAS "A000000727" schema) payload
 * builder — pure, no Nest, so it is testable in isolation (test/.agent-temp).
 *
 * Only the bank BIN + account number + optional amount + short description are
 * encoded; nothing here is logged by the caller. The owner's banking app reads
 * this string to prefill a transfer to the employee.
 */

/**
 * CRC-16/CCITT-FALSE (init 0xFFFF, poly 0x1021, no reflection, no final xor),
 * the checksum EMVCo tag 63 uses. Returns 4 upper-case hex digits.
 * Reference vector: crc16ccitt("123456789") === "29B1".
 */
export function crc16ccitt(input: string): string {
  let crc = 0xffff;
  const bytes = Buffer.from(input, 'ascii');
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i += 1) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * EMVCo tag-length-value: 2-digit tag + 2-digit length + value. Length is the
 * character count of `value` (all values here are ASCII).
 */
function tlv(tag: string, value: string): string {
  return `${tag}${String(value.length).padStart(2, '0')}${value}`;
}

/**
 * "Nội dung chuyển khoản" must be plain ASCII: banking apps mangle diacritics
 * and EMVCo field length is in bytes. Strip Vietnamese accents (incl. đ/Đ),
 * drop anything non-ASCII, collapse runs of spaces, trim, cap at 25 chars
 * (NAPAS keeps tag 62/08 short so the QR stays low-density).
 */
export function sanitizeAddInfo(raw: string): string {
  return (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'D')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 25)
    .trim();
}

export interface VietQrInput {
  /** Acquirer BIN (6 digits), e.g. "970436" for Vietcombank. */
  bin: string;
  /** Recipient account number; only [A-Za-z0-9] are kept. */
  accountNumber: string;
  /** Whole VND; a value <= 0 produces a static (amount-less) QR. */
  amountVnd: number;
  /** Optional transfer description; sanitised before encoding. */
  addInfo?: string;
}

/**
 * Builds the full VietQR payload string (ending with the CRC). The account
 * number is sanitised to [A-Za-z0-9]; the caller must treat an empty result
 * as "no bank info" (it never reaches here with an empty account because
 * buildTransferInfo guards first, but keep the contract explicit).
 */
export function buildVietQrPayload(input: VietQrInput): string {
  const account = (input.accountNumber ?? '').replace(/[^A-Za-z0-9]/g, '');
  const amount = Math.round(Number(input.amountVnd));
  const hasAmount = Number.isFinite(amount) && amount > 0;

  // Tag 38: NAPAS merchant account information template.
  const beneficiary = tlv('00', input.bin) + tlv('01', account); // acquirer BIN + account number
  const merchantAccount =
    tlv('00', 'A000000727') + tlv('01', beneficiary) + tlv('02', 'QRIBFTTA');

  let payload =
    tlv('00', '01') + // payload format indicator
    tlv('01', hasAmount ? '12' : '11') + // dynamic when an amount is present
    tlv('38', merchantAccount) +
    tlv('53', '704'); // VND

  if (hasAmount) payload += tlv('54', String(amount));
  payload += tlv('58', 'VN');

  const addInfo = sanitizeAddInfo(input.addInfo ?? '');
  if (addInfo) payload += tlv('62', tlv('08', addInfo));

  // Tag 63 (CRC) is computed over everything up to and including "6304".
  const toCheck = `${payload}6304`;
  return `${toCheck}${crc16ccitt(toCheck)}`;
}
