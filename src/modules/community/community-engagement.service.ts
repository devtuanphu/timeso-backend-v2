import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CommunityAuthorizationService } from './community-authorization.service';
import { communityPostNotFound } from './community-errors';
import { applyPostVisibility } from './community-visibility';
import { CommunityPost } from './entities/community-post.entity';
import { CommunityPostHide } from './entities/community-post-hide.entity';
import { CommunityPostSubscription } from './entities/community-post-subscription.entity';
import { CommunityPostView } from './entities/community-post-view.entity';

/**
 * Các công tắc trên bài: ẩn-theo-người-xem, ẩn-theo-tác-giả, theo dõi bình luận,
 * tắt thông báo (tác giả), tắt bình luận (tác giả), và ghi impressions. Hàng
 * toggle xoá cứng; cờ của tác giả cập nhật trực tiếp trên bài.
 */
@Injectable()
export class CommunityEngagementService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CommunityPost)
    private readonly postRepo: Repository<CommunityPost>,
    private readonly authorization: CommunityAuthorizationService,
  ) {}

  async setHide(
    viewerId: string,
    postId: string,
    hidden: boolean,
  ): Promise<{ viewerHidden: boolean }> {
    await this.authorization.assertNotBanned(viewerId);
    if (hidden) {
      await this.authorization.assertVisiblePost(viewerId, postId);
      await this.dataSource
        .getRepository(CommunityPostHide)
        .createQueryBuilder()
        .insert()
        .values({ accountId: viewerId, postId })
        .orIgnore()
        .execute();
      return { viewerHidden: true };
    }
    await this.dataSource
      .getRepository(CommunityPostHide)
      .delete({ accountId: viewerId, postId });
    return { viewerHidden: false };
  }

  async setSubscribe(
    viewerId: string,
    postId: string,
    subscribed: boolean,
  ): Promise<{ viewerSubscribed: boolean }> {
    await this.authorization.assertNotBanned(viewerId);
    if (subscribed) {
      await this.authorization.assertVisiblePost(viewerId, postId);
      await this.dataSource
        .getRepository(CommunityPostSubscription)
        .createQueryBuilder()
        .insert()
        .values({ accountId: viewerId, postId })
        .orIgnore()
        .execute();
      return { viewerSubscribed: true };
    }
    await this.dataSource
      .getRepository(CommunityPostSubscription)
      .delete({ accountId: viewerId, postId });
    return { viewerSubscribed: false };
  }

  async setAuthorHide(
    viewerId: string,
    postId: string,
    hidden: boolean,
  ): Promise<{ authorHidden: boolean }> {
    await this.assertAuthor(viewerId, postId);
    await this.postRepo.update({ id: postId }, { authorHidden: hidden });
    return { authorHidden: hidden };
  }

  async setMute(
    viewerId: string,
    postId: string,
    muted: boolean,
  ): Promise<{ muted: boolean }> {
    await this.assertAuthor(viewerId, postId);
    await this.postRepo.update({ id: postId }, { notificationsMuted: muted });
    return { muted };
  }

  async setCommentsDisabled(
    viewerId: string,
    postId: string,
    disabled: boolean,
  ): Promise<{ commentsDisabled: boolean }> {
    await this.assertAuthor(viewerId, postId);
    await this.postRepo.update({ id: postId }, { commentsDisabled: disabled });
    return { commentsDisabled: disabled };
  }

  /**
   * Impressions: lọc ids qua vị ngữ hiển thị phía server, ghi lượt xem duy nhất
   * cho các bài khả kiến KHÔNG phải của chính người xem. Response chỉ trả số
   * lượng — không tiết lộ id nào vô hình.
   */
  async recordImpressions(
    viewerId: string,
    postIds: string[],
  ): Promise<{ recorded: number }> {
    const unique = Array.from(new Set(postIds));
    if (unique.length === 0) return { recorded: 0 };

    const qb = this.postRepo
      .createQueryBuilder('p')
      .select('p.id', 'id')
      .addSelect('p.author_id', 'author_id')
      .where('p.id IN (:...ids)', { ids: unique });
    applyPostVisibility(qb, viewerId, 'p');
    const visible: { id: string; author_id: string }[] = await qb.getRawMany();

    const toRecord = visible
      .filter((r) => r.author_id !== viewerId)
      .map((r) => r.id);
    if (toRecord.length > 0) {
      await this.dataSource
        .getRepository(CommunityPostView)
        .createQueryBuilder()
        .insert()
        .values(
          toRecord.map((postId) => ({ postId, accountId: viewerId })),
        )
        .orIgnore()
        .execute()
        .catch(() => undefined);
    }
    return { recorded: toRecord.length };
  }

  private async assertAuthor(
    viewerId: string,
    postId: string,
  ): Promise<CommunityPost> {
    await this.authorization.assertNotBanned(viewerId);
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    if (post.authorId !== viewerId) throw communityPostNotFound();
    return post;
  }
}
