/**
 * zendesk: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One view, the macro surface (Pathmaker), shown for every route the Console sends in its `k9o:host:context` message
 * (see src/ui/host.ts). The sync-state dashboard was removed with `zendesk_sync_state` and `GET /sync/status`: nothing
 * in the packaged function wrote that table.
 *
 * The look is the Console's (src/ui: tokens, Button, Panel, TextField). Calls to this
 * extension's API go through the Console (`host.api`), which makes them as the operator; the iframe holds no token.
 * Outcomes of an action are Console toasts; what stays true on the page is shown in the page.
 *
 * Install, connect and disconnect belong to the Console, which owns the OAuth return; this page has no install screen.
 *
 * Errors handled: ZENDESK_MACRO_NOT_FOUND 404, 401 on a state mismatch.
 */

import { useCallback, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, Loading, Notice, PageHeader, Panel, TextField } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errorCode = (e: unknown): string | undefined => (e instanceof ApiError && e.code ? e.code : undefined);

// ---------------------------------------------------------------------------
// Macros
// ---------------------------------------------------------------------------

export type MacroExecPhase =
  | { phase: "idle" }
  | { phase: "confirming"; ticketId: number; macroId: number }
  | { phase: "executing" }
  | { phase: "success"; ticketId: number; macroId: number; appliedActions: string[] }
  | { phase: "mc_pending"; pendingId: string }
  | { phase: "error"; message: string; errorCode?: string };

/** A ticket or macro id the API accepts: digits only, above zero. Returns null for anything else. */
export function _parseId(raw: string): number | null {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const MacroSurface: FC<ConsoleRouteProps> = ({ host }) => {
  const [ticketId, setTicketId] = useState("");
  const [macroId, setMacroId] = useState("");
  const [touched, setTouched] = useState(false);
  const [exec, setExec] = useState<MacroExecPhase>({ phase: "idle" });

  const tid = _parseId(ticketId);
  const mid = _parseId(macroId);
  const filled = ticketId.trim() !== "" && macroId.trim() !== "";

  // Applying a macro changes a ticket in Zendesk, so it takes a second click.
  const review = useCallback(() => {
    setTouched(true);
    if (tid === null || mid === null) return;
    setExec({ phase: "confirming", ticketId: tid, macroId: mid });
  }, [tid, mid]);

  const run = useCallback(
    async (ticket: number, macro: number) => {
      setExec({ phase: "executing" });
      try {
        const r = await host.api<{ ticket_id: number; macro_id: number; applied_actions?: string[]; pendingId?: string }>(
          "POST",
          `/macros/${encodeURIComponent(String(macro))}/execute`,
          { ticket_id: ticket },
        );
        if (r.status === 202) {
          setExec({ phase: "mc_pending", pendingId: String(r.data.pendingId ?? "") });
          host.toast("info", "Macro sent for approval.");
          return;
        }
        setExec({ phase: "success", ticketId: r.data.ticket_id, macroId: r.data.macro_id, appliedActions: r.data.applied_actions ?? [] });
        host.toast("success", "Macro applied.");
      } catch (e) {
        const code = errorCode(e);
        const notFound = e instanceof ApiError && e.status === 404 && code === "ZENDESK_MACRO_NOT_FOUND";
        setExec({ phase: "error", message: notFound ? `Macro ${macro} wasn't found in this subdomain.` : errorText(e), ...(code ? { errorCode: code } : {}) });
      }
    },
    [host],
  );

  const reset = () => setExec({ phase: "idle" });
  const locked = exec.phase !== "idle" && exec.phase !== "error";

  return (
    <main className="k9o-page k9o-page--narrow">
      <PageHeader title="Run a macro" sub="Apply a Zendesk macro to a ticket." />
      <Panel>
        <div className="k9o-stack">
          <form
            className="k9o-stack"
            onSubmit={(ev) => {
              ev.preventDefault();
              review();
            }}
          >
            <TextField
              id="macro-ticket-id"
              label="Ticket ID"
              placeholder="12345"
              inputMode="numeric"
              value={ticketId}
              onChange={setTicketId}
              disabled={locked}
              {...(touched && tid === null ? { error: "Enter the ticket number, digits only." } : {})}
            />
            <TextField
              id="macro-macro-id"
              label="Macro ID"
              placeholder="67890"
              inputMode="numeric"
              value={macroId}
              onChange={setMacroId}
              disabled={locked}
              helper={<>Running a macro can need approval when the <code>mc_outbound_threshold_macros_per_hour</code> policy applies.</>}
              {...(touched && mid === null ? { error: "Enter the macro number, digits only." } : {})}
            />
            {(exec.phase === "idle" || exec.phase === "error") && (
              <Button block type="submit" disabled={!filled}>Review</Button>
            )}
          </form>

          {exec.phase === "confirming" && (
            <div className="k9o-stack">
              <Notice variant="warning" title={`Apply macro ${exec.macroId} to ticket ${exec.ticketId}?`}>
                The macro's actions change the ticket in Zendesk.
              </Notice>
              <div className="k9o-row">
                <Button onClick={() => void run(exec.ticketId, exec.macroId)}>Apply macro</Button>
                <Button variant="ghost" onClick={reset}>Cancel</Button>
              </div>
            </div>
          )}

          {exec.phase === "executing" && <Loading>Applying the macro…</Loading>}

          {exec.phase === "success" && (
            <div className="k9o-stack">
              <Notice variant="success" title="Macro applied">
                Ticket #{exec.ticketId}, macro #{exec.macroId}.
              </Notice>
              {exec.appliedActions.length > 0 && (
                <ul className="k9o-list">
                  {exec.appliedActions.map((a, i) => <li key={i}>{a}</li>)}
                </ul>
              )}
              <div className="k9o-row"><Button variant="secondary" onClick={reset}>Run another</Button></div>
            </div>
          )}

          {exec.phase === "mc_pending" && (
            <div className="k9o-stack">
              <Notice variant="warning" title="Waiting for approval">
                This macro needs approval before it applies. A Warden approves it in the Console.
              </Notice>
              <p className="k9o-page-sub">
                Pending ID <code>{exec.pendingId}</code>. Review it at <code>/maker-checker?source=zendesk&amp;pendingId={exec.pendingId}</code>.
              </p>
              <div className="k9o-row"><Button variant="secondary" onClick={reset}>Run another</Button></div>
            </div>
          )}

          {exec.phase === "error" && (
            <Notice variant="danger" title="Couldn't apply the macro">
              {exec.message}
              {exec.errorCode && <> Code: <code>{exec.errorCode}</code></>}
            </Notice>
          )}
        </div>
      </Panel>
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Keys are manifest.surfaces.console.routes that this page still serves; the Console serves the install route. */
export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions/zendesk/macros": MacroSurface,
};

export type ViewName = "macros";

/** The Console's route, whatever it is, shows the macro surface. */
export function _resolveRoute(_route: string | undefined): { view: ViewName; params: Record<string, string> } {
  return { view: "macros", params: {} };
}

export { MacroSurface };
