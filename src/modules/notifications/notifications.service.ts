import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Notification } from './entities/notification.entity';
import { Account } from '../accounts/entities/account.entity';
import { DevicesService } from '../devices/devices.service';
import { ExpoPushService } from '../push/expo-push.service';
import { resolveDeviceChannelId } from '../push/push-capabilities';
import {
  isWorkDateRangeOnly,
  notificationWorkDates,
  rerenderRelativeDays,
} from '../../common/utils/relative-day';

/**
 * A notification as returned to the app: "hôm nay / ngày mai / ngày kia" in
 * the stored title and content is recomputed for the moment it is read, from
 * the work dates in its metadata. The stored row is never changed; rows
 * without work dates are returned as they are.
 */
export function presentNotificationForRead<
  T extends { title?: string | null; content?: string | null; metadata?: unknown },
>(notification: T, now: Date = new Date()): T {
  const dates = notificationWorkDates(notification?.metadata);
  if (!dates.length) return notification;
  // Chỉ có workDateRange {from,to}: "(có hôm nay)" khi from <= hôm nay <= to.
  const options = {
    continuousRange: isWorkDateRangeOnly(notification?.metadata),
  };
  return {
    ...notification,
    title:
      typeof notification.title === 'string'
        ? rerenderRelativeDays(notification.title, dates, now, options)
        : notification.title,
    content:
      typeof notification.content === 'string'
        ? rerenderRelativeDays(notification.content, dates, now, options)
        : notification.content,
  };
}

@Injectable()
export class NotificationsService {
  constructor(
    @InjectRepository(Notification)
    private readonly notificationRepository: Repository<Notification>,
    @InjectRepository(Account)
    private readonly accountRepository: Repository<Account>,
    private readonly devicesService: DevicesService,
    private readonly expoPushService: ExpoPushService,
  ) {}

  // Create notification
  async create(
    data: Partial<Notification>,
    pushOptions?: {
      categoryId?: string;
      priority?: 'default' | 'normal' | 'high';
      channelId?: string;
    },
  ) {
    const notification = this.notificationRepository.create(data);
    const saved = await this.notificationRepository.save(notification);

    // Send push notification
    if (data.accountId) {
      await this.sendPushToUser(data.accountId, {
        title: data.title || 'Thông báo mới',
        body: data.content || '',
        data: {
          ...(data.metadata || {}),
          notificationId: saved.id,
          notificationType: data.type || '',
          actionUrl: data.actionUrl || '',
        },
        ...pushOptions,
      });
    }

    return saved;
  }

  // Send push notification to user's devices (public for direct use)
  async sendPushToUser(
    userId: string,
    notification: {
      title: string;
      body: string;
      data?: Record<string, any>;
      categoryId?: string;
      priority?: 'default' | 'normal' | 'high';
      channelId?: string;
    }
  ) {
    const devices = await this.devicesService.getActiveDevicesByUser(userId);
    const tokens = devices.map(d => d.expoPushToken);

    // Builds that never created the requested Android channel get 'default',
    // so the push still vibrates instead of landing in the OS fallback.
    const byChannel = new Map<string | undefined, string[]>();
    for (const device of devices) {
      const channelId = resolveDeviceChannelId(
        notification.channelId,
        device.pushCapabilities,
      );
      byChannel.set(channelId, [
        ...(byChannel.get(channelId) ?? []),
        device.expoPushToken,
      ]);
    }
    for (const [channelId, channelTokens] of byChannel) {
      await this.expoPushService.sendToMultiple(channelTokens, {
        ...notification,
        // Thiếu priority thì Expo gửi Android ở mức "normal": FCM hoãn hoặc bỏ
        // tin khi máy đang ngủ (Doze) nên thông báo lúc tới lúc không. Mọi push
        // ở đây đều hiện cho người dùng xem nên mặc định 'high' (iOS vốn đã là
        // mức cao). Nơi gọi vẫn chọn được 'normal' / 'default' nếu cần.
        priority: notification.priority ?? 'high',
        channelId,
      });
    }

    return {
      sent: tokens.length > 0,
      devicesCount: tokens.length,
    };
  }

  // Send push notification only (without creating notification record)
  async sendPushOnly(
    accountId: string,
    title: string,
    body: string,
    data?: Record<string, any>,
    options?: {
      categoryId?: string;
      priority?: 'default' | 'normal' | 'high';
      channelId?: string;
    },
  ) {
    return this.sendPushToUser(accountId, {
      title,
      body,
      data,
      ...options,
    });
  }

