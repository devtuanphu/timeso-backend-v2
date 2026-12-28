import { Entity, Column, ManyToOne, JoinColumn, Index } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { EmployeeSalary } from './employee-salary.entity';

/**
 * "Tạm ngưng thanh toán" một phiếu lương: chủ tạm hoãn trả MỘT phiếu, có thể mở
 * lại. Giữ lại lịch sử (mỗi lần ngưng là một hàng; mở lại ghi resumed_at thay vì
 * xoá). Một phiếu chỉ có TỐI ĐA một lần ngưng đang hiệu lực — ép bằng partial
 * unique index (resumed_at IS NULL AND deleted_at IS NULL) trong
 * scripts/migration_salary_suspension.sql (TypeORM không diễn tả được WHERE của
 * index nên không khai báo @Index ở đây).
 */
@Entity('employee_salary_suspensions')
@Index('idx_salary_suspension_store', ['storeId'])
@Index('idx_salary_suspension_salary', ['employeeSalaryId'])
export class EmployeeSalarySuspension extends BaseEntity {
  @Column({ name: 'employee_salary_id' })
  employeeSalaryId: string;

  @ManyToOne(() => EmployeeSalary, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'employee_salary_id' })
  employeeSalary: EmployeeSalary;

  @Column({ name: 'store_id' })
  storeId: string;

  @Column({ type: 'text' })
  reason: string;

  /** true = trừ phiếu này khỏi "dự chi" (estimatedPayment) của tháng. */
  @Column({ name: 'exclude_from_total', type: 'boolean', default: false })
  excludeFromTotal: boolean;

  @Column({ name: 'suspended_by', type: 'uuid', nullable: true })
  suspendedBy: string | null;

  @Column({ name: 'suspended_at', type: 'timestamptz', default: () => 'now()' })
  suspendedAt: Date;

  @Column({ name: 'resumed_by', type: 'uuid', nullable: true })
  resumedBy: string | null;

  /** null = đang tạm ngưng; có giá trị = đã mở lại (hàng lịch sử). */
  @Column({ name: 'resumed_at', type: 'timestamptz', nullable: true })
  resumedAt: Date | null;
}
