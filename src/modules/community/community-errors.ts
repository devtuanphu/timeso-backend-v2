import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';

/**
 * Nhà máy lỗi cộng đồng. Mọi lỗi theo contract §0: raw { statusCode, code,
 * message }, mã COMMUNITY_*, thông điệp tiếng Việt. Vô hình / chặn → 404 trên
 * tài nguyên (không rò tồn tại); chỉ ban toàn cục là 403.
 */

export const communityValidation = (
  message = 'Dữ liệu không hợp lệ.',
): BadRequestException =>
  new BadRequestException({
    statusCode: 400,
    code: 'COMMUNITY_VALIDATION',
    message,
  });

export const communityImageInvalid = (): BadRequestException =>
  new BadRequestException({
    statusCode: 400,
    code: 'COMMUNITY_IMAGE_INVALID',
    message: 'Ảnh phải là JPG, PNG hoặc WEBP, tối đa 10 MB.',
  });

export const communityImageCorrupt = (): BadRequestException =>
  new BadRequestException({
    statusCode: 400,
    code: 'COMMUNITY_IMAGE_CORRUPT',
    message: 'Ảnh bị hỏng, hãy chọn ảnh khác.',
  });

export const communityPostEmpty = (): BadRequestException =>
  new BadRequestException({
    statusCode: 400,
    code: 'COMMUNITY_POST_EMPTY',
    message: 'Bài viết phải có nội dung, ảnh, thăm dò hoặc bài chia sẻ.',
  });

export const communityPollInvalid = (
  message = 'Thăm dò ý kiến không hợp lệ.',
): BadRequestException =>
  new BadRequestException({
    statusCode: 400,
    code: 'COMMUNITY_POLL_INVALID',
    message,
  });

export const communityShareNotAllowed = (): BadRequestException =>
  new BadRequestException({
    statusCode: 400,
    code: 'COMMUNITY_SHARE_NOT_ALLOWED',
    message: 'Chỉ chia sẻ được bài công khai và còn hiển thị.',
  });

export const communityBanned = (): ForbiddenException =>
  new ForbiddenException({
    statusCode: 403,
    code: 'COMMUNITY_BANNED',
    message: 'Tài khoản của bạn đã bị hạn chế hoạt động trong cộng đồng.',
  });

export const communityCommentsDisabled = (): ForbiddenException =>
  new ForbiddenException({
    statusCode: 403,
    code: 'COMMUNITY_COMMENTS_DISABLED',
    message: 'Bài viết này đã tắt bình luận.',
  });

export const communityPostNotFound = (): NotFoundException =>
  new NotFoundException({
    statusCode: 404,
    code: 'COMMUNITY_POST_NOT_FOUND',
    message: 'Không tìm thấy bài viết.',
  });

export const communityCommentNotFound = (): NotFoundException =>
  new NotFoundException({
    statusCode: 404,
    code: 'COMMUNITY_COMMENT_NOT_FOUND',
    message: 'Không tìm thấy bình luận.',
  });

export const communityMediaNotFound = (): NotFoundException =>
  new NotFoundException({
    statusCode: 404,
    code: 'COMMUNITY_MEDIA_NOT_FOUND',
    message: 'Không tìm thấy ảnh.',
  });

export const communityAccountNotFound = (): NotFoundException =>
  new NotFoundException({
    statusCode: 404,
    code: 'COMMUNITY_ACCOUNT_NOT_FOUND',
    message: 'Không tìm thấy tài khoản.',
  });

export const communityConflict = (
  message = 'Thao tác bị trùng.',
): ConflictException =>
  new ConflictException({
    statusCode: 409,
    code: 'COMMUNITY_CONFLICT',
    message,
  });

export const communityBlockedTarget = (): ConflictException =>
  new ConflictException({
    statusCode: 409,
    code: 'COMMUNITY_BLOCKED_TARGET',
    message: 'Bạn đã chặn tài khoản này, hãy bỏ chặn trước.',
  });

export const communityRateLimited = (): HttpException =>
  new HttpException(
    {
      statusCode: 429,
      code: 'COMMUNITY_RATE_LIMITED',
      message: 'Thao tác cộng đồng quá nhanh, hãy thử lại sau.',
    },
    429,
  );
