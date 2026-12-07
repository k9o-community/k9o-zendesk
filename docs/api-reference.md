# Zendesk API reference

Every route, table, flag and error the served extension exposes. For orientation, see the [README](README.md).

The extension's spec is `openapi.yaml` and one function, `host`, answers it. The manifest declares no runtime API prefix: the platform fixes the mount. The public URL of the webhook is not proven by the code, so none is given here.

`openapi.yaml` lists routes the function does not answer: `POST /install/start`, `POST /install`, `POST /uninstall`, `POST /sync/backfill`, `POST /tickets`, `PUT /tickets/{ticket_id}`, `POST /tickets/{ticket_id}/comments` and `POST /macros/{macro_id}/execute`. The function registers only the webhook path, so no handler is registered for those eight, and the Console macros page's call to the macro route has no handler. The spec's `/zendesk` entry is served.

Handle methods for the unserved routes, as `openapi.yaml` declares them: `POST /install/start` is `lifecycle.startInstall`, `POST /install` is `lifecycle.install`, `POST /uninstall` is `lifecycle.uninstall`, `POST /sync/backfill` is `sync.backfill`, `POST /tickets` is `tickets.create`, `PUT /tickets/{ticket_id}` is `tickets.update`, `POST /tickets/{ticket_id}/comments` is `tickets.comment` and `POST /macros/{macro_id}/execute` is `macros.execute`.

## Contents

