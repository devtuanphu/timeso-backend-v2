import type { Store } from './entities/store.entity';
import type { StaffJobPostingDto } from './dto/job-posting.dto';

/** App nhân viên "TimeSo - Nhân Viên" trên hai chợ ứng dụng. */
export const STAFF_APP_IOS_URL = 'https://apps.apple.com/vn/app/id6782323444';
export const STAFF_APP_ANDROID_URL =
  'https://play.google.com/store/apps/details?id=com.devphutuan1409.timesostaff';

/**
 * Link in trên bảng tuyển dụng. ĐÃ IN RA GIẤY thì không sửa được nữa: đổi đường
 * dẫn hay tên miền phải giữ link cũ chạy (redirect), nếu không mọi bảng khách
 * đã dán sẽ hỏng.
 */
export function recruitmentPageUrl(storeId: string): string {
  const base = (
    process.env.PUBLIC_API_BASE_URL || 'https://api.timeso.vn'
  ).replace(/\/+$/, '');
  return `${base}/api/stores/${storeId}/tuyen-dung`;
}

/** Trang không chạy script; chữ do chủ quán nhập luôn đi qua `escapeHtml`. */
export const RECRUITMENT_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ESCAPES[c]);

const money = (value: number) => `${value.toLocaleString('vi-VN')}đ`;

/** Cùng cách ghi với `formatSalaryRange` của app nhân viên. */
export function salaryLine(
  posting: Pick<StaffJobPostingDto, 'salaryMin' | 'salaryMax' | 'salaryMethod'>,
): string {
  const { salaryMin: min, salaryMax: max, salaryMethod } = posting;
  if (min === null && max === null) return 'Thoả thuận';
  let range: string;
  if (max === null) range = `Từ ${money(min as number)}`;
  else if (min === null) range = `Đến ${money(max)}`;
  else range = min === max ? money(min) : `${money(min)} - ${money(max)}`;
  return `${range} · ${salaryMethod}`;
}

const JOB_TYPE_LABELS: Record<string, string> = {
  'Full-time': 'Toàn thời gian',
  'Part-time': 'Bán thời gian',
};

type PageStore = Pick<Store, 'name' | 'avatarUrl' | 'addressLine' | 'ward' | 'city'>;

export function renderRecruitmentPage(
  store: PageStore,
  postings: StaffJobPostingDto[],
  hasMore: boolean,
): string {
  const address = [store.addressLine, store.ward, store.city]
    .filter(Boolean)
    .join(', ');
  // Chỉ ảnh do chính máy chủ này phục vụ, không nhúng ảnh từ nơi khác.
  const avatar = store.avatarUrl?.startsWith('/uploads/')
    ? `<img class="avatar" src="${escapeHtml(store.avatarUrl)}" alt="">`
    : '';
  const jobs = postings.length
    ? `<h2>Vị trí đang tuyển</h2>${postings.map(renderPosting).join('')}${
        hasMore ? '<p class="note">Xem thêm vị trí khác trong ứng dụng.</p>' : ''
      }`
    : '<p class="note">Cửa hàng hiện chưa có tin tuyển dụng đang mở. Tải ứng dụng để theo dõi khi có tin mới.</p>';

  return layout(
    `Tuyển dụng - ${store.name}`,
    `<header>${avatar}<h1>${escapeHtml(store.name)}</h1>${
      address ? `<p>${escapeHtml(address)}</p>` : ''
    }</header>
${jobs}
<section class="apply"><h2>Ứng tuyển ngay</h2>
<p>Tải ứng dụng <b>Timeso Nhân viên</b>, tìm tên hoặc địa chỉ cửa hàng này rồi bấm Ứng tuyển.</p>
${storeButtons()}</section>`,
  );
}

export const renderRecruitmentNotFound = () =>
  layout(
    'Không tìm thấy cửa hàng',
    `<header><h1>Không tìm thấy cửa hàng</h1><p>Cửa hàng không còn hoạt động hoặc đường dẫn chưa đúng.</p></header>
<section class="apply"><p>Bạn vẫn có thể tải ứng dụng <b>Timeso Nhân viên</b> để tìm việc.</p>${storeButtons()}</section>`,
  );

const storeButtons = () =>
  `<a class="btn" href="${STAFF_APP_IOS_URL}">Tải trên App Store</a>
<a class="btn" href="${STAFF_APP_ANDROID_URL}">Tải trên Google Play</a>`;

function renderPosting(posting: StaffJobPostingDto): string {
  const meta = [
    posting.positionName,
    JOB_TYPE_LABELS[posting.jobType] ?? posting.jobType,
    `Cần ${posting.quantity} người`,
  ];
  return `<article><h3>${escapeHtml(posting.title)}</h3>
<p class="salary">${escapeHtml(salaryLine(posting))}</p>
<p>${meta.map(escapeHtml).join(' · ')}</p></article>`;
}

const layout = (title: string, body: string) => `<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:linear-gradient(#fff,#ddf4f5) fixed;color:#183153;font:16px/1.5 system-ui,-apple-system,Roboto,sans-serif;overflow-wrap:anywhere}
main{max-width:520px;margin:0 auto;padding:24px 16px 40px}
.brand{color:#0fb5b6;font-weight:800;font-size:22px;text-align:center;margin:0 0 20px}
header{text-align:center;margin-bottom:24px}
.avatar{width:80px;height:80px;border-radius:20px;object-fit:cover;background:#fff}
h1{font-size:24px;line-height:1.25;margin:10px 0 4px}h2{font-size:18px;margin:0 0 10px}h3{font-size:16px;margin:0}
p{margin:4px 0}header p,.note{color:#52708e}
article,.apply{background:#fff;border:1px solid #dceeef;border-radius:16px;padding:14px 16px;margin-bottom:10px}
article p{font-size:14px;color:#52708e}article .salary{color:#087f80;font-weight:700;font-size:15px}
.apply{margin-top:20px;text-align:center}
.btn{display:block;margin-top:12px;padding:13px;border-radius:26px;background:#0b0f14;color:#fff;text-decoration:none;font-weight:700}
</style></head><body><main><p class="brand">Timeso</p>
${body}
</main></body></html>`;
