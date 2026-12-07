/**
 * k9o-zendesk — shared domain types.
 *
 * Isolated here to avoid circular imports between webhook.ts and main.ts.
 */

export type ZendeskEventType =
  | "ticket.created"
  | "ticket.updated"
  | "ticket.solved"
  | "ticket.closed"
  | "ticket.deleted"
  | "user.created"
  | "user.updated"
  | "organization.created"
  | "organization.updated"
  | "comment.created"
  | "ping"
  | "unknown";

export type NormalisedEvent = {
  eventType: ZendeskEventType;
  /**
   * Dedupe key for the event ledger: `sha256:<hex>` of the SIGNED raw body, never a header
   * (X-Zendesk-Webhook-Id is unsigned, so a replay with a fresh header would bypass dedupe).
   */
  webhookId: string;
  /** X-Zendesk-Webhook-Id, tracing only. UNSIGNED: never an identity or dedupe key. */
  deliveryId?: string;
  /** body.ticket.id if present */
  ticketId: number;
  /** body.ticket.status if present */
  ticketStatus: string;
  /** body.user.id if present */
  userId: number;
  /** body.organization.id if present */
  organizationId: number;
  /** Zendesk account subdomain stored at install time */
  subdomain: string;
  /** Raw webhook payload — preserved verbatim for the event ledger */
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

export type TicketPerson = { role: "requester" | "assignee"; email: string };

export type TicketRow = {
  subdomain: string;
  ticketId: number;
  externalId: string;
  status: string;
  priority: string;
  type: string;
  subject: string;
  organizationId: number;
  tags: string[];
  /** The requester and assignee, by the email the webhook body carries (trimmed, lower-cased). A person with no email is not here. */
  people: TicketPerson[];
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export type UserRow = {
  subdomain: string;
  userId: number;
  externalId: string;
  name: string;
  email: string;
  role: string;
  organizationId: number;
  active: boolean;
  lastEventAtMs: number;
};

export type OrganizationRow = {
  subdomain: string;
  organizationId: number;
  externalId: string;
  name: string;
  domainNames: string[];
  tags: string[];
  notes: string;
  details: string;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export type CommentRow = {
  subdomain: string;
  ticketId: number;
  commentId: number;
  /** The author's email as the body carries it (trimmed, lower-cased); null when none. `authorId` is 0 then. */
  authorEmail: string | null;
  authorId: number;
  body: string;
  htmlBody: string;
  public: boolean;
  createdAtSeconds: number;
  lastEventAtMs: number;
};

// Runtime feature flags. Code reads config.featureFlags.<key>.
export type ZendeskFeatureFlags = {
  max_subdomains_per_project: number;         // default 1; -1=unlimited
  enabled_event_types: string[];              // default all 4 types
  outbound_api_rate_limit_per_minute: number; // default 200; -1=Zendesk-side
  internal_comments_materialise_enabled: boolean; // default false (privacy)
  macro_execution_enabled: boolean;           // default true
  backfill_max_tickets_per_subdomain: number; // default 1000; -1=no cap
  transparency_anchor_emit_enabled: boolean;  // default false
  custody_mode_mandatory: boolean;            // default false
  mc_outbound_threshold_macros_per_hour: number; // default 0=MC always; -1=never
  mc_bulk_close_threshold_per_hour: number;   // default 50
};

export const DEFAULT_FEATURE_FLAGS: ZendeskFeatureFlags = {
  max_subdomains_per_project: 1,
  enabled_event_types: ["ticket", "user", "organization", "comment"],
  outbound_api_rate_limit_per_minute: 200,
  internal_comments_materialise_enabled: false,
  macro_execution_enabled: true,
  backfill_max_tickets_per_subdomain: 1000,
  transparency_anchor_emit_enabled: false,
  custody_mode_mandatory: false,
  mc_outbound_threshold_macros_per_hour: 0,
  mc_bulk_close_threshold_per_hour: 50,
};
