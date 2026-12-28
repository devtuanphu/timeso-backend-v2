/**
 * NAPAS acquirer BINs for VietQR. Pure data + resolver (no Nest) so it can be
 * tested in isolation. The owner app stores a bank as a free-text name taken
 * from its BankSelectModal (`BANKS[].name`, a shortName like "Vietcombank");
 * there is no bank picker in the staff app and no BIN is stored. To build a
 * VietQR we must map that stored string back to a 6-digit acquirer BIN.
 *
 * Source: VietQR / NAPAS bank list (transcribed as data only). `code` is the
 * VietQR short code (owner `BANKS[].id`), `shortName` the display short name
 * (owner `BANKS[].name`), `name` the full Vietnamese legal name.
 */
export interface NapasBank {
  bin: string;
  code: string;
  shortName: string;
  name: string;
}

export const NAPAS_BANKS: NapasBank[] = [
  {
    bin: '970415',
    code: 'ICB',
    shortName: 'VietinBank',
    name: 'Ngân hàng TMCP Công thương Việt Nam',
  },
  {
    bin: '970436',
    code: 'VCB',
    shortName: 'Vietcombank',
    name: 'Ngân hàng TMCP Ngoại Thương Việt Nam',
  },
  {
    bin: '970418',
    code: 'BIDV',
    shortName: 'BIDV',
    name: 'Ngân hàng TMCP Đầu tư và Phát triển Việt Nam',
  },
  {
    bin: '970405',
    code: 'VBA',
    shortName: 'Agribank',
    name: 'Ngân hàng Nông nghiệp và Phát triển Nông thôn Việt Nam',
  },
  {
    bin: '970448',
    code: 'OCB',
    shortName: 'OCB',
    name: 'Ngân hàng TMCP Phương Đông',
  },
  {
    bin: '970422',
    code: 'MB',
    shortName: 'MBBank',
    name: 'Ngân hàng TMCP Quân đội',
  },
  {
    bin: '970407',
    code: 'TCB',
    shortName: 'Techcombank',
    name: 'Ngân hàng TMCP Kỹ thương Việt Nam',
  },
  {
    bin: '970416',
    code: 'ACB',
    shortName: 'ACB',
    name: 'Ngân hàng TMCP Á Châu',
  },
  {
    bin: '970432',
    code: 'VPB',
    shortName: 'VPBank',
    name: 'Ngân hàng TMCP Việt Nam Thịnh Vượng',
  },
  {
    bin: '970423',
    code: 'TPB',
    shortName: 'TPBank',
    name: 'Ngân hàng TMCP Tiên Phong',
  },
  {
    bin: '970403',
    code: 'STB',
    shortName: 'Sacombank',
    name: 'Ngân hàng TMCP Sài Gòn Tài Lộc',
  },
  {
    bin: '970437',
    code: 'HDB',
    shortName: 'HDBank',
    name: 'Ngân hàng TMCP Phát triển Thành phố Hồ Chí Minh',
  },
  {
    bin: '970454',
    code: 'VCCB',
    shortName: 'VietCapitalBank',
    name: 'Ngân hàng TMCP Bản Việt',
  },
  {
    bin: '970429',
    code: 'SCB',
    shortName: 'SCB',
    name: 'Ngân hàng TMCP Sài Gòn',
  },
  {
    bin: '970441',
    code: 'VIB',
    shortName: 'VIB',
    name: 'Ngân hàng TMCP Quốc tế Việt Nam',
  },
  {
    bin: '970443',
    code: 'SHB',
    shortName: 'SHB',
    name: 'Ngân hàng TMCP Sài Gòn - Hà Nội',
  },
  {
    bin: '970431',
    code: 'EIB',
    shortName: 'Eximbank',
    name: 'Ngân hàng TMCP Xuất Nhập khẩu Việt Nam',
  },
  {
    bin: '970426',
    code: 'MSB',
    shortName: 'MSB',
    name: 'Ngân hàng TMCP Hàng Hải',
  },
  {
    bin: '546034',
    code: 'CAKE',
    shortName: 'CAKE',
    name: 'TMCP Việt Nam Thịnh Vượng - Ngân hàng số CAKE by VPBank',
  },
  {
    bin: '546035',
    code: 'Ubank',
    shortName: 'Ubank',
    name: 'TMCP Việt Nam Thịnh Vượng - Ngân hàng số Ubank by VPBank',
  },
  {
    bin: '971005',
    code: 'VTLMONEY',
    shortName: 'ViettelMoney',
    name: 'Tổng Công ty Dịch vụ số Viettel - Chi nhánh tập đoàn công nghiệp viễn thông Quân Đội',
  },
  {
    bin: '963388',
    code: 'TIMO',
    shortName: 'Timo',
    name: 'Ngân hàng số Timo by Ban Viet Bank (Timo by Ban Viet Bank)',
  },
  {
    bin: '971011',
    code: 'VNPTMONEY',
    shortName: 'VNPTMoney',
    name: 'Trung tâm dịch vụ tài chính số VNPT- Chi nhánh Tổng công ty truyền thông (VNPT Fintech)',
  },
  {
    bin: '970400',
    code: 'SGICB',
    shortName: 'SaigonBank',
    name: 'Ngân hàng TMCP Sài Gòn Công Thương',
  },
  {
    bin: '970409',
    code: 'BAB',
    shortName: 'BacABank',
    name: 'Ngân hàng TMCP Bắc Á',
  },
  {
    bin: '970412',
    code: 'PVCB',
    shortName: 'PVcomBank',
    name: 'Ngân hàng TMCP Đại Chúng Việt Nam',
  },
  {
    bin: '971133',
    code: 'PVDB',
    shortName: 'PVcomBank Pay',
    name: 'Ngân hàng số PVcomBank',
  },
  {
    bin: '971025',
    code: 'momo',
    shortName: 'MoMo',
    name: 'CTCP Dịch Vụ Di Động Trực Tuyến',
  },
  {
    bin: '970414',
    code: 'MBV',
    shortName: 'MBV',
    name: 'Ngân hàng TNHH MTV Việt Nam Hiện Đại',
  },
  {
    bin: '970419',
    code: 'NCB',
    shortName: 'NCB',
    name: 'Ngân hàng TMCP Quốc Dân',
  },
  {
    bin: '970424',
    code: 'SHBVN',
    shortName: 'ShinhanBank',
    name: 'Ngân hàng TNHH MTV Shinhan Việt Nam',
  },
  {
    bin: '970425',
    code: 'ABB',
    shortName: 'ABBANK',
    name: 'Ngân hàng TMCP An Bình',
  },
  {
    bin: '970427',
    code: 'VAB',
    shortName: 'VietABank',
    name: 'Ngân hàng TMCP Việt Á',
  },
  {
    bin: '970428',
    code: 'NAB',
    shortName: 'NamABank',
    name: 'Ngân hàng TMCP Nam Á',
  },
  {
    bin: '970430',
    code: 'PGB',
    shortName: 'PGBank',
    name: 'Ngân hàng TMCP Thịnh vượng và Phát triển',
  },
  {
    bin: '970433',
    code: 'VIETBANK',
    shortName: 'VietBank',
    name: 'Ngân hàng TMCP Việt Nam Thương Tín',
  },
  {
    bin: '970438',
    code: 'BVB',
    shortName: 'BaoVietBank',
    name: 'Ngân hàng TMCP Bảo Việt',
  },
  {
    bin: '970440',
    code: 'SEAB',
    shortName: 'SeABank',
    name: 'Ngân hàng TMCP Đông Nam Á',
  },
  {
    bin: '970446',
    code: 'COOPBANK',
    shortName: 'COOPBANK',
    name: 'Ngân hàng Hợp tác xã Việt Nam',
  },
  {
    bin: '970449',
    code: 'LPB',
    shortName: 'LPBank',
    name: 'Ngân hàng TMCP Lộc Phát Việt Nam',
  },
  {
    bin: '970452',
    code: 'KLB',
    shortName: 'KienLongBank',
    name: 'Ngân hàng TMCP Kiên Long',
  },
  {
    bin: '668888',
    code: 'KBank',
    shortName: 'KBank',
    name: 'Ngân hàng Đại chúng TNHH Kasikornbank',
  },
  {
    bin: '970467',
    code: 'KEBHANAHN',
    shortName: 'KEBHANAHN',
    name: 'Ngân hàng KEB Hana – Chi nhánh Hà Nội',
  },
  {
    bin: '168999',
    code: 'CUBHCM',
    shortName: 'CUBHCM',
    name: 'Ngân hàng Cathay United Bank – Chi nhánh Hồ Chí Minh',
  },
  {
    bin: '977777',
    code: 'MAFC',
    shortName: 'MAFC',
    name: 'Công ty Tài chính TNHH MTV Mirae Asset (Việt Nam)',
  },
  { bin: '963326', code: 'TNEX', shortName: 'TNEX', name: 'TNEX by MSB' },
  {
    bin: '971101',
    code: 'ZALOPAY',
    shortName: 'ZaloPay',
    name: 'Ví điện tử ZaloPay',
  },
  {
    bin: '971022',
    code: 'BAOKIM',
    shortName: 'BaoKim',
    name: 'Công ty Cổ phần Thương mại Điện tử Bảo Kim',
  },
  {
    bin: '970466',
    code: 'KEBHANAHCM',
    shortName: 'KEBHanaHCM',
    name: 'Ngân hàng KEB Hana – Chi nhánh Thành phố Hồ Chí Minh',
  },
  {
    bin: '999888',
    code: 'VBSP',
    shortName: 'VBSP',
    name: 'Ngân hàng Chính sách Xã hội',
  },
  {
    bin: '971032',
    code: 'MVAS',
    shortName: 'MVAS',
    name: 'Trung tâm Dịch vụ số Mobifone – Chi nhánh Tổng Công ty viễn thông Mobifone',
  },
  {
    bin: '963669',
    code: 'ICBC',
    shortName: 'ICBC',
    name: 'Ngân hàng Công thương Trung Quốc – Chi nhánh thành phố Hà Nội',
  },
  {
    bin: '963686',
    code: 'ESUN',
    shortName: 'ESUN',
    name: 'Ngân hàng Thương mại TNHH E.SUN – Chi nhánh Đồng Nai (ESUNBANK)',
  },
  {
    bin: '970465',
    code: 'BSP',
    shortName: 'BSP',
    name: 'Ngân hàng SinoPac - Chi nhánh Thành phố Hồ Chí Minh',
  },
  {
    bin: '963688',
    code: 'BOCHK',
    shortName: 'BOCHK',
    name: 'Ngân hàng Bank of China (Hong Kong) Limited – Chi nhánh Hồ Chí Minh',
  },
  {
    bin: '963668',
    code: 'BNP HN',
    shortName: 'BNP HN',
    name: 'Ngân hàng BNP Paribas – Chi nhánh Hà Nội',
  },
  {
    bin: '555666',
    code: 'BIDC',
    shortName: 'BIDC',
    name: 'Ngân hàng Đầu Tư Và Phát Triển Campuchia - Chi nhánh Hà Nội',
  },
  {
    bin: '963666',
    code: 'BNP HCM',
    shortName: 'BNP HCM',
    name: 'Ngân hàng BNP Paribas – Chi nhánh Thành phố Hồ Chí Minh',
  },
  {
    bin: '971022',
    code: 'VICASSO',
    shortName: 'ViCasso',
    name: 'Ví Casso by Bảo Kim',
  },
  {
    bin: '970434',
    code: 'IVB',
    shortName: 'IndovinaBank',
    name: 'Ngân hàng TNHH Indovina',
  },
  {
    bin: '970444',
    code: 'CBB',
    shortName: 'CBBank',
    name: 'Ngân hàng Thương mại trách nhiệm hữu hạn một thành viên Ngoại thương Công nghệ số (Vietcombank Neo Limited)',
  },
  {
    bin: '422589',
    code: 'CIMB',
    shortName: 'CIMB',
    name: 'Ngân hàng TNHH MTV CIMB Việt Nam',
  },
  {
    bin: '796500',
    code: 'DBS',
    shortName: 'DBSBank',
    name: 'DBS Bank Ltd - Chi nhánh Thành phố Hồ Chí Minh',
  },
  {
    bin: '970406',
    code: 'Vikki',
    shortName: 'Vikki',
    name: 'Ngân hàng TNHH Một thành viên số Vikki',
  },
  {
    bin: '970408',
    code: 'GPB',
    shortName: 'GPBank',
    name: 'Ngân hàng Thương mại TNHH MTV Dầu Khí Toàn Cầu',
  },
  {
    bin: '970442',
    code: 'HLBVN',
    shortName: 'HongLeong',
    name: 'Ngân hàng TNHH MTV Hong Leong Việt Nam',
  },
  {
    bin: '458761',
    code: 'HSBC',
    shortName: 'HSBC',
    name: 'Ngân hàng TNHH MTV HSBC (Việt Nam)',
  },
  {
    bin: '970455',
    code: 'IBK - HN',
    shortName: 'IBKHN',
    name: 'Ngân hàng Công nghiệp Hàn Quốc - Chi nhánh Hà Nội',
  },
  {
    bin: '970456',
    code: 'IBK - HCM',
    shortName: 'IBKHCM',
    name: 'Ngân hàng Công nghiệp Hàn Quốc - Chi nhánh TP. Hồ Chí Minh',
  },
  {
    bin: '533948',
    code: 'CITIBANK',
    shortName: 'Citibank',
    name: 'Ngân hàng Citibank, N.A. - Chi nhánh Hà Nội',
  },
  {
    bin: '801011',
    code: 'NHB HN',
    shortName: 'Nonghyup',
    name: 'Ngân hàng Nonghyup - Chi nhánh Hà Nội',
  },
  {
    bin: '970439',
    code: 'PBVN',
    shortName: 'PublicBank',
    name: 'Ngân hàng TNHH MTV Public Việt Nam',
  },
  {
    bin: '970410',
    code: 'SCVN',
    shortName: 'StandardChartered',
    name: 'Ngân hàng TNHH MTV Standard Chartered Bank Việt Nam',
  },
  {
    bin: '970458',
    code: 'UOB',
    shortName: 'UnitedOverseas',
    name: 'Ngân hàng United Overseas - Chi nhánh TP. Hồ Chí Minh',
  },
  {
    bin: '970421',
    code: 'VRB',
    shortName: 'VRB',
    name: 'Ngân hàng Liên doanh Việt - Nga',
  },
  {
    bin: '970457',
    code: 'WVN',
    shortName: 'Woori',
    name: 'Ngân hàng TNHH MTV Woori Việt Nam',
  },
  {
    bin: '970462',
    code: 'KBHN',
    shortName: 'KookminHN',
    name: 'Ngân hàng Kookmin - Chi nhánh Hà Nội',
  },
  {
    bin: '970463',
    code: 'KBHCM',
    shortName: 'KookminHCM',
    name: 'Ngân hàng Kookmin - Chi nhánh Thành phố Hồ Chí Minh',
  },
];

