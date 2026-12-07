import { describe, expect, test } from "bun:test";
import { ingestDelivery, ledgerPayload, rowWithKey, type IngestTables } from "../src/ingest.ts";
import { sha256Hex } from "../src/webhook.ts";

type Row = Record<string, unknown>;

/** In-memory `tables` honouring the conflict target, with an injectable failure. */
function fakeTables(opts: { failOn?: string; ignoreFilter?: boolean } = {}) {
  const store = new Map<string, Row[]>();
  const calls: string[] = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      calls.push(name);
      if (opts.failOn === name) throw new Error(`boom:${name}`);
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      const all = store.get(name) ?? [];
      const rows = opts.ignoreFilter ? [...all] : all.filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows };
    },
  };
  return { tables, store, calls };
}

const mk = (obj: unknown, deliveryId = "d1") => {
  const body = JSON.stringify(obj);
  return { deliveryId, body, json: obj };
};

const ticketEvent = {
  type: "ticket.created",
  ticket: {
    id: 11, external_id: "x1", status: "open", priority: "high", type: "incident", subject: "S",
    url: "https://acme.zendesk.com/api/v2/tickets/11.json",
    requester: { id: 5, email: " Req@Acme.Example " }, assignee_id: 6, assignee_email: "Agent@Acme.Example", organization_id: 7, tags: ["a", "b"],
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
  },
};

