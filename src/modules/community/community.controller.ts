import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CommunityAbuseProtectionService } from './community-abuse-protection.service';
import { communityImageInvalid } from './community-errors';
import { communityImageMulterConfig } from './community-image-upload';
import { CommunityCommentService } from './community-comment.service';
import { CommunityEngagementService } from './community-engagement.service';
import { CommunityMediaService } from './community-media.service';
import { CommunityPollService } from './community-poll.service';
import { CommunityPostService } from './community-post.service';
import { CommunityReactionService } from './community-reaction.service';
import { CommunityReportService } from './community-report.service';
import { CommunitySearchService } from './community-search.service';
import { CommunitySocialService } from './community-social.service';
import { BellDto } from './dto/bell.dto';
import { CreateCommentDto } from './dto/create-comment.dto';
import { CreatePostDto } from './dto/create-post.dto';
import { FeedQueryDto } from './dto/feed-query.dto';
import { FollowDto } from './dto/follow.dto';
import { ImpressionsDto } from './dto/impressions.dto';
import { ReportDto } from './dto/report.dto';
import {
  SearchAccountsQueryDto,
  SearchPostsQueryDto,
} from './dto/search-query.dto';
import { SetReactionDto } from './dto/set-reaction.dto';
import { SharePostDto } from './dto/share-post.dto';
import { VotePollDto } from './dto/vote-poll.dto';

interface AuthedRequest {
  user: { userId: string };
  ip?: string;
}

/**
 * Tất cả route /community/* dưới JwtAuthGuard (actor = token, không bao giờ
 * body). Mỗi route gọi abuse-protection trước; POST tạo bài/chia sẻ/bình luận
 * đặt 200 (replay cùng clientId) hoặc 201 (mới) qua @Res passthrough.
 */
@Controller('community')
@UseGuards(JwtAuthGuard)
export class CommunityController {
  constructor(
    private readonly abuse: CommunityAbuseProtectionService,
    private readonly posts: CommunityPostService,
    private readonly media: CommunityMediaService,
    private readonly reactions: CommunityReactionService,
    private readonly comments: CommunityCommentService,
    private readonly polls: CommunityPollService,
    private readonly engagement: CommunityEngagementService,
    private readonly social: CommunitySocialService,
    private readonly search: CommunitySearchService,
    private readonly reports: CommunityReportService,
  ) {}

  private limit(bucket: Parameters<CommunityAbuseProtectionService['assertHttp']>[0], req: AuthedRequest) {
    this.abuse.assertHttp(bucket, req.user.userId, req.ip);
  }

  // ─── Feed & posts ───────────────────────────────────────────────────────

  @Get('feed')
  async getFeed(@Query() query: FeedQueryDto, @Req() req: AuthedRequest) {
    this.limit('list', req);
    return this.posts.getFeed(req.user.userId, query.cursor, query.limit ?? 10);
  }

  @Post('posts')
  async createPost(
    @Body() dto: CreatePostDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.limit('post', req);
    const result = await this.posts.createPost(req.user.userId, dto);
    res.status(result.httpStatus);
    return result.post;
  }