/** NFD-strip diacritics (incl. đ/Đ), lower-case, keep only [a-z0-9]. */
function norm(value: string): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Filler tokens dropped only on the tolerant fallback pass. */
const FILLER = /nganhang|tmcp|tnhh|mtv|bank/g;
const stripFiller = (value: string): string => norm(value).replace(FILLER, '');

type Resolved = Pick<NapasBank, 'bin' | 'code' | 'shortName'>;

const toResolved = (b: NapasBank): Resolved => ({
  bin: b.bin,
  code: b.code,
  shortName: b.shortName,
});

// Exact (normalised) lookup by code, shortName and full legal name. Within one
// bank these often normalise alike; across banks they are distinct, so a later
// insert never hides a different bank.
const EXACT = new Map<string, NapasBank>();
for (const bank of NAPAS_BANKS) {
  for (const key of [bank.code, bank.shortName, bank.name]) {
    const k = norm(key);
    if (k && !EXACT.has(k)) EXACT.set(k, bank);
  }
}

// Tolerant fallback: filler-stripped shortName / code, only kept when unique
// (a collision would risk picking the wrong bank, so it is dropped instead).
const FALLBACK = new Map<string, NapasBank | null>();
for (const bank of NAPAS_BANKS) {
  for (const key of [bank.shortName, bank.code]) {
    const k = stripFiller(key);
    if (!k) continue;
    if (!FALLBACK.has(k)) FALLBACK.set(k, bank);
    else if (FALLBACK.get(k) !== bank) FALLBACK.set(k, null); // ambiguous
  }
}

/**
 * Resolve a stored bank string (owner `BANKS[].name` shortName, a VietQR code,
 * a full legal name, or an owner `fullName` of the form "Short (Full)") to a
 * NAPAS BIN. Fail-open: returns null for anything it cannot resolve with
 * confidence (never a loose substring guess that could pick the wrong bank).
 */
export function resolveBankBin(stored?: string | null): Resolved | null {
  if (!stored || typeof stored !== 'string') return null;

  const direct = EXACT.get(norm(stored));
  if (direct) return toResolved(direct);

  // Owner `fullName` is "ShortName (Full legal name)": try each part exactly.
  const open = stored.indexOf('(');
  if (open >= 0) {
    const before = stored.slice(0, open);
    const inside = stored.slice(open + 1).replace(/\)+\s*$/, '');
    const byBefore = EXACT.get(norm(before));
    if (byBefore) return toResolved(byBefore);
    const byInside = EXACT.get(norm(inside));
    if (byInside) return toResolved(byInside);
  }

  // Tolerant: free text like "Ngân hàng Vietcombank" → drop filler words.
  const f = stripFiller(stored);
  if (f) {
    const byFallback = FALLBACK.get(f);
    if (byFallback) return toResolved(byFallback);
  }

  return null;
}
