import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { CommunityPost } from './community-post.entity';

/** Một phương án của bài thăm dò ý kiến (poll). */
@Entity('community_poll_options')
@Index('uq_community_poll_options', ['postId', 'position'], { unique: true })
export class CommunityPollOption extends BaseEntity {
  @Column({ name: 'post_id', type: 'uuid' })
  postId: string;

  @ManyToOne(() => CommunityPost, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'post_id' })
  post: CommunityPost;

  @Column({ type: 'varchar', length: 80 })
  text: string;

  @Column({ type: 'smallint' })
  position: number;
}
