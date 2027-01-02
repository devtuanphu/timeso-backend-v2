import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CommunityController } from './community.controller';
import { CommunityAbuseProtectionService } from './community-abuse-protection.service';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityCommentService } from './community-comment.service';
import { CommunityEngagementService } from './community-engagement.service';
import { CommunityMapperService } from './community-mapper.service';
import { CommunityMediaService } from './community-media.service';
import { CommunityNotificationService } from './community-notification.service';
import { CommunityPollService } from './community-poll.service';
import { CommunityPostService } from './community-post.service';
import { CommunityReactionService } from './community-reaction.service';
import { CommunityReportService } from './community-report.service';
import { CommunitySearchService } from './community-search.service';
import { CommunitySocialService } from './community-social.service';
import { CommunityBan } from './entities/community-ban.entity';
import { CommunityBlock } from './entities/community-block.entity';
import { CommunityComment } from './entities/community-comment.entity';
import { CommunityCommentHide } from './entities/community-comment-hide.entity';
import { CommunityCommentReaction } from './entities/community-comment-reaction.entity';
import { CommunityFollow } from './entities/community-follow.entity';
import { CommunityNotificationDedupe } from './entities/community-notification-dedupe.entity';
import { CommunityPollOption } from './entities/community-poll-option.entity';
import { CommunityPollVote } from './entities/community-poll-vote.entity';
import { CommunityPost } from './entities/community-post.entity';
import { CommunityPostDailyCount } from './entities/community-post-daily-count.entity';
import { CommunityPostHide } from './entities/community-post-hide.entity';
import { CommunityPostMedia } from './entities/community-post-media.entity';
import { CommunityPostReaction } from './entities/community-post-reaction.entity';
import { CommunityPostSubscription } from './entities/community-post-subscription.entity';
import { CommunityPostTag } from './entities/community-post-tag.entity';
import { CommunityPostView } from './entities/community-post-view.entity';
import { CommunityReport } from './entities/community-report.entity';

@Module({
  imports: [
    AuthModule,
    NotificationsModule,
    TypeOrmModule.forFeature([
      CommunityPost,
      CommunityPostMedia,
      CommunityPostTag,
      CommunityPollOption,
      CommunityPollVote,
      CommunityComment,
      CommunityPostReaction,
      CommunityCommentReaction,
      CommunityFollow,
      CommunityBlock,
      CommunityPostHide,
      CommunityCommentHide,
      CommunityPostSubscription,
      CommunityPostView,
      CommunityReport,
      CommunityBan,
      CommunityPostDailyCount,
      CommunityNotificationDedupe,
    ]),
  ],
  controllers: [CommunityController],
  providers: [
    CommunityAbuseProtectionService,
    CommunityAuthorizationService,
    CommunityMapperService,
    CommunityPostService,
    CommunityMediaService,
    CommunityReactionService,
    CommunityCommentService,
    CommunityPollService,
    CommunityEngagementService,
    CommunityNotificationService,
    CommunitySocialService,
    CommunitySearchService,
    CommunityReportService,
  ],
})
export class CommunityModule {}
