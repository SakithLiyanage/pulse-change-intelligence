/**
 * API contract shared by the backend, dashboard and browser extension.
 * Request bodies are validated with these schemas on the server; clients use the inferred types.
 */
import { z } from 'zod';

export const MONITOR_TYPES = ['general', 'price', 'deadline', 'job', 'documentation', 'research'] as const;
export const SENSITIVITIES = ['low', 'medium', 'high'] as const;
export const USER_IMPORTANCE = ['low', 'normal', 'high', 'critical'] as const;
export const IMPORTANCE_LEVELS = ['informational', 'low', 'medium', 'high', 'critical'] as const;
export const FEEDBACK_VERDICTS = ['important', 'not_important', 'resolved', 'false_positive'] as const;
/** Allowed check intervals in minutes. The minimum protects monitored sites from load. */
export const FREQUENCIES = [15, 30, 60, 180, 360, 720, 1440, 10080] as const;

export type MonitorType = (typeof MONITOR_TYPES)[number];
export type ImportanceLevel = (typeof IMPORTANCE_LEVELS)[number];
export type FeedbackVerdict = (typeof FEEDBACK_VERDICTS)[number];

/** User-facing monitor status, derived from the user's choice (active/paused/disabled) and the latest check. */
export type MonitorStatus = 'active' | 'paused' | 'checking' | 'changed' | 'error' | 'auth_required' | 'disabled';

/* -------------------------------------------------------------------------------- auth */

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(10, 'Use at least 10 characters.').max(200),
  displayName: z.string().trim().min(1).max(80),
});
export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(200),
});
export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

const newPassword = registerSchema.shape.password;
export const forgotPasswordSchema = loginSchema.pick({ email: true });
export const tokenSchema = z.object({ token: z.string().min(20).max(200) });
export const resetPasswordSchema = tokenSchema.extend({ password: newPassword });
export const changePasswordSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword });
export const profileSchema = registerSchema.pick({ displayName: true });

/** What this server can do, so the UI only offers what works. */
export interface CapabilitiesDto {
  email: boolean;
  ai: boolean;
  browserRendering: boolean;
}

export interface SessionDto {
  id: string;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

export interface UserDto {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
  emailVerified: boolean;
  onboardingCompleted: boolean;
  interests: string[];
}

/* ----------------------------------------------------------------------------- monitors */

export const RENDERING = ['auto', 'always', 'never'] as const;
const keywordList = z.array(z.string().trim().min(1).max(80)).max(20);
const attrValue = z.string().max(300);

export const fingerprintSchema = z
  .object({
    selector: z.string().max(1000).optional(),
    domPath: z.string().max(1000).optional(),
    tag: z.string().max(40).regex(/^[a-z][a-z0-9-]*$/i).optional(),
    id: z.string().max(200).optional(),
    stableClasses: z.array(z.string().max(100)).max(20).optional(),
    attributes: z.record(z.string().max(60), attrValue).optional(),
    textSample: z.string().max(600).optional(),
    headingContext: z.string().max(300).optional(),
  })
  .strict();

export const createMonitorSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    url: z.string().trim().url().max(2048),
    type: z.enum(MONITOR_TYPES).default('general'),
    mode: z.enum(['full_page', 'element']).default('full_page'),
    fingerprint: fingerprintSchema.optional(),
    selectedText: z.string().max(2000).optional(),
    instructions: z.string().trim().max(1000).optional(),
    intervalMinutes: z.number().int().refine((n) => (FREQUENCIES as readonly number[]).includes(n), 'Unsupported frequency').default(60),
    sensitivity: z.enum(SENSITIVITIES).default('medium'),
    importance: z.enum(USER_IMPORTANCE).default('normal'),
    notifyMinLevel: z.enum(IMPORTANCE_LEVELS).default('low'),
    ignoreSelectors: z.array(z.string().max(300)).max(30).default([]),
    rendering: z.enum(RENDERING).default('auto'),
    /** Report a change only if it mentions one of these. Empty: report everything. */
    keywords: keywordList.default([]),
    ignoreKeywords: keywordList.default([]),
    collectionIds: z.array(z.string().uuid()).max(20).default([]),
  })
  .refine((m) => m.mode === 'full_page' || Boolean(m.fingerprint), { message: 'Element monitors need a fingerprint.', path: ['fingerprint'] });

