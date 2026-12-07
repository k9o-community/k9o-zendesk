/**
 * k9o-zendesk — Zendesk OAuth 2.0 bidirectional connector.
 *
 * Pattern B (Anchor-class): per-subdomain OAuth 2.0 install + webhook
 * receiver (signature verified by the platform gateway) +
 * bidirectional sync of tickets / users / organizations / comments to
 * project tables. WASM runtime. Schema-owning (event ledger + 4 materialised
 * entity tables + ticket people). Console UI is a framed iframe (surfaces.console.iframe_path).
 *
 * Surfaces:
 *   - Runtime API `/api/k9o-zendesk` — install / OAuth callback / webhook
 *     receiver. (OpenAPI spec at ./openapi.yaml)
 *   - Background logic (WASM) — sync backfill jobs.
 *
 * Schema (k9o_<proj_id>_ext_zendesk):
 *   - zendesk_events: raw event ledger
 *   - zendesk_tickets: materialised Ticket entity
 *   - zendesk_users: materialised User entity
 *   - zendesk_organizations: materialised Organization entity
 *   - zendesk_comments: materialised Comment entity
 *   - zendesk_ticket_people: a ticket's requester and assignee, by email
 */

import type { Manifest, WebhookIngressDeclaration } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

// Local extended type to carry feature_flags[] + webhook_ingress[] : the plugin-sdk
// Manifest type does not include them.
type ZendeskManifest = Manifest & {
  readonly feature_flags?: ReadonlyArray<{
    readonly key: string;
    readonly default: boolean;
    readonly description: string;
    readonly scope: "project" | "extension" | "runtime";
  }>;
  readonly webhook_ingress?: readonly WebhookIngressDeclaration[];
};

