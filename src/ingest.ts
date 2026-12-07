/**
 * ingestDelivery — the stateless webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified
 * (`webhook_ingress[signature_scheme=zendesk-hmac-sha256]`); no signature is checked and no
 * signing secret is read here. The function holds no module state (a function process may
 * start cold): everything it needs is in the delivery and the per-dispatch client's `tables`.
 *
 * Idempotency (gateway delivery is at-least-once, a throw is retried):
 *   - the key is `sha256:<hex>` of the signed RAW body, exactly as `handleWebhook` computes it;
 *     the gateway `deliveryId` / X-Zendesk-Webhook-Id is unsigned and is never a key;
 *   - the ledger row in `zendesk_events` is written LAST, so a retry after a partial failure
 *     finds no ledger row and re-applies the entity upserts, which are idempotent on their
 *     composite primary keys; a retry after full success finds the ledger row and returns `duplicate`.
 *
 * Subdomain: the subdomain parsed from a `https://<sub>.zendesk.com/...` URL on the ticket/user/organization/comment
 * object, else '' (the columns are NOT NULL TEXT, so '' is the "unknown" value).
 *
 * People: a user row keeps the user's email. A ticket's requester and assignee go to `zendesk_ticket_people` as
 * (ticket, role, email), only when the body carries the email; a comment keeps its author's email, and the author's
 * Zendesk id only with it. Nothing about a person is stored when no email comes back.
 *
 * Not guaranteed here: ordering (entity upserts are last-write-wins on arrival).
 */
import {
  extractCommentRow,
  extractOrgRow,
  extractTicketRow,
  extractUserRow,
  normaliseWebhook,
  sha256Hex,
  type NormalisedEvent,
} from "./webhook.ts";

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(
    tableName: string,
    row: Record<string, unknown>,
    opts?: { conflictTarget?: string[] },
  ): Promise<{ rowCount: number }>;
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { limit?: number },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
};

export type IngestOptions = {
  nowMs?: number;
  /** Feature flag `internal_comments_materialise_enabled`; default false (privacy by default). */
  internalCommentsEnabled?: boolean;
};

export type IngestResult =
  | { status: "applied"; eventId: string; eventType: string; tablesWritten: string[] }
  | { status: "duplicate"; eventId: string }
  | { status: "ignored"; reason: string };

