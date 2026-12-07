/**
 * Packaged sandbox function for k9o-zendesk (R18 signed function image).
 *
 * Serves one frame kind: `context.kind === "webhook"` for the declared
 * `webhook_ingress` path `/zendesk`. The gateway verifies `X-Zendesk-Webhook-Signature`
 * before it enqueues the frame; this function holds no signing secret and
 * verifies nothing. Any normal return acknowledges; a throw is retried from
 * the gateway outbox, which `ingestDelivery` is built for.
 *
 * The registry client below is built from an inert boot context and does no
 * I/O; the plugin token is minted per dispatch and arrives on the frame, so
 * each delivery builds its own client from `ctx.client`.
 */
import { createExtensionClient, startInvokeServer } from "@k9o/extension-runtime";
import { ingestDelivery } from "../src/ingest.ts";

const EXTENSION_SLUG = "zendesk";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

registry.webhookIngress.handle("/zendesk", async (delivery, ctx) => {
  const k9o = createExtensionClient({
    context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
  });
  return ingestDelivery(
    { deliveryId: delivery.deliveryId, body: delivery.body, json: delivery.json },
    k9o.tables,
  );
});

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
