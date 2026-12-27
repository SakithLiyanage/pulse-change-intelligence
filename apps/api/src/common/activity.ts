import { randomUUID } from 'node:crypto';
import type { Queryable } from '../database/db.js';

export type ActivityKind =
  | 'monitor.created'
  | 'monitor.updated'
  | 'monitor.paused'
  | 'monitor.resumed'
  | 'monitor.deleted'
  | 'check.baseline'
  | 'check.succeeded'
  | 'check.failed'
  | 'change.detected'
  | 'change.feedback'
  | 'notification.delivered'
  | 'notification.failed'
  | 'digest.created';

export async function recordActivity(
  q: Queryable,
  e: { userId: string; monitorId?: string | null; kind: ActivityKind; message: string; data?: Record<string, unknown> },
) {
  await q.query(`INSERT INTO activity_events (id, user_id, monitor_id, kind, message, data) VALUES ($1,$2,$3,$4,$5,$6)`, [
    randomUUID(),
    e.userId,
    e.monitorId ?? null,
    e.kind,
    e.message.slice(0, 500),
    JSON.stringify(e.data ?? {}),
  ]);
}

export async function audit(
  q: Queryable,
  e: { userId: string | null; action: string; targetType?: string; targetId?: string; ip?: string; userAgent?: string; metadata?: Record<string, unknown> },
) {
  await q.query(`INSERT INTO audit_logs (id, user_id, action, target_type, target_id, ip, user_agent, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
    randomUUID(),
    e.userId,
    e.action,
    e.targetType ?? null,
    e.targetId ?? null,
    e.ip ?? null,
    e.userAgent?.slice(0, 300) ?? null,
    JSON.stringify(e.metadata ?? {}),
  ]);
}
