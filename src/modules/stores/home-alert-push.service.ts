import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { vnDateString } from '../../common/utils/vn-calendar';
import { ShiftAggregationService } from './shift-aggregation.service';
import {
  buildHomeAlertDigest,
  buildHomeAlertMessages,
  HOME_ALERT_DIGEST_KIND,
  HOME_ALERT_KINDS,
  HomeAlertKind,
  HomeAlertMessage,
  HomeAlertStateRow,
  selectNewAlertKinds,
} from './home-alert-push.rules';

interface AlertStore {
  id: string;
  name: string;
  owner_account_id: string;
}

export interface HomeAlertPushResult {
  stores: number;
  sent: number;
  failed: number;
}

/**
 * Pushes the owner Home card "Cần xử lý ngay" to the store owner's phone:
 *  - `pushNewAlerts` (every 30 minutes in the daytime): one notification per
 *    alert that has just APPEARED;
 *  - `pushMorningDigest` (08:00): one summary per store that still has alerts.
 *
 * Both read the alerts from ShiftAggregationService.getHomeAlerts, the same
 * source as the card, so a push never disagrees with Home.
 *
 * What was already reported lives in store_home_alert_states. The state is
 * updated in a transaction that locks the store's rows, and the notification
 * is sent only after commit: two instances running the cron together cannot
 * both send, and a failed send loses that one notification (logged) rather
 * than repeating it.
 */
