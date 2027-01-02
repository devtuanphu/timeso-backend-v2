import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Hạn mức đăng bài theo ngày (VN). Không mở rộng BaseEntity: không id, không mốc
 * thời gian — chỉ khoá chính tổng hợp (account_id, vn_date) và count. Hạn mức là
 * MỘT câu lệnh nguyên tử trong transaction tạo bài (INSERT ... ON CONFLICT DO
 * UPDATE ... RETURNING count); khoá hàng tuần tự hoá các lượt tạo đồng thời và
 * sống qua restart. `vnDate` tính bằng vnDateString (lịch VN, không phụ thuộc
 * timezone host).
 */
@Entity('community_post_daily_counts')
export class CommunityPostDailyCount {
  @PrimaryColumn({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @PrimaryColumn({ name: 'vn_date', type: 'date' })
  vnDate: string;

  @Column({ type: 'int', default: 0 })
  count: number;
}
