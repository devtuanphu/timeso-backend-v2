import type { HomeAlertsResponse } from './shift-aggregation.service';

/** The four alerts of the owner Home card "Cần xử lý ngay". */
export const HOME_ALERT_KINDS = [
  'understaffed',
  'performance',
  'salary',
  'approvals',
] as const;
export type HomeAlertKind = (typeof HOME_ALERT_KINDS)[number];

/** State row holding the day of the last morning summary. */
export const HOME_ALERT_DIGEST_KIND = 'digest';

/**
 * An alert that switches off and on again within this window is not pushed a
 * second time (a rate hovering around its threshold, or approvals cleared and
 * a new request arriving, would otherwise push over and over). The morning
 * summary still reports it.
 */
export const HOME_ALERT_RENOTIFY_GAP_MS = 12 * 60 * 60 * 1000;

export interface HomeAlertMessage {
  kind: HomeAlertKind;
  title: string;
  /** One sentence, no store name — reused as a line of the morning summary. */
  line: string;
  /** Owner-app route opened when the notification is tapped. */
  actionUrl: string;
}

/** 'YYYY-MM-DD' -> 'DD/MM'. */
const shortDate = (ymd: string): string => {
  const [, month, day] = ymd.split('-');
  return `${day}/${month}`;
};

/** '08:00:00' -> '08:00'. */
const shortTime = (time: string): string => time.slice(0, 5);

/**
 * The alerts that are on, as notification text. Wording and destinations match
 * the Home card (HomeAlertsCard / HomeScreen in the owner app), so a push says
 * the same thing the owner then sees on Home.
 */
export function buildHomeAlertMessages(
  alerts: HomeAlertsResponse,
): HomeAlertMessage[] {
  const messages: HomeAlertMessage[] = [];

  if (alerts.understaffed) {
    const u = alerts.understaffed;
    messages.push({
      kind: 'understaffed',
      title: 'Thiếu nhân viên',
      line: `Thiếu ${u.missingCount} nhân viên ca ${shortTime(u.startTime)}–${shortTime(u.endTime)} ngày ${shortDate(u.date)}.`,
      actionUrl: `/(work-shift)?date=${u.date}`,
    });
  }
  if (alerts.performance) {
    messages.push({
      kind: 'performance',
      title: 'Hiệu quả công việc giảm',
      line: `Hiệu quả công việc giảm ${alerts.performance.dropPct}% so với tuần trước.`,
      actionUrl: '/manager/attendance',
    });
  }
  if (alerts.salaryUsage) {
    const s = alerts.salaryUsage;
    messages.push({
      kind: 'salary',
      title: s.overBudget ? 'Chi phí lương vượt quỹ' : 'Chi phí lương sắp chạm quỹ',
      line:
        s.overBudget && s.overPct > 0
          ? `Chi phí lương đang vượt ${s.overPct}% quỹ lương.`
          : `Chi phí lương đã dùng ${s.usedPct}% quỹ lương.`,
      actionUrl: '/(salary)',
    });
  }
  if (alerts.pendingApprovals > 0) {
    messages.push({
      kind: 'approvals',
      title: 'Yêu cầu chờ duyệt',
      line: `${alerts.pendingApprovals} yêu cầu đang chờ duyệt.`,
      actionUrl: '/(work-shift-v2)/approval',
    });
  }
  return messages;
}

export interface HomeAlertStateRow {
  kind: string;
  active: boolean;
  lastNotifiedAt: Date | null;
}

/**
 * Which alerts to push right now: on now, off (but already known) at the last
 * check, and not pushed within the re-notify gap.
 *
 * A kind with NO state row is never pushed: the first look at a store only
 * records what is on. Otherwise the first run after deploy would push every
 * alert that has been sitting on every store's Home for days.
 */
export function selectNewAlertKinds(
  activeKinds: readonly HomeAlertKind[],
  rows: readonly HomeAlertStateRow[],
  now: Date,
): HomeAlertKind[] {
  const byKind = new Map(rows.map((row) => [row.kind, row]));
  return activeKinds.filter((kind) => {
    const row = byKind.get(kind);
    if (!row || row.active) return false;
    return (
      !row.lastNotifiedAt ||
      now.getTime() - row.lastNotifiedAt.getTime() >= HOME_ALERT_RENOTIFY_GAP_MS
    );
  });
}

/** Title + body of the morning summary. */
export function buildHomeAlertDigest(
  storeName: string,
  messages: readonly HomeAlertMessage[],
  totalCount: number,
): { title: string; content: string } {
  return {
    title: `Cần xử lý ngay (${totalCount})`,
    content: `${storeName}: ${messages.map((m) => m.line).join(' ')}`,
  };
}
