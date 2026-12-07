# Illustrative: shows the shape of the call. Replace the placeholders for your project.
# Read the newest tickets the extension recorded from Zendesk webhook deliveries.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <api-key>" \
  -H "Content-Type: application/json" \
  -d '{"sql": "SELECT subdomain, ticket_id, status, subject FROM zendesk_tickets ORDER BY updated_at_seconds DESC LIMIT 10", "params": []}'
