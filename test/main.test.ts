import { describe, expect, test, beforeEach } from "bun:test";
import { manifest } from "../manifest.ts";
import {
  installStart,
  installComplete,
  uninstall,
  handleWebhook,
  processEvent,
  normaliseWebhook,
  handleTicketsCreate,
  handleTicketsUpdate,
  handleTicketsAddComment,
  handleMacrosExecute,
  handleSyncStatus,
  type InstallStartPayload,
} from "../src/main.ts";
import * as main from "../src/main.ts";
import {
  authorizationUrl,
  type OAuthConfig,
} from "../src/oauth.ts";
import {
  extractTicketRow,
  extractUserRow,
  extractOrgRow,
  extractCommentRow,
  sha256Hex,
  type NormalisedEvent,
} from "../src/webhook.ts";
import {
  createTicket,
  updateTicket,
  executeMacro,
  readSyncState,
  type TokenCipher,
} from "../src/outbound.ts";
import {
  emitInstallCompleted,
} from "../src/audit.ts";
import {
  ZENDESK_ERROR_CODES,
  ZENDESK_ERROR_META,
  ZendeskError,
  type ZendeskErrorCode,
} from "../src/errors.ts";
import { createExtensionClient } from "@k9o/extension-runtime";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const TEST_CTX = {
  pluginToken: "tok_test_zendesk",
  baseUrl: "https://api.k9o.test/v2",
  projectId: "proj_test_zendesk",
  projectSlug: "test-zendesk",
  extensionSlug: "k9o-zendesk",
} as const;

const TEST_SUBDOMAIN = "acme";

const TEST_OAUTH_CONFIG: OAuthConfig = {
  clientId: "zd-client-id-test",
  clientSecret: "zd-client-secret-test",
  redirectUri: "https://api.k9o.io/v2/projects/proj_test/extensions/k9o-zendesk/oauth/callback",
  scopes: ["read", "write"],
  subdomain: TEST_SUBDOMAIN,
};

const TEST_SIGNING_SECRET = "zd-signing-secret-cafebabe-1234567890"; // only to prove nothing reads it

// ---------------------------------------------------------------------------
// Mock fetch factory
// ---------------------------------------------------------------------------