  @Post('posts/:postId/share')
  async sharePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Body() dto: SharePostDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.limit('post', req);
    const result = await this.posts.sharePost(req.user.userId, postId, dto);
    res.status(result.httpStatus);
    return result.post;
  }

  @Get('posts/:postId')
  async getPost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('list', req);
    return this.posts.getPost(req.user.userId, postId);
  }

  @Delete('posts/:postId')
  async deletePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.posts.deletePost(req.user.userId, postId);
  }

  // ─── Media ──────────────────────────────────────────────────────────────

  @Post('uploads')
  @UseInterceptors(FileInterceptor('file', communityImageMulterConfig))
  async upload(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthedRequest,
  ) {
    this.limit('upload', req);
    if (!file?.buffer?.length) throw communityImageInvalid();
    return this.media.upload(
      req.user.userId,
      file.buffer,
      body.width,
      body.height,
    );
  }

  @Get('media/:mediaId')
  async getMedia(
    @Param('mediaId', ParseUUIDPipe) mediaId: string,
    @Req() req: AuthedRequest,
    @Res() res: Response,
  ) {
    this.limit('media', req);
    const { absolutePath, contentType } = await this.media.resolveMedia(
      req.user.userId,
      mediaId,
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(absolutePath, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({
          statusCode: 404,
          code: 'COMMUNITY_MEDIA_NOT_FOUND',
          message: 'Không tìm thấy ảnh.',
        });
      }
    });
  }

  // ─── Reactions ──────────────────────────────────────────────────────────

  @Put('posts/:postId/reaction')
  async setPostReaction(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Body() dto: SetReactionDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.reactions.setPostReaction(req.user.userId, postId, dto.type);
  }

  @Delete('posts/:postId/reaction')
  async removePostReaction(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.reactions.removePostReaction(req.user.userId, postId);
  }

  @Put('comments/:commentId/reaction')
  async setCommentReaction(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Body() dto: SetReactionDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.reactions.setCommentReaction(
      req.user.userId,
      commentId,
      dto.type,
    );
  }

  @Delete('comments/:commentId/reaction')
  async removeCommentReaction(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.reactions.removeCommentReaction(req.user.userId, commentId);
  }

  // ─── Comments ─────────────────────────────────────────────────────────────

  @Get('posts/:postId/comments')
  async listComments(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Query() query: FeedQueryDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('list', req);
    return this.comments.listComments(
      req.user.userId,
      postId,
      query.cursor,
      query.limit ?? 10,
    );
  }

  @Get('comments/:commentId/replies')
  async listReplies(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Query() query: FeedQueryDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('list', req);
    return this.comments.listReplies(
      req.user.userId,
      commentId,
      query.cursor,
      query.limit ?? 10,
    );
  }

  @Post('posts/:postId/comments')
  async createComment(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Body() dto: CreateCommentDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.limit('comment', req);
    const result = await this.comments.createComment(
      req.user.userId,
      postId,
      dto,
    );
    res.status(result.httpStatus);
    return result.comment;
  }

  @Delete('comments/:commentId')
  async deleteComment(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.comments.deleteComment(req.user.userId, commentId);
  }

  @Put('comments/:commentId/pin')
  async pinComment(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.comments.setPin(req.user.userId, commentId, true);
  }

  @Delete('comments/:commentId/pin')
  async unpinComment(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.comments.setPin(req.user.userId, commentId, false);
  }

  @Put('comments/:commentId/hide')
  async hideComment(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.comments.setHide(req.user.userId, commentId, true);
  }

  @Delete('comments/:commentId/hide')
  async unhideComment(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.comments.setHide(req.user.userId, commentId, false);
  }

  // ─── Polls ──────────────────────────────────────────────────────────────

  @Put('posts/:postId/poll/vote')
  async votePoll(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Body() dto: VotePollDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.polls.vote(req.user.userId, postId, dto.optionId);
  }

  @Delete('posts/:postId/poll/vote')
  async unvotePoll(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.polls.unvote(req.user.userId, postId);
  }

  // ─── Post toggles ─────────────────────────────────────────────────────────

  @Put('posts/:postId/hide')
  async hidePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setHide(req.user.userId, postId, true);
  }

  @Delete('posts/:postId/hide')
  async unhidePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setHide(req.user.userId, postId, false);
  }

  @Put('posts/:postId/author-hide')
  async authorHidePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setAuthorHide(req.user.userId, postId, true);
  }

  @Delete('posts/:postId/author-hide')
  async authorUnhidePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setAuthorHide(req.user.userId, postId, false);
  }

  @Put('posts/:postId/subscribe')
  async subscribePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setSubscribe(req.user.userId, postId, true);
  }

  @Delete('posts/:postId/subscribe')
  async unsubscribePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setSubscribe(req.user.userId, postId, false);
  }

  @Put('posts/:postId/mute')
  async mutePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setMute(req.user.userId, postId, true);
  }

  @Delete('posts/:postId/mute')
  async unmutePost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setMute(req.user.userId, postId, false);
  }

  @Put('posts/:postId/comments-disabled')
  async disableComments(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setCommentsDisabled(req.user.userId, postId, true);
  }

  @Delete('posts/:postId/comments-disabled')
  async enableComments(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('toggle', req);
    return this.engagement.setCommentsDisabled(req.user.userId, postId, false);
  }

  // ─── Views ──────────────────────────────────────────────────────────────

  @Post('impressions')
  async impressions(@Body() dto: ImpressionsDto, @Req() req: AuthedRequest) {
    this.limit('impressions', req);
    return this.engagement.recordImpressions(req.user.userId, dto.postIds);
  }

  // ─── Profiles ─────────────────────────────────────────────────────────────

  @Get('me/profile')
  async getMyProfile(@Req() req: AuthedRequest) {
    this.limit('list', req);
    return this.social.getMyProfile(req.user.userId);
  }

  @Get('me/blocked')
  async getBlocked(@Query() query: FeedQueryDto, @Req() req: AuthedRequest) {
    this.limit('list', req);
    return this.social.getBlocked(
      req.user.userId,
      query.cursor,
      query.limit ?? 10,
    );
  }

  @Get('accounts/:accountId/profile')
  async getProfile(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('list', req);
    return this.social.getProfile(req.user.userId, accountId);
  }

  @Get('accounts/:accountId/posts')
  async getAccountPosts(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Query() query: FeedQueryDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('list', req);
    return this.social.getAccountPosts(
      req.user.userId,
      accountId,
      query.cursor,
      query.limit ?? 10,
    );
  }

  // ─── Follow / block ─────────────────────────────────────────────────────

  @Put('accounts/:accountId/follow')
  async follow(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Body() dto: FollowDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('social', req);
    return this.social.follow(req.user.userId, accountId, dto.notifyNewPosts);
  }

  @Delete('accounts/:accountId/follow')
  async unfollow(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('social', req);
    return this.social.unfollow(req.user.userId, accountId);
  }

  @Put('accounts/:accountId/follow/bell')
  async setBell(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Body() dto: BellDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('social', req);
    return this.social.setBell(req.user.userId, accountId, dto.on);
  }

  @Put('accounts/:accountId/block')
  async block(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('social', req);
    return this.social.block(req.user.userId, accountId);
  }

  @Delete('accounts/:accountId/block')
  async unblock(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Req() req: AuthedRequest,
  ) {
    this.limit('social', req);
    return this.social.unblock(req.user.userId, accountId);
  }

  // ─── Reports ──────────────────────────────────────────────────────────────

  @Post('posts/:postId/report')
  async reportPost(
    @Param('postId', ParseUUIDPipe) postId: string,
    @Body() dto: ReportDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('report', req);
    return this.reports.reportPost(req.user.userId, postId, dto);
  }

  @Post('comments/:commentId/report')
  async reportComment(
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Body() dto: ReportDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('report', req);
    return this.reports.reportComment(req.user.userId, commentId, dto);
  }

  @Post('accounts/:accountId/report')
  async reportAccount(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Body() dto: ReportDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('report', req);
    return this.reports.reportAccount(req.user.userId, accountId, dto);
  }

  // ─── Search ─────────────────────────────────────────────────────────────

  @Get('search/accounts')
  async searchAccounts(
    @Query() query: SearchAccountsQueryDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('search', req);
    return this.search.searchAccounts(req.user.userId, query.q);
  }

  @Get('search/posts')
  async searchPosts(
    @Query() query: SearchPostsQueryDto,
    @Req() req: AuthedRequest,
  ) {
    this.limit('search', req);
    return this.search.searchPosts(
      req.user.userId,
      query.q,
      query.cursor,
      query.limit ?? 10,
    );
  }
}
