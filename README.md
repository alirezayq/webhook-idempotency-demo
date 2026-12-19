# Order webhooks: three deliveries, two CRM records

A store sends order A, retries after a timeout, then sends order B from the same buyer for the same amount. Writing every delivery creates a duplicate. Deduplicating by email loses B. This demo keeps both orders, even when retries overlap.

For teams connecting Shopify, Stripe or Gumroad to a CRM through n8n, Make or Cloudflare Workers. **All data is synthetic.** The input is a normalized order, not a provider-specific webhook.

![Before vs After Webhook Idempotency Demo](assets/demo.gif)

## Quickstart

From the repository root with **Node.js 22.13.0+** and npm. No install, credentials or external database required. Node runs TypeScript directly; the tests use built-in `node:sqlite`.

```sh
npm test
npm run demo
```

The test suite includes a passing test that **reproduces** the original bug. The demo replays [A, retry A, B](data/sample-webhook-events.json) against two fresh in-memory stores:

```text
Before: 3 CRM records
  del_001  ord_1001  created            crm_001
  del_002  ord_1001  created            crm_002
  del_003  ord_1002  created            crm_003
After: 2 CRM records
  del_001  ord_1001  created            crm_001
  del_002  ord_1001  duplicate_ignored  crm_001
  del_003  ord_1002  created            crm_002
```

Run either side with `npm run demo:before` or `npm run demo:after`. For a separate strict TypeScript check, run `npm ci && npm run typecheck`.

## Why a retry is safe

```mermaid
flowchart LR
  A["POST /orders"] --> B["Validate source + order_id"]
  B --> C["Atomic insert into CRM table"]
  C -->|New| D["Created ID"]
  C -->|Retry| E["Original ID"]
  D --> F["200 OK"]
  E --> F
```

The Worker maps the store's `source` to `provider`. A unique constraint on `(provider, order_id)` decides which write wins. A D1 batch inserts or ignores, then reads the winning ID. If storage cannot confirm that row, the Worker returns `503`, not a false success.

**Scope:** The D1 row is the mock CRM record. This is a create-only flow. A separate CRM API, email or invoice needs its own idempotency key and reliable delivery, not a second blind write.

## What's included

- [TypeScript handler](src/idempotent-handler.ts), [atomic stores](src/store.ts) and [tests](test/idempotency.test.ts) for parallel retries, invalid payloads and lost acknowledgements.
- [Cloudflare Worker](src/worker.ts) with optional HMAC verification and a [D1 / SQLite / PostgreSQL schema](sql/001_idempotency_schema.sql).
- [Importable n8n workflow](n8n/order-sync-idempotent.json) and [local integration steps](docs/ACCEPTANCE_CRITERIA.md#optional-local-integration).
- [Acceptance criteria](docs/ACCEPTANCE_CRITERIA.md) and [rollback runbook](docs/ROLLBACK_RUNBOOK.md).

## Need a similar workflow bug fixed?

This public demo shows how I work asynchronously: reproduce the bug with sample data, agree on acceptance tests in writing, fix it in staging and hand over the evidence and rollback steps.

[Automation portfolio](https://alirezayaghobi.pages.dev/?for=automation&utm_source=github&utm_campaign=webhook-idempotency-demo)
