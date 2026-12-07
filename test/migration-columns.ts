/**
 * The columns each table has after every migration in migrations/*.up.sql, read from the SQL text. Handles what these
 * migrations use: CREATE TABLE, ALTER TABLE ... ADD COLUMN [IF NOT EXISTS], ALTER TABLE ... RENAME TO, ALTER TABLE ... DROP COLUMN [IF EXISTS], DROP TABLE.
 * Used by the drift guard, which checks that the columns the code writes exist.
 */
import { readdirSync, readFileSync } from "node:fs";

const NOT_COLUMN = /^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT|EXCLUDE)\b/i;

export function migrationColumns(dir = new URL("../migrations/", import.meta.url)): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  const files = readdirSync(dir).filter((f) => f.endsWith(".up.sql")).sort();
  for (const f of files) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/--[^\n]*/g, "");
    for (const stmt of sql.split(";")) {
      const s = stmt.trim();
      let m = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(([\s\S]*)\)$/i.exec(s);
      if (m) {
        const cols = new Set<string>();
        let depth = 0, cur = "";
        const parts: string[] = [];
        for (const ch of m[2]!) {
          if (ch === "(") depth++;
          if (ch === ")") depth--;
          if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
        }
        parts.push(cur);
        for (const p of parts) {
          const first = p.trim().split(/\s+/)[0] ?? "";
          if (first && !NOT_COLUMN.test(first)) cols.add(first);
        }
        tables.set(m[1]!, cols);
        continue;
      }
      m = /^ALTER TABLE (\w+)\s+RENAME TO (\w+)$/i.exec(s);
      if (m) { tables.set(m[2]!, tables.get(m[1]!) ?? new Set()); tables.delete(m[1]!); continue; }
      m = /^ALTER TABLE (\w+)\s+([\s\S]*)$/i.exec(s);
      if (m) {
        for (const add of m[2]!.matchAll(/ADD COLUMN (?:IF NOT EXISTS )?(\w+)/gi)) tables.get(m[1]!)?.add(add[1]!);
        for (const drop of m[2]!.matchAll(/DROP COLUMN (?:IF EXISTS )?(\w+)/gi)) tables.get(m[1]!)?.delete(drop[1]!);
        continue;
      }
      m = /^DROP TABLE (?:IF EXISTS )?(\w+)$/i.exec(s);
      if (m) tables.delete(m[1]!);
    }
  }
  return tables;
}

/**
 * The column sets that can be a conflict target after every migration: each PRIMARY KEY (inline or table-level) and each
 * CREATE UNIQUE INDEX. A writer's `conflictTarget` must equal one of them, or Postgres rejects the upsert.
 */
export function migrationUniqueKeys(dir = new URL("../migrations/", import.meta.url)): Map<string, string[][]> {
  const keys = new Map<string, string[][]>();
  const add = (t: string, cols: string[]) => keys.set(t, [...(keys.get(t) ?? []), cols]);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".up.sql")).sort()) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/--[^\n]*/g, "");
    // A renamed table keeps its keys.
    for (const m of sql.matchAll(/ALTER TABLE (\w+)\s+RENAME TO (\w+)/gi)) {
      keys.set(m[2]!, keys.get(m[1]!) ?? []);
      keys.delete(m[1]!);
    }
    for (const m of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(([\s\S]*?)\n\)\s*;/gi)) {
      const body = m[2]!;
      const table = m[1]!;
      const tableLevel = /PRIMARY KEY\s*\(([^)]*)\)/i.exec(body);
      if (tableLevel) add(table, tableLevel[1]!.split(",").map((c) => c.trim()));
      for (const line of body.split("\n")) {
        const inline = /^\s*(\w+)\s+[\w\[\]() ,']+?\s+PRIMARY KEY\b/i.exec(line);
        if (inline) add(table, [inline[1]!]);
      }
    }
    for (const m of sql.matchAll(/CREATE UNIQUE INDEX (?:IF NOT EXISTS )?\w+\s+ON\s+(\w+)\s*\(([^)]*)\)/gi)) {
      add(m[1]!, m[2]!.split(",").map((c) => c.trim()));
    }
  }
  return keys;
}
