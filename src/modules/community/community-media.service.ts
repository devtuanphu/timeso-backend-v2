import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { access, mkdir, unlink, writeFile } from 'fs/promises';
import { isAbsolute, join, resolve } from 'path';
import { IsNull, LessThan, Repository } from 'typeorm';
import {
  detectImageExtension,
  stripImageMetadata,
} from '../chat-groups/group-avatar-upload';
import { CommunityAuthorizationService } from './community-authorization.service';
import {
  communityImageCorrupt,
  communityImageInvalid,
  communityMediaNotFound,
  communityRateLimited,
  communityValidation,
} from './community-errors';
import {
  COMMUNITY_IMAGE_DIR,
  communityImageContentType,
  communityImageUrl,
} from './community-image-upload';
import {
  COMMUNITY_MAX_PENDING_UPLOADS,
  COMMUNITY_PENDING_UPLOAD_TTL_MS,
} from './community-rate-limits';
import { CommunityUploadResult } from './community-types';
import { CommunityPostMedia } from './entities/community-post-media.entity';

@Injectable()
export class CommunityMediaService {
  constructor(
    @InjectRepository(CommunityPostMedia)
    private readonly mediaRepo: Repository<CommunityPostMedia>,
    private readonly authorization: CommunityAuthorizationService,
  ) {}

  /**
   * Tải MỘT ảnh lên (upload-then-attach, plan F3). Kiểm ban → dọn cơ hội ảnh mồ
   * côi > 24h của người này → chặn 429 nếu còn ≥ 20 ảnh mồ côi → nhận ra đúng là
   * ảnh (magic bytes) → xoá metadata (EXIF/GPS) → ghi vào thư mục riêng với tên
   * uuid do server tạo → chèn hàng media post_id NULL.
   */
  async upload(
    viewerId: string,
    image: Buffer,
    rawWidth: unknown,
    rawHeight: unknown,
  ): Promise<CommunityUploadResult> {
    await this.authorization.assertNotBanned(viewerId);
    const width = this.parseDimension(rawWidth);
    const height = this.parseDimension(rawHeight);

    await this.cleanupStalePending(viewerId);
    const pending = await this.mediaRepo.count({
      where: { uploaderId: viewerId, postId: IsNull() },
    });
    if (pending >= COMMUNITY_MAX_PENDING_UPLOADS) throw communityRateLimited();

    const extension = detectImageExtension(image);
    if (!extension) throw communityImageInvalid();
    let clean: Buffer;
    try {
      clean = stripImageMetadata(image, extension);
    } catch {
      throw communityImageCorrupt();
    }

    const fileName = `${randomUUID()}${extension}`;
    const filePath = join(COMMUNITY_IMAGE_DIR, fileName);
    await mkdir(COMMUNITY_IMAGE_DIR, { recursive: true });
    await writeFile(filePath, clean);

    try {
      const saved = await this.mediaRepo.save(
        this.mediaRepo.create({
          postId: null,
          uploaderId: viewerId,
          fileName,
          width,
          height,
          sizeBytes: clean.length,
          position: 0,
        }),
      );
      return {
        mediaId: saved.id,
        url: communityImageUrl(saved.id),
        width,
        height,
      };
    } catch (error) {
      await unlink(filePath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Đọc lại ảnh có xác thực. Ảnh chưa đính bài: chỉ người tải lên thấy. Ảnh đã
   * đính: bài chứa nó phải khả kiến với người xem (nếu không → 404 MEDIA, không
   * rò tồn tại). Trả đường dẫn tuyệt đối + content-type cho controller sendFile.
   */
  async resolveMedia(
    viewerId: string,
    mediaId: string,
  ): Promise<{ absolutePath: string; contentType: string }> {
    const media = await this.mediaRepo.findOne({ where: { id: mediaId } });
    if (!media) throw communityMediaNotFound();

    if (media.postId === null) {
      if (media.uploaderId !== viewerId) throw communityMediaNotFound();
    } else {
      try {
        await this.authorization.assertVisiblePost(viewerId, media.postId);
      } catch {
        throw communityMediaNotFound();
      }
    }

    const baseDir = resolve(COMMUNITY_IMAGE_DIR);
    const absolutePath = resolve(join(baseDir, media.fileName));
    if (
      !isAbsolute(absolutePath) ||
      (absolutePath !== baseDir && !absolutePath.startsWith(baseDir + '/'))
    ) {
      throw communityMediaNotFound();
    }
    try {
      await access(absolutePath);
    } catch {
      throw communityMediaNotFound();
    }
    return {
      absolutePath,
      contentType: communityImageContentType(media.fileName),
    };
  }

  /** Dọn cơ hội ảnh mồ côi quá hạn (A5): best-effort, nuốt lỗi, log chỉ id. */
  private async cleanupStalePending(viewerId: string): Promise<void> {
    const cutoff = new Date(Date.now() - COMMUNITY_PENDING_UPLOAD_TTL_MS);
    const stale = await this.mediaRepo.find({
      where: {
        uploaderId: viewerId,
        postId: IsNull(),
        createdAt: LessThan(cutoff),
      },
      take: 50,
    });
    for (const row of stale) {
      await unlink(join(COMMUNITY_IMAGE_DIR, row.fileName)).catch(
        () => undefined,
      );
      await this.mediaRepo.delete({ id: row.id }).catch(() => undefined);
    }
  }

  private parseDimension(value: unknown): number {
    const n =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value)
          : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 20000) {
      throw communityValidation('Kích thước ảnh không hợp lệ.');
    }
    return n;
  }
}
