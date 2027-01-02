import { IsBoolean, IsOptional } from 'class-validator';

/** PUT /community/accounts/:accountId/follow. Chuông mặc định TẮT khi theo dõi. */
export class FollowDto {
  @IsOptional()
  @IsBoolean()
  notifyNewPosts?: boolean;
}
