import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityMapperService } from './community-mapper.service';
import { communityPollInvalid } from './community-errors';
import { CommunityPoll } from './community-types';

/**
 * Bầu/huỷ bầu poll. Một phiếu mỗi (post, account): PUT = upsert đổi phương án
 * nguyên tử; DELETE = xoá. Kết quả đọc sau khi ghi.
 */
@Injectable()
export class CommunityPollService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly authorization: CommunityAuthorizationService,
    private readonly mapper: CommunityMapperService,
  ) {}

  async vote(
    viewerId: string,
    postId: string,
    optionId: string,
  ): Promise<{ poll: CommunityPoll }> {
    await this.authorization.assertNotBanned(viewerId);
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    if (post.kind !== 'poll') {
      throw communityPollInvalid('Bài viết này không có thăm dò ý kiến.');
    }

    const option: { id: string }[] = await this.dataSource.query(
      `SELECT id FROM community_poll_options WHERE id = $1 AND post_id = $2`,
      [optionId, postId],
    );
    if (option.length === 0) {
      throw communityPollInvalid('Phương án không thuộc bài thăm dò này.');
    }

    await this.dataSource.query(
      `INSERT INTO community_poll_votes
         (id, created_at, updated_at, post_id, option_id, account_id)
       VALUES (gen_random_uuid(), now(), now(), $1, $2, $3)
       ON CONFLICT (post_id, account_id)
       DO UPDATE SET option_id = EXCLUDED.option_id, updated_at = now()`,
      [postId, optionId, viewerId],
    );
    return { poll: (await this.mapper.buildPoll(postId, viewerId))! };
  }

  async unvote(
    viewerId: string,
    postId: string,
  ): Promise<{ poll: CommunityPoll }> {
    await this.authorization.assertNotBanned(viewerId);
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    if (post.kind !== 'poll') {
      throw communityPollInvalid('Bài viết này không có thăm dò ý kiến.');
    }
    await this.dataSource.query(
      `DELETE FROM community_poll_votes WHERE post_id = $1 AND account_id = $2`,
      [postId, viewerId],
    );
    return { poll: (await this.mapper.buildPoll(postId, viewerId))! };
  }
}