1. [Functions](#1-functions)
2. [Routes](#2-routes)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

One function, `host` (runtime `bun`, tier `sandbox`, entry `function/main.ts`), serves the webhook frame for `/zendesk`. It registers no Console route. It keeps no state between calls.

## 2. Routes

### `POST /zendesk`

Handle method: `webhooks.receive`

Stores the entity a verified Zendesk webhook delivery carries and a ledger row.

| | |
|---|---|
| Called by | the platform gateway, after it verifies the delivery |
| Needs | a delivery signed `zendesk-hmac-sha256` (header `X-Zendesk-Webhook-Signature`, timestamp header `X-Zendesk-Webhook-Signature-Timestamp`) inside a 300 second window; the gateway rejects the rest before dispatch |
| Idempotent | yes (key: `sha256:` plus the SHA-256 of the signed body) |
| Limits | none in the extension |

**Input**: the JSON object Zendesk sends. The extension reads `type` and these objects.

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `type` | string | no | stored as `unknown` | One of `ticket.created`, `ticket.updated`, `ticket.solved`, `ticket.closed`, `ticket.deleted`, `user.created`, `user.updated`, `organization.created`, `organization.updated`, `comment.created`, `ping`. |
| `ticket` | object | for ticket events and comments | | `id`, `external_id`, `status`, `priority`, `type`, `subject`, `requester` and `assignee` (each an object with `email`, or `requester_email` / `assignee_email`; kept only when an email is present), `organization_id`, `tags` (array), `created_at`, `updated_at` (ISO 8601). Missing fields store `''` or `0`. |
| `user` | object | for user events | | `id`, `external_id`, `name`, `email`, `role`, `organization_id`, `active`. |
| `organization` | object | for organization events | | `id`, `external_id`, `name`, `domain_names`, `tags`, `notes`, `details`, `created_at`, `updated_at`. |
| `comment` | object | for `comment.created` | | `id`, `author_id`, `author` (an object with `email`) or `author_email`, `body`, `html_body`, `public` (public unless `false`), `created_at`. The ticket id comes from `ticket.id`. |

The subdomain of every row is, in order: the host label of an `https://<sub>.zendesk.com/...` `url` on the `ticket`, `user`, `organization` or `comment` object; an empty string.

People are kept by email, trimmed and lower-cased, and only when the body carries it. A user row keeps the user's email. A ticket's requester and assignee become rows of `zendesk_ticket_people`; the ticket row has no person column. A comment keeps its author's email and, with it, the author id; with no email the comment row has `author_email` null and `author_id` 0. A person with no email is not stored.

An `ignored` delivery returns normally. The extension throws nothing for a bad body, so the gateway does not retry it. A failure while writing throws, and the gateway retries from its outbox; a retry re-applies idempotent upserts and the ledger row goes last.

**Output** (the function's return value)

| Field | Type | Notes |
|---|---|---|
| `status` | string | `applied`, `duplicate` or `ignored`. |
| `eventId` | string | `applied`, `duplicate`: the ledger key. |
| `eventType` | string | `applied`: the normalised type, `unknown` when not recognised. |
| `tablesWritten` | array of string | `applied`: tables upserted, always including `zendesk_events`. |
| `reason` | string | `ignored`: `body is not a JSON object`. |

**Errors**: none the extension returns. Signature and replay failures are the gateway's.

**Example**: `snippets/illustrative/webhook-ticket-created.json`, `webhook-comment-created.json`, `webhook-user-updated.json`

## 3. Tables

Created by migrations `20260516000001_init` and `20261116224000_person_email`. The extension holds `tables` read, write and schema on them. No retention; no served code deletes rows. Reads by the extension: 1 row (ledger check).

| Table | Primary key | Columns |
|---|---|---|
| `zendesk_events` | `webhook_id` | `webhook_id` text (`sha256:<hex>`), `event_type` text, `subdomain` text, `ticket_id`, `organization_id` integer default 0, `ticket_status` text default `''`, `payload` jsonb (keys `type`, `ticket_id`, `organization_id`), `received_at_ms` bigint, `created_at` timestamptz. Indexes: `(subdomain, event_type)`, `ticket_id` where not 0, `received_at_ms` descending. |
| `zendesk_tickets` | `(subdomain, ticket_id)` | `external_id`, `status`, `priority`, `type`, `subject` text; `organization_id` integer; `tags` text array; `created_at_seconds`, `updated_at_seconds`, `last_event_at_ms` bigint; `upserted_at`. Indexes: `(subdomain, status)`, `(subdomain, organization_id)` where not 0. |
| `zendesk_ticket_people` | `(subdomain, ticket_id, role)` | `role` text (`requester` or `assignee`), `email` text (lower-cased). Index: `(subdomain, email)`. |
| `zendesk_users` | `(subdomain, user_id)` | `external_id`, `name`, `email`, `role` text; `organization_id` integer; `active` boolean default true; `last_event_at_ms`; `upserted_at`. Indexes: `(subdomain, email)` where not empty, `(subdomain, organization_id)` where not 0. |
| `zendesk_organizations` | `(subdomain, organization_id)` | `external_id`, `name`, `notes`, `details` text; `domain_names`, `tags` text array; `created_at_seconds`, `updated_at_seconds`, `last_event_at_ms`; `upserted_at`. Index: `(subdomain, name)`. |
| `zendesk_comments` | `(subdomain, ticket_id, comment_id)` | `author_id` integer (0 without an author email), `author_email` text (lower-cased, null when none); `body`, `html_body` text; `public` boolean; `created_at_seconds`, `last_event_at_ms`; `upserted_at`. Indexes: `(subdomain, author_id)`, `(subdomain, author_email)`. Public comments only. |

## 4. Schedules

None. The manifest declares no schedule, and no sync or backfill runs.

## 5. Settings

The extension has no settings. It declares four feature flags (scope `project`); no served code reads any of them.

| Flag | Type | Default | Description |
|---|---|---|---|
| `internal_comments_materialise_enabled` | boolean | `false` | Store internal comments. Not read: internal comments are never stored. |
| `macro_execution_enabled` | boolean | `true` | Allow macro execution. No served macro route exists. |
| `transparency_anchor_emit_enabled` | boolean | `false` | Chain-hash inclusion for per-event logging. |
| `custody_mode_mandatory` | boolean | `false` | Require tenant-managed key custody at install. |

## 6. Events the extension writes

The served code emits no audit event. Its table writes are the `zendesk_events` ledger rows above.

## 7. Errors

The extension returns no error from a served route. The codes `ZENDESK_API_RATE_LIMITED`, `ZENDESK_TOKEN_REFRESH_FAILED`, `ZENDESK_TICKET_NOT_FOUND`, `ZENDESK_MACRO_NOT_FOUND`, `ZENDESK_REPLAY_WINDOW_EXCEEDED` and `ZENDESK_SUBDOMAIN_SUSPENDED` exist in `src/errors.ts` for outbound calls and replay checks that no served route reaches, so none is returned.
