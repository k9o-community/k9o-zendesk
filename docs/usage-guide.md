# Zendesk usage guide

Tasks, in the order you do them. Fields and tables are in the [API reference](api-reference.md); placeholders are in the [README](README.md#8-placeholders). Every snippet here is illustrative: a delivery needs a signature from Zendesk and the platform's webhook URL, neither of which a script in this folder has.

## Contents

1. [Send tickets to your project](#1-send-tickets-to-your-project)
2. [Send comments, users and organizations](#2-send-comments-users-and-organizations)
3. [Remove the stored data](#3-remove-the-stored-data)

## 1. Send tickets to your project

**Goal**: have a ticket created or changed in Zendesk appear as a row in `zendesk_tickets`.

**Before you start**: the extension is enabled in the project and you have the webhook URL the platform gives it.

1. In Zendesk, create a webhook that posts to that URL, with a trigger or automation that sends a JSON body of this shape. The `type` is one of `ticket.created`, `ticket.updated`, `ticket.solved`, `ticket.closed` or `ticket.deleted`.

`snippets/illustrative/webhook-ticket-created.json`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```json
{
  "type": "ticket.created",
  "ticket": {
    "id": 4821,
    "status": "new",
    "priority": "normal",
    "type": "question",
    "subject": "<ticket-subject>",
    "requester": { "id": 1001, "email": "<requester-email>" },
    "organization_id": 2002,
    "tags": ["billing"],
    "created_at": "2026-05-01T09:30:00Z",
    "updated_at": "2026-05-01T09:30:00Z",
    "url": "https://<subdomain>.zendesk.com/api/v2/tickets/4821.json"
  }
}
```

The extension resolves the subdomain from the host of the `url` on the ticket, user, organization or comment object, else it stores an empty string. Include the `url` so rows carry the subdomain. The requester, assignee and comment author are stored by email (lower-cased) and only when the body carries it; with no email nothing about that person is stored.

**Check**: `zendesk_tickets` has a row keyed `(subdomain, ticket_id)`, and `zendesk_events` has a row whose `webhook_id` starts `sha256:`. The same body delivered again changes nothing.

**When it goes wrong**: no row appears when `type` is missing or not one of the eleven known types (the ledger records `unknown`); a `ticket` object is required for the ticket row. Entity rows are last-write-wins on arrival: a late delivery of an older state overwrites a newer one.

**Next**: task 2.

## 2. Send comments, users and organizations

**Goal**: store the other entities.

**Before you start**: task 1 works.

1. A comment delivery is `type` `comment.created` with `comment` and a `ticket` object holding the ticket `id`.

`snippets/illustrative/webhook-comment-created.json`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```json
{
  "type": "comment.created",
  "ticket": { "id": 4821 },
  "comment": {
    "id": 9001,
    "author_id": 1001,
    "author": { "email": "<author-email>" },
    "body": "<comment-text>",
    "public": true,
    "created_at": "2026-05-01T09:35:00Z"
  }
}
```

A comment is public unless `public` is `false`. An internal comment is acknowledged and not stored.

2. A user delivery is `user.created` or `user.updated` with a `user` object; an organization delivery is `organization.created` or `organization.updated` with an `organization` object.

`snippets/illustrative/webhook-user-updated.json`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```json
{
  "type": "user.updated",
  "user": {
    "id": 1001,
    "name": "<user-name>",
    "email": "<user-email>",
    "role": "end-user",
    "organization_id": 2002,
    "active": true
  }
}
```

**Check**: a row in `zendesk_comments`, `zendesk_users` or `zendesk_organizations`.

**When it goes wrong**: a user row has `active` `false` when the payload omits `active`. A comment row has `ticket_id` `0` when the delivery has no `ticket.id`.

**Next**: task 3.

## 3. Remove the stored data

**Goal**: delete what the extension stored.

The extension has no delete route, no retention and no purge of rows. Delete rows from the six tables with your project's table tools. Deleting the Zendesk webhook stops new deliveries.

