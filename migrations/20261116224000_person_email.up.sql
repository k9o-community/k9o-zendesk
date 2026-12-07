-- A ticket's requester and assignee move out of the ticket row into zendesk_ticket_people (ticket, role, email).
-- The email is the `contact` subject, trimmed and lower-cased; the ticket row carries no person column.
CREATE TABLE zendesk_ticket_people (
  subdomain             TEXT        NOT NULL,
  ticket_id             INTEGER     NOT NULL,
  role                  TEXT        NOT NULL,
  email                 TEXT        NOT NULL,
  PRIMARY KEY (subdomain, ticket_id, role)
);
CREATE INDEX idx_zendesk_ticket_people_email ON zendesk_ticket_people (subdomain, email);

DROP INDEX IF EXISTS idx_zendesk_tickets_requester;
ALTER TABLE zendesk_tickets DROP COLUMN requester_id;
ALTER TABLE zendesk_tickets DROP COLUMN assignee_id;

-- A comment's author is kept by email; the Zendesk author id is kept only with it.
ALTER TABLE zendesk_comments ADD COLUMN author_email TEXT;
CREATE INDEX idx_zendesk_comments_author_email ON zendesk_comments (subdomain, author_email);

-- The ledger keeps no user id.
ALTER TABLE zendesk_events DROP COLUMN user_id;

-- Nothing in the packaged function writes the sync state, and the route that read it is removed.
DROP TABLE zendesk_sync_state;
