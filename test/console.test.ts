import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import {
  CONSOLE_ROUTES_MAP,
  _parseId,
  _resolveRoute,
} from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";

describe("k9o-zendesk console", () => {
  test("CONSOLE_ROUTES_MAP keys are all declared by the manifest (the install route is the Console's)", () => {
    const console_ = manifest.surfaces?.console as Record<string, unknown> | null;
    const routes = (console_?.["routes"] as string[]).slice().sort();
    for (const key of Object.keys(CONSOLE_ROUTES_MAP)) expect(routes).toContain(key);
    expect(Object.keys(CONSOLE_ROUTES_MAP)).not.toContain("/extensions-admin/zendesk/install");
    expect(routes).not.toContain("/extensions-admin/zendesk/subdomains/:subdomain/state");
    expect(routes).toContain("/extensions/zendesk/macros");
  });

  test("every route value is a component", () => {
    for (const component of Object.values(CONSOLE_ROUTES_MAP)) {
      expect(typeof component).toBe("function");
      expect(component.name.length).toBeGreaterThan(0);
    }
  });

  test("manifest.surfaces.console declares the iframe path", () => {
    const console_ = manifest.surfaces?.console as Record<string, unknown> | null;
    expect(console_?.["iframe_path"]).toBe("iframe/console/index.html");
    expect(console_?.["bundle"]).toBe("./dist/console.js");
  });
});

describe("helpers", () => {
  test("_parseId accepts whole positive numbers only", () => {
    expect(_parseId(" 12345 ")).toBe(12345);
    for (const bad of ["", "0", "-3", "1.5", "12a", "1e3"]) expect(_parseId(bad)).toBeNull();
  });
});

describe("_resolveRoute: the macro surface is the only view", () => {
  test("every route, present or not, is the macros page", () => {
    for (const r of [undefined, "", "/", "install", "macros", "accounts/acme/state", "subdomains/acme/state", "nope/x"]) {
      expect(_resolveRoute(r)).toEqual({ view: "macros", params: {} });
    }
  });
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost: Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("reads the route from the context and tells subscribers when a later context changes it", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    expect(host.route()).toBe("");
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "macros" } });
    expect((await host.whenReady()).route).toBe("macros");
    expect(host.route()).toBe("macros");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "macros" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "accounts/acme/state" } });
    expect(seen).toEqual(["macros", "accounts/acme/state"]);
    expect(sent.filter((s) => (s.msg as { type: string }).type === "k9o:ext:ack")).toHaveLength(3);
  });

  test("an absent or non-string route is an empty route", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    expect((await host.whenReady()).route).toBe("");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: 5 } });
    expect(host.route()).toBe("");
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/some/path");
    const req = sent.at(-1)!.msg.payload as { requestId: string };
    expect(req.requestId.startsWith("zendesk-api_")).toBe(true);
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: req.requestId, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("POST", "/some/path", {});
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down" } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down" });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

