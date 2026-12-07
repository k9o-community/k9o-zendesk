CREATE TABLE zendesk_sync_state (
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

ALTER TABLE zendesk_events ADD COLUMN user_id INTEGER NOT NULL DEFAULT 0;

DROP INDEX IF EXISTS idx_zendesk_comments_author_email;
ALTER TABLE zendesk_comments DROP COLUMN author_email;

ALTER TABLE zendesk_tickets ADD COLUMN requester_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE zendesk_tickets ADD COLUMN assignee_id INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_zendesk_tickets_requester ON zendesk_tickets (subdomain, requester_id);

DROP INDEX IF EXISTS idx_zendesk_ticket_people_email;
DROP TABLE zendesk_ticket_people;
