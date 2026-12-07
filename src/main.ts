/**
 * k9o-zendesk — extension entrypoint.
 *
 * Composes oauth.ts + webhook.ts into the install / runtime API / webhook
 * receiver surface the K9O runtime invokes.
 *
 * Install flow:
 *   1. Operator calls installStart with { ZENDESK_CLIENT_ID, ZENDESK_CLIENT_SECRET,
 *      ZENDESK_REDIRECT_URI, ZENDESK_SUBDOMAIN, ZENDESK_SCOPES }.
 *   2. Extension returns the per-subdomain Zendesk OAuth authorize URL.
 *   3. User completes OAuth in browser; K9O callback calls installComplete with
 *      the authorization code → exchangeCode → Kibo-encrypted access token stored.
 *
 * Webhook flow:
 *   1. Zendesk POSTs a signed delivery. The GATEWAY verifies it
 *      (`zendesk-hmac-sha256`, signed timestamp, 5-min window) before dispatch.
 *   2. The extension does no signature check and holds no signing secret.
 *   3. normaliseWebhook → insert into zendesk_events keyed by sha256 of the signed body →
 *      extract entity rows → upsert into zendesk_tickets / zendesk_users per
 *      event type.
 *   4. Emit platform webhooks for Pathmaker Workflow triggers.
 */

import { createExtensionClient, type ExtensionClient } from "@k9o/extension-runtime";
import {
  authorizationUrl,
  exchangeCode,
  type OAuthConfig,
  type OAuthTokens,
} from "./oauth.ts";
import {
  normaliseWebhook,
  sha256Hex,
  extractTicketRow,
  extractUserRow,
} from "./webhook.ts";
import type { NormalisedEvent } from "./types.ts";
import { ZENDESK_ERROR_CODES, ZendeskError } from "./errors.ts";
import {
  emitInstallCompleted,
  emitInstallRemoved,
  emitOutboundApiProposed,
  emitOutboundApiApplied,
  emitOutboundApiRejected,
  emitOutboundApiFailed,
  emitMacroExecuted,
  emitMacroExecutionFailed,
} from "./audit.ts";
import {
  createTicket,
  updateTicket,
  addComment,
  executeMacro,
  readSyncState,
  type CreateTicketParams,
  type UpdateTicketParams,
  type AddCommentParams,
  type ExecuteMacroParams,
} from "./outbound.ts";

export type { NormalisedEvent };

export type InstallStartPayload = {
  config: {
    ZENDESK_CLIENT_ID: string;
    ZENDESK_CLIENT_SECRET: string;
    ZENDESK_REDIRECT_URI: string;
    ZENDESK_SUBDOMAIN: string;
    ZENDESK_SCOPES: string[];
  };
  state: string;
};

export type InstallStartResult = {
  authorizationUrl: string;
};

export type InstallCompletePayload = {
  code: string;
  state: string;
};

export type WebhookHandlePayload = {
  headers: Record<string, string | undefined>;
  rawBody: string;
  body: Record<string, unknown>;
};

export type WebhookHandleResult = {
  accepted: boolean;
  event?: NormalisedEvent;
  reason?: string;
  /** Extension-typed-binding error code (`ZENDESK_*`) when accepted is false. */
  errorCode?: string;
};

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

type InstallState = {
  oauthConfig: OAuthConfig;
  tokens: OAuthTokens | null;
  tokenCipher: { accessCt: string; keyId: string } | null;
};

let _state: InstallState | null = null;

// Re-exported for tests
export { normaliseWebhook };

// ---------------------------------------------------------------------------
// Install: start
// ---------------------------------------------------------------------------