function parseBody(delivery: IngestDelivery): Record<string, unknown> | null {
  if (delivery.json !== null && typeof delivery.json === "object" && !Array.isArray(delivery.json)) {
    return delivery.json as Record<string, unknown>;
  }
  try {
    const parsed: unknown = JSON.parse(delivery.body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through: a signed body that is not a JSON object is acknowledged and ignored
  }
  return null;
}

/**
 * First row whose every filter column equals the requested value, else undefined. Tolerates a gateway that
 * ignores the filter (it can only miss a duplicate, never invent one); a missed duplicate is harmless
 * because entity upserts are idempotent.
 */
export function rowWithKey(
  rows: readonly Record<string, unknown>[],
  filter: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const entries = Object.entries(filter);
  return rows.find((r) => entries.every(([k, v]) => r[k] === v));
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const body = parseBody(delivery);
  if (body === null) return { status: "ignored", reason: "body is not a JSON object" };

  const eventKey = `sha256:${await sha256Hex(delivery.body)}`;

  // Ledger first (read): a redelivery of the same signed body has one effect only.
  const seen = await tables.query("zendesk_events", { webhook_id: eventKey }, { limit: 1 });
  if (rowWithKey(seen.rows, { webhook_id: eventKey }) !== undefined) return { status: "duplicate", eventId: eventKey };

  const subdomain = resolveSubdomain(body);

  const event: NormalisedEvent = { ...normaliseWebhook(eventKey, body, subdomain), receivedAtMs: nowMs };
  const written: string[] = [];

  const ticket = extractTicketRow(event);
  if (ticket) {
    await tables.upsert(
      "zendesk_tickets",
      {
        subdomain: ticket.subdomain,
        ticket_id: ticket.ticketId,
        external_id: ticket.externalId,
        status: ticket.status,
        priority: ticket.priority,
        type: ticket.type,
        subject: ticket.subject,
        organization_id: ticket.organizationId,
        tags: ticket.tags,
        created_at_seconds: ticket.createdAtSeconds,
        updated_at_seconds: ticket.updatedAtSeconds,
        last_event_at_ms: ticket.lastEventAtMs,
      },
      { conflictTarget: ["subdomain", "ticket_id"] },
    );
    written.push("zendesk_tickets");
    for (const person of ticket.people) {
      await tables.upsert(
        "zendesk_ticket_people",
        { subdomain: ticket.subdomain, ticket_id: ticket.ticketId, role: person.role, email: person.email },
        { conflictTarget: ["subdomain", "ticket_id", "role"] },
      );
    }
    if (ticket.people.length > 0) written.push("zendesk_ticket_people");
  }

  const user = extractUserRow(event);
  if (user) {
    await tables.upsert(
      "zendesk_users",
      {
        subdomain: user.subdomain,
        user_id: user.userId,
        external_id: user.externalId,
        name: user.name,
        email: user.email,
        role: user.role,
        organization_id: user.organizationId,
        active: user.active,
        last_event_at_ms: user.lastEventAtMs,
      },
      { conflictTarget: ["subdomain", "user_id"] },
    );
    written.push("zendesk_users");
  }

  const org = extractOrgRow(event);
  if (org) {
    await tables.upsert(
      "zendesk_organizations",
      {
        subdomain: org.subdomain,
        organization_id: org.organizationId,
        external_id: org.externalId,
        name: org.name,
        domain_names: org.domainNames,
        tags: org.tags,
        notes: org.notes,
        details: org.details,
        created_at_seconds: org.createdAtSeconds,
        updated_at_seconds: org.updatedAtSeconds,
        last_event_at_ms: org.lastEventAtMs,
      },
      { conflictTarget: ["subdomain", "organization_id"] },
    );
    written.push("zendesk_organizations");
  }

  const comment = extractCommentRow(event);
  if (comment && (comment.public || opts.internalCommentsEnabled === true)) {
    await tables.upsert(
      "zendesk_comments",
      {
        subdomain: comment.subdomain,
        ticket_id: comment.ticketId,
        comment_id: comment.commentId,
        author_id: comment.authorId,
        author_email: comment.authorEmail,
        body: comment.body,
        html_body: comment.htmlBody,
        public: comment.public,
        created_at_seconds: comment.createdAtSeconds,
        last_event_at_ms: comment.lastEventAtMs,
      },
      { conflictTarget: ["subdomain", "ticket_id", "comment_id"] },
    );
    written.push("zendesk_comments");
  }

  // The ledger row is the dedupe marker and goes last.
  await tables.upsert(
    "zendesk_events",
    {
      webhook_id: event.webhookId,
      event_type: event.eventType,
      subdomain: event.subdomain,
      ticket_id: event.ticketId,
      ticket_status: event.ticketStatus,
      organization_id: event.organizationId,
      payload: ledgerPayload(body),
      received_at_ms: event.receivedAtMs,
    },
    { conflictTarget: ["webhook_id"] },
  );
  written.push("zendesk_events");

  return { status: "applied", eventId: eventKey, eventType: event.eventType, tablesWritten: written };
}

const SUBDOMAIN_RE = /^[a-z0-9][a-z0-9-]*$/;

function resolveSubdomain(body: Record<string, unknown>): string {
  for (const key of ["ticket", "user", "organization", "comment"]) {
    const obj = body[key];
    const url = obj !== null && typeof obj === "object" ? (obj as Record<string, unknown>)["url"] : undefined;
    if (typeof url !== "string") continue;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    const m = /^([^.]+)\.zendesk\.com$/.exec(u.hostname.toLowerCase());
    if (u.protocol === "https:" && m && SUBDOMAIN_RE.test(m[1] as string)) return m[1] as string;
  }
  return "";
}

/**
 * What the event ledger keeps of a delivery: type and ticket and organization ids only (no user id). The body carries ticket subjects, user
 * emails and names and comment text (internal comments included), and the ledger is plain operational
 * storage with no retention. The entity tables keep the fields they need themselves.
 */
export function ledgerPayload(body: Record<string, unknown>): Record<string, unknown> {
  const sub = (k: string): Record<string, unknown> => {
    const v = body[k];
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  };
  const id = (v: unknown): string | number | null =>
    typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? v : null;
  return {
    type: typeof body["type"] === "string" ? body["type"] : null,
    ticket_id: id(sub("ticket")["id"]),
    organization_id: id(sub("organization")["id"]),
  };
}
