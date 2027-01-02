import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { AUDIENCES, CommunityAudience } from '../community-enums';
import { MAX_CONTENT_LENGTH } from '../community-validation';

export class SharePostDto {
  @IsUUID()
  clientPostId: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_CONTENT_LENGTH)
  content?: string;

  @IsIn(AUDIENCES)
  audience: CommunityAudience;
}