export const updateMonitorSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    type: z.enum(MONITOR_TYPES),
    instructions: z.string().trim().max(1000).nullable(),
    intervalMinutes: z.number().int().refine((n) => (FREQUENCIES as readonly number[]).includes(n), 'Unsupported frequency'),
    sensitivity: z.enum(SENSITIVITIES),
    importance: z.enum(USER_IMPORTANCE),
    notifyMinLevel: z.enum(IMPORTANCE_LEVELS),
    ignoreSelectors: z.array(z.string().max(300)).max(30),
    rendering: z.enum(RENDERING),
    keywords: keywordList,
    ignoreKeywords: keywordList,
    status: z.enum(['active', 'paused']),
  })
  .partial()
  .strict();

export const bulkMonitorSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
  action: z.enum(['pause', 'resume', 'delete', 'check_now']),
});

export type CreateMonitorInput = z.input<typeof createMonitorSchema>;
export type UpdateMonitorInput = z.infer<typeof updateMonitorSchema>;

export interface MonitorDto {
  id: string;
  name: string;
  url: string;
  host: string;
  type: MonitorType;
  mode: 'full_page' | 'element';
  status: MonitorStatus;
  sensitivity: (typeof SENSITIVITIES)[number];
  importance: (typeof USER_IMPORTANCE)[number];
  notifyMinLevel: ImportanceLevel;
  intervalMinutes: number;
  instructions: string | null;
  selectedText: string | null;
  currentValue: string | null;
  previousValue: string | null;
  lastCheckedAt: string | null;
  lastChangedAt: string | null;
  nextCheckAt: string | null;
  lastError: string | null;
  changeCount: number;
  ignoreSelectors: string[];
  rendering: (typeof RENDERING)[number];
  keywords: string[];
  ignoreKeywords: string[];
  /** Oldest first, at most 24. */
  recentChecks: Array<{ status: CheckRunDto['status']; at: string }>;
  collections: Array<{ id: string; name: string; color: string }>;
  createdAt: string;
}

export interface CheckRunDto {
  id: string;
  status: 'running' | 'baseline' | 'unchanged' | 'changed' | 'failed' | 'skipped';
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  changeCount: number;
}

/* ------------------------------------------------------------------------------ changes */

export interface ExplanationDto {
  generator: 'template' | 'ai';
  summary: string;
  previous: string | null;
  current: string | null;
  facts: string[];
  inferences: string[];
  suggestedAction: string | null;
  model: string | null;
}

export interface ChangeDto {
  id: string;
  monitorId: string;
  monitorName: string;
  monitorUrl: string;
  category: string;
  before: string | null;
  after: string | null;
  details: Record<string, unknown>;
  confidence: number;
  importanceScore: number;
  importanceLevel: ImportanceLevel;
  importanceFactors: string[];
  source: string;
  status: 'new' | FeedbackVerdict;
  detectedAt: string;
  explanation: ExplanationDto | null;
}

export interface ChangeDetailDto extends ChangeDto {
  textDiff: Array<{ op: 'equal' | 'insert' | 'delete'; text: string }>;
  previousText: string | null;
  currentText: string | null;
  previousSnapshotId: string | null;
  currentSnapshotId: string | null;
  previousCapturedAt: string | null;
  currentCapturedAt: string | null;
  extracted: { previous: ExtractedSummary | null; current: ExtractedSummary | null };
}

export interface ExtractedSummary {
  prices: Array<{ raw: string; amount: number; currency: string | null }>;
  dates: Array<{ raw: string; iso: string }>;
  states: string[];
  headings: string[];
}

export const feedbackSchema = z.object({
  verdict: z.enum(FEEDBACK_VERDICTS),
  note: z.string().trim().max(500).optional(),
});

/* ------------------------------------------------------------------------ notifications */

export interface NotificationDto {
  id: string;
  title: string;
  body: string;
  importanceLevel: ImportanceLevel;
  monitorId: string | null;
  changeId: string | null;
  readAt: string | null;
  createdAt: string;
  deliveries: Array<{ channel: string; status: string; attempts: number; lastError: string | null }>;
}

export const notificationPreferencesSchema = z
  .object({
    inApp: z.boolean(),
    browser: z.boolean(),
    email: z.boolean(),
    minLevel: z.enum(IMPORTANCE_LEVELS),
    quietStartHour: z.number().int().min(0).max(23).nullable(),
    quietEndHour: z.number().int().min(0).max(23).nullable(),
    timezone: z.string().min(1).max(64),
    digest: z.enum(['off', 'daily', 'weekly']),
    digestHour: z.number().int().min(0).max(23),
    digestWeekday: z.number().int().min(0).max(6),
  })
  .partial()
  .strict();
