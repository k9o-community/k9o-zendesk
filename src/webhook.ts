/**
 * k9o-zendesk — webhook receiver helpers.
 *
 * Signature verification (HMAC-SHA256 over `{timestamp}{rawBody}`, 5-minute window) is done by
 * the platform gateway (`zendesk-hmac-sha256`) before dispatch; nothing here verifies a signature.
 * The X-Zendesk-Webhook-Id header is UNSIGNED and used for tracing only (`deliveryId`).
 *
 * Event type is in the JSON body's `type` field (e.g. "ticket.created").
 */

import type { NormalisedEvent, TicketPerson, TicketRow, UserRow, ZendeskEventType, OrganizationRow, CommentRow } from "./types.ts";

export type { NormalisedEvent, TicketPerson, TicketRow, UserRow, ZendeskEventType, OrganizationRow, CommentRow };

const KNOWN_EVENT_TYPES = new Set<string>([
  "ticket.created",
  "ticket.updated",
  "ticket.solved",
  "ticket.closed",
  "ticket.deleted",
  "user.created",
  "user.updated",
  "organization.created",
  "organization.updated",
  "comment.created",
  "ping",
]);

/** A stored email is trimmed and lower-cased; anything that is not a non-empty string is null. */
export function normaliseEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return v === "" ? null : v;
}

/** The email the body carries for a person: `<key>.email` on the nested object, else `<key>_email`. */
function personEmail(obj: Record<string, unknown>, key: string): string | null {
  const nested = obj[key];
  const inner = nested !== null && typeof nested === "object" && !Array.isArray(nested) ? (nested as Record<string, unknown>)["email"] : undefined;
  return normaliseEmail(inner) ?? normaliseEmail(obj[`${key}_email`]);
}

/** sha256 of a string, lower-case hex. */
export async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * normaliseWebhook — convert a verified webhook payload into a NormalisedEvent.
 *
 * Event type is read from `body.type`. `eventKey` is the dedupe key
 * (`sha256:<hex>` of the signed raw body, supplied by handleWebhook).
 */
export function normaliseWebhook(
  eventKey: string | undefined,
  body: Record<string, unknown>,
  subdomain: string,
): NormalisedEvent {
  const typeRaw = String(body["type"] ?? "").trim();
  const eventType: ZendeskEventType = (KNOWN_EVENT_TYPES.has(typeRaw) ? typeRaw : "unknown") as ZendeskEventType;

  const ticket = body["ticket"] as Record<string, unknown> | undefined;
  const user = body["user"] as Record<string, unknown> | undefined;
  const org = body["organization"] as Record<string, unknown> | undefined;

  return {
    eventType,
    webhookId: String(eventKey ?? ""),
    ticketId: Number(ticket?.["id"] ?? 0),
    ticketStatus: String(ticket?.["status"] ?? ""),
    userId: Number(user?.["id"] ?? 0),
    organizationId: Number(org?.["id"] ?? 0),
    subdomain,
    payload: body,
    receivedAtMs: Date.now(),
  };
}

/**
 * extractTicketRow — extract a TicketRow for materialised ticket upserts.
 * Returns null when the event is not a ticket.* event.
 */
export function extractTicketRow(event: NormalisedEvent): TicketRow | null {
  if (!event.eventType.startsWith("ticket.")) return null;
  const ticket = event.payload["ticket"] as Record<string, unknown> | undefined;
  if (!ticket) return null;

  const tagsRaw = ticket["tags"];
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw
        .map((t) => (typeof t === "string" ? t : String(t ?? "")))
        .filter((t) => t.length > 0)
    : [];

  return {
    subdomain: event.subdomain,
    ticketId: Number(ticket["id"] ?? 0),
    externalId: String(ticket["external_id"] ?? ""),
    status: String(ticket["status"] ?? ""),
    priority: String(ticket["priority"] ?? ""),
    type: String(ticket["type"] ?? ""),
    subject: String(ticket["subject"] ?? ""),
    organizationId: Number(ticket["organization_id"] ?? 0),
    tags,
    people: (["requester", "assignee"] as const).flatMap((role): TicketPerson[] => {
      const email = personEmail(ticket, role);
      return email === null ? [] : [{ role, email }];
    }),
    createdAtSeconds: parseIsoToSeconds(ticket["created_at"]),
    updatedAtSeconds: parseIsoToSeconds(ticket["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

/**
 * extractUserRow — extract a UserRow for materialised user upserts.
 * Returns null when the event is not a user.* event.
 */
export function extractUserRow(event: NormalisedEvent): UserRow | null {
  if (!event.eventType.startsWith("user.")) return null;
  const user = event.payload["user"] as Record<string, unknown> | undefined;
  if (!user) return null;

  return {
    subdomain: event.subdomain,
    userId: Number(user["id"] ?? 0),
    externalId: String(user["external_id"] ?? ""),
    name: String(user["name"] ?? ""),
    // Stored trimmed and lower-cased, so an erasure that looks the address up finds it.
    email: normaliseEmail(user["email"]) ?? "",
    role: String(user["role"] ?? ""),
    organizationId: Number(user["organization_id"] ?? 0),
    active: Boolean(user["active"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

/**
 * extractOrgRow — extract an OrganizationRow for materialised organization upserts.
 * Returns null when the event is not an organization.* event.
 */
export function extractOrgRow(event: NormalisedEvent): OrganizationRow | null {
  if (!event.eventType.startsWith("organization.")) return null;
  const org = event.payload["organization"] as Record<string, unknown> | undefined;
  if (!org) return null;

  const domainNamesRaw = org["domain_names"];
  const domainNames = Array.isArray(domainNamesRaw)
    ? domainNamesRaw.map((d) => String(d ?? "")).filter(Boolean)
    : [];

  const tagsRaw = org["tags"];
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw.map((t) => String(t ?? "")).filter(Boolean)
    : [];

  return {
    subdomain: event.subdomain,
    organizationId: Number(org["id"] ?? 0),
    externalId: String(org["external_id"] ?? ""),
    name: String(org["name"] ?? ""),
    domainNames,
    tags,
    notes: String(org["notes"] ?? ""),
    details: String(org["details"] ?? ""),
    createdAtSeconds: parseIsoToSeconds(org["created_at"]),
    updatedAtSeconds: parseIsoToSeconds(org["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

/**
 * extractCommentRow — extract a CommentRow for materialised comment upserts.
 * Returns null when the event is not a comment.created event.
 *
 * Note: caller is responsible for filtering internal comments based on the
 * internal_comments_materialise_enabled feature flag before upserting.
 */
export function extractCommentRow(event: NormalisedEvent): CommentRow | null {
  if (event.eventType !== "comment.created") return null;
  const comment = event.payload["comment"] as Record<string, unknown> | undefined;
  if (!comment) return null;

  const authorEmail = personEmail(comment, "author");
  return {
    subdomain: event.subdomain,
    ticketId: Number(event.ticketId),
    commentId: Number(comment["id"] ?? 0),
    authorEmail,
    authorId: authorEmail === null ? 0 : Number(comment["author_id"] ?? 0),
    body: String(comment["body"] ?? ""),
    htmlBody: String(comment["html_body"] ?? ""),
    public: Boolean(comment["public"] !== false), // default to public
    createdAtSeconds: parseIsoToSeconds(comment["created_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

function parseIsoToSeconds(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
