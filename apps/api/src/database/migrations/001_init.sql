-- PULSE initial schema.
-- UUID primary keys are generated in the application (crypto.randomUUID) so the same SQL runs on
-- PostgreSQL 14+ and on the embedded PGlite used for local development.

CREATE TABLE users (
  id              uuid PRIMARY KEY,
  email           text NOT NULL,
  password_hash   text NOT NULL,
  display_name    text NOT NULL,
  role            text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE deleted_at IS NULL;

CREATE TABLE sessions (
  id              uuid PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash      text NOT NULL UNIQUE,
  user_agent      text,
  ip              text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE user_settings (
  user_id                  uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  interests                text[] NOT NULL DEFAULT '{}',
  onboarding_completed_at  timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id              uuid PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            text NOT NULL,
  prefix          text NOT NULL,
  key_hash        text NOT NULL UNIQUE,
  scopes          text[] NOT NULL,
  last_used_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz
);
CREATE INDEX api_keys_user_idx ON api_keys (user_id) WHERE revoked_at IS NULL;

-- Monitors ---------------------------------------------------------------------------------------

CREATE TABLE monitors (
  id                    uuid PRIMARY KEY,
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  text NOT NULL,
  url                   text NOT NULL,
  host                  text NOT NULL,
  type                  text NOT NULL CHECK (type IN ('general','price','deadline','job','documentation','research')),
  -- What the user chose.
  status                text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','disabled')),
  -- What the latest check found.
  health                text NOT NULL DEFAULT 'pending' CHECK (health IN ('pending','ok','checking','changed','error','auth_required')),
  sensitivity           text NOT NULL DEFAULT 'medium' CHECK (sensitivity IN ('low','medium','high')),
  importance            text NOT NULL DEFAULT 'normal' CHECK (importance IN ('low','normal','high','critical')),
  instructions          text,
  current_snapshot_id   uuid,
  last_checked_at       timestamptz,
  last_changed_at       timestamptz,
  last_error            text,
  consecutive_failures  integer NOT NULL DEFAULT 0,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  deleted_at            timestamptz
);
CREATE INDEX monitors_user_idx ON monitors (user_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE monitor_targets (
  monitor_id      uuid PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
  mode            text NOT NULL CHECK (mode IN ('full_page','element')),
  fingerprint     jsonb,
  selected_text   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE monitor_rules (
  monitor_id        uuid PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
  ignore_selectors  text[] NOT NULL DEFAULT '{}',
  notify_min_level  text NOT NULL DEFAULT 'low' CHECK (notify_min_level IN ('informational','low','medium','high','critical')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE monitor_schedules (
  monitor_id        uuid PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
  interval_minutes  integer NOT NULL CHECK (interval_minutes >= 1),
  next_check_at     timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX monitor_schedules_due_idx ON monitor_schedules (next_check_at);

-- Snapshots and checks ---------------------------------------------------------------------------

-- Raw HTML lives in blob storage (storage_key); only metadata is kept here.
CREATE TABLE monitor_snapshots (
  id                 uuid PRIMARY KEY,
  monitor_id         uuid NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  storage_key        text NOT NULL,
  sha256             text NOT NULL,
  byte_size          integer NOT NULL,
  content_type       text,
  final_url          text NOT NULL,
  http_status        integer NOT NULL,
  locate_strategy    text NOT NULL,
  locate_confidence  real NOT NULL,
  captured_at        timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX monitor_snapshots_monitor_idx ON monitor_snapshots (monitor_id, captured_at DESC);

-- Normalized representation (bounded in size) used for comparison and display.
CREATE TABLE extracted_content (
  id               uuid PRIMARY KEY,
  snapshot_id      uuid NOT NULL UNIQUE REFERENCES monitor_snapshots(id) ON DELETE CASCADE,
  text             text NOT NULL,
  content_hash     text NOT NULL,
  structure_hash   text NOT NULL,
  data             jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE monitor_check_runs (
  id              uuid PRIMARY KEY,
  monitor_id      uuid NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  job_id          uuid,
  attempt         integer NOT NULL DEFAULT 1,
  status          text NOT NULL CHECK (status IN ('running','baseline','unchanged','changed','failed','skipped')),
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  duration_ms     integer,
  http_status     integer,
  byte_size       integer,
  error_code      text,
  error_message   text,
  snapshot_id     uuid REFERENCES monitor_snapshots(id) ON DELETE SET NULL,
  change_count    integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX monitor_check_runs_monitor_idx ON monitor_check_runs (monitor_id, started_at DESC);

-- Changes ----------------------------------------------------------------------------------------

CREATE TABLE detected_changes (
  id                     uuid PRIMARY KEY,
  monitor_id             uuid NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  user_id                uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  check_run_id           uuid REFERENCES monitor_check_runs(id) ON DELETE SET NULL,
  previous_snapshot_id   uuid REFERENCES monitor_snapshots(id) ON DELETE SET NULL,
  current_snapshot_id    uuid REFERENCES monitor_snapshots(id) ON DELETE SET NULL,
  dedupe_key             text NOT NULL,
  category               text NOT NULL,
  before_text            text,
  after_text             text,
  details                jsonb NOT NULL DEFAULT '{}',
  confidence             real NOT NULL,
  importance_score       integer NOT NULL,
  importance_level       text NOT NULL,
  importance_factors     jsonb NOT NULL DEFAULT '[]',
  source                 text NOT NULL,
  text_diff              jsonb NOT NULL DEFAULT '[]',
  status                 text NOT NULL DEFAULT 'new' CHECK (status IN ('new','important','not_important','resolved','false_positive')),
  detected_at            timestamptz NOT NULL DEFAULT now(),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (monitor_id, dedupe_key)
);
CREATE INDEX detected_changes_user_idx ON detected_changes (user_id, detected_at DESC);
CREATE INDEX detected_changes_monitor_idx ON detected_changes (monitor_id, detected_at DESC);

CREATE TABLE change_explanations (
  id               uuid PRIMARY KEY,
  change_id        uuid NOT NULL UNIQUE REFERENCES detected_changes(id) ON DELETE CASCADE,
  generator        text NOT NULL CHECK (generator IN ('template','ai')),
  model            text,
  prompt_version   text,
  summary          text NOT NULL,
  previous         text,
  current          text,
  facts            jsonb NOT NULL DEFAULT '[]',
  inferences       jsonb NOT NULL DEFAULT '[]',
  suggested_action text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE change_feedback (
  id          uuid PRIMARY KEY,
  change_id   uuid NOT NULL REFERENCES detected_changes(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verdict     text NOT NULL CHECK (verdict IN ('important','not_important','resolved','false_positive')),
  category    text NOT NULL,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX change_feedback_user_idx ON change_feedback (user_id, category);

-- Collections ------------------------------------------------------------------------------------

CREATE TABLE collections (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        text NOT NULL,
  color       text NOT NULL DEFAULT '#7c6cf2',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);
CREATE UNIQUE INDEX collections_name_uq ON collections (user_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE collection_monitors (
  collection_id  uuid NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  monitor_id     uuid NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (collection_id, monitor_id)
);
CREATE INDEX collection_monitors_monitor_idx ON collection_monitors (monitor_id);

-- Notifications ----------------------------------------------------------------------------------

CREATE TABLE notification_preferences (
  user_id           uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  in_app            boolean NOT NULL DEFAULT true,
  browser           boolean NOT NULL DEFAULT true,
  email             boolean NOT NULL DEFAULT false,
  min_level         text NOT NULL DEFAULT 'low' CHECK (min_level IN ('informational','low','medium','high','critical')),
  quiet_start_hour  smallint CHECK (quiet_start_hour BETWEEN 0 AND 23),
  quiet_end_hour    smallint CHECK (quiet_end_hour BETWEEN 0 AND 23),
  timezone          text NOT NULL DEFAULT 'UTC',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id                uuid PRIMARY KEY,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  monitor_id        uuid REFERENCES monitors(id) ON DELETE CASCADE,
  change_id         uuid REFERENCES detected_changes(id) ON DELETE CASCADE,
  dedupe_key        text NOT NULL UNIQUE,
  title             text NOT NULL,
  body              text NOT NULL,
  importance_level  text NOT NULL,
  read_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);

CREATE TABLE notification_deliveries (
  id               uuid PRIMARY KEY,
  notification_id  uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel          text NOT NULL CHECK (channel IN ('in_app','browser','email')),
  status           text NOT NULL CHECK (status IN ('pending','sent','failed','skipped')),
  attempts         integer NOT NULL DEFAULT 0,
  last_error       text,
  not_before       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (notification_id, channel)
);
CREATE INDEX notification_deliveries_pending_idx ON notification_deliveries (channel, status, not_before);

-- Activity, audit, jobs, AI ----------------------------------------------------------------------

CREATE TABLE activity_events (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  monitor_id  uuid REFERENCES monitors(id) ON DELETE SET NULL,
  kind        text NOT NULL,
  message     text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_events_user_idx ON activity_events (user_id, created_at DESC);

CREATE TABLE audit_logs (
  id           uuid PRIMARY KEY,
  user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  ip           text,
  user_agent   text,
  metadata     jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_user_idx ON audit_logs (user_id, created_at DESC);

-- Durable job queue (PostgreSQL-backed; see docs/adr/0002-postgres-job-queue.md).
CREATE TABLE jobs (
  id                uuid PRIMARY KEY,
  queue             text NOT NULL,
  payload           jsonb NOT NULL,
  status            text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  attempts          integer NOT NULL DEFAULT 0,
  max_attempts      integer NOT NULL DEFAULT 3,
  run_at            timestamptz NOT NULL DEFAULT now(),
  locked_by         text,
  lease_expires_at  timestamptz,
  last_error        text,
  idempotency_key   text UNIQUE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz
);
CREATE INDEX jobs_claim_idx ON jobs (queue, status, run_at);

CREATE TABLE ai_requests (
  id              uuid PRIMARY KEY,
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  change_id       uuid REFERENCES detected_changes(id) ON DELETE SET NULL,
  provider        text NOT NULL,
  model           text NOT NULL,
  purpose         text NOT NULL,
  prompt_version  text NOT NULL,
  input_tokens    integer,
  output_tokens   integer,
  duration_ms     integer,
  status          text NOT NULL CHECK (status IN ('succeeded','failed','rejected')),
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_requests_user_day_idx ON ai_requests (user_id, created_at);
