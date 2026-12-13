# Acceptance criteria: order creation

**Scope for written agreement:** One CRM record per `(source, order_id)`. A source identifies one store or merchant account. A retry can change its delivery ID, but must not overwrite the first record. Refunds, amendments and downstream emails are separate operations.

**Test data:** [Synthetic deliveries](../data/sample-webhook-events.json) from `acme_demo`. A and B share `buyer@example.com` and USD 49.00. The concurrency test derives C from A with order ID `ord_1003`.

## Checks to sign off

Run `npm test` and `npm run demo` from the repository root. The first command asserts the cases below. The second shows the sequential before/after comparison.

| Case | Input and starting state | Required result |
| --- | --- | --- |
| 0. Reproduce | Naive handler, empty store: A twice | Two different records for `ord_1001`. This is the expected bug, not the target behavior. |
| 1. Create | Fixed handler, empty store: A (`del_001`) | `created`, one record. Save its ID. |
| 2. Retry | After case 1: A again (`del_002`) | `duplicate_ignored` with the original ID. Still one record; the first delivery remains unchanged. |
| 3. New order | With A stored: B (`ord_1002`, `del_003`) | `created` with a different ID. Two records, one for each order. |
| 4. Race | Empty store: two C deliveries via `Promise.all`, 25 ms simulated latency | Exactly one `created` and one `duplicate_ignored`, in either order. Both return the same ID; one row exists. |
| 5. Reject | Missing, blank or malformed `order_id` | `invalid_payload` with field `order_id`, HTTP 400 at the Worker, no new row. |

**Recovery check:** An unconfirmed write returns 503. After a simulated post-commit failure, retrying the same key must return the original ID without another insert. Reopening the SQLite test database must not reset deduplication.

**Evidence to retain:** revision, Node version, test summary, demo output and any staging response IDs and counts. Record the reviewer, date and decision in writing. Reject the change if a count, status or ID differs. Passing local checks does not authorize production rollout.

## Optional local integration

The two quickstart commands need no services. To exercise the HTTP path, use a separate local Wrangler 4 installation or the `npx` commands below, which may download Wrangler. Use a clean demo checkout, not a live database. The [Wrangler config](../wrangler.toml) binds local `DB` to `webhook-demo` with a placeholder ID.

1. **Start the Worker.** In terminal 1, keep the local development process running:

   ```sh
   npx wrangler@4 d1 execute webhook-demo --local --file=sql/001_idempotency_schema.sql
   npx wrangler@4 dev --local --ip 127.0.0.1 --port 8787
   ```

2. **Choose one entry point.** For a direct test, use `http://127.0.0.1:8787/orders`. For n8n, use **Import from File** with [order-sync-idempotent.json](../n8n/order-sync-idempotent.json). Keep it unpublished. In the Webhook node choose **Listen for Test Event**, copy the **Test URL**, and use it instead of the direct URL below. Re-arm the listener before each delivery.

   The HTTP Request node must reach the Worker **from the n8n process**. The default URL assumes both run on the same host. In containers, loopback is the container, not the host. Use an approved private test address reachable by both, or run them on the same host. Do not expose this unsigned demo publicly.

3. **Replay one fixture at a time.** In terminal 2, from the repository root:

   ```sh
   ENDPOINT=http://127.0.0.1:8787/orders
   send_order() {
     node -e 'process.stdout.write(JSON.stringify(require("./data/sample-webhook-events.json")[Number(process.argv[1])]))' "$1" |
       curl -sS -i -H 'Content-Type: application/json' --data-binary @- "$ENDPOINT"
     printf '\n'
   }
   ```

   For n8n, set `ENDPOINT` to the copied Test URL now. Run `send_order 0`, then `send_order 1`, then `send_order 2`. Expect HTTP 200 with `created`, `duplicate_ignored`, `created`. The first two IDs match; the third differs. Worker IDs are UUIDs, not the short IDs used by the CLI.

4. **Check stored rows.** Stop the local server with Ctrl+C and run:

   ```sh
   npx wrangler@4 d1 execute webhook-demo --local --command="SELECT order_id, record_id, first_delivery_id FROM crm_orders WHERE provider = 'acme_demo' ORDER BY order_id"
   ```

   Expect `ord_1001 / del_001` and `ord_1002 / del_003`. Local D1 persists across runs. Replaying through a second entry point against the same database should now produce three duplicates with the same two IDs.

## Trust boundary

- The n8n workflow forwards only the six normalized fields as JSON. One Worker request performs the unique insert and lookup. Never add an unconditional CRM create node after it.
- The HTTP node captures status and body even for errors. The response node returns 200 only for `created` or `duplicate_ignored` with an ID. It propagates 4xx and 5xx responses. Unexpected success bodies are not acknowledged. A network error stops execution.
- The local workflow has no credentials. It does not preserve raw provider bytes or forward signatures. With `WEBHOOK_SECRET` set, a direct Worker call must supply `X-Webhook-Signature` as `sha256=` plus the 64 hex digits of the HMAC-SHA256 of the exact body bytes. Unsigned requests then get 401.
- Before any real integration, verify the provider's signature on its original request, derive the store identity from trusted configuration and authenticate the normalized hop separately. The demo signature format is not a vendor adapter. Use one JSON object per request, at most 16 KiB.

References: [n8n workflow import](https://docs.n8n.io/workflows/export-import/), [Webhook test URLs](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/), [Respond to Webhook](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.respondtowebhook/) and [Wrangler D1 commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/).
