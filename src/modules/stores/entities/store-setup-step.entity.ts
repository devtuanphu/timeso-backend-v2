import {
  Entity,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

/**
 * One row per (store, onboarding step) the first time the owner saves that
 * section successfully. Intentionally does NOT extend BaseEntity: these rows are
 * never soft-deleted, so there is no `deleted_at` column (see
 * scripts/migration_onboarding_setup.sql). Progress is derived by the read
 * endpoint from the rows present, so the write path only ever inserts.
 */
@Entity('store_setup_steps')
@Unique('uq_store_setup_steps_store_step', ['storeId', 'step'])
export class StoreSetupStep {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'store_id', type: 'uuid' })
  storeId: string;

  @Column({ type: 'varchar', length: 32 })
  step: string;

  @Column({ name: 'completed_at', type: 'timestamptz', default: () => 'NOW()' })
  completedAt: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