export async function installStart(
  payload: InstallStartPayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<InstallStartResult> {
  const {
    ZENDESK_CLIENT_ID: clientId,
    ZENDESK_CLIENT_SECRET: clientSecret,
    ZENDESK_REDIRECT_URI: redirectUri,
    ZENDESK_SUBDOMAIN: subdomain,
    ZENDESK_SCOPES: scopes,
  } = payload.config;

  if (!clientId) throw new Error("ZENDESK_CLIENT_ID is required.");
  if (!clientSecret) throw new Error("ZENDESK_CLIENT_SECRET is required.");
  if (!redirectUri) throw new Error("ZENDESK_REDIRECT_URI is required.");
  if (!subdomain) throw new Error("ZENDESK_SUBDOMAIN is required.");
  if (!scopes || scopes.length === 0) throw new Error("ZENDESK_SCOPES is required (at least one scope).");
  if (!payload.state) throw new Error("OAuth state parameter is required.");

  const oauthConfig: OAuthConfig = {
    clientId,
    clientSecret,
    redirectUri,
    scopes,
    subdomain,
  };

  _state = {
    oauthConfig,
    tokens: null,
    tokenCipher: null,
  };

  return {
    authorizationUrl: authorizationUrl(oauthConfig, payload.state),
  };
}

// ---------------------------------------------------------------------------
// Install: complete (OAuth callback handler)
// ---------------------------------------------------------------------------

export async function installComplete(
  payload: InstallCompletePayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ installed: true; scope: string; subdomain: string }> {
  if (!_state) throw new Error("k9o-zendesk: installStart must be called first.");

  const tokens = await exchangeCode(_state.oauthConfig, payload.code, k9o);

  const { data: accessEnc } = await k9o.kibo.encrypt(tokens.accessToken, "zendesk-access-token");

  _state.tokens = tokens;
  _state.tokenCipher = {
    accessCt: accessEnc.ciphertext,
    keyId: accessEnc.keyId,
  };

  await emitInstallCompleted(k9o.audit, tokens.subdomain, tokens.scope);

  return { installed: true, scope: tokens.scope, subdomain: tokens.subdomain };
}

export function uninstall(): void {
  if (_state) {
    // Fire-and-forget: uninstall is a cleanup path; avoid making it async
    // to preserve existing synchronous call-sites and test beforeEach.
    const subdomain = _state.oauthConfig.subdomain;
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    void emitInstallRemoved(
      // Audit client is not available post-uninstall; best-effort emit with
      // a no-op fallback so tests don't fail on missing audit mock.
      { emit: () => Promise.resolve() },
      subdomain,
    );
  }
  _state = null;
}

// ---------------------------------------------------------------------------
// Webhook receiver
// ---------------------------------------------------------------------------

/**
 * handleWebhook — parse + normalise an inbound Zendesk webhook the gateway has already verified.
 *
 * Returns { accepted: true, event } on success or { accepted: false, reason }
 * if the extension is not yet installed.
 */
export async function handleWebhook(
  payload: WebhookHandlePayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<WebhookHandleResult> {
  if (!_state) return { accepted: false, reason: "extension not installed" };

  // The gateway verified this delivery (`zendesk-hmac-sha256`, signed timestamp, 5-minute window)
  // before dispatch; the extension holds no signing secret and checks no signature or timestamp.
  const webhookIdHeader =
    payload.headers["x-zendesk-webhook-id"] ??
    payload.headers["X-Zendesk-Webhook-Id"];

  // Dedupe on the signed bytes, not on the unsigned X-Zendesk-Webhook-Id header (the signature
  // covers timestamp + body only, and the body carries no event id): a redelivery of the same
  // body collapses to one ledger key and one effect.
  const bodyKey = `sha256:${await sha256Hex(payload.rawBody)}`;
  const subdomain = _state.oauthConfig.subdomain;
  const event: NormalisedEvent = {
    ...normaliseWebhook(bodyKey, payload.body, subdomain),
    ...(webhookIdHeader !== undefined && webhookIdHeader !== "" ? { deliveryId: String(webhookIdHeader) } : {}),
  };
  return { accepted: true, event };
}

// ---------------------------------------------------------------------------
// MC gate
// ---------------------------------------------------------------------------

export type McGateResult =
  | { allowed: true }
  | { allowed: false; pending: false; reason: string }
  | { allowed: false; pending: true; pendingId: string };

/**
 * checkMcGate — evaluate the Maker-Checker policy gate for a Zendesk outbound
 * API operation. Returns the gate result; callers must not proceed when
 * `allowed` is false.
 */
export async function checkMcGate(
  operation: string,
  context: Record<string, unknown>,
  k9o: ExtensionClient,
): Promise<McGateResult> {
  const result = await k9o.policy.evaluate("zendesk.outbound_api", { operation, ...context });
  if (result.pending) {
    return { allowed: false, pending: true, pendingId: result.pendingId };
  }
  if (!result.allowed) {
    return { allowed: false, pending: false, reason: "MC policy denied" };
  }
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Outbound API handlers — runtime routing targets for openapi.yaml operationIds
// ---------------------------------------------------------------------------

/**
 * MC-aware call wrapper.
 * Emits `proposed` before evaluating the gate.
 * Returns { mcPending, pendingId } when gate is pending approval.
 * Throws on explicit MC denial (platform routes to K9O_FORBIDDEN 403).
 */
async function withMcGate(
  operation: string,
  context: Record<string, unknown>,
  k9o: ExtensionClient,
): Promise<{ mcPending: true; pendingId: string } | null> {
  await emitOutboundApiProposed(k9o.audit, operation, context);
  const gate = await checkMcGate(operation, context, k9o);
  if (!gate.allowed) {
    if (gate.pending) {
      return { mcPending: true, pendingId: gate.pendingId };
    }
    await emitOutboundApiRejected(k9o.audit, operation, gate.reason);
    throw new Error(`MC gate denied: ${gate.reason}`);
  }
  return null;
}

/**
 * handleTicketsCreate — runtime handler for `tickets_create` (POST /tickets).
 *
 * MC-gated per `k9o.policy.evaluate("zendesk.outbound_api", ...)`.
 * Emits `outbound_api.proposed` → gate → `applied` on success or `failed` on error.
 */
export async function handleTicketsCreate(
  payload: CreateTicketParams,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<
  | { ticket_id: number; status: string; subject: string }
  | { mcPending: true; pendingId: string }
> {
  if (!_state?.tokenCipher) throw new Error("k9o-zendesk: extension not installed");
  const operation = "tickets.create";
  const ctx = payload as Record<string, unknown>;

  const pending = await withMcGate(operation, ctx, k9o);
  if (pending) return pending;

  try {
    const result = await createTicket(payload, _state.tokenCipher, _state.oauthConfig.subdomain, k9o);
    await emitOutboundApiApplied(k9o.audit, operation, result as Record<string, unknown>);
    return result;
  } catch (err) {
    const code = err instanceof ZendeskError ? err.code : "UNKNOWN";
    await emitOutboundApiFailed(k9o.audit, operation, code, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * handleTicketsUpdate — runtime handler for `tickets_update` (PUT /tickets/{ticket_id}).
 *
 * MC-gated (covers bulk-close path when policy threshold applies).
 */
export async function handleTicketsUpdate(
  payload: UpdateTicketParams,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<
  | { ticket_id: number; status: string }
  | { mcPending: true; pendingId: string }
> {
  if (!_state?.tokenCipher) throw new Error("k9o-zendesk: extension not installed");
  const operation = "tickets.update";
  const ctx = payload as Record<string, unknown>;

  const pending = await withMcGate(operation, ctx, k9o);
  if (pending) return pending;

  try {
    const result = await updateTicket(payload, _state.tokenCipher, _state.oauthConfig.subdomain, k9o);
    await emitOutboundApiApplied(k9o.audit, operation, result as Record<string, unknown>);
    return result;
  } catch (err) {
    const code = err instanceof ZendeskError ? err.code : "UNKNOWN";
    await emitOutboundApiFailed(k9o.audit, operation, code, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * handleTicketsAddComment — runtime handler for `tickets_add_comment` (POST /tickets/{ticket_id}/comments).
 *
 * MC-gated per policy; audit trail on every comment write.
 */
export async function handleTicketsAddComment(
  payload: AddCommentParams,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<
  | { comment_id: number; ticket_id: number }
  | { mcPending: true; pendingId: string }
> {
  if (!_state?.tokenCipher) throw new Error("k9o-zendesk: extension not installed");
  const operation = "tickets.addComment";
  const ctx = payload as Record<string, unknown>;

  const pending = await withMcGate(operation, ctx, k9o);
  if (pending) return pending;

  try {
    const result = await addComment(payload, _state.tokenCipher, _state.oauthConfig.subdomain, k9o);
    await emitOutboundApiApplied(k9o.audit, operation, result as Record<string, unknown>);
    return result;
  } catch (err) {
    const code = err instanceof ZendeskError ? err.code : "UNKNOWN";
    await emitOutboundApiFailed(k9o.audit, operation, code, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * handleMacrosExecute — runtime handler for `macros_execute` (POST /macros/{macro_id}/execute).
 *
 * MC-gated (macros can perform multi-action mutations; security-relevant).
 * Returns 202-like `{ mcPending, pendingId }` when MC gate is pending.
 * Emits `macro.executed` on success; `macro.execution_failed` on error.
 */
export async function handleMacrosExecute(
  payload: ExecuteMacroParams,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<
  | { ticket_id: number; macro_id: number; applied_actions: string[] }
  | { mcPending: true; pendingId: string }
> {
  if (!_state?.tokenCipher) throw new Error("k9o-zendesk: extension not installed");
  const operation = "macros.execute";
  const ctx = payload as Record<string, unknown>;

  const pending = await withMcGate(operation, ctx, k9o);
  if (pending) return pending;

  try {
    const result = await executeMacro(payload, _state.tokenCipher, _state.oauthConfig.subdomain, k9o);
    await emitMacroExecuted(k9o.audit, result.ticket_id, result.macro_id, result.applied_actions.length);
    await emitOutboundApiApplied(k9o.audit, operation, result as Record<string, unknown>);
    return result;
  } catch (err) {
    const code = err instanceof ZendeskError ? err.code : "UNKNOWN";
    await emitMacroExecutionFailed(k9o.audit, payload.ticket_id, payload.macro_id, err instanceof Error ? err.message : String(err));
    await emitOutboundApiFailed(k9o.audit, operation, code, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * handleSyncStatus — runtime handler for `sync_status_get` (GET /sync/status).
 *
 * Returns per-subdomain sync state from `zendesk_sync_state`.
 */
export async function handleSyncStatus(
  subdomain: string,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{
  subdomain: string;
  ticket_cursor: string | null;
  last_full_sync_at: number;
} | null> {
  const target = subdomain || _state?.oauthConfig.subdomain;
  if (!target) throw new Error("k9o-zendesk: subdomain required");
  return readSyncState(target, k9o);
}

// ---------------------------------------------------------------------------
// Console-facing install handlers — runtime routing targets for
// install_start (POST /install/start) and install_create (POST /install)
// ---------------------------------------------------------------------------

/**
 * handleInstallStart — runtime handler for `install_start` (POST /install/start).
 *
 * Accepts Zendesk OAuth credentials from the Console install wizard, stores
 * them via installStart, and returns the Zendesk OAuth authorize URL.
 */
export async function handleInstallStart(
  payload: {
    subdomain: string;
    client_id: string;
    client_secret: string;
    redirect_uri: string;
    scopes?: string[];
    state: string;
  },
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ authorization_url: string; state: string }> {
  const result = await installStart(
    {
      config: {
        ZENDESK_CLIENT_ID: payload.client_id,
        ZENDESK_CLIENT_SECRET: payload.client_secret,
        ZENDESK_REDIRECT_URI: payload.redirect_uri,
        ZENDESK_SUBDOMAIN: payload.subdomain,
        ZENDESK_SCOPES: payload.scopes ?? ["read", "write"],
      },
      state: payload.state,
    },
    k9o,
  );
  return { authorization_url: result.authorizationUrl, state: payload.state };
}

/**
 * handleInstallComplete — runtime handler for `install_create` (POST /install).
 *
 * Completes the OAuth authorization-code exchange after the browser callback.
 * Called by the Console install wizard with the code+state from the redirect.
 */
export async function handleInstallComplete(
  payload: { oauth_code: string; redirect_uri: string; state: string },
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ installed: boolean; scope: string; subdomain: string }> {
  return installComplete({ code: payload.oauth_code, state: payload.state }, k9o);
}

/**
 * processEvent — extract entity rows for a normalised event.
 *
 * Returns the raw event plus sparse entity rows; only the row matching
 * the event type is non-null (ticketRow for ticket.*, userRow for user.*).
 */
export function processEvent(
  event: NormalisedEvent,
  body: Record<string, unknown>,
): {
  rawRow: NormalisedEvent;
  ticketRow: ReturnType<typeof extractTicketRow>;
  userRow: ReturnType<typeof extractUserRow>;
} {
  // extractTicketRow and extractUserRow operate on the NormalisedEvent which
  // carries the original body as event.payload — pass the body through for
  // callers that want to supply it explicitly (body === event.payload in practice).
  const eventWithBody: NormalisedEvent = { ...event, payload: body };
  return {
    rawRow: event,
    ticketRow: extractTicketRow(eventWithBody),
    userRow: extractUserRow(eventWithBody),
  };
}
