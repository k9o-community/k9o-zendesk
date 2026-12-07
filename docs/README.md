# Zendesk

Zendesk records the tickets, public comments, users and organizations that Zendesk webhook deliveries describe in your project's own tables. The platform gateway verifies each delivery's signature before the extension sees it; the extension holds no signing secret and calls no outside host.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Install the extension in your project ([section 4](#4-install-and-configure)).
2. In Zendesk, create a webhook that posts JSON to `<webhook-url>`, with a trigger or automation that sends the ticket, user, organization or comment ([usage guide](usage-guide.md#1-send-tickets-to-your-project)). Store the webhook signing secret in the platform's webhook secret store under `kibo://webhook-secrets/zendesk`.
3. Install the client: `npm install @k9o/core`.

The extension makes no Zendesk call: Zendesk sends it deliveries, and it stores them in your project's tables. This example reads the tickets it recorded.

`snippets/illustrative/quick-start.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest tickets the extension recorded from Zendesk webhook deliveries.
const tickets = await k9o.query<{
  subdomain: string;
  ticket_id: number;
  status: string;
  subject: string;
}>(
  "SELECT subdomain, ticket_id, status, subject FROM zendesk_tickets ORDER BY updated_at_seconds DESC LIMIT 10",
);

for (const ticket of tickets.data) {
  console.log(`${ticket.subdomain} #${ticket.ticket_id} ${ticket.status}: ${ticket.subject}`);
}
```

The same call with `curl`. The body is the read-only SQL route, and the answer is `{ "data": [...], "meta": { "rowCount": n } }`.

`snippets/illustrative/quick-start.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read the newest tickets the extension recorded from Zendesk webhook deliveries.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <api-key>" \
  -H "Content-Type: application/json" \
  -d '{"sql": "SELECT subdomain, ticket_id, status, subject FROM zendesk_tickets ORDER BY updated_at_seconds DESC LIMIT 10", "params": []}'
```

Each line holds the account subdomain, the ticket id, its status and its subject. The other tables and the webhook shapes are in the [usage guide](usage-guide.md) and the [API reference](api-reference.md#3-tables). More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- Receive webhook deliveries on the declared ingress path `/zendesk` and store the entity each one carries: `ticket.*` events in `zendesk_tickets`, `user.*` in `zendesk_users`, `organization.*` in `zendesk_organizations`, and public `comment.created` in `zendesk_comments`.
- Drop a redelivery of the same body: the ledger key is the SHA-256 of the signed body, so a second delivery has no effect.

It does not:

- Call Zendesk. The served code has no outbound call: no ticket creation, comment, update, macro execution, backfill or sync. `openapi.yaml` and the Console macros page describe routes that no served handler answers.
- Run an install flow. No served route starts or completes OAuth.
- Store internal comments. The flag `internal_comments_materialise_enabled` is declared, but the served ingest never reads it, so only public comments are stored.
- Delete rows. A ticket, user or organization deleted in Zendesk keeps its stored row; a `ticket.deleted` delivery upserts the fields it carries.
- Keep the delivery body. The ledger keeps the event type and ids.
- Fill any table from a payload that has no flat `type` field with `ticket`, `user`, `organization` or `comment` objects. Other shapes are recorded in the ledger as `unknown`.

## 3. Requirements

- A Zendesk webhook (a trigger or automation webhook) whose JSON body has the shape in the [API reference](api-reference.md#2-routes), pointed at the extension's webhook URL (`<webhook-url>`, the gateway address for the ingress path `/zendesk`).
- The webhook signing secret is held by the platform and referenced from the manifest as `kibo://webhook-secrets/zendesk`. The extension never reads it.
- The permissions the manifest declares: `webhooks.subscribe` for nine `zendesk.*` events and `tables` create, read, write and schema on its own tables.
- `@k9o/core`, which the Quick start example imports, and a project API key in `K9O_API_KEY`.

## 4. Install and configure

The extension has no settings route and no required setting. It declares four feature flags, each with project scope; no served code reads them ([section 2](#2-what-it-does-and-does-not-do)). Their defaults:

| Flag | Default |
|---|---|
| `internal_comments_materialise_enabled` | `false` |
| `macro_execution_enabled` | `true` |
| `transparency_anchor_emit_enabled` | `false` |
| `custody_mode_mandatory` | `false` |

The extension serves one webhook path, `POST /zendesk`, reached only through the gateway after signature verification. No Console route is served. The manifest declares Console pages for install and macros; the macros page's call has no handler. See the [API reference](api-reference.md).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| Delivery returns `status: "ignored"`, `body is not a JSON object` | The signed body is not a JSON object. | Send a JSON object. |
| Delivery `applied` but no entity table written | The payload has no flat `type` known to the extractor, or no matching object. | Match the shape in the reference. |

## 6. What it stores and where it sends data

**Stores**, in six tables of your project: `zendesk_events`, `zendesk_tickets`, `zendesk_users`, `zendesk_organizations`, `zendesk_comments` (public only) and `zendesk_ticket_people`. Tickets hold subjects, user rows hold names and emails, `zendesk_ticket_people` holds a ticket's requester and assignee by email, comments hold text and the author's email: Zendesk support history is personal data, so limit read access to the project members who need it. The ledger holds no body.

**Sends**: nothing outside the project. The served function calls no host. The only Zendesk address in the source is `<subdomain>.zendesk.com`, used by OAuth, sync and outbound code that no route reaches.

## 7. Limits

| Limit | Value |
|---|---|
| Webhook replay window (checked by the gateway) | 300 seconds |
| Retention | none; rows stay until you delete them |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. | Given by the platform for your project. |
| `<gateway-url>` | The project's gateway URL. | Given by the platform for your project. |
| `<api-key>` | A project API key, the value of `K9O_API_KEY` in the SDK example. | Issued for your project. |
| `<webhook-url>` | The URL Zendesk posts to: the gateway's address for the ingress path `/zendesk`. | Given by the platform for your project. |
| `<subdomain>` | The Zendesk account subdomain, as in `<subdomain>.zendesk.com`. | Zendesk. |
| `<ticket-subject>`, `<comment-text>`, `<user-name>`, `<user-email>`, `<requester-email>`, `<author-email>` | Values from your Zendesk data. | Zendesk. |

## 9. Where to go next

- [Usage guide](usage-guide.md): shape a Zendesk webhook, read stored data.
- [API reference](api-reference.md): the route, tables, flags and every field.
- [Snippets](snippets/): the code and JSON files the pages quote.
