/**
 * k9o-zendesk — token probe tick + sync backfill tick.
 *
 * token-refresh-tick: Zendesk issues long-lived tokens (no refresh token).
 *   The probe tick verifies the token is still valid by calling GET /api/v2/account.json.
 *   On success: emit token.rotated (confirming token alive).
 *   On failure: emit token.expired + throw ZENDESK_TOKEN_REFRESH_FAILED.
 *
 * sync-backfill-tick: Post-install historical ticket backfill via Zendesk
 *   List Tickets API with next_page cursor pagination. Respects
 *   backfill_max_tickets_per_subdomain feature flag. Upserts into zendesk_tickets.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import type { TokenCipher } from "./outbound.ts";
import { ZendeskError, ZENDESK_ERROR_CODES } from "./errors.ts";
import {
  emitTokenRotated,
  emitTokenExpired,
  emitBackfillStarted,
  emitBackfillCompleted,
  emitBackfillFailed,
} from "./audit.ts";

// ---------------------------------------------------------------------------
// Token probe tick
// ---------------------------------------------------------------------------

export type TokenProbeConfig = {
  subdomain: string;
  accessCipher: TokenCipher;
};

export async function runTokenProbeTick(
  config: TokenProbeConfig,
  k9o: ExtensionClient,
): Promise<void> {
  const { data } = await k9o.kibo.decrypt(config.accessCipher.accessCt, config.accessCipher.keyId);
  const token = data.plaintext;

  try {
    const res = await k9o.fetch(
      `https://${config.subdomain}.zendesk.com/api/v2/account.json`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
    );

    if (!res.ok) {
      throw new Error(`Probe failed with status ${res.status}`);
    }

    await emitTokenRotated(k9o.audit, config.subdomain);
  } catch (err) {
    await emitTokenExpired(
      k9o.audit,
      config.subdomain,
      ZENDESK_ERROR_CODES.TOKEN_REFRESH_FAILED,
    );
    throw new ZendeskError(
      ZENDESK_ERROR_CODES.TOKEN_REFRESH_FAILED,
      `Token probe failed for ${config.subdomain}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Sync backfill tick
// ---------------------------------------------------------------------------

export type BackfillConfig = {
  subdomain: string;
  accessCipher: TokenCipher;
  maxTickets: number;
};

type ZendeskTicketShape = {
  id: number;
  external_id: string;
  subject: string;
  status: string;
  priority: string;
  type: string;
  requester_id: number;
  assignee_id: number;
  organization_id: number;
  tags: string[];
  created_at: string;
  updated_at: string;
};

function parseIsoToSeconds(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export async function runBackfillTick(
  config: BackfillConfig,
  k9o: ExtensionClient,
): Promise<void> {
  await emitBackfillStarted(k9o.audit, config.subdomain, "tickets");

  const { data } = await k9o.kibo.decrypt(config.accessCipher.accessCt, config.accessCipher.keyId);
  const token = data.plaintext;

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };

  let nextUrl: string | null =
    `https://${config.subdomain}.zendesk.com/api/v2/tickets.json?per_page=100`;
  let rowCount = 0;
  const nowMs = Date.now();

  try {
    while (nextUrl !== null) {
      const res = await k9o.fetch(nextUrl, { method: "GET", headers });
      if (!res.ok) {
        throw new Error(`Zendesk list tickets error ${res.status}`);
      }

      const data = await res.json() as {
        tickets: ZendeskTicketShape[];
        next_page: string | null;
      };

      for (const t of data.tickets) {
        if (config.maxTickets !== -1 && rowCount >= config.maxTickets) {
          nextUrl = null;
          break;
        }

        const tags = Array.isArray(t.tags)
          ? t.tags.map((tag) => String(tag)).filter(Boolean)
          : [];

        await k9o.tables.upsert(
          "zendesk_tickets",
          {
            subdomain: config.subdomain,
            ticket_id: t.id,
            external_id: String(t.external_id ?? ""),
            status: String(t.status ?? ""),
            priority: String(t.priority ?? ""),
            type: String(t.type ?? ""),
            subject: String(t.subject ?? ""),
            requester_id: Number(t.requester_id ?? 0),
            assignee_id: Number(t.assignee_id ?? 0),
            organization_id: Number(t.organization_id ?? 0),
            tags,
            created_at_seconds: parseIsoToSeconds(t.created_at),
            updated_at_seconds: parseIsoToSeconds(t.updated_at),
            last_event_at_ms: nowMs,
          },
          { conflictTarget: ["subdomain", "ticket_id"] },
        );

        rowCount++;
      }

      if (nextUrl !== null) {
        nextUrl = data.next_page ?? null;
      }
    }

    // Advance sync cursor
    await k9o.tables.upsert(
      "zendesk_sync_state",
      {
        subdomain: config.subdomain,
        ticket_cursor: null,
        last_full_sync_at: Math.floor(nowMs / 1000),
      },
      { conflictTarget: ["subdomain"] },
    );

    await emitBackfillCompleted(k9o.audit, config.subdomain, "tickets", rowCount);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await emitBackfillFailed(k9o.audit, config.subdomain, "tickets", reason);
    throw err;
  }
}
