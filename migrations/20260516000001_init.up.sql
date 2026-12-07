-- k9o-zendesk: initial schema
-- Schema: k9o_<proj_id>_ext_zendesk (managed by K9O Extensions runtime)
-- Migration: 20260516000001_init.up

-- ---------------------------------------------------------------------------
-- zendesk_events: raw event ledger keyed by X-Zendesk-Webhook-Id
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS zendesk_events (
  webhook_id            TEXT        NOT NULL,
  event_type            TEXT        NOT NULL,
  subdomain             TEXT        NOT NULL,
  ticket_id             INTEGER     NOT NULL DEFAULT 0,
  ticket_status         TEXT        NOT NULL DEFAULT '',
  user_id               INTEGER     NOT NULL DEFAULT 0,
  organization_id       INTEGER     NOT NULL DEFAULT 0,
  payload               JSONB       NOT NULL DEFAULT '{}',
  received_at_ms        BIGINT      NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (webhook_id)
);

CREATE INDEX IF NOT EXISTS idx_zendesk_events_subdomain_type
  ON zendesk_events (subdomain, event_type);

CREATE INDEX IF NOT EXISTS idx_zendesk_events_ticket_id
  ON zendesk_events (ticket_id)
  WHERE ticket_id <> 0;

CREATE INDEX IF NOT EXISTS idx_zendesk_events_received_at
  ON zendesk_events (received_at_ms DESC);

-- ---------------------------------------------------------------------------
-- zendesk_tickets: materialised Ticket entity
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS zendesk_tickets (
  subdomain             TEXT        NOT NULL,
  ticket_id             INTEGER     NOT NULL,
  external_id           TEXT        NOT NULL DEFAULT '',
  status                TEXT        NOT NULL DEFAULT '',
  priority              TEXT        NOT NULL DEFAULT '',
  type                  TEXT        NOT NULL DEFAULT '',
  subject               TEXT        NOT NULL DEFAULT '',
  requester_id          INTEGER     NOT NULL DEFAULT 0,
  assignee_id           INTEGER     NOT NULL DEFAULT 0,
  organization_id       INTEGER     NOT NULL DEFAULT 0,
  tags                  TEXT[]      NOT NULL DEFAULT '{}',
  created_at_seconds    BIGINT      NOT NULL DEFAULT 0,
  updated_at_seconds    BIGINT      NOT NULL DEFAULT 0,
  last_event_at_ms      BIGINT      NOT NULL,
  upserted_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subdomain, ticket_id)
);

CREATE INDEX IF NOT EXISTS idx_zendesk_tickets_status
  ON zendesk_tickets (subdomain, status);

CREATE INDEX IF NOT EXISTS idx_zendesk_tickets_requester
  ON zendesk_tickets (subdomain, requester_id);

CREATE INDEX IF NOT EXISTS idx_zendesk_tickets_organization
  ON zendesk_tickets (subdomain, organization_id)
  WHERE organization_id <> 0;

-- ---------------------------------------------------------------------------
-- zendesk_users: materialised User entity
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS zendesk_users (
  subdomain             TEXT        NOT NULL,
  user_id               INTEGER     NOT NULL,
  external_id           TEXT        NOT NULL DEFAULT '',
  name                  TEXT        NOT NULL DEFAULT '',
  email                 TEXT        NOT NULL DEFAULT '',
  role                  TEXT        NOT NULL DEFAULT '',
  organization_id       INTEGER     NOT NULL DEFAULT 0,
  active                BOOLEAN     NOT NULL DEFAULT TRUE,
  last_event_at_ms      BIGINT      NOT NULL,
  upserted_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subdomain, user_id)
);

CREATE INDEX IF NOT EXISTS idx_zendesk_users_email
  ON zendesk_users (subdomain, email)
  WHERE email <> '';

CREATE INDEX IF NOT EXISTS idx_zendesk_users_organization
  ON zendesk_users (subdomain, organization_id)
  WHERE organization_id <> 0;

-- ---------------------------------------------------------------------------
-- zendesk_organizations: materialised Organization entity
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS zendesk_organizations (
  subdomain             TEXT        NOT NULL,
  organization_id       INTEGER     NOT NULL,
  external_id           TEXT        NOT NULL DEFAULT '',
  name                  TEXT        NOT NULL DEFAULT '',
  domain_names          TEXT[]      NOT NULL DEFAULT '{}',
  tags                  TEXT[]      NOT NULL DEFAULT '{}',
  notes                 TEXT        NOT NULL DEFAULT '',
  details               TEXT        NOT NULL DEFAULT '',
  created_at_seconds    BIGINT      NOT NULL DEFAULT 0,
  updated_at_seconds    BIGINT      NOT NULL DEFAULT 0,
  last_event_at_ms      BIGINT      NOT NULL,
  upserted_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subdomain, organization_id)
);

CREATE INDEX IF NOT EXISTS idx_zendesk_organizations_name
  ON zendesk_organizations (subdomain, name);

-- ---------------------------------------------------------------------------
-- zendesk_comments: materialised Comment entity
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS zendesk_comments (
  subdomain             TEXT        NOT NULL,
  ticket_id             INTEGER     NOT NULL,
  comment_id            BIGINT      NOT NULL,
  author_id             INTEGER     NOT NULL DEFAULT 0,
  body                  TEXT        NOT NULL DEFAULT '',
  html_body             TEXT        NOT NULL DEFAULT '',
  public                BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at_seconds    BIGINT      NOT NULL DEFAULT 0,
  last_event_at_ms      BIGINT      NOT NULL,
  upserted_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subdomain, ticket_id, comment_id)
);

CREATE INDEX IF NOT EXISTS idx_zendesk_comments_author
  ON zendesk_comments (subdomain, author_id);

-- ---------------------------------------------------------------------------
-- zendesk_sync_state: per-subdomain install metadata + sync cursor
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS zendesk_sync_state (
  subdomain             TEXT        NOT NULL,
  installed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_full_sync_at     TIMESTAMPTZ,
  ticket_cursor         TEXT,
  user_cursor           TEXT,
  organization_cursor   TEXT,
  comment_cursor        TEXT,
  scope                 TEXT        NOT NULL DEFAULT '',
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (subdomain)
);