describe("ingestDelivery", () => {
  test("applies a ticket event: entity row then ledger row, ledger last, keyed on sha256 of raw body", async () => {
    const { tables, store, calls } = fakeTables();
    const d = mk(ticketEvent);
    const key = `sha256:${await sha256Hex(d.body)}`;
    const r = await ingestDelivery(d, tables, { nowMs: 1_700_000_000_000 });
    expect(r).toEqual({ status: "applied", eventId: key, eventType: "ticket.created", tablesWritten: ["zendesk_tickets", "zendesk_ticket_people", "zendesk_events"] });
    expect(calls).toEqual(["zendesk_tickets", "zendesk_ticket_people", "zendesk_ticket_people", "zendesk_events"]);
    expect(store.get("zendesk_tickets")?.[0]).toMatchObject({
      subdomain: "acme", ticket_id: 11, status: "open", tags: ["a", "b"],
      created_at_seconds: 1767225600, last_event_at_ms: 1_700_000_000_000,
    });
    expect(store.get("zendesk_events")?.[0]).toMatchObject({
      webhook_id: key, event_type: "ticket.created", subdomain: "acme", ticket_id: 11, ticket_status: "open", received_at_ms: 1_700_000_000_000,
    });
    expect(store.get("zendesk_events")?.[0]).not.toHaveProperty("user_id");
  });

  test("a ticket row carries no person column; its requester and assignee are rows of zendesk_ticket_people with a normalised email", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(mk(ticketEvent), tables);
    const t = store.get("zendesk_tickets")![0]!;
    expect(t).not.toHaveProperty("requester_id");
    expect(t).not.toHaveProperty("assignee_id");
    expect(store.get("zendesk_ticket_people")).toEqual([
      { subdomain: "acme", ticket_id: 11, role: "requester", email: "req@acme.example" },
      { subdomain: "acme", ticket_id: 11, role: "assignee", email: "agent@acme.example" },
    ]);
  });

  test("a person with no email in the body leaves no trace: no people row, no id", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(mk({ type: "ticket.updated", ticket: { id: 12, requester_id: 5, assignee_id: 6, status: "open", url: "https://acme.zendesk.com/x" } }), tables);
    expect(store.get("zendesk_ticket_people")).toBeUndefined();
    expect(JSON.stringify(store.get("zendesk_tickets"))).not.toMatch(/requester|assignee/);
  });

  test("a changed assignee replaces the assignee row of that ticket", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(mk(ticketEvent), tables);
    await ingestDelivery(mk({ type: "ticket.updated", ticket: { ...ticketEvent.ticket, assignee_email: "NEW@acme.example" } }), tables);
    expect(store.get("zendesk_ticket_people")!.filter((r) => r["role"] === "assignee")).toEqual([{ subdomain: "acme", ticket_id: 11, role: "assignee", email: "new@acme.example" }]);
  });

  test("a comment keeps its author's email (normalised) and id; without an email it keeps neither", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(mk({ type: "comment.created", ticket: { id: 11 }, comment: { id: 1, author_id: 21, author: { email: " A@X.CO " }, body: "hi", public: true } }), tables);
    await ingestDelivery(mk({ type: "comment.created", ticket: { id: 11 }, comment: { id: 2, author_id: 22, body: "yo", public: true } }), tables);
    const rows = store.get("zendesk_comments")!;
    expect(rows[0]).toMatchObject({ author_email: "a@x.co", author_id: 21 });
    expect(rows[1]).toMatchObject({ author_email: null, author_id: 0 });
  });

  test("user, organization and comment events land in their own tables", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(mk({ type: "user.updated", user: { id: 21, name: "U", email: "u@x.co", role: "agent", organization_id: 7, active: true } }), tables);
    await ingestDelivery(mk({ type: "organization.created", organization: { id: 7, name: "Org", domain_names: ["x.co"], tags: ["t"], notes: "n", details: "d" } }), tables);
    await ingestDelivery(mk({ type: "comment.created", ticket: { id: 11 }, comment: { id: 900, author_id: 21, author_email: "U@x.co", body: "hi", html_body: "<p>hi</p>", public: true } }), tables);
    expect(store.get("zendesk_users")?.[0]).toMatchObject({ subdomain: "", user_id: 21, email: "u@x.co", active: true });
    expect(store.get("zendesk_organizations")?.[0]).toMatchObject({ organization_id: 7, domain_names: ["x.co"], tags: ["t"] });
    expect(store.get("zendesk_comments")?.[0]).toMatchObject({ ticket_id: 11, comment_id: 900, public: true, author_email: "u@x.co", author_id: 21 });
    expect(store.get("zendesk_events")?.length).toBe(3);
  });

  test("an internal comment is not materialised unless the flag is on; the ledger row is still written", async () => {
    const ev = { type: "comment.created", ticket: { id: 11 }, comment: { id: 901, public: false, body: "secret" } };
    const off = fakeTables();
    await ingestDelivery(mk(ev), off.tables);
    expect(off.store.get("zendesk_comments")).toBeUndefined();
    expect(off.store.get("zendesk_events")?.length).toBe(1);
    const on = fakeTables();
    await ingestDelivery(mk(ev), on.tables, { internalCommentsEnabled: true });
    expect(on.store.get("zendesk_comments")?.length).toBe(1);
  });

  test("the same signed body twice (different gateway deliveryId) has one effect", async () => {
    const { tables, store } = fakeTables();
    const first = await ingestDelivery(mk(ticketEvent, "d1"), tables);
    const second = await ingestDelivery(mk(ticketEvent, "d2-different"), tables);
    expect(first.status).toBe("applied");
    expect(second).toMatchObject({ status: "duplicate" });
    expect(store.get("zendesk_tickets")?.length).toBe(1);
    expect(store.get("zendesk_events")?.length).toBe(1);
  });

  test("a gateway that ignores the query filter: a new event is applied, not reported duplicate", async () => {
    const { tables, store } = fakeTables({ ignoreFilter: true });
    store.set("zendesk_events", [{ webhook_id: "sha256:other-event" }]);
    const r = await ingestDelivery(mk(ticketEvent), tables);
    expect(r.status).toBe("applied");
    expect(store.get("zendesk_tickets")?.length).toBe(1);
    expect(store.get("zendesk_events")?.length).toBe(2);
  });

  test("a gateway that ignores the query filter: duplicate only when the key is among the returned rows", async () => {
    const { tables, store } = fakeTables({ ignoreFilter: true });
    store.set("zendesk_events", [{ webhook_id: "sha256:other-event" }]);
    expect((await ingestDelivery(mk(ticketEvent), tables)).status).toBe("applied");
    expect((await ingestDelivery(mk(ticketEvent, "d2"), tables)).status).toBe("duplicate");
    expect(store.get("zendesk_tickets")?.length).toBe(1);
  });

  test("rowWithKey requires every filter column to match", () => {
    expect(rowWithKey([{ a: 1, b: 2 }], { a: 1, b: 3 })).toBeUndefined();
    expect(rowWithKey([{ a: 0 }, { a: 1, b: 2 }], { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
  });

  test("a failure on the ledger write leaves no ledger row, so the retry re-applies and completes", async () => {
    const failing = fakeTables({ failOn: "zendesk_events" });
    await expect(ingestDelivery(mk(ticketEvent), failing.tables)).rejects.toThrow("boom:zendesk_events");
    expect(failing.store.get("zendesk_events")).toBeUndefined();
    expect(failing.store.get("zendesk_tickets")?.length).toBe(1);

    const retry = fakeTables();
    retry.store.set("zendesk_tickets", failing.store.get("zendesk_tickets") ?? []);
    const r = await ingestDelivery(mk(ticketEvent), retry.tables);
    expect(r.status).toBe("applied");
    expect(retry.store.get("zendesk_tickets")?.length).toBe(1);
    expect(retry.store.get("zendesk_events")?.length).toBe(1);
  });

  test("an unknown event type is ledgered as unknown with no entity row", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(mk({ type: "user.deleted", user: { id: 3 } }), tables);
    expect(r).toMatchObject({ status: "applied", eventType: "unknown", tablesWritten: ["zendesk_events"] });
    expect(store.get("zendesk_users")).toBeUndefined();
    expect(store.get("zendesk_events")?.[0]).toMatchObject({ event_type: "unknown" });
  });

  test("a signed body that is not a JSON object is acknowledged and ignored, never thrown", async () => {
    const { tables, calls } = fakeTables();
    expect(await ingestDelivery({ deliveryId: "d", body: "not json" }, tables)).toEqual({ status: "ignored", reason: "body is not a JSON object" });
    expect(await ingestDelivery({ deliveryId: "d", body: "[1,2]", json: [1, 2] }, tables)).toMatchObject({ status: "ignored" });
    expect(calls).toEqual([]);
  });

  test("a body with no url has the empty subdomain: applies, writes entity rows, ledger last, never throws", async () => {
    const none = fakeTables();
    const noUrl = { ...ticketEvent, ticket: { ...ticketEvent.ticket, url: undefined } };
    const r = await ingestDelivery(mk(noUrl), none.tables);
    expect(r).toMatchObject({ status: "applied", tablesWritten: ["zendesk_tickets", "zendesk_ticket_people", "zendesk_events"] });
    expect(none.calls).toEqual(["zendesk_tickets", "zendesk_ticket_people", "zendesk_ticket_people", "zendesk_events"]);
    expect(none.store.get("zendesk_tickets")?.[0]).toMatchObject({ subdomain: "", ticket_id: 11 });
  });

  test("the subdomain is taken from a https://<sub>.zendesk.com url in the payload, validated", async () => {
    const good = fakeTables();
    await ingestDelivery(mk({ ...ticketEvent, ticket: { ...ticketEvent.ticket, url: "https://Acme-1.zendesk.com/api/v2/tickets/11.json" } }), good.tables);
    expect(good.store.get("zendesk_tickets")?.[0]).toMatchObject({ subdomain: "acme-1" });
    expect(good.store.get("zendesk_events")?.[0]).toMatchObject({ subdomain: "acme-1" });
    for (const url of ["http://x.zendesk.com/a", "https://x.zendesk.com.evil.com/a", "https://-x.zendesk.com/a", "garbage"]) {
      const bad = fakeTables();
      await ingestDelivery(mk({ ...ticketEvent, ticket: { ...ticketEvent.ticket, url } }), bad.tables);
      expect(bad.store.get("zendesk_tickets")?.[0]).toMatchObject({ subdomain: "" });
    }
  });

  test("the subdomain comes from the payload url; the ticket row names it", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(mk({ ...ticketEvent, ticket: { ...ticketEvent.ticket, url: "https://other.zendesk.com/a" } }), tables);
    expect(store.get("zendesk_tickets")?.[0]).toMatchObject({ subdomain: "other" });
  });

  test("ledgerPayload keeps exactly type, ticket id and organization id (no user id)", () => {
    expect(Object.keys(ledgerPayload(ticketEvent)).sort()).toEqual(["organization_id", "ticket_id", "type"]);
    expect(ledgerPayload(ticketEvent)).toEqual({ type: "ticket.created", ticket_id: 11, organization_id: null });
    expect(ledgerPayload({ type: 5, ticket: "x", user: { id: {} } })).toEqual({ type: null, ticket_id: null, organization_id: null });
  });

  test("the ledger row contains none of the delivery content (internal comment, subject, email)", async () => {
    const SECRET = "ZZ-SECRET-9f3a";
    const ev = {
      type: "comment.created",
      ticket: { id: 11, subject: `subj ${SECRET}` },
      user: { id: 21, email: `${SECRET}@x.co`, name: SECRET },
      comment: { id: 901, public: false, body: `internal ${SECRET}`, html_body: `<p>${SECRET}</p>` },
    };
    const { tables, store } = fakeTables();
    await ingestDelivery(mk(ev), tables);
    expect(JSON.stringify(store.get("zendesk_events"))).not.toContain(SECRET);
    expect(JSON.stringify(store.get("zendesk_comments") ?? [])).not.toContain(SECRET);
    expect(store.get("zendesk_events")?.[0]?.["payload"]).toEqual({ type: "comment.created", ticket_id: 11, organization_id: null });
  });

  test("reads no secret: only this repo's zendesk_* tables are touched", async () => {
    const { tables, calls } = fakeTables();
    await ingestDelivery(mk(ticketEvent), tables);
    await ingestDelivery(mk({ type: "ping" }), tables);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.startsWith("zendesk_"))).toBe(true);
  });
});
