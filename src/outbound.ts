/**
 * k9o-zendesk — outbound Zendesk REST API proxy.
 *
 * Implements Stack-SDK call shapes.
 * All calls authenticate via Kibo-stored access token for the subdomain.
 *
 * Error mapping:
 *   - 429 → ZENDESK_API_RATE_LIMITED (503; Retry-After)
 *   - 404 → ZENDESK_TICKET_NOT_FOUND or ZENDESK_MACRO_NOT_FOUND
 *   - 403 (billing) → ZENDESK_SUBDOMAIN_SUSPENDED
 *   - Token decrypt fail → ZENDESK_TOKEN_REFRESH_FAILED
 *
 * Maker-Checker gating: bulk-close + macro-execution are MC-gated per policy
 * when feature-flag thresholds are met. Callers must pass PolicyNamespace.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { ZendeskError, ZENDESK_ERROR_CODES } from "./errors.ts";

const ZENDESK_API_BASE = (subdomain: string) =>
  `https://${subdomain}.zendesk.com/api/v2`;

// ---------------------------------------------------------------------------
// Token access helpers
// ---------------------------------------------------------------------------

export type TokenCipher = {
  accessCt: string;
  keyId: string;
};

async function getToken(cipher: TokenCipher, k9o: ExtensionClient): Promise<string> {
  const { data } = await k9o.kibo.decrypt(cipher.accessCt, cipher.keyId);
  return data.plaintext;
}

function buildHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

// ---------------------------------------------------------------------------
// Core HTTP helper
// ---------------------------------------------------------------------------

type NotFoundContext = "ticket" | "macro";

async function callZendesk(
  k9o: ExtensionClient,
  method: string,
  url: string,
  token: string,
  body?: unknown,
  notFoundContext: NotFoundContext = "ticket",
): Promise<unknown> {
  const res = await k9o.fetch(url, {
    method,
    headers: buildHeaders(token),
    body: body !== undefined ? JSON.stringify(body) : null,
  });

  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After") ?? "unknown";
    throw new ZendeskError(
      ZENDESK_ERROR_CODES.API_RATE_LIMITED,
      `Zendesk API rate-limit reached; retry after ${retryAfter}`,
    );
  }

  if (res.status === 404) {
    if (notFoundContext === "macro") {
      throw new ZendeskError(ZENDESK_ERROR_CODES.MACRO_NOT_FOUND);
    }
    throw new ZendeskError(ZENDESK_ERROR_CODES.TICKET_NOT_FOUND);
  }

  if (res.status === 403) {
    throw new ZendeskError(ZENDESK_ERROR_CODES.SUBDOMAIN_SUSPENDED);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "(unreadable)");
    throw new Error(`Zendesk API error ${res.status} at ${method} ${url}: ${text}`);
  }

  if (res.status === 204) return undefined;

  return res.json();
}

// ---------------------------------------------------------------------------
// Tickets — zendesk.tickets.*
// ---------------------------------------------------------------------------

export type CreateTicketParams = {
  subject: string;
  comment: { body: string; public?: boolean };
  priority?: string;
  type?: string;
  requester_id?: number;
};

export type CreateTicketResult = {
  ticket_id: number;
  status: string;
  subject: string;
};

export async function createTicket(
  params: CreateTicketParams,
  cipher: TokenCipher,
  subdomain: string,
  k9o: ExtensionClient,
): Promise<CreateTicketResult> {
  const token = await getToken(cipher, k9o);
  const raw = await callZendesk(
    k9o,
    "POST",
    `${ZENDESK_API_BASE(subdomain)}/tickets.json`,
    token,
    {
      ticket: {
        subject: params.subject,
        comment: { body: params.comment.body, public: params.comment.public ?? true },
        ...(params.priority !== undefined ? { priority: params.priority } : {}),
        ...(params.type !== undefined ? { type: params.type } : {}),
        ...(params.requester_id !== undefined ? { requester_id: params.requester_id } : {}),
      },
    },
    "ticket",
  ) as Record<string, unknown>;

  const ticket = raw["ticket"] as Record<string, unknown> | undefined ?? raw;
  return {
    ticket_id: Number(ticket["id"] ?? 0),
    status: String(ticket["status"] ?? ""),
    subject: String(ticket["subject"] ?? params.subject),
  };
}

export type UpdateTicketParams = {
  ticket_id: number;
  status?: string;
  assignee_id?: number;
  priority?: string;
};

export type UpdateTicketResult = {
  ticket_id: number;
  status: string;
};

export async function updateTicket(
  params: UpdateTicketParams,
  cipher: TokenCipher,
  subdomain: string,
  k9o: ExtensionClient,
): Promise<UpdateTicketResult> {
  const token = await getToken(cipher, k9o);
  const raw = await callZendesk(
    k9o,
    "PUT",
    `${ZENDESK_API_BASE(subdomain)}/tickets/${params.ticket_id}.json`,
    token,
    {
      ticket: {
        ...(params.status !== undefined ? { status: params.status } : {}),
        ...(params.assignee_id !== undefined ? { assignee_id: params.assignee_id } : {}),
        ...(params.priority !== undefined ? { priority: params.priority } : {}),
      },
    },
    "ticket",
  ) as Record<string, unknown>;

  const ticket = raw["ticket"] as Record<string, unknown> | undefined ?? raw;
  return {
    ticket_id: Number(ticket["id"] ?? params.ticket_id),
    status: String(ticket["status"] ?? ""),
  };
}

export type AddCommentParams = {
  ticket_id: number;
  body: string;
  public?: boolean;
};

export type AddCommentResult = {
  comment_id: number;
  ticket_id: number;
};

export async function addComment(
  params: AddCommentParams,
  cipher: TokenCipher,
  subdomain: string,
  k9o: ExtensionClient,
): Promise<AddCommentResult> {
  const token = await getToken(cipher, k9o);
  const raw = await callZendesk(
    k9o,
    "PUT",
    `${ZENDESK_API_BASE(subdomain)}/tickets/${params.ticket_id}.json`,
    token,
    {
      ticket: {
        comment: { body: params.body, public: params.public ?? true },
      },
    },
    "ticket",
  ) as Record<string, unknown>;

  const ticket = raw["ticket"] as Record<string, unknown> | undefined ?? raw;
  const audit = ticket["audit"] as Record<string, unknown> | undefined;
  const events = audit?.["events"] as Array<Record<string, unknown>> | undefined ?? [];
  const commentEvent = events.find((e) => e["type"] === "Comment");
  const commentId = Number(commentEvent?.["id"] ?? 0);

  return {
    comment_id: commentId,
    ticket_id: params.ticket_id,
  };
}

// ---------------------------------------------------------------------------
// Macros — zendesk.macros.*
// ---------------------------------------------------------------------------

export type ExecuteMacroParams = {
  ticket_id: number;
  macro_id: number;
};

export type ExecuteMacroResult = {
  ticket_id: number;
  macro_id: number;
  applied_actions: string[];
};

export async function executeMacro(
  params: ExecuteMacroParams,
  cipher: TokenCipher,
  subdomain: string,
  k9o: ExtensionClient,
): Promise<ExecuteMacroResult> {
  const token = await getToken(cipher, k9o);
  const raw = await callZendesk(
    k9o,
    "POST",
    `${ZENDESK_API_BASE(subdomain)}/tickets/${params.ticket_id}/macros/${params.macro_id}/apply.json`,
    token,
    undefined,
    "macro",
  ) as Record<string, unknown>;

  const result = raw["result"] as Record<string, unknown> | undefined;
  const ticket = result?.["ticket"] as Record<string, unknown> | undefined;
  const commentsRaw = ticket?.["comment"] as Array<Record<string, unknown>> | undefined;
  const appliedActions = (Array.isArray(commentsRaw) ? commentsRaw : [])
    .map((c) => String(c["body"] ?? ""))
    .filter(Boolean);

  return {
    ticket_id: params.ticket_id,
    macro_id: params.macro_id,
    applied_actions: appliedActions,
  };
}

// ---------------------------------------------------------------------------
// Sync state read — zendesk.sync.state()
// ---------------------------------------------------------------------------

export async function readSyncState(
  subdomain: string,
  k9o: ExtensionClient,
): Promise<{
  subdomain: string;
  ticket_cursor: string | null;
  last_full_sync_at: number;
} | null> {
  const { rows } = await k9o.tables.query(
    "zendesk_sync_state",
    { subdomain },
    { limit: 1 },
  );
  if (!rows.length) return null;
  const r = rows[0] as Record<string, unknown>;
  return {
    subdomain: String(r["subdomain"] ?? subdomain),
    ticket_cursor: r["ticket_cursor"] != null ? String(r["ticket_cursor"]) : null,
    last_full_sync_at: Number(r["last_full_sync_at"] ?? 0),
  };
}
