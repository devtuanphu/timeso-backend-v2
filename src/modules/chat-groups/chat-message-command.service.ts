import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';

import { isAppReadOnlyMode } from '../../common/utils/app-read-only-mode';
import { ChatAuthorizationService } from './chat-authorization.service';
import { chatIdempotencyConflict, chatNotReady } from './chat-errors';
import {
  detectImageExtension,
  stripImageMetadata,
} from './group-avatar-upload';
import {
  CHAT_IMAGE_DIR,
  CHAT_IMAGE_PLACEHOLDER,
  chatImageCorrupt,
  chatImageInvalid,
  chatImageUrl,
} from './chat-image-upload';
import { isChatPushIntentEnabled } from './chat-realtime.config';
import { mapChatMessage } from './chat-message.mapper';
import { validateChatContent } from './chat-message.utils';
import {
  SendChatImageDto,
  SendChatMessageDto,
  SendChatMessageResponseDto,
} from './dto/chat-v2.dto';
import { ChatGroupMember } from './entities/chat-group-member.entity';
import { ChatMessage } from './entities/chat-message.entity';
import {
  ChatOutboxEvent,
  ChatOutboxEventType,
  ChatOutboxStatus,
  ChatPushIntentStatus,
} from './entities/chat-outbox-event.entity';

interface SendResult extends SendChatMessageResponseDto {
  httpStatus: 200 | 201;
}