export const manifest: ZendeskManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "zendesk",
  name: "Zendesk",
  version: "1.4.14",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Receives Zendesk webhook deliveries (signature verified by the platform gateway) and records tickets, public comments, users and organizations in your project's own tables.",
  permissions: [
    {
      domain: "webhooks",
      action: "subscribe",
      qualifier: [
        "zendesk.ticket.created",
        "zendesk.ticket.updated",
        "zendesk.ticket.solved",
        "zendesk.ticket.deleted",
        "zendesk.comment.created",
        "zendesk.user.created",
        "zendesk.user.updated",
        "zendesk.organization.created",
        "zendesk.organization.updated",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],
  surfaces: {
    console: {
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
      routes: [
        "/extensions-admin/zendesk/install",
        "/extensions/zendesk/macros",
      ],
    },
    // `function` names the sandbox function that hosts the webhook frame.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified Zendesk webhook frame; stateless, writes zendesk_* tables.",
        },
      ],
    },
  },
  schema: {
    tables: [
      "zendesk_events",
      "zendesk_tickets",
      "zendesk_users",
      "zendesk_organizations",
      "zendesk_comments",
      "zendesk_ticket_people",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. A `contact` subject is an email column, trimmed and lower-cased.
  // Zendesk's numeric user id is an identifier column, kept only on a row whose email is known. A ticket's requester and
  // assignee are rows of zendesk_ticket_people (ticket, role, email); the ticket row carries no person column.
  personal_data: [
    {
      table: "zendesk_users",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "name", class: "identifier" },
        { name: "external_id", class: "identifier" },
        { name: "user_id", class: "identifier" },
      ],
    },
    {
      table: "zendesk_ticket_people",
      subject_kind: "contact",
      subject_column: "email",
      columns: [{ name: "email", class: "contact" }],
    },
    {
      table: "zendesk_comments",
      subject_kind: "contact",
      subject_column: "author_email",
      columns: [
        { name: "author_email", class: "contact" },
        { name: "author_id", class: "identifier" },
        { name: "body", class: "content" },
        { name: "html_body", class: "content" },
      ],
    },
    // `subject` is free text and, since the people moved out, no column of the row names a person.
    { table: "zendesk_tickets", no_personal_data: true },
    // `notes` and `details` are free text and the table has no column naming a person.
    { table: "zendesk_organizations", no_personal_data: true },
    // The ledger keeps the event type and ticket and organization ids only (ledgerPayload); no user id.
    {
      table: "zendesk_events",
      no_personal_data: true,
      reviewed_columns: [{ name: "payload", reason: "Event type, ticket id and organization id only (ledgerPayload): no person, email, name or comment text." }],
    },
  ],
  // No pricing block: a flat_rate must be greater than zero and these connectors are free at launch; see the stripe manifest.
  // Gateway verifies the signature (`zendesk-hmac-sha256`, signed timestamp, replay window) before
  // dispatch; the extension holds no signing secret. `hooks` stay undeclared; `runtime_api.function` (`host`) hosts the verified frame
  // (packaged image pending the signing chain).
  webhook_ingress: [
    {
      path: "/zendesk",
      signature_scheme: "zendesk-hmac-sha256",
      signature_header: "X-Zendesk-Webhook-Signature",
      timestamp_header: "X-Zendesk-Webhook-Signature-Timestamp",
      signing_secret_ref: "kibo://webhook-secrets/zendesk",
      replay_protection_window_secs: 300,
      enabled: true,
    },
  ],
  attribution: {
    built_by: "kilimanjaro",
  },
  feature_flags: [
    {
      key: "internal_comments_materialise_enabled",
      default: false,
      description:
        "Declared for storing internal (non-public) comments. Off by default; the packaged function stores public comments only and does not read this flag.",
      scope: "project",
    },
    {
      key: "macro_execution_enabled",
      default: true,
      description:
        "Declared for macro execution. The packaged function executes no macros and does not read this flag.",
      scope: "project",
    },
    {
      key: "transparency_anchor_emit_enabled",
      default: false,
      description:
        "Declared for transparency-anchor inclusion. Off by default; the packaged function does not read this flag.",
      scope: "project",
    },
    {
      key: "custody_mode_mandatory",
      default: false,
      description:
        "Declared for custody-mode enforcement. Off by default; the packaged function stores no tokens and does not read this flag.",
      scope: "project",
    },
  ],
  listing: {
    tagline: "Zendesk webhook events recorded in your project tables.",
    documentation_url: "https://github.com/k9o-community/k9o-zendesk/docs/",
    description: `**Zendesk webhook receiver for Kilimanjaro.** Receives Zendesk webhook deliveries, which the platform gateway verifies (HMAC-SHA256 signature, 5-minute replay window) before the extension sees them, and records them in your project's own tables: \`zendesk_tickets\`, \`zendesk_comments\` (public comments only), \`zendesk_users\` and \`zendesk_organizations\`, plus \`zendesk_ticket_people\` (a ticket's requester and assignee, by email) and a \`zendesk_events\` ledger used to drop duplicate deliveries.

What it keeps: a person is kept by email, lower-cased, and only when the webhook body carries it (user, ticket requester and assignee, comment author); with no email nothing about that person is stored. Internal comments are not stored. The event ledger keeps the event type and ids only, never the delivery body. A ticket, user or organization deleted in Zendesk does not delete the row already stored here.

Webhook shape: the extension reads the payload shape its extractor expects, a flat \`type\` field (for example \`ticket.created\`) with \`ticket\`, \`user\`, \`organization\` and \`comment\` objects, as sent by trigger or automation webhooks. Other shapes are recorded in the ledger as unknown events and fill no entity table.

What it serves: the webhook path \`/zendesk\`.

The extension makes no call to Zendesk. Support history is personal data; limit read access to the project members who need it.`,
    categories_secondary: ["support", "customer-success", "helpdesk"],
    keywords: ["zendesk", "support", "tickets", "helpdesk", "customer-success"],
    // app_icon_url, banner_url and preview_urls are not declared: the validator requires an https:// URL and the
    // `/brand/extensions/zendesk/...` paths are not one. Declare them with the real asset host once it exists.
  },
};
