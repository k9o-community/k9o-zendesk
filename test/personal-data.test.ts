import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { migrationColumns } from "./migration-columns.ts";

// The allowed sets (the manifest type's PERSONAL_DATA_SUBJECT_KINDS and PERSONAL_DATA_COLUMN_CLASSES).
const KINDS = ["end_user", "member", "contact", "external"];
const CLASSES = ["contact", "content", "identifier", "health", "financial"];
const COVERED_TYPE = /^(jsonb?|inet|cidr|macaddr8?|money)\b/i;

type Entry = {
  table?: string;
  no_personal_data?: true;
  subject_kind?: string;
  subject_column?: string;
  columns?: readonly { name: string; class: string }[];
  reviewed_columns?: readonly { name: string; reason: string }[];
};
const entries = ((manifest as unknown as { personal_data?: readonly Entry[] }).personal_data ?? []) as readonly Entry[];
const tables = manifest.schema?.tables ?? [];
const ddl = migrationColumns();

/** Columns of a covered type (json, jsonb, inet, money) per table after every migration, read from the DDL text. */
function coveredColumns(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".up.sql")).sort()) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/--[^\n]*/g, "");
    for (const m of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(([\s\S]*?)\n\)\s*;/gi)) {
      const set = out.get(m[1]!) ?? new Set<string>();
      for (const line of m[2]!.split("\n")) {
        const t = /^\s*(\w+)\s+(\S+)/.exec(line);
        if (t && COVERED_TYPE.test(t[2]!)) set.add(t[1]!);
      }
      out.set(m[1]!, set);
    }
    for (const m of sql.matchAll(/ALTER TABLE (\w+)\s+ADD COLUMN (?:IF NOT EXISTS )?(\w+)\s+(\S+)/gi)) {
      if (COVERED_TYPE.test(m[3]!)) (out.get(m[1]!) ?? out.set(m[1]!, new Set()).get(m[1]!)!).add(m[2]!);
    }
  }
  for (const [t, set] of out) for (const c of [...set]) if (!ddl.get(t)?.has(c)) set.delete(c);
  return out;
}

describe("personal data declaration", () => {
  test("every table in schema.tables has exactly one personal_data entry", () => {
    for (const t of tables) expect(entries.filter((e) => e.table === t)).toHaveLength(1);
  });

  test("every entry names a table in schema.tables, and the migrations create it", () => {
    for (const e of entries) {
      expect(typeof e.table).toBe("string");
      expect(tables).toContain(e.table!);
      expect(ddl.has(e.table!)).toBe(true);
    }
    expect(entries.length).toBe(tables.length);
  });

  test("every table in schema.tables is created by a migration, and no migration-created table is left out", () => {
    expect([...ddl.keys()].sort()).toEqual([...tables].sort());
  });

  test("a no_personal_data entry carries no columns, no subject kind and no subject column", () => {
    for (const e of entries.filter((x) => x.no_personal_data === true)) {
      expect(e.columns).toBeUndefined();
      expect(e.subject_kind).toBeUndefined();
      expect(e.subject_column).toBeUndefined();
    }
  });

  test("any other entry has an allowed subject kind, a subject column among its declared columns, and allowed classes", () => {
    for (const e of entries.filter((x) => x.no_personal_data !== true)) {
      expect(KINDS).toContain(e.subject_kind!);
      expect(e.columns!.length).toBeGreaterThan(0);
      for (const c of e.columns!) expect(CLASSES).toContain(c.class);
      if (e.subject_kind !== "external") {
        expect(typeof e.subject_column).toBe("string");
        expect(e.columns!.map((c) => c.name)).toContain(e.subject_column!);
      }
      // No declared kind here has an erase route: this extension declares none.
      expect(e.subject_kind).not.toBe("external");
    }
  });

  test("each declared and reviewed column exists in its table's migration DDL, once", () => {
    for (const e of entries) {
      const have = ddl.get(e.table!);
      expect(have).toBeDefined();
      const names = [...(e.columns ?? []).map((c) => c.name), ...(e.reviewed_columns ?? []).map((c) => c.name)];
      for (const n of names) expect(have!.has(n)).toBe(true);
      expect(new Set(names).size).toBe(names.length);
      for (const r of e.reviewed_columns ?? []) {
        expect(r.reason.length).toBeGreaterThan(0);
        expect(r.reason.length).toBeLessThanOrEqual(200);
      }
    }
  });

  test("every column of a covered type (json, jsonb, inet, money) is declared or reviewed with a reason", () => {
    for (const [table, cols] of coveredColumns()) {
      const e = entries.find((x) => x.table === table);
      if (e === undefined) continue;
      const handled = new Set([...(e.columns ?? []).map((c) => c.name), ...(e.reviewed_columns ?? []).map((c) => c.name)]);
      for (const c of cols) expect(handled.has(c)).toBe(true);
    }
  });

  test("every person table is keyed by an email column (kind contact); Zendesk's user id is an identifier, never a subject", () => {
    const kinded = entries.filter((x) => x.subject_kind !== undefined);
    expect(kinded.map((x) => `${x.table}:${x.subject_column}`).sort()).toEqual([
      "zendesk_comments:author_email",
      "zendesk_ticket_people:email",
      "zendesk_users:email",
    ]);
    for (const e of kinded) {
      expect(e.subject_kind).toBe("contact");
      expect(e.columns!.find((c) => c.name === e.subject_column)!.class).toBe("contact");
      for (const c of e.columns!) if (/_id$/.test(c.name)) expect(c.class).toBe("identifier");
    }
  });

  test("tickets carry no person column; the people are rows of zendesk_ticket_people (ticket, role, email)", () => {
    const cols = ddl.get("zendesk_tickets")!;
    for (const c of ["requester_id", "assignee_id", "email"]) expect(cols.has(c), c).toBe(false);
    expect([...ddl.get("zendesk_ticket_people")!].sort()).toEqual(["email", "role", "subdomain", "ticket_id"]);
  });

  test("the event ledger keeps no user id, and the sync-state table and its route are gone", () => {
    expect(ddl.get("zendesk_events")!.has("user_id")).toBe(false);
    expect(ddl.has("zendesk_sync_state")).toBe(false);
    expect(tables).not.toContain("zendesk_sync_state");
    expect(manifest.external_endpoints ?? []).toEqual([]);
    expect(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8")).not.toContain("/sync/status");
    expect(readFileSync(new URL("../function/main.ts", import.meta.url), "utf8")).not.toMatch(/registerBff|sync\/status/);
  });

  test("tables create is not granted", () => {
    expect(manifest.permissions.some((p) => p.domain === "tables" && p.action === "create")).toBe(false);
  });
});

describe("runtime_api", () => {
  test("the built manifest declares no prefix (the platform fixes the mount)", () => {
    expect(JSON.stringify(manifest.surfaces?.runtime_api)).not.toContain('"prefix"');
    expect(JSON.stringify(manifest)).not.toContain('"prefix"');
  });
});
