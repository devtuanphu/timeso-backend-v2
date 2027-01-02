import {
  CommunityAudience,
  CommunityReaction,
} from './community-enums';

/** Các hình dạng response của Cộng đồng (contract §2). */

export interface CommunityAuthor {
  accountId: string;
  name: string;
  avatar: string | null;
  subtitle: string;
  isOwner: boolean;
  isMe: boolean;
  viewerFollows: boolean;
  viewerBellOn: boolean;
}

export interface CommunityUploadResult {
  mediaId: string;
  url: string;
  width: number;
  height: number;
}

export interface CommunityTaggedAccount {
  accountId: string;
  name: string;
  avatar: string | null;
}

export interface CommunityMedia {
  id: string;
  url: string;
  width: number;
  height: number;
  order: number;
}

export interface CommunityPollOption {
  id: string;
  text: string;
  voteCount: number;
  viewerVoted: boolean;
  recentVoterAvatars: (string | null)[];
}

export interface CommunityPoll {
  options: CommunityPollOption[];
  totalVotes: number;
}

export interface CommunityReactionSummary {
  total: number;
  topTypes: CommunityReaction[];
  viewerReaction: CommunityReaction | null;
}

export interface CommunityPostEmbed {
  available: boolean;
  post: CommunityPostDto | null;
}

export interface CommunityPostDto {
  id: string;
  author: CommunityAuthor;
  content: string;
  audience: CommunityAudience;
  feeling: string | null;
  placeName: string | null;
  backgroundKey: string | null;
  taggedAccounts: CommunityTaggedAccount[];
  media: CommunityMedia[];
  poll: CommunityPoll | null;
  sharedPost: CommunityPostEmbed | null;
  reactions: CommunityReactionSummary;
  commentCount: number;
  shareCount: number;
  viewCount: number;
  viewerHidden: boolean;
  viewerSubscribed: boolean;
  commentsDisabled: boolean;
  authorHidden: boolean;
  notificationsMuted: boolean;
  isMine: boolean;
  createdAt: string;
}

export interface CommunityCommentDto {
  id: string;
  postId: string;
  parentId: string | null;
  author: CommunityAuthor;
  replyToAccountId: string | null;
  replyToName: string | null;
  content: string;
  pinned: boolean;
  reactions: CommunityReactionSummary;
  replyCount: number;
  isMine: boolean;
  createdAt: string;
}

export interface CommunityListPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface CommunityProfile {
  author: CommunityAuthor;
  counts: { posts: number; followers: number; following: number };
  isMe: boolean;
}
