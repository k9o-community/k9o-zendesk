import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const FORBIDDEN = new Set([
  "then",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
  "toJSON",
]);
const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

type Op = { route: string; method: string; operationId: string | null; handle: string | null };

function readOperations(): Op[] {
  const lines = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8").split("\n");
  const ops: Op[] = [];
  let inPaths = false;
  let route = "";
  let current: Op | null = null;
  for (const line of lines) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths && /^\S/.test(line)) inPaths = false;
    if (!inPaths) continue;
    const r = /^ {2}(\/\S*):\s*$/.exec(line);
    if (r) {
      route = r[1]!;
      current = null;
      continue;
    }
    const m = /^ {4}([a-z]+):\s*$/.exec(line);
    if (m && HTTP_METHODS.includes(m[1]!)) {
      current = { route, method: m[1]!, operationId: null, handle: null };
      ops.push(current);
      continue;
    }
    if (!current) continue;
    const id = /^ {6}operationId:\s*(\S+)\s*$/.exec(line);
    if (id) current.operationId = id[1]!;
    const h = /^ {6}x-k9o-method:\s*"?([^"\s]+)"?\s*$/.exec(line);
    if (h) current.handle = h[1]!;
  }
  return ops;
}

describe("handle method names in openapi.yaml", () => {
  const ops = readOperations();

  test("the spec has operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares x-k9o-method as <group>.<verb>", () => {
    for (const op of ops) {
      expect(op.handle, `${op.method.toUpperCase()} ${op.route} has no x-k9o-method`).not.toBeNull();
      expect(NAME.test(op.handle!), `${op.handle} does not match ${NAME}`).toBe(true);
    }
  });

  test("no group or verb is a forbidden property name", () => {
    for (const op of ops) {
      for (const part of (op.handle ?? "").split(".")) {
        expect(FORBIDDEN.has(part), `${op.handle} uses forbidden name ${part}`).toBe(false);
      }
    }
  });

  test("no two operations share a name", () => {
    const seen = new Map<string, string>();
    for (const op of ops) {
      if (!op.handle) continue;
      const prior = seen.get(op.handle);
      expect(prior, `${op.handle} is used by ${prior} and ${op.operationId}`).toBeUndefined();
      seen.set(op.handle, op.operationId ?? `${op.method} ${op.route}`);
    }
  });
});
