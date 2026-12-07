/**
 * k9o-zendesk — audit event emitters.
 *
 * All events emit to the platform audit ledger via k9o.audit.emit().
 * Event types use the `extension.zendesk.*` namespace.
 *
 * Excluded from audit ledger (high-volume; covered by substrate audit):
 *   - Per-event materialisation writes (tables.upsert calls)
 *   - Per-event ledger writes (covered by zendesk_events table existence)
 */

import type { ExtensionClient } from "@k9o/extension-runtime";

/** Audit client shape derived from ExtensionClient (AuditNamespace not re-exported from SDK index); the emitters only call emit. */
type AuditNamespace = Pick<ExtensionClient["audit"], "emit">;

// ---------------------------------------------------------------------------
// Install lifecycle
// ---------------------------------------------------------------------------

export function emitInstallCompleted(
  audit: AuditNamespace,
  subdomain: string,
  scope: string,
): Promise<void> {
  return audit.emit("extension.zendesk.install.completed", { subdomain, scope });
}

export function emitInstallRefreshed(
  audit: AuditNamespace,
  subdomain: string,
  scope: string,
): Promise<void> {
  return audit.emit("extension.zendesk.install.refreshed", { subdomain, scope });
}

export function emitInstallRemoved(
  audit: AuditNamespace,
  subdomain: string,
): Promise<void> {
  return audit.emit("extension.zendesk.install.removed", { subdomain });
}

// ---------------------------------------------------------------------------
// Outbound API state transitions (MC-gated)
// ---------------------------------------------------------------------------

export function emitOutboundApiProposed(
  audit: AuditNamespace,
  operation: string,
  params: Record<string, unknown>,
): Promise<void> {
  return audit.emit("extension.zendesk.outbound_api.proposed", { operation, params });
}

export function emitOutboundApiApplied(
  audit: AuditNamespace,
  operation: string,
  resultSummary: Record<string, unknown>,
): Promise<void> {
  return audit.emit("extension.zendesk.outbound_api.applied", { operation, result_summary: resultSummary });
}

export function emitOutboundApiRejected(
  audit: AuditNamespace,
  operation: string,
  reason: string,
): Promise<void> {
  return audit.emit("extension.zendesk.outbound_api.rejected", { operation, reason });
}

export function emitOutboundApiFailed(
  audit: AuditNamespace,
  operation: string,
  errorCode: string,
  detail?: string,
): Promise<void> {
  return audit.emit("extension.zendesk.outbound_api.failed", { operation, error_code: errorCode, detail });
}

// ---------------------------------------------------------------------------
// Macro execution
// ---------------------------------------------------------------------------

export function emitMacroExecuted(
  audit: AuditNamespace,
  ticketId: number,
  macroId: number,
  appliedActionsCount: number,
): Promise<void> {
  return audit.emit("extension.zendesk.macro.executed", { ticket_id: ticketId, macro_id: macroId, applied_actions_count: appliedActionsCount });
}

export function emitMacroExecutionFailed(
  audit: AuditNamespace,
  ticketId: number,
  macroId: number,
  reason: string,
): Promise<void> {
  return audit.emit("extension.zendesk.macro.execution_failed", { ticket_id: ticketId, macro_id: macroId, reason });
}

// ---------------------------------------------------------------------------
// Token lifecycle (ALWAYS-emitted; pure forensic telemetry)
// ---------------------------------------------------------------------------

export function emitTokenRotated(
  audit: AuditNamespace,
  subdomain: string,
): Promise<void> {
  return audit.emit("extension.zendesk.token.rotated", { subdomain });
}

export function emitTokenExpired(
  audit: AuditNamespace,
  subdomain: string,
  errorCode: string,
): Promise<void> {
  return audit.emit("extension.zendesk.token.expired", { subdomain, error_code: errorCode });
}

// ---------------------------------------------------------------------------
// Sync / backfill lifecycle
// ---------------------------------------------------------------------------

export function emitBackfillStarted(
  audit: AuditNamespace,
  subdomain: string,
  resourceType: string,
): Promise<void> {
  return audit.emit("extension.zendesk.sync.backfill_started", { subdomain, resource_type: resourceType });
}

export function emitBackfillCompleted(
  audit: AuditNamespace,
  subdomain: string,
  resourceType: string,
  rowCount: number,
): Promise<void> {
  return audit.emit("extension.zendesk.sync.backfill_completed", { subdomain, resource_type: resourceType, row_count: rowCount });
}

export function emitBackfillFailed(
  audit: AuditNamespace,
  subdomain: string,
  resourceType: string,
  reason: string,
): Promise<void> {
  return audit.emit("extension.zendesk.sync.backfill_failed", { subdomain, resource_type: resourceType, reason });
}
