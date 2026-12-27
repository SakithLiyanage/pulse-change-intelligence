-- Account recovery, webhooks, summaries, browser rendering and keyword rules.

ALTER TABLE users ADD COLUMN email_verified_at timestamptz;

-- Single-use links sent by email. Only the SHA-256 of a token is stored.
CREATE TABLE auth_tokens (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('verify','reset')),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_tokens_user_idx ON auth_tokens (user_id, kind);

ALTER TABLE monitor_targets ADD COLUMN rendering text NOT NULL DEFAULT 'auto' CHECK (rendering IN ('auto','always','never'));
ALTER TABLE monitor_rules ADD COLUMN keywords text[] NOT NULL DEFAULT '{}';
ALTER TABLE monitor_rules ADD COLUMN ignore_keywords text[] NOT NULL DEFAULT '{}';

ALTER TABLE notification_preferences ADD COLUMN digest text NOT NULL DEFAULT 'off' CHECK (digest IN ('off','daily','weekly'));
ALTER TABLE notification_preferences ADD COLUMN digest_hour smallint NOT NULL DEFAULT 8 CHECK (digest_hour BETWEEN 0 AND 23);
ALTER TABLE notification_preferences ADD COLUMN digest_weekday smallint NOT NULL DEFAULT 1 CHECK (digest_weekday BETWEEN 0 AND 6);

CREATE TABLE digests (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_key   text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end   timestamptz NOT NULL,
  content      jsonb NOT NULL,
  email_status text NOT NULL DEFAULT 'skipped' CHECK (email_status IN ('skipped','pending','sent','failed')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, period_key)
);
CREATE INDEX digests_user_idx ON digests (user_id, created_at DESC);

-- The signing secret must be readable to sign requests, so it is not hashed.
CREATE TABLE webhooks (
  id                    uuid PRIMARY KEY,
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                  text NOT NULL,
  url                   text NOT NULL,
  format                text NOT NULL CHECK (format IN ('json','slack','discord')),
  secret                text NOT NULL,
  min_level             text NOT NULL DEFAULT 'low' CHECK (min_level IN ('informational','low','medium','high','critical')),
  enabled               boolean NOT NULL DEFAULT true,
  consecutive_failures  integer NOT NULL DEFAULT 0,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhooks_user_idx ON webhooks (user_id);

CREATE TABLE webhook_deliveries (
  id            uuid PRIMARY KEY,
  webhook_id    uuid NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  change_id     uuid REFERENCES detected_changes(id) ON DELETE CASCADE,
  event         text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  attempts      integer NOT NULL DEFAULT 0,
  http_status   integer,
  last_error    text,
  delivered_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_deliveries_hook_idx ON webhook_deliveries (webhook_id, created_at DESC);
