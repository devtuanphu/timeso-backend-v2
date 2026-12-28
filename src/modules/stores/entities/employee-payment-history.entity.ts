import { Entity, Column, ManyToOne, JoinColumn } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Store } from './store.entity';
import { EmployeeProfile } from './employee-profile.entity';

@Entity('employee_payment_histories')
export class EmployeePaymentHistory extends BaseEntity {
  @Column({ name: 'employee_profile_id' })
  employeeProfileId: string;

  @ManyToOne(() => EmployeeProfile, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'employee_profile_id' })
  employeeProfile: EmployeeProfile;

  @Column({ name: 'store_id' })
  storeId: string;

  @ManyToOne(() => Store, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'store_id' })
  store: Store;

  @Column({ name: 'store_name', nullable: true })
  storeName: string;

  @Column({ name: 'amount', type: 'decimal', precision: 15, scale: 2, default: 0 })
  amount: number;

  @Column({ name: 'payment_date', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  paymentDate: Date;

  @Column({ name: 'salary_month', type: 'date' })
  salaryMonth: Date;

  @Column({ name: 'payment_method', nullable: true })
  paymentMethod: string;

  @Column({ name: 'reference_number', nullable: true })
  referenceNumber: string;

  @Column({ name: 'payment_account_id', nullable: true })
  paymentAccountId: string;

  @Column({ name: 'payment_account_info', nullable: true, comment: 'Thông tin tài khoản ngân hàng lúc thanh toán (VD: VIB - ****6789)' })
  paymentAccountInfo: string;

  @Column({ type: 'text', nullable: true })
  notes: string;

  // Trạng thái phiếu lương NGAY TRƯỚC khi lần trả này đổi nó sang "Đã thanh
  // toán". Chỉ `payEmployeeSalary` ghi; dùng để hoàn tác đúng lần trả (khôi
  // phục lại trạng thái cũ). NULL = bản ghi tạo tay hoặc trả trước khi có tính
  // năng hoàn tác → không hoàn tác được. Dữ liệu nội bộ, KHÔNG trả ra API.
  @Column({ name: 'previous_payment_status', nullable: true })
  previousPaymentStatus: string;

  // Tên tệp ảnh biên lai trên đĩa (uuid + đuôi) trong ./uploads-private. Dữ
  // liệu nội bộ, KHÔNG trả ra API (đọc biên lai qua route riêng chỉ chủ xem).
  @Column({ name: 'receipt_filename', nullable: true })
  receiptFilename: string;

  // Phiếu lương (employee_salaries.id) mà lần trả này ứng với. Chỉ
  // `payEmployeeSalary` ghi; hoàn tác tìm đúng hàng theo cột này (không "hàng
  // mới nhất của tháng", vì có thể có bản ghi tạo tay). Không FK để không ràng
  // buộc xoá phiếu lương. Dữ liệu nội bộ, KHÔNG trả ra API.
  @Column({ name: 'employee_salary_id', type: 'uuid', nullable: true })
  employeeSalaryId: string;
}
