import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { CommunityPost } from './community-post.entity';

/**
 * Ảnh của một bài. `postId` NULL = đã tải lên nhưng chưa đính vào bài nào
 * (upload-then-attach, plan F3). `width`/`height` là gợi ý bố cục do client khai
 * (server không có thư viện ảnh) — chỉ kiểm phạm vi, không tin cho an ninh.
 */
@Entity('community_post_media')
@Index('ix_community_post_media_post', ['postId', 'position'], {
  where: `"post_id" IS NOT NULL`,
})
@Index('ix_community_post_media_pending', ['uploaderId', 'createdAt'], {
  where: `"post_id" IS NULL`,
})
export class CommunityPostMedia extends BaseEntity {
  @Column({ name: 'post_id', type: 'uuid', nullable: true })
  postId: string | null;

  @ManyToOne(() => CommunityPost, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'post_id' })
  post: CommunityPost | null;

  @Column({ name: 'uploader_id', type: 'uuid' })
  uploaderId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'uploader_id' })
  uploader: Account;

  @Column({ name: 'file_name', type: 'varchar', length: 64, unique: true })
  fileName: string;

  @Column({ type: 'int' })
  width: number;

  @Column({ type: 'int' })
  height: number;

  @Column({ name: 'size_bytes', type: 'int' })
  sizeBytes: number;

  @Column({ type: 'smallint', default: 0 })
  position: number;
}