@Injectable()
export class ChatMessageCommandService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly authorization: ChatAuthorizationService,
    private readonly configService: ConfigService,
  ) {}

  async sendTextMessage(
    groupId: string,
    accountId: string,
    dto: SendChatMessageDto,
  ): Promise<SendResult> {
    if (isAppReadOnlyMode(this.configService)) {
      throw chatNotReady();
    }
    const content = validateChatContent(dto.content);
    return this.persistMessage(groupId, accountId, {
      clientMessageId: dto.clientMessageId,
      content,
      messageType: 'text',
      attachmentUrl: null,
      attachmentName: null,
      attachmentSize: null,
    });
  }

  /**
   * Gửi ảnh. Giống tin văn bản nhưng có tệp: kiểm quyền TRƯỚC khi ghi tệp, nhận
   * ra đúng là ảnh (magic bytes), xoá metadata (EXIF/GPS) rồi ghi vào thư mục
   * riêng. Dùng CHUNG `persistMessage` với tin văn bản (sequence, con trỏ đọc,
   * outbox, push intent). Tệp bị XOÁ ở mọi nhánh không lưu tin mới: trùng
   * clientMessageId (dedup), 409 xung đột, lỗi transaction, vi phạm unique.
   */
  async sendImageMessage(
    groupId: string,
    accountId: string,
    image: Buffer,
    dto: SendChatImageDto,
  ): Promise<SendResult> {
    if (isAppReadOnlyMode(this.configService)) {
      throw chatNotReady();
    }
    // Chú thích: cùng kiểm tra/giới hạn với văn bản; rỗng → '[Hình ảnh]'.
    const caption = typeof dto.content === 'string' ? dto.content : '';
    const content =
      caption.trim().length > 0
        ? validateChatContent(caption)
        : CHAT_IMAGE_PLACEHOLDER;

    // Quyền truy cập + quyền gửi TRƯỚC khi ghi tệp (persistMessage kiểm lại
    // trong transaction để đảm bảo nguyên tử).
    const context = await this.authorization.requireGroupAccess(
      groupId,
      accountId,
    );
    this.requireSendPermission(context.group, accountId);

    const extension = detectImageExtension(image);
    if (!extension) throw chatImageInvalid();
    let clean: Buffer;
    try {
      clean = stripImageMetadata(image, extension);
    } catch {
      throw chatImageCorrupt();
    }

    const fileName = `${randomUUID()}${extension}`;
    const filePath = join(CHAT_IMAGE_DIR, fileName);
    await mkdir(CHAT_IMAGE_DIR, { recursive: true });
    await writeFile(filePath, clean);

    try {
      const result = await this.persistMessage(groupId, accountId, {
        clientMessageId: dto.clientMessageId,
        content,
        messageType: 'image',
        attachmentUrl: chatImageUrl(groupId, fileName),
        attachmentName: 'Hình ảnh',
        attachmentSize: clean.length,
      });
      // Dedup: không lưu tin mới → tệp vừa ghi là mồ côi, xoá đi.
      if (result.deduplicated) {
        await unlink(filePath).catch(() => undefined);
      }
      return result;
    } catch (error) {
      await unlink(filePath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Phần dùng chung của gửi văn bản và gửi ảnh: transaction gán sequence, dời
   * con trỏ đọc của người gửi, ghi outbox MESSAGE_CREATED_V1 (+ push intent) và
   * chống trùng theo clientMessageId. `messageType`/`attachment*` do bên gọi
   * truyền vào.
   */
  private async persistMessage(
    groupId: string,
    accountId: string,
    input: {
      clientMessageId: string;
      content: string;
      messageType: 'text' | 'image';
      attachmentUrl: string | null;
      attachmentName: string | null;
      attachmentSize: number | null;
    },
  ): Promise<SendResult> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const context = await this.authorization.requireGroupAccess(
          groupId,
          accountId,
          manager,
        );
        this.requireSendPermission(context.group, accountId);

        const existing = await this.findIdempotentMessage(
          manager,
          groupId,
          accountId,
          input.clientMessageId,
        );
        if (existing) {
          return this.resolveExisting(existing, input.content, input.messageType);
        }

        const messages = manager.getRepository(ChatMessage);
        const message = messages.create({
          groupId,
          senderId: accountId,
          clientMessageId: input.clientMessageId,
          content: input.content,
          messageType: input.messageType,
          attachmentUrl: input.attachmentUrl,
          attachmentName: input.attachmentName,
          attachmentSize:
            input.attachmentSize === null ? null : String(input.attachmentSize),
          readBy: [accountId],
        });
        const saved = await messages.save(message);

        const persisted = await messages.findOne({
          where: { id: saved.id },
          relations: ['sender'],
        });
        if (!persisted?.sequence) {
          throw new ServiceUnavailableException({
            statusCode: 503,
            code: 'CHAT_SCHEMA_NOT_READY',
            message: 'Dịch vụ trò chuyện đang được nâng cấp',
          });
        }

        await manager
          .createQueryBuilder()
          .update(ChatGroupMember)
          .set({
            lastReadSequence: () =>
              `GREATEST(COALESCE(last_read_sequence, 0), ${persisted.sequence})`,
            lastReadAt: () => 'CURRENT_TIMESTAMP',
            // Keep delivered >= read for the sender's own cursor.
            lastDeliveredSequence: () =>
              `GREATEST(COALESCE(last_delivered_sequence, 0), ${persisted.sequence})`,
          })
          .where('group_id = :groupId', { groupId })
          .andWhere('account_id = :accountId', { accountId })
          .andWhere('status = :active', { active: 'active' })
          .execute();

        const acceptedAt = new Date();
        const pushIntentEnabled = isChatPushIntentEnabled(
          this.configService,
          acceptedAt,
        );
        const outbox = manager.getRepository(ChatOutboxEvent).create({
          eventType: ChatOutboxEventType.MESSAGE_CREATED_V1,
          groupId,
          messageId: persisted.id,
          actorAccountId: accountId,
          sequence: persisted.sequence,
          status: ChatOutboxStatus.PENDING,
          attemptCount: 0,
          availableAt: acceptedAt,
          pushIntentStatus: pushIntentEnabled
            ? ChatPushIntentStatus.PENDING
            : null,
          pushIntentAttemptCount: 0,
          pushIntentAvailableAt: pushIntentEnabled ? acceptedAt : null,
        });
        await manager.getRepository(ChatOutboxEvent).save(outbox);

        return {
          message: mapChatMessage(persisted),
          deduplicated: false,
          httpStatus: 201,
        };
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;

      await this.authorization.requireGroupAccess(groupId, accountId);
      const existing = await this.findIdempotentMessage(
        this.dataSource.manager,
        groupId,
        accountId,
        input.clientMessageId,
      );
      if (!existing) throw error;
      return this.resolveExisting(existing, input.content, input.messageType);
    }
  }

  private requireSendPermission(
    group: {
      messagePermission: string;
      createdBy: string;
      customSenderIds: string[];
    },
    accountId: string,
  ): void {
    if (group.messagePermission === 'everyone') return;
    if (
      group.messagePermission === 'admin_only' &&
      group.createdBy === accountId
    ) {
      return;
    }
    if (
      group.messagePermission === 'custom' &&
      group.customSenderIds?.includes(accountId)
    ) {
      return;
    }
    throw new ForbiddenException({
      statusCode: 403,
      code: 'CHAT_SEND_DENIED',
      message: 'Bạn không có quyền gửi tin nhắn trong nhóm này',
    });
  }

  private async findIdempotentMessage(
    manager: EntityManager,
    groupId: string,
    senderId: string,
    clientMessageId: string,
  ): Promise<ChatMessage | null> {
    return manager
      .getRepository(ChatMessage)
      .createQueryBuilder('message')
      .withDeleted()
      .leftJoinAndSelect('message.sender', 'sender')
      .where('message.groupId = :groupId', { groupId })
      .andWhere('message.senderId = :senderId', { senderId })
      .andWhere('message.clientMessageId = :clientMessageId', {
        clientMessageId,
      })
      .getOne();
  }

  private resolveExisting(
    message: ChatMessage,
    canonicalContent: string,
    expectedMessageType: 'text' | 'image',
  ): SendResult {
    // Trùng clientMessageId chỉ coi là "gửi lại" khi CÙNG loại và CÙNG nội dung.
    // Khác loại (văn bản ↔ ảnh) hoặc khác nội dung → 409, không trả nhầm tin cũ.
    if (
      message.messageType !== expectedMessageType ||
      message.content !== canonicalContent
    ) {
      throw chatIdempotencyConflict();
    }
    if (!message.sequence) {
      throw chatNotReady();
    }
    return {
      message: mapChatMessage(message),
      deduplicated: true,
      httpStatus: 200,
    };
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof QueryFailedError &&
      (error as QueryFailedError & { driverError?: { code?: string } })
        .driverError?.code === '23505'
    );
  }
}
