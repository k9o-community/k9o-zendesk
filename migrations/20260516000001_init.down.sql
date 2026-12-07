-- k9o-zendesk: rollback initial schema
-- Migration: 20260516000001_init.down

DROP TABLE IF EXISTS zendesk_sync_state;
DROP TABLE IF EXISTS zendesk_comments;
DROP TABLE IF EXISTS zendesk_organizations;
DROP TABLE IF EXISTS zendesk_users;
DROP TABLE IF EXISTS zendesk_tickets;
DROP TABLE IF EXISTS zendesk_events;
