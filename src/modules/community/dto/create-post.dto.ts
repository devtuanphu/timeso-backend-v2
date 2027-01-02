import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { AUDIENCES, CommunityAudience } from '../community-enums';
import {
  MAX_CONTENT_LENGTH,
  MAX_MEDIA_PER_POST,
  MAX_PLACE_NAME_LENGTH,
  MAX_TAGS_PER_POST,
} from '../community-validation';

export class CreatePostPollDto {
  @IsArray()
  @IsString({ each: true })
  options: string[];
}

export class CreatePostDto {
  @IsUUID()
  clientPostId: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_CONTENT_LENGTH)
  content?: string;

  @IsIn(AUDIENCES)
  audience: CommunityAudience;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  feeling?: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_PLACE_NAME_LENGTH)
  placeName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  backgroundKey?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_MEDIA_PER_POST)
  @IsUUID('4', { each: true })
  mediaIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_TAGS_PER_POST)
  @IsUUID('4', { each: true })
  taggedAccountIds?: string[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CreatePostPollDto)
  poll?: CreatePostPollDto;
}
