import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginationQueryDto } from './pagination-query.dto';
import { FeedbackStatus } from '../../stores/entities/feedback.entity';

export const FEEDBACK_STATUSES = Object.values(FeedbackStatus);

/** Admin Hỗ trợ list: pagination + search + status filter. */
export class FeedbackQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsIn(FEEDBACK_STATUSES)
  declare status?: string;
}

/** Reply to a support ticket (write role only). */
export class ReplyFeedbackDto {
  @IsString()
  @MaxLength(2000)
  replyText!: string;

  @IsOptional()
  @IsIn(FEEDBACK_STATUSES)
  status?: FeedbackStatus;
}