@Injectable()
export class HomeAlertPushService {
  private readonly logger = new Logger(HomeAlertPushService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly aggregation: ShiftAggregationService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async pushNewAlerts(now: Date = new Date()): Promise<HomeAlertPushResult> {
    const stores = await this.loadStores();
    let sent = 0;
    let failed = 0;
    for (const store of stores) {
      try {
        const messages = await this.currentMessages(store, now);
        const toSend = await this.dataSource.transaction(async (manager) => {
          const rows = await this.lockState(manager, store.id);
          const activeKinds = messages.map((m) => m.kind);
          const fresh = selectNewAlertKinds(activeKinds, rows, now);
          await this.saveAlertState(manager, store.id, activeKinds, fresh, now);
          return messages.filter((m) => fresh.includes(m.kind));
        });
        for (const message of toSend) {
          await this.notificationsService.create({
            accountId: store.owner_account_id,
            storeId: store.id,
            type:
              message.kind === 'understaffed'
                ? NotificationType.STAFF_SHORTAGE
                : NotificationType.SYSTEM,
            title: message.title,
            content: `${store.name}: ${message.line}`,
            actionUrl: message.actionUrl,
            metadata: { storeId: store.id, homeAlert: message.kind },
          } as any);
          sent += 1;
        }
      } catch (error) {
        failed += 1;
        this.logger.warn(
          `Không gửi được cảnh báo Home cho cửa hàng ${store.id}: ${error}`,
        );
      }
    }
    return { stores: stores.length, sent, failed };
  }

  async pushMorningDigest(now: Date = new Date()): Promise<HomeAlertPushResult> {
    const today = vnDateString(now);
    const stores = await this.loadStores();
    let sent = 0;
    let failed = 0;
    for (const store of stores) {
      try {
        const { messages, totalCount } = await this.currentAlerts(store, now);
        const claimed = await this.dataSource.transaction(async (manager) => {
          const rows = await this.lockState(manager, store.id);
          // The summary reports everything that is on, so alerts that appeared
          // overnight are recorded as known here and not pushed one by one at
          // the next 30-minute check.
          await this.saveAlertState(
            manager,
            store.id,
            messages.map((m) => m.kind),
            [],
            now,
          );
          const digest = rows.find((r) => r.kind === HOME_ALERT_DIGEST_KIND);
          if (digest?.marker === today) return false;
          await manager.query(
            `INSERT INTO store_home_alert_states (store_id, kind, active, marker, updated_at)
             VALUES ($1, $2, FALSE, $3, NOW())
             ON CONFLICT (store_id, kind) DO UPDATE
               SET marker = EXCLUDED.marker, updated_at = NOW()`,
            [store.id, HOME_ALERT_DIGEST_KIND, today],
          );
          return true;
        });
        if (!claimed || !messages.length) continue;

        const digest = buildHomeAlertDigest(store.name, messages, totalCount);
        await this.notificationsService.create({
          accountId: store.owner_account_id,
          storeId: store.id,
          type: NotificationType.SYSTEM,
          title: digest.title,
          content: digest.content,
          // Một cảnh báo thì mở thẳng màn xử lý; nhiều cảnh báo thì về Home,
          // nơi thẻ "Cần xử lý ngay" liệt kê đủ.
          actionUrl: messages.length === 1 ? messages[0].actionUrl : '/(home)/dashboard',
          metadata: {
            storeId: store.id,
            homeAlert: HOME_ALERT_DIGEST_KIND,
            kinds: messages.map((m) => m.kind),
          },
        } as any);
        sent += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn(
          `Không gửi được tổng hợp cảnh báo Home cho cửa hàng ${store.id}: ${error}`,
        );
      }
    }
    return { stores: stores.length, sent, failed };
  }

  /**
   * Active stores whose owner has a phone that can receive a push. Stores
   * nobody can be notified about are skipped, so the four alert computations
   * are not run for them every 30 minutes.
   */
  private loadStores(): Promise<AlertStore[]> {
    return this.dataSource.query(
      `SELECT s.id, s.name, s.owner_account_id
         FROM stores s
        WHERE s.deleted_at IS NULL
          AND s.status = 'active'
          AND s.owner_account_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM user_devices d
             WHERE d.user_id = s.owner_account_id::text
               AND d.is_active
               AND d.deleted_at IS NULL
          )
        ORDER BY s.id`,
    );
  }

  private async currentAlerts(
    store: AlertStore,
    now: Date,
  ): Promise<{ messages: HomeAlertMessage[]; totalCount: number }> {
    const alerts = await this.aggregation.getHomeAlerts({
      storeId: store.id,
      ownerAccountId: store.owner_account_id,
      now,
    });
    return {
      messages: buildHomeAlertMessages(alerts),
      totalCount: alerts.totalCount,
    };
  }

  private async currentMessages(
    store: AlertStore,
    now: Date,
  ): Promise<HomeAlertMessage[]> {
    return (await this.currentAlerts(store, now)).messages;
  }

  /** The store's state rows, locked until the transaction ends. */
  private async lockState(
    manager: EntityManager,
    storeId: string,
  ): Promise<Array<HomeAlertStateRow & { marker: string | null }>> {
    // Lock the store row first: when the store has no state rows yet there is
    // nothing in store_home_alert_states to lock, and two runs would both
    // believe they are the first.
    await manager.query(`SELECT id FROM stores WHERE id = $1 FOR UPDATE`, [
      storeId,
    ]);
    const rows: Array<{
      kind: string;
      active: boolean;
      marker: string | null;
      last_notified_at: Date | string | null;
    }> = await manager.query(
      `SELECT kind, active, marker, last_notified_at
         FROM store_home_alert_states
        WHERE store_id = $1`,
      [storeId],
    );
    return rows.map((row) => ({
      kind: row.kind,
      active: row.active,
      marker: row.marker,
      lastNotifiedAt: row.last_notified_at
        ? new Date(row.last_notified_at)
        : null,
    }));
  }

  /** Records which alerts are on now, and which were just pushed. */
  private async saveAlertState(
    manager: EntityManager,
    storeId: string,
    activeKinds: readonly HomeAlertKind[],
    notifiedKinds: readonly HomeAlertKind[],
    now: Date,
  ): Promise<void> {
    for (const kind of HOME_ALERT_KINDS) {
      await manager.query(
        `INSERT INTO store_home_alert_states
           (store_id, kind, active, last_notified_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (store_id, kind) DO UPDATE
           SET active = EXCLUDED.active,
               last_notified_at = COALESCE(
                 EXCLUDED.last_notified_at,
                 store_home_alert_states.last_notified_at
               ),
               updated_at = NOW()`,
        [
          storeId,
          kind,
          activeKinds.includes(kind),
          notifiedKinds.includes(kind) ? now : null,
        ],
      );
    }
  }
}