  // Get all notifications for a user with filters
  async findAll(accountId: string, query: any) {
    const qb = this.notificationRepository
      .createQueryBuilder('n')
      .where('n.accountId = :accountId', { accountId });

    // Filter by type
    if (query.type) {
      qb.andWhere('n.type = :type', { type: query.type });
    }

    // Filter by store. A store-scoped list ALSO surfaces the account's own
    // community notifications (store_id NULL, metadata.kind 'community_*') so the
    // owner app's store-filtered inbox shows them; any OTHER NULL-store row keeps
    // its current behaviour (still excluded from a store view). The `\_` escapes
    // the underscore so it is matched literally (Postgres LIKE default escape).
    if (query.storeId) {
      qb.andWhere(
        `(n.storeId = :storeId OR (n.storeId IS NULL AND n.metadata ->> 'kind' LIKE :communityKind))`,
        { storeId: query.storeId, communityKind: 'community\\_%' },
      );
    }

    // Filter by date range
    if (query.dateFrom) {
      qb.andWhere('n.createdAt >= :dateFrom', { dateFrom: new Date(query.dateFrom) });
    }
    if (query.dateTo) {
      qb.andWhere('n.createdAt <= :dateTo', { dateTo: new Date(query.dateTo) });
    }

    if (query.search) {
      // Title or content; % and _ typed by the user are matched literally.
      const term = query.search.replace(/[\\%_]/g, (c) => `\\${c}`);
      qb.andWhere('(n.title ILIKE :search OR n.content ILIKE :search)', {
        search: `%${term}%`,
      });
    }

    // Pagination
    const page = query.page || 1;
    const limit = query.limit || 20;
    qb.skip((page - 1) * limit).take(limit);

    // Order by newest first
    qb.orderBy('n.createdAt', 'DESC');

    const [rows, total] = await qb.getManyAndCount();
    const now = new Date();
    const data = rows.map((row) => presentNotificationForRead(row, now));

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // Get all notifications for a user (legacy - kept for backward compatibility)
  async getByAccountId(accountId: string, unreadOnly: boolean = false) {
    const where: any = { accountId };
    if (unreadOnly) {
      where.isRead = false;
    }

    const rows = await this.notificationRepository.find({
      where,
      order: { createdAt: 'DESC' },
    });
    const now = new Date();
    return rows.map((row) => presentNotificationForRead(row, now));
  }

  // Mark notification as read
  async markAsRead(id: string, accountId: string) {
    const notification = await this.notificationRepository.findOne({
      where: { id, accountId },
    });

    if (!notification) {
      return null;
    }

    notification.isRead = true;
    notification.readAt = new Date();
    return this.notificationRepository.save(notification);
  }

  // Mark all notifications as read for a user
  async markAllAsRead(accountId: string) {
    await this.notificationRepository.update(
      { accountId, isRead: false },
      { isRead: true, readAt: new Date() },
    );
    return { message: 'Đã đánh dấu tất cả thông báo là đã đọc' };
  }

  // Mark all notifications as read for a specific store. Mirrors the store list
  // clause (findAll): community rows (store_id NULL, metadata.kind 'community_*')
  // are marked too so the list, badge and "mark all read" stay consistent; other
  // NULL-store rows keep their current behaviour.
  async markAllAsReadForStore(accountId: string, storeId: string) {
    await this.notificationRepository
      .createQueryBuilder()
      .update(Notification)
      .set({ isRead: true, readAt: new Date() })
      .where('account_id = :accountId', { accountId })
      .andWhere('is_read = false')
      .andWhere(
        `(store_id = :storeId OR (store_id IS NULL AND metadata ->> 'kind' LIKE :communityKind))`,
        { storeId, communityKind: 'community\\_%' },
      )
      .execute();
    return { message: 'Đã đánh dấu tất cả thông báo của cửa hàng là đã đọc' };
  }

  // Count unread for a specific store, using the same narrow community clause as
  // findAll so the store badge matches the store list exactly.
  async getUnreadCountForStore(accountId: string, storeId: string) {
    const count = await this.notificationRepository
      .createQueryBuilder('n')
      .where('n.accountId = :accountId', { accountId })
      .andWhere('n.isRead = false')
      .andWhere(
        `(n.storeId = :storeId OR (n.storeId IS NULL AND n.metadata ->> 'kind' LIKE :communityKind))`,
        { storeId, communityKind: 'community\\_%' },
      )
      .getCount();
    return { count };
  }

  // Delete notification
  async delete(id: string, accountId: string) {
    await this.notificationRepository.delete({ id, accountId });
    return { message: 'Đã xóa thông báo' };
  }

  // Get unread count
  async getUnreadCount(accountId: string) {
    const count = await this.notificationRepository.count({
      where: { accountId, isRead: false },
    });
    return { count };
  }

  // Create notifications for multiple users
  async createMany(data: Partial<Notification>[], accountIds: string[]) {
    const notifications = accountIds.map((accountId) =>
      this.notificationRepository.create({ ...data[0], accountId }),
    );
    return this.notificationRepository.save(notifications);
  }

  // Send notification to ALL active users
  async broadcast(data: Partial<Notification>) {
    const accounts = await this.accountRepository.find({
      where: { status: 'active' as any },
    });
    const accountIds = accounts.map((a) => a.id);

    const notifications = accountIds.map((accountId) =>
      this.notificationRepository.create({ ...data, accountId }),
    );

    // Save in chunks if there are many users to avoid DB limits
    const chunkSize = 100;
    for (let i = 0; i < notifications.length; i += chunkSize) {
      await this.notificationRepository.save(
        notifications.slice(i, i + chunkSize),
      );
    }

    return {
      message: `Đã gửi thông báo tới ${notifications.length} người dùng`,
      count: notifications.length,
    };
  }
}
