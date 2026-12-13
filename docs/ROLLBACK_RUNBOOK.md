# Rollback runbook: order creation

**Goal:** Stop unsafe writes without losing orders or forgetting which deliveries already succeeded. This repository is a local demo. Production actions below are a checklist for an authorized operator, not a deployment script.

## Before a change

- Record the responsible operator, approved test window, previous Worker version, workflow export and database binding. Keep credentials in the platform's secret store, not in exports.
- Verify that the previous version honors the same order key and schema. The [naive handler](../src/naive-handler.ts) is a bug reproducer, **never** a rollback target.
- Confirm the source's retry window and how to retain and replay failed deliveries. If there is no durable queue or replay mechanism, arrange one before cutover.
- Capture a restorable database checkpoint and baseline row counts. Keep the existing unique index and first-delivery IDs throughout rollback.

## When to stop

Stop if two IDs appear for one order, a distinct order is suppressed, an invalid order is stored, or a success response has no matching row. Also stop on sustained 5xx responses or a growing backlog above the team's agreed threshold. A higher duplicate count alone may simply mean the provider retried more often.

## Staging or local recovery

1. Stop the test sender, cancel the n8n test listener and stop local Wrangler with Ctrl+C. Keep the failing input, outputs and revision.
2. Restore the known-good workflow and Worker together in a separate test environment. Keep the test database intact to verify retry behavior after restart.
3. Run [the acceptance checks](ACCEPTANCE_CRITERIA.md) on fresh synthetic fixtures. Replay a previously accepted key against the retained database and confirm the original ID returns. Do not clear a shared database to make a test pass.

## Production recovery

1. **Contain.** Notify the owner. Pause the affected writer and automatic replays. Keep incoming events in a durable queue. If no queue is available and source retries are confirmed, return a retryable 503 rather than acknowledge an unconfirmed order. Record the first affected time and queue position.
2. **Inspect.** Let in-flight writes settle. Save the current deployment identifiers and a fresh checkpoint. A timeout can occur after commit. Compare affected source order IDs against stored rows before resending anything.
3. **Restore code, not stale data.** Route to the previously approved idempotent Worker and compatible workflow using the same database. Only one writer path should be active. If no safe version exists, keep intake buffered and fix forward. Do not drop the unique constraint, truncate the table or restore an older snapshot over newer orders.
4. **Verify.** Use an isolated test account or staging canary. Send one order, retry it, then send a different order for the same buyer. Require two stored rows, a stable retry ID and no broken acknowledgements.
5. **Resume gradually.** Replay the retained backlog in small batches with the original `source` and `order_id`. Keep rejected payloads separate for review. Monitor 5xx responses, queue age and distinct order counts. Pause again if a stop condition recurs.
6. **Close.** Reconcile every affected order with the source. Record the final versions, time range, missing or duplicate rows, manual decisions and owner sign-off. Any repair to a real CRM, invoice or shipment requires its own approval.

## Read-only reconciliation

Run these on the relevant database with read-only access. The first query should return no rows. The second checks the synthetic example; restrict any real incident review to the affected source and approved order IDs.

```sql
SELECT provider, order_id, COUNT(*) AS row_count
FROM crm_orders
GROUP BY provider, order_id
HAVING COUNT(*) > 1;

SELECT order_id, record_id, first_delivery_id
FROM crm_orders
WHERE provider = 'acme_demo' AND order_id IN ('ord_1001', 'ord_1002')
ORDER BY order_id;
```

No duplicates is not proof of completeness. Compare the returned keys with the source's accepted-order list. For an external CRM, check its records separately before replaying any side effect.
