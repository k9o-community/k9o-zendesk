import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest tickets the extension recorded from Zendesk webhook deliveries.
const tickets = await k9o.query<{
  subdomain: string;
  ticket_id: number;
  status: string;
  subject: string;
}>(
  "SELECT subdomain, ticket_id, status, subject FROM zendesk_tickets ORDER BY updated_at_seconds DESC LIMIT 10",
);

for (const ticket of tickets.data) {
  console.log(`${ticket.subdomain} #${ticket.ticket_id} ${ticket.status}: ${ticket.subject}`);
}