function makeZendeskFetch(opts: {
  tokenStatus?: number;
  tokenBody?: object;
} = {}): {
  fetchFn: typeof globalThis.fetch;
  calls: { url: string; body: unknown; headers: Record<string, string> }[];
} {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  let kiboEncrypts = 0;

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    let body: unknown;
    if (init?.body) {
      const raw = String(init.body);
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, body, headers });

    if (url.includes("/kibo/encrypt")) {
      kiboEncrypts++;
      return new Response(
        JSON.stringify({
          data: { ciphertext: `ct_${kiboEncrypts}`, keyId: "key_zd" },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/kibo/decrypt")) {
      return new Response(
        JSON.stringify({
          data: { plaintext: btoa(TEST_SIGNING_SECRET) },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/egress") || url.includes("/oauth/tokens")) {
      return new Response(
        JSON.stringify(
          opts.tokenBody ?? {
            access_token: "ze-test-token",
            token_type: "Bearer",
            scope: "read write",
          },
        ),
        { status: opts.tokenStatus ?? 200 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  return { fetchFn: fetchFn as typeof globalThis.fetch, calls };
}

// ---------------------------------------------------------------------------
// HMAC helper — produces base64 HMAC-SHA256 over {timestamp}{rawBody}
// ---------------------------------------------------------------------------

async function signZendeskPayload(secret: string, timestamp: string, rawBody: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const baseString = `${timestamp}${rawBody}`;
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(baseString));
  const bytes = new Uint8Array(sig);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

beforeEach(() => { uninstall(); });

// ---------------------------------------------------------------------------
// 1. Manifest tests (5)
// ---------------------------------------------------------------------------

describe("k9o-zendesk manifest", () => {
  test("slug is 'zendesk'", () => {
    expect(manifest.slug).toBe("zendesk");
  });

  test("attribution.built_by is 'kilimanjaro'", () => {
    expect(manifest.attribution?.built_by).toBe("kilimanjaro");
  });

  test("declares schema with 6 owned tables", () => {
    expect(manifest.schema?.tables).toHaveLength(6);
    expect(manifest.schema?.tables).toContain("zendesk_events");
    expect(manifest.schema?.tables).toContain("zendesk_tickets");
    expect(manifest.schema?.tables).toContain("zendesk_users");
    expect(manifest.schema?.tables).toContain("zendesk_organizations");
    expect(manifest.schema?.tables).toContain("zendesk_comments");
    expect(manifest.schema?.tables).toContain("zendesk_ticket_people");
    expect(manifest.schema?.tables).not.toContain("zendesk_sync_state");
  });

  test("no pricing block is declared (a flat_rate must be above zero; free at launch, as the signed stripe manifest)", () => {
    expect(manifest.pricing).toBeUndefined();
  });

  test("webhook_ingress declared (gateway verifies); no hooks (no runtime_api.function)", () => {
    const m = manifest as Record<string, unknown>;
    const ingress = m["webhook_ingress"] as Array<Record<string, unknown>>;
    expect(ingress).toHaveLength(1);
    expect(ingress[0]).toEqual({
      path: "/zendesk",
      signature_scheme: "zendesk-hmac-sha256",
      signature_header: "X-Zendesk-Webhook-Signature",
      timestamp_header: "X-Zendesk-Webhook-Signature-Timestamp",
      signing_secret_ref: "kibo://webhook-secrets/zendesk",
      replay_protection_window_secs: 300,
      enabled: true,
    });
    expect(m["hooks"]).toBeUndefined();
  });

  test("surfaces.console declares bundle path and background_logic uses wasm runtime", () => {
    const console_ = manifest.surfaces?.console as Record<string, unknown> | null;
    expect(console_).not.toBeNull();
    expect(console_?.["bundle"]).toBe("./dist/console.js");
    expect(manifest.surfaces?.background_logic?.runtime_tier).toBe("wasm");
  });
});

// ---------------------------------------------------------------------------
// 2. authorizationUrl tests (3)
// ---------------------------------------------------------------------------

describe("k9o-zendesk authorizationUrl", () => {
  test("includes subdomain in authorize URL host", () => {
    const url = authorizationUrl(TEST_OAUTH_CONFIG, "state-abc");
    expect(url).toContain("acme.zendesk.com/oauth/authorizations/new");
  });

  test("includes client_id and state in query params", () => {
    const url = authorizationUrl(TEST_OAUTH_CONFIG, "state-xyz");
    expect(url).toContain("client_id=zd-client-id-test");
    expect(url).toContain("state=state-xyz");
  });

  test("includes space-separated scopes in query string", () => {
    const url = authorizationUrl(TEST_OAUTH_CONFIG, "s");
    // URLSearchParams encodes space as +
    expect(url).toContain("scope=read+write");
  });
});

// ---------------------------------------------------------------------------
// 3. installStart tests (4)
// ---------------------------------------------------------------------------

describe("k9o-zendesk installStart", () => {
  function makePayload(): InstallStartPayload {
    return {
      config: {
        ZENDESK_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
        ZENDESK_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
        ZENDESK_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
        ZENDESK_SUBDOMAIN: TEST_OAUTH_CONFIG.subdomain,
        ZENDESK_SCOPES: TEST_OAUTH_CONFIG.scopes,
      },
      state: "state-test-001",
    };
  }

  test("returns subdomain-specific authorize URL", async () => {
    const { fetchFn, calls } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    const result = await installStart(makePayload(), client);

    expect(result.authorizationUrl).toContain("acme.zendesk.com/oauth/authorizations/new");
    expect(result.authorizationUrl).toContain("state=state-test-001");

    // No signing secret is encrypted at install: the gateway holds it.
    expect(calls.some((c) => String(c.url).includes("/kibo/encrypt"))).toBe(false);
  });

  test("throws when ZENDESK_CLIENT_ID is missing", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const payload = makePayload();
    payload.config.ZENDESK_CLIENT_ID = "";
    await expect(installStart(payload, client)).rejects.toThrow("ZENDESK_CLIENT_ID is required");
  });

  test("throws when ZENDESK_SUBDOMAIN is missing", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const payload = makePayload();
    payload.config.ZENDESK_SUBDOMAIN = "";
    await expect(installStart(payload, client)).rejects.toThrow("ZENDESK_SUBDOMAIN is required");
  });

  test("throws when ZENDESK_SCOPES is empty", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const payload = makePayload();
    payload.config.ZENDESK_SCOPES = [];
    await expect(installStart(payload, client)).rejects.toThrow("at least one scope");
  });
});

// ---------------------------------------------------------------------------
// 4. installComplete tests (3)
// ---------------------------------------------------------------------------

describe("k9o-zendesk installComplete", () => {
  async function doInstallStart(client: ReturnType<typeof createExtensionClient>) {
    await installStart(
      {
        config: {
          ZENDESK_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          ZENDESK_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          ZENDESK_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          ZENDESK_SUBDOMAIN: TEST_OAUTH_CONFIG.subdomain,
            ZENDESK_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      client,
    );
  }

  test("exchanges code and returns installed=true with scope and subdomain", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    await doInstallStart(client);
    const result = await installComplete({ code: "auth-code-test", state: "s" }, client);

    expect(result.installed).toBe(true);
    expect(result.scope).toBe("read write");
    expect(result.subdomain).toBe(TEST_SUBDOMAIN);
  });

  test("produces 1 kibo.encrypt call total (access token only; no signing secret)", async () => {
    const { fetchFn, calls } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    await doInstallStart(client);
    await installComplete({ code: "auth-code-test", state: "s" }, client);

    const encryptCalls = calls.filter((c) => String(c.url).includes("/kibo/encrypt"));
    expect(encryptCalls).toHaveLength(1);
  });

  test("throws if called before installStart", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(installComplete({ code: "x", state: "s" }, client)).rejects.toThrow(
      "installStart must be called first",
    );
  });
});

// ---------------------------------------------------------------------------
// 6. normaliseWebhook tests (4)
// ---------------------------------------------------------------------------

describe("k9o-zendesk normaliseWebhook", () => {
  test("ticket.created event → eventType='ticket.created' with ticketId extracted", () => {
    const ev = normaliseWebhook(
      "wh-uuid-001",
      { type: "ticket.created", ticket: { id: 42, status: "new" } },
      TEST_SUBDOMAIN,
    );
    expect(ev.eventType).toBe("ticket.created");
    expect(ev.ticketId).toBe(42);
    expect(ev.ticketStatus).toBe("new");
    expect(ev.webhookId).toBe("wh-uuid-001");
    expect(ev.subdomain).toBe(TEST_SUBDOMAIN);
  });

  test("user.updated event → eventType='user.updated' with userId extracted", () => {
    const ev = normaliseWebhook(
      "wh-uuid-002",
      { type: "user.updated", user: { id: 100 } },
      TEST_SUBDOMAIN,
    );
    expect(ev.eventType).toBe("user.updated");
    expect(ev.userId).toBe(100);
  });

  test("unknown type → eventType='unknown'", () => {
    const ev = normaliseWebhook("wh-uuid-003", { type: "something.weird" }, TEST_SUBDOMAIN);
    expect(ev.eventType).toBe("unknown");
  });

  test("ping event → eventType='ping'", () => {
    const ev = normaliseWebhook("wh-uuid-004", { type: "ping" }, TEST_SUBDOMAIN);
    expect(ev.eventType).toBe("ping");
    expect(ev.ticketId).toBe(0);
    expect(ev.userId).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 7. Entity extractors tests (4)
// ---------------------------------------------------------------------------

const TICKET_EVENT: NormalisedEvent = {
  eventType: "ticket.created",
  webhookId: "wh-ticket-001",
  ticketId: 42,
  ticketStatus: "new",
  userId: 0,
  organizationId: 0,
  subdomain: TEST_SUBDOMAIN,
  payload: {
    type: "ticket.created",
    ticket: {
      id: 42,
      external_id: "ext-42",
      status: "new",
      priority: "normal",
      type: "incident",
      subject: "Login broken",
      requester: { id: 101, email: "  Req@Acme.Example " },
      assignee_id: 201,
      assignee_email: "agent@acme.example",
      organization_id: 301,
      tags: ["urgent", "login"],
      created_at: "2026-05-16T08:00:00Z",
      updated_at: "2026-05-16T09:00:00Z",
    },
  },
  receivedAtMs: 1716000000000,
};

const USER_EVENT: NormalisedEvent = {
  eventType: "user.created",
  webhookId: "wh-user-001",
  ticketId: 0,
  ticketStatus: "",
  userId: 100,
  organizationId: 0,
  subdomain: TEST_SUBDOMAIN,
  payload: {
    type: "user.created",
    user: {
      id: 100,
      external_id: "ext-user-100",
      name: "Alice Smith",
      email: "alice@acme.example",
      role: "agent",
      organization_id: 301,
      active: true,
    },
  },
  receivedAtMs: 1716000001000,
};

describe("k9o-zendesk entity extractors", () => {
  test("extractTicketRow populates all fields from a ticket.created event", () => {
    const row = extractTicketRow(TICKET_EVENT);
    expect(row).not.toBeNull();
    expect(row?.ticketId).toBe(42);
    expect(row?.externalId).toBe("ext-42");
    expect(row?.status).toBe("new");
    expect(row?.priority).toBe("normal");
    expect(row?.subject).toBe("Login broken");
    expect(row?.people).toEqual([{ role: "requester", email: "req@acme.example" }, { role: "assignee", email: "agent@acme.example" }]);
    expect(row).not.toHaveProperty("requesterId");
    expect(row).not.toHaveProperty("assigneeId");
    expect(row?.organizationId).toBe(301);
    expect(row?.tags).toEqual(["urgent", "login"]);
    expect(row?.createdAtSeconds).toBeGreaterThan(0);
    expect(row?.subdomain).toBe(TEST_SUBDOMAIN);
  });

  test("extractTicketRow returns null for a user.* event", () => {
    expect(extractTicketRow(USER_EVENT)).toBeNull();
  });

  test("extractUserRow populates all fields from a user.created event", () => {
    const row = extractUserRow(USER_EVENT);
    expect(row).not.toBeNull();
    expect(row?.userId).toBe(100);
    expect(row?.externalId).toBe("ext-user-100");
    expect(row?.name).toBe("Alice Smith");
    expect(row?.email).toBe("alice@acme.example");
    expect(row?.role).toBe("agent");
    expect(row?.organizationId).toBe(301);
    expect(row?.active).toBe(true);
    expect(row?.subdomain).toBe(TEST_SUBDOMAIN);
  });

  test("extractUserRow returns null for a ticket.* event", () => {
    expect(extractUserRow(TICKET_EVENT)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 8. processEvent tests (2)
// ---------------------------------------------------------------------------

describe("k9o-zendesk processEvent", () => {
  test("returns non-null ticketRow and null userRow for a ticket event", () => {
    const out = processEvent(TICKET_EVENT, TICKET_EVENT.payload);
    expect(out.rawRow).toBe(TICKET_EVENT);
    expect(out.ticketRow).not.toBeNull();
    expect(out.ticketRow?.ticketId).toBe(42);
    expect(out.userRow).toBeNull();
  });

  test("returns null ticketRow and non-null userRow for a user event", () => {
    const out = processEvent(USER_EVENT, USER_EVENT.payload);
    expect(out.rawRow).toBe(USER_EVENT);
    expect(out.ticketRow).toBeNull();
    expect(out.userRow).not.toBeNull();
    expect(out.userRow?.userId).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// 9. handleWebhook end-to-end tests (4)
// ---------------------------------------------------------------------------

describe("k9o-zendesk handleWebhook", () => {
  async function doInstall(client: ReturnType<typeof createExtensionClient>) {
    await installStart(
      {
        config: {
          ZENDESK_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
          ZENDESK_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
          ZENDESK_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
          ZENDESK_SUBDOMAIN: TEST_OAUTH_CONFIG.subdomain,
            ZENDESK_SCOPES: TEST_OAUTH_CONFIG.scopes,
        },
        state: "s",
      },
      client,
    );
  }

  test("rejects when extension is not installed", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await handleWebhook({ headers: {}, rawBody: "{}", body: {} }, client);
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain("not installed");
  });

  test("accepts a gateway-verified ticket.created webhook; keys it on sha256 of the signed body", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doInstall(client);

    const rawBody = JSON.stringify({ type: "ticket.created", ticket: { id: 99, status: "new" } });
    const result = await handleWebhook(
      {
        headers: { "x-zendesk-webhook-id": "wh-e2e-uuid-001" },
        rawBody,
        body: JSON.parse(rawBody) as Record<string, unknown>,
      },
      client,
    );

    expect(result.accepted).toBe(true);
    expect(result.event?.eventType).toBe("ticket.created");
    expect(result.event?.webhookId).toBe(`sha256:${await sha256Hex(rawBody)}`);
    expect(result.event?.deliveryId).toBe("wh-e2e-uuid-001");
    expect(result.event?.ticketId).toBe(99);
  });

  test("no signing secret is read: handleWebhook makes no kibo.decrypt call and checks no signature", async () => {
    const { fetchFn, calls } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doInstall(client);
    const before = calls.length;

    const rawBody = JSON.stringify({ type: "ticket.created", ticket: { id: 1 } });
    const result = await handleWebhook(
      { headers: {}, rawBody, body: JSON.parse(rawBody) as Record<string, unknown> },
      client,
    );

    expect(result.accepted).toBe(true);
    expect(calls.slice(before).some((c) => c.url.includes("/kibo/"))).toBe(false);
    expect((main as Record<string, unknown>)["verifyZendeskSignature"]).toBeUndefined();
  });

  test("idempotent: the same signed body delivered twice (fresh unsigned header) yields one key and one ledger effect", async () => {
    const { fetchFn } = makeZendeskFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doInstall(client);

    const rawBody = JSON.stringify({ type: "ticket.created", ticket: { id: 7, status: "new" } });
    const mk = (id: string) => ({
      headers: { "x-zendesk-webhook-id": id },
      rawBody,
      body: JSON.parse(rawBody) as Record<string, unknown>,
    });
    const first = await handleWebhook(mk("wh-a"), client);
    const second = await handleWebhook(mk("wh-b"), client);
    expect(second.event?.webhookId).toBe(first.event?.webhookId);
  });
});

// ---------------------------------------------------------------------------
// 11. ZENDESK_* error codes tests (4)
// ---------------------------------------------------------------------------

describe("k9o-zendesk ZENDESK_* error codes", () => {
  test("ZENDESK_ERROR_CODES has all 6 extension-namespace codes", () => {
    expect(Object.keys(ZENDESK_ERROR_CODES)).toHaveLength(6);
    expect(ZENDESK_ERROR_CODES.API_RATE_LIMITED).toBe("ZENDESK_API_RATE_LIMITED");
    expect(ZENDESK_ERROR_CODES.TOKEN_REFRESH_FAILED).toBe("ZENDESK_TOKEN_REFRESH_FAILED");
    expect(ZENDESK_ERROR_CODES.TICKET_NOT_FOUND).toBe("ZENDESK_TICKET_NOT_FOUND");
    expect(ZENDESK_ERROR_CODES.MACRO_NOT_FOUND).toBe("ZENDESK_MACRO_NOT_FOUND");
    expect(ZENDESK_ERROR_CODES.REPLAY_WINDOW_EXCEEDED).toBe("ZENDESK_REPLAY_WINDOW_EXCEEDED");
    expect(ZENDESK_ERROR_CODES.SUBDOMAIN_SUSPENDED).toBe("ZENDESK_SUBDOMAIN_SUSPENDED");
  });

  test("all codes have ZENDESK_ prefix and are in ZENDESK_ERROR_META", () => {
    for (const code of Object.values(ZENDESK_ERROR_CODES)) {
      expect(code).toMatch(/^ZENDESK_/);
      expect(ZENDESK_ERROR_META[code as ZendeskErrorCode]).toBeDefined();
    }
  });

  test("ZendeskError carries code + httpStatus from meta", () => {
    const err = new ZendeskError("ZENDESK_TICKET_NOT_FOUND");
    expect(err.code).toBe("ZENDESK_TICKET_NOT_FOUND");
    expect(err.httpStatus).toBe(404);
    expect(err.name).toBe("ZendeskError");
  });

  test("ZendeskError accepts a custom message override", () => {
    const err = new ZendeskError("ZENDESK_API_RATE_LIMITED", "Custom rate-limit message");
    expect(err.message).toBe("Custom rate-limit message");
    expect(err.httpStatus).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// 12. Organization extractors (3)
// ---------------------------------------------------------------------------

const ORG_EVENT: NormalisedEvent = {
  eventType: "organization.created",
  webhookId: "wh-org-001",
  ticketId: 0,
  ticketStatus: "",
  userId: 0,
  organizationId: 500,
  subdomain: TEST_SUBDOMAIN,
  payload: {
    type: "organization.created",
    organization: {
      id: 500,
      external_id: "ext-org-500",
      name: "Acme Corp",
      domain_names: ["acme.com", "acme.io"],
      tags: ["enterprise", "vip"],
      notes: "Key account",
      details: "HQ in New York",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-05-01T00:00:00Z",
    },
  },
  receivedAtMs: 1716000002000,
};

describe("k9o-zendesk organization extractors", () => {
  test("extractOrgRow populates all fields from an organization.created event", () => {
    const row = extractOrgRow(ORG_EVENT);
    expect(row).not.toBeNull();
    expect(row?.organizationId).toBe(500);
    expect(row?.externalId).toBe("ext-org-500");
    expect(row?.name).toBe("Acme Corp");
    expect(row?.domainNames).toEqual(["acme.com", "acme.io"]);
    expect(row?.tags).toEqual(["enterprise", "vip"]);
    expect(row?.notes).toBe("Key account");
    expect(row?.details).toBe("HQ in New York");
    expect(row?.createdAtSeconds).toBeGreaterThan(0);
    expect(row?.updatedAtSeconds).toBeGreaterThan(0);
    expect(row?.lastEventAtMs).toBe(1716000002000);
    expect(row?.subdomain).toBe(TEST_SUBDOMAIN);
  });

  test("extractOrgRow returns null for a non-organization event", () => {
    expect(extractOrgRow(TICKET_EVENT)).toBeNull();
    expect(extractOrgRow(USER_EVENT)).toBeNull();
  });

  test("extractOrgRow handles organization.updated event type", () => {
    const updatedEvent: NormalisedEvent = {
      ...ORG_EVENT,
      eventType: "organization.updated",
      payload: { ...ORG_EVENT.payload, type: "organization.updated" },
    };
    const row = extractOrgRow(updatedEvent);
    expect(row).not.toBeNull();
    expect(row?.organizationId).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// 13. Comment extractors (3)
// ---------------------------------------------------------------------------

const COMMENT_EVENT: NormalisedEvent = {
  eventType: "comment.created",
  webhookId: "wh-comment-001",
  ticketId: 42,
  ticketStatus: "open",
  userId: 0,
  organizationId: 0,
  subdomain: TEST_SUBDOMAIN,
  payload: {
    type: "comment.created",
    comment: {
      id: 9001,
      author_id: 101,
      author: { email: "  Alice@Acme.Example " },
      body: "Hello, I need help.",
      html_body: "<p>Hello, I need help.</p>",
      public: true,
      created_at: "2026-05-16T10:00:00Z",
    },
  },
  receivedAtMs: 1716000003000,
};

const INTERNAL_COMMENT_EVENT: NormalisedEvent = {
  ...COMMENT_EVENT,
  webhookId: "wh-comment-002",
  payload: {
    ...COMMENT_EVENT.payload,
    comment: {
      id: 9002,
      author_id: 201,
      body: "Internal note: customer is VIP.",
      html_body: "<p>Internal note: customer is VIP.</p>",
      public: false,
      created_at: "2026-05-16T10:05:00Z",
    },
  },
};

describe("k9o-zendesk comment extractors", () => {
  test("extractCommentRow populates all fields from a comment.created event", () => {
    const row = extractCommentRow(COMMENT_EVENT);
    expect(row).not.toBeNull();
    expect(row?.commentId).toBe(9001);
    expect(row?.authorId).toBe(101);
    expect(row?.authorEmail).toBe("alice@acme.example");
    expect(row?.body).toBe("Hello, I need help.");
    expect(row?.htmlBody).toBe("<p>Hello, I need help.</p>");
    expect(row?.public).toBe(true);
    expect(row?.createdAtSeconds).toBeGreaterThan(0);
    expect(row?.ticketId).toBe(42);
    expect(row?.lastEventAtMs).toBe(1716000003000);
    expect(row?.subdomain).toBe(TEST_SUBDOMAIN);
  });

  test("extractCommentRow returns null for non-comment events", () => {
    expect(extractCommentRow(TICKET_EVENT)).toBeNull();
    expect(extractCommentRow(USER_EVENT)).toBeNull();
    expect(extractCommentRow(ORG_EVENT)).toBeNull();
  });

  test("extractCommentRow preserves public:false for internal comments", () => {
    const row = extractCommentRow(INTERNAL_COMMENT_EVENT);
    expect(row).not.toBeNull();
    expect(row?.public).toBe(false);
    expect(row?.commentId).toBe(9002);
    expect(row?.body).toBe("Internal note: customer is VIP.");
  });
});

// ---------------------------------------------------------------------------
// 14. Outbound module smoke tests (3)
// ---------------------------------------------------------------------------

const TEST_CIPHER: TokenCipher = { accessCt: "ct_test_access", keyId: "key_zd" };

function makeOutboundFetch(opts: {
  status?: number;
  body?: object;
} = {}): {
  fetchFn: typeof globalThis.fetch;
  // innerUrl = the zendesk.com URL extracted from egress proxy body
  egressCalls: { innerUrl: string; innerMethod: string; innerBody: unknown }[];
} {
  const egressCalls: { innerUrl: string; innerMethod: string; innerBody: unknown }[] = [];

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);

    if (url.includes("/kibo/decrypt")) {
      return new Response(
        JSON.stringify({
          data: { plaintext: btoa("ze-real-access-token") },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }

    if (url.includes("/kibo/encrypt")) {
      return new Response(
        JSON.stringify({
          data: { ciphertext: "ct_new", keyId: "key_new" },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }

    // All outbound Zendesk API calls go through the egress proxy
    if (url.includes("/egress")) {
      let proxyBody: Record<string, unknown> = {};
      if (init?.body) {
        try { proxyBody = JSON.parse(String(init.body)) as Record<string, unknown>; } catch { /* noop */ }
      }
      egressCalls.push({
        innerUrl: String(proxyBody["url"] ?? ""),
        innerMethod: String(proxyBody["method"] ?? "GET"),
        innerBody: proxyBody["body"] !== undefined
          ? (() => { try { return JSON.parse(String(proxyBody["body"])); } catch { return proxyBody["body"]; } })()
          : undefined,
      });
      return new Response(
        JSON.stringify(opts.body ?? {}),
        { status: opts.status ?? 200 },
      );
    }

    return new Response(JSON.stringify({}), { status: 200 });
  };

  return { fetchFn: fetchFn as typeof globalThis.fetch, egressCalls };
}

describe("k9o-zendesk outbound module smoke tests", () => {
  test("createTicket calls POST /api/v2/tickets.json and returns ticketId", async () => {
    const { fetchFn, egressCalls } = makeOutboundFetch({
      body: { ticket: { id: 777, status: "new", subject: "Test ticket" } },
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    const result = await createTicket(
      { subject: "Test ticket", comment: { body: "Help me" } },
      TEST_CIPHER,
      TEST_SUBDOMAIN,
      client,
    );

    expect(result.ticket_id).toBe(777);
    expect(result.status).toBe("new");
    expect(result.subject).toBe("Test ticket");

    const apiCall = egressCalls.find(
      (c) => c.innerUrl.includes("/tickets.json") && c.innerMethod === "POST",
    );
    expect(apiCall).toBeDefined();
  });

  test("updateTicket calls PUT /api/v2/tickets/{id}.json and returns updated status", async () => {
    const { fetchFn, egressCalls } = makeOutboundFetch({
      body: { ticket: { id: 42, status: "solved" } },
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    const result = await updateTicket(
      { ticket_id: 42, status: "solved" },
      TEST_CIPHER,
      TEST_SUBDOMAIN,
      client,
    );

    expect(result.ticket_id).toBe(42);
    expect(result.status).toBe("solved");

    const apiCall = egressCalls.find(
      (c) => c.innerUrl.includes("/tickets/42.json") && c.innerMethod === "PUT",
    );
    expect(apiCall).toBeDefined();
  });

  test("executeMacro calls POST /api/v2/tickets/{id}/macros/{macroId}/apply.json", async () => {
    const { fetchFn, egressCalls } = makeOutboundFetch({
      body: {
        result: {
          ticket: {
            comment: [{ body: "Status set to pending" }, { body: "Tag added: vip" }],
          },
        },
      },
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    const result = await executeMacro(
      { ticket_id: 42, macro_id: 100 },
      TEST_CIPHER,
      TEST_SUBDOMAIN,
      client,
    );

    expect(result.ticket_id).toBe(42);
    expect(result.macro_id).toBe(100);
    expect(result.applied_actions).toHaveLength(2);
    expect(result.applied_actions[0]).toBe("Status set to pending");

    const apiCall = egressCalls.find((c) => c.innerUrl.includes("/macros/100/apply.json"));
    expect(apiCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 15. Audit emitter tests (2)
// ---------------------------------------------------------------------------

describe("k9o-zendesk audit emitters", () => {
  test("emitInstallCompleted calls audit.emit with correct event type and params", async () => {
    const emitted: { eventType: string; payload: Record<string, unknown> }[] = [];
    const mockAudit = {
      emit(eventType: string, payload: Record<string, unknown>): Promise<void> {
        emitted.push({ eventType, payload });
        return Promise.resolve();
      },
    };

    await emitInstallCompleted(mockAudit, "acme", "read write");

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.eventType).toBe("extension.zendesk.install.completed");
    expect(emitted[0]?.payload["subdomain"]).toBe("acme");
    expect(emitted[0]?.payload["scope"]).toBe("read write");
  });
});

// ---------------------------------------------------------------------------
// 16. Sync state from outbound module (1)
// ---------------------------------------------------------------------------

describe("k9o-zendesk readSyncState", () => {
  test("readSyncState returns null when zendesk_sync_state table is empty", async () => {
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);

      if (url.includes("/kibo/decrypt")) {
        return new Response(
          JSON.stringify({
            data: { plaintext: btoa("test-token") },
            meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
          }),
          { status: 200 },
        );
      }

      // Tables query response — empty rows
      if (url.includes("/tables/") || url.includes("/egress")) {
        return new Response(
          JSON.stringify({
            data: { rows: [], cursor: null },
            meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ data: { rows: [] }, meta: {} }), { status: 200 });
    };

    const client = createExtensionClient({ context: TEST_CTX, fetchFn: fetchFn as typeof globalThis.fetch });
    const state = await readSyncState(TEST_SUBDOMAIN, client);
    expect(state).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Handler tests — mock client factory + shared install helper
// ---------------------------------------------------------------------------

/**
 * makeHandlerFetch — mock fetchFn that handles the full outbound handler flow:
 * kibo encrypt (installStart + installComplete), kibo decrypt (token read),
 * audit emit recording, policy evaluate (configurable), egress (Zendesk API).
 */
function makeHandlerFetch(opts: {
  policyAllowed?: boolean;
  policyPending?: boolean;
  pendingId?: string;
  zendeskStatus?: number;
  zendeskBody?: object;
  syncStateRows?: Record<string, unknown>[];
} = {}): {
  fetchFn: typeof globalThis.fetch;
  auditEmissions: { eventType: string; payload: Record<string, unknown> }[];
  egressCalls: { innerUrl: string; innerMethod: string }[];
} {
  const auditEmissions: { eventType: string; payload: Record<string, unknown> }[] = [];
  const egressCalls: { innerUrl: string; innerMethod: string }[] = [];
  let kiboEncryptCount = 0;

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const bodyStr = init?.body ? String(init.body) : "";
    let parsedBody: Record<string, unknown> = {};
    try { parsedBody = JSON.parse(bodyStr) as Record<string, unknown>; } catch { /* noop */ }

    // Kibo encrypt (access token during install)
    if (url.includes("/kibo/encrypt")) {
      kiboEncryptCount++;
      return new Response(JSON.stringify({
        data: { ciphertext: `ct_handler_${kiboEncryptCount}`, keyId: "key_zd_handler" },
        meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
      }), { status: 200 });
    }

    // Kibo decrypt (access token read during handler)
    if (url.includes("/kibo/decrypt")) {
      return new Response(JSON.stringify({
        data: { plaintext: btoa("ze-handler-test-token") },
        meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
      }), { status: 200 });
    }

    // Audit emit — record event type + payload
    if (url.includes("/audit/events")) {
      auditEmissions.push({
        eventType: String(parsedBody["eventType"] ?? ""),
        payload: (parsedBody["payload"] ?? {}) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({
        data: {},
        meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
      }), { status: 200 });
    }

    // Policy evaluate — configurable allowed / pending / denied
    if (url.includes("/policies/")) {
      if (opts.policyPending) {
        return new Response(JSON.stringify({
          data: { pendingId: opts.pendingId ?? "pend_handler_001", estimatedResolutionAt: null },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }), { status: 202 });
      }
      const allowed = opts.policyAllowed !== false; // default: allowed
      return new Response(JSON.stringify({
        data: { allowed },
        meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
      }), { status: 200 });
    }

    // Tables query (for handleSyncStatus)
    if (url.includes("/tables/zendesk_sync_state/query")) {
      const rows = opts.syncStateRows ?? [];
      return new Response(JSON.stringify({
        data: { rows },
        meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
      }), { status: 200 });
    }

    // Egress proxy — OAuth token exchange AND Zendesk API calls
    if (url.includes("/egress")) {
      const innerUrl = String(parsedBody["url"] ?? "");
      const innerMethod = String(parsedBody["method"] ?? "GET");
      egressCalls.push({ innerUrl, innerMethod });

      // OAuth token exchange (from installComplete)
      if (innerUrl.includes("/oauth/tokens")) {
        return new Response(JSON.stringify({
          access_token: "ze-handler-access-token",
          token_type: "Bearer",
          scope: "read write",
        }), { status: 200 });
      }

      // Zendesk API response
      return new Response(
        JSON.stringify(opts.zendeskBody ?? {}),
        { status: opts.zendeskStatus ?? 200 },
      );
    }

    return new Response(JSON.stringify({}), { status: 200 });
  };

  return { fetchFn: fetchFn as typeof globalThis.fetch, auditEmissions, egressCalls };
}

/** Full install (installStart + installComplete) using the handler fetch mock. */
async function doFullInstall(client: ReturnType<typeof createExtensionClient>): Promise<void> {
  await installStart(
    {
      config: {
        ZENDESK_CLIENT_ID: TEST_OAUTH_CONFIG.clientId,
        ZENDESK_CLIENT_SECRET: TEST_OAUTH_CONFIG.clientSecret,
        ZENDESK_REDIRECT_URI: TEST_OAUTH_CONFIG.redirectUri,
        ZENDESK_SUBDOMAIN: TEST_OAUTH_CONFIG.subdomain,
        ZENDESK_SCOPES: TEST_OAUTH_CONFIG.scopes,
      },
      state: "s-handler",
    },
    client,
  );
  await installComplete({ code: "code-handler-test", state: "s-handler" }, client);
}

// ---------------------------------------------------------------------------
// 18. handleTicketsCreate tests (3)
// ---------------------------------------------------------------------------

describe("k9o-zendesk handleTicketsCreate", () => {
  test("throws when extension is not installed", async () => {
    const { fetchFn } = makeHandlerFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(
      handleTicketsCreate({ subject: "Test", comment: { body: "Body" } }, client),
    ).rejects.toThrow("not installed");
  });

  test("creates ticket and emits outbound_api.proposed + outbound_api.applied on success", async () => {
    const { fetchFn, auditEmissions, egressCalls } = makeHandlerFetch({
      zendeskBody: { ticket: { id: 555, status: "new", subject: "Reported bug" } },
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleTicketsCreate(
      { subject: "Reported bug", comment: { body: "Steps to reproduce..." } },
      client,
    );

    expect("mcPending" in result).toBe(false);
    const r = result as { ticket_id: number; status: string; subject: string };
    expect(r.ticket_id).toBe(555);
    expect(r.status).toBe("new");

    const ticketCall = egressCalls.find((c) => c.innerUrl.includes("/tickets.json") && c.innerMethod === "POST");
    expect(ticketCall).toBeDefined();

    const proposed = auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.proposed");
    const applied = auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.applied");
    expect(proposed).toBeDefined();
    expect(proposed?.payload["operation"]).toBe("tickets.create");
    expect(applied).toBeDefined();
  });

  test("returns mcPending when MC gate is pending", async () => {
    const { fetchFn, auditEmissions } = makeHandlerFetch({ policyPending: true, pendingId: "pend_ticket_create" });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleTicketsCreate(
      { subject: "MC test", comment: { body: "body" } },
      client,
    );

    expect("mcPending" in result && (result as { mcPending: boolean }).mcPending).toBe(true);
    const pending = result as { mcPending: true; pendingId: string };
    expect(pending.pendingId).toBe("pend_ticket_create");

    const proposed = auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.proposed");
    expect(proposed).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 19. handleTicketsUpdate tests (2)
// ---------------------------------------------------------------------------

describe("k9o-zendesk handleTicketsUpdate", () => {
  test("updates ticket and emits applied audit event", async () => {
    const { fetchFn, auditEmissions, egressCalls } = makeHandlerFetch({
      zendeskBody: { ticket: { id: 42, status: "solved" } },
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleTicketsUpdate({ ticket_id: 42, status: "solved" }, client);

    expect("mcPending" in result).toBe(false);
    const r = result as { ticket_id: number; status: string };
    expect(r.ticket_id).toBe(42);
    expect(r.status).toBe("solved");

    const apiCall = egressCalls.find((c) => c.innerUrl.includes("/tickets/42.json") && c.innerMethod === "PUT");
    expect(apiCall).toBeDefined();

    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.applied")).toBeDefined();
  });

  test("returns mcPending when MC gate is pending", async () => {
    const { fetchFn } = makeHandlerFetch({ policyPending: true });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleTicketsUpdate({ ticket_id: 99, status: "closed" }, client);
    expect("mcPending" in result && (result as { mcPending: boolean }).mcPending).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 20. handleTicketsAddComment tests (2)
// ---------------------------------------------------------------------------

describe("k9o-zendesk handleTicketsAddComment", () => {
  test("adds comment and emits outbound_api.applied", async () => {
    const { fetchFn, auditEmissions, egressCalls } = makeHandlerFetch({
      zendeskBody: { ticket: { id: 42, audit: { events: [{ type: "Comment", id: 8001 }] } } },
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleTicketsAddComment({ ticket_id: 42, body: "Added note", public: false }, client);

    expect("mcPending" in result).toBe(false);
    const r = result as { comment_id: number; ticket_id: number };
    expect(r.ticket_id).toBe(42);

    const apiCall = egressCalls.find((c) => c.innerUrl.includes("/tickets/42.json") && c.innerMethod === "PUT");
    expect(apiCall).toBeDefined();

    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.proposed")).toBeDefined();
    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.applied")).toBeDefined();
  });

  test("returns mcPending when MC gate is pending", async () => {
    const { fetchFn } = makeHandlerFetch({ policyPending: true });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleTicketsAddComment({ ticket_id: 42, body: "comment" }, client);
    expect("mcPending" in result && (result as { mcPending: boolean }).mcPending).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 21. handleMacrosExecute tests (3)
// ---------------------------------------------------------------------------

describe("k9o-zendesk handleMacrosExecute", () => {
  test("executes macro and emits macro.executed + outbound_api.applied", async () => {
    const { fetchFn, auditEmissions, egressCalls } = makeHandlerFetch({
      zendeskBody: {
        result: { ticket: { comment: [{ body: "Status changed to pending" }] } },
      },
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleMacrosExecute({ ticket_id: 42, macro_id: 100 }, client);

    expect("mcPending" in result).toBe(false);
    const r = result as { ticket_id: number; macro_id: number; applied_actions: string[] };
    expect(r.ticket_id).toBe(42);
    expect(r.macro_id).toBe(100);
    expect(r.applied_actions).toHaveLength(1);

    const apiCall = egressCalls.find((c) => c.innerUrl.includes("/macros/100/apply.json"));
    expect(apiCall).toBeDefined();

    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.macro.executed")).toBeDefined();
    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.applied")).toBeDefined();
  });

  test("returns mcPending when MC gate is pending", async () => {
    const { fetchFn, auditEmissions } = makeHandlerFetch({ policyPending: true, pendingId: "pend_macro_101" });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const result = await handleMacrosExecute({ ticket_id: 42, macro_id: 100 }, client);
    expect("mcPending" in result && (result as { mcPending: boolean }).mcPending).toBe(true);
    const pending = result as { mcPending: true; pendingId: string };
    expect(pending.pendingId).toBe("pend_macro_101");

    // proposed still emitted before gate evaluation
    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.proposed")).toBeDefined();
  });

  test("emits macro.execution_failed + outbound_api.failed when Zendesk returns 404", async () => {
    const { fetchFn, auditEmissions } = makeHandlerFetch({ zendeskStatus: 404 });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    await expect(handleMacrosExecute({ ticket_id: 42, macro_id: 999 }, client)).rejects.toThrow();

    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.macro.execution_failed")).toBeDefined();
    expect(auditEmissions.find((e) => e.eventType === "extension.zendesk.outbound_api.failed")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 22. handleSyncStatus tests (1)
// ---------------------------------------------------------------------------

describe("k9o-zendesk handleSyncStatus", () => {
  test("returns sync state for installed subdomain", async () => {
    const { fetchFn } = makeHandlerFetch({
      syncStateRows: [{
        subdomain: "acme",
        ticket_cursor: "cursor-abc",
        last_full_sync_at: 1716000000,
      }],
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await doFullInstall(client);

    const state = await handleSyncStatus("acme", client);

    expect(state).not.toBeNull();
    expect(state?.subdomain).toBe("acme");
    expect(state?.ticket_cursor).toBe("cursor-abc");
    expect(state?.last_full_sync_at).toBe(1716000000);
  });
});
