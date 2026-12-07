import { describe, expect, test } from "bun:test";
import { extractUserRow, type NormalisedEvent } from "../src/webhook.ts";
import { ingestDelivery, type IngestTables } from "../src/ingest.ts";

// Every path that stores an email address stores it trimmed and lower-cased, so an erasure that looks it up finds it.
const RAW = "  Alice.Doe@ACME.Example  ";
const NORM = "alice.doe@acme.example";

describe("email normalisation: zendesk_users.email is stored trimmed and lower-cased", () => {
  test("extractUserRow normalises the email", () => {
    const ev = { eventType: "user.updated", subdomain: "acme", receivedAtMs: 1, payload: { user: { id: 5, name: "Alice", email: RAW } } } as unknown as NormalisedEvent;
    expect(extractUserRow(ev)!.email).toBe(NORM);
  });

  test("a delivered user event is stored with the normalised email", async () => {
    const stored: Array<{ table: string; row: Record<string, unknown> }> = [];
    const tables: IngestTables = {
      async upsert(table, row) { stored.push({ table, row: row as Record<string, unknown> }); return { rowCount: 1 }; },
      async query() { return { rows: [] }; },
    };
    const body = { type: "user.updated", user: { id: 5, name: "Alice", email: RAW, role: "end-user", organization_id: 7, active: true } };
    await ingestDelivery({ deliveryId: "d1", body: JSON.stringify(body), json: body }, tables);
    expect(stored.find((s) => s.table === "zendesk_users")!.row["email"]).toBe(NORM);
  });
});