export type NotificationPreferencesDto = Required<z.infer<typeof notificationPreferencesSchema>>;

/* ---------------------------------------------------------------------------- activity */

export interface ActivityDto {
  id: string;
  kind: string;
  message: string;
  monitorId: string | null;
  data: Record<string, unknown>;
  createdAt: string;
}

/* ---------------------------------------------------------------------------- overview */

export interface OverviewDto {
  activeMonitors: number;
  totalMonitors: number;
  checks: { total: number; succeeded: number; failed: number; last24h: number };
  changes: { total: number; important: number; critical: number; last7d: number };
  health: { healthy: number; erroring: number; authRequired: number; paused: number };
  changesPerDay: Array<{ day: string; count: number; important: number }>;
  topHosts: Array<{ host: string; changes: number }>;
  upcomingDeadlines: Array<{ monitorId: string; monitorName: string; date: string; daysRemaining: number; context: string }>;
  recentActivity: ActivityDto[];
}

/* -------------------------------------------------------------------- collections / keys */

export const collectionSchema = z.object({
  name: z.string().trim().min(1).max(60),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).default('#7c6cf2'),
});
/** Separate from collectionSchema: a partial schema with defaults would overwrite omitted fields. */
export const updateCollectionSchema = z.object({ name: collectionSchema.shape.name, color: z.string().regex(/^#[0-9a-f]{6}$/i) }).partial().strict();
export const collectionMembersSchema = z.object({ monitorIds: z.array(z.string().uuid()).min(1).max(200) });

export interface CollectionDto {
  id: string;
  name: string;
  color: string;
  monitorCount: number;
  createdAt: string;
}

export const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(60),
  scopes: z.array(z.enum(['monitors:read', 'monitors:write', 'notifications:read'])).min(1).default(['monitors:read', 'monitors:write', 'notifications:read']),
});

export interface ApiKeyDto {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

export const onboardingSchema = z.object({
  interests: z.array(z.enum(MONITOR_TYPES)).max(6),
  completed: z.boolean().optional(),
});

/* ---------------------------------------------------------------------------- webhooks */

export const WEBHOOK_FORMATS = ['json', 'slack', 'discord'] as const;
export const createWebhookSchema = z.object({
  name: z.string().trim().min(1).max(60),
  url: z.string().trim().url().max(1000),
  format: z.enum(WEBHOOK_FORMATS).default('json'),
  minLevel: z.enum(IMPORTANCE_LEVELS).default('low'),
});
export const updateWebhookSchema = z.object({ name: createWebhookSchema.shape.name, minLevel: z.enum(IMPORTANCE_LEVELS), enabled: z.boolean() }).partial().strict();

export interface WebhookDeliveryDto {
  id: string;
  event: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  httpStatus: number | null;
  error: string | null;
  createdAt: string;
}

export interface WebhookDto {
  id: string;
  name: string;
  /** Slack and Discord addresses contain a secret, so only their host is returned. */
  url: string;
  format: (typeof WEBHOOK_FORMATS)[number];
  minLevel: ImportanceLevel;
  enabled: boolean;
  createdAt: string;
  lastDelivery: WebhookDeliveryDto | null;
}

/* ---------------------------------------------------------------------------- insights */

export interface DigestContent {
  totals: { changes: number; important: number; checks: number; failedChecks: number };
  items: Array<{ changeId: string; summary: string; monitorName: string; level: ImportanceLevel; detectedAt: string }>;
  failing: Array<{ monitorId: string; name: string; error: string | null }>;
  ai: { summary: string; model: string } | null;
}

export interface DigestDto {
  id: string;
  periodStart: string;
  periodEnd: string;
  scheduled: boolean;
  emailStatus: 'skipped' | 'pending' | 'sent' | 'failed';
  content: DigestContent;
}

export interface SuggestionDto {
  monitorId: string;
  monitorName: string;
  reason: string;
  action: string;
  patch: UpdateMonitorInput | null;
}

export interface InsightsDto {
  days: number;
  categories: Array<{ category: string; count: number }>;
  levels: Array<{ level: ImportanceLevel; count: number }>;
  busiest: Array<{ monitorId: string; name: string; changes: number; important: number }>;
  reliability: { checks: number; succeeded: number; avgDurationMs: number | null };
  reviewed: { total: number; useful: number; dismissed: number };
  suggestions: SuggestionDto[];
  ai: { configured: boolean; model: string | null; usedToday: number; dailyLimit: number };
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export interface Paginated<T> {
  items: T[];
  total: number;
  nextCursor: string | null;
}
