import { IsIn } from 'class-validator';
import { CommunityReaction, REACTION_TYPES } from '../community-enums';

export class SetReactionDto {
  @IsIn(REACTION_TYPES)
  type: CommunityReaction;
}
