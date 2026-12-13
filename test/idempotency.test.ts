import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import events from "../data/sample-webhook-events.json" with { type: "json" };
import { idempotentHandler } from "../src/idempotent-handler.ts";
import { naiveHandler } from "../src/naive-handler.ts";
import { D1AtomicStore, InMemoryAtomicStore, type D1Binding, type D1Statement } from "../src/store.ts";
import type { CrmOrderRecord, LogEntry } from "../src/types.ts";
import { handleRequest, MAX_BODY_BYTES } from "../src/worker.ts";

const [a, retry, b] = [events[0]!, events[1]!, events[2]!];
const c = { ...a, order_id: "ord_1003", delivery_id: "del_004" };

test("0 · Before: retrying order A creates two CRM rows", () => {
  const rows: CrmOrderRecord[] = [];
  naiveHandler(a, rows);
  naiveHandler(retry, rows);
  assert.deepEqual(rows.map((row) => row.order_id), ["ord_1001", "ord_1001"]);
  assert.notEqual(rows[0]?.recordId, rows[1]?.recordId);
});

test("1 · After: a new order creates one CRM row", async () => {
  const crm = new InMemoryAtomicStore();
  const result = await idempotentHandler(a, crm);
  assert.deepEqual(result, { status: "created", recordId: "crm_001" });
  assert.deepEqual(crm.records, [{ ...a, recordId: "crm_001" }]);
});

test("2 · Retrying A with a new delivery ID returns the original record ID", async () => {
  const crm = new InMemoryAtomicStore();
  const first = await idempotentHandler(a, crm);
  assert.equal(first.status, "created");
  assert.notEqual(a.delivery_id, retry.delivery_id);
  assert.deepEqual(await idempotentHandler(retry, crm), {
    status: "duplicate_ignored", recordId: first.recordId,
  });
  assert.equal(crm.records.length, 1);
  assert.equal(crm.records[0]?.delivery_id, a.delivery_id);
});

test("3 · Same buyer and price, different order B: keep both", async () => {
  const crm = new InMemoryAtomicStore();
  assert.equal(a.customer_email, b.customer_email);
  assert.equal(a.amount_cents, b.amount_cents);
  for (const event of [a, b]) assert.equal((await idempotentHandler(event, crm)).status, "created");
  assert.deepEqual(crm.records.map((r) => r.order_id), ["ord_1001", "ord_1002"]);
});

test("4 · Two simultaneous deliveries of C under 25 ms latency produce one row", async () => {
  const crm = new InMemoryAtomicStore(25);
  const results = await Promise.all([
    idempotentHandler(c, crm),
    idempotentHandler({ ...c, delivery_id: "del_005" }, crm),
  ]);
  assert.equal(crm.records.length, 1);
  assert.equal(crm.records[0]?.order_id, "ord_1003");
  assert.deepEqual(results.map((result) => result.status).sort(), ["created", "duplicate_ignored"]);
  for (const result of results) {
    assert.notEqual(result.status, "invalid_payload");
    assert.ok("recordId" in result && result.recordId === crm.records[0]?.recordId);
  }
});

test("5 · Missing or invalid order IDs are rejected without writing", async () => {
  const crm = new InMemoryAtomicStore();
  for (const order_id of [undefined, null, "", "  ", 123, "ord 1001", "x".repeat(129)]) {
    assert.deepEqual(await idempotentHandler({ ...a, order_id }, crm), {
      status: "invalid_payload", field: "order_id",
    });
  }
  assert.equal(crm.records.length, 0);
});

test("The provider scopes order identity; a changed delivery cannot mutate the original", async () => {
  const crm = new InMemoryAtomicStore();
  await idempotentHandler(a, crm);
  await idempotentHandler({ ...a, source: "another_store" }, crm);
  await idempotentHandler({ ...retry, amount_cents: 123 }, crm);
  assert.deepEqual(crm.records.map((r) => r.source), ["acme_demo", "another_store"]);
  assert.equal(crm.records[0]?.amount_cents, a.amount_cents);
});

test("Malformed fields fail validation; structured logs do not contain customer data", async () => {
  const crm = new InMemoryAtomicStore();
  const entries: LogEntry[] = [];
  for (const input of [
    null, [], { ...a, amount_cents: -1 }, { ...a, amount_cents: 1.2 },
    { ...a, delivery_id: "" }, { ...a, source: "" }, { ...a, currency: "usd" },
    { ...a, customer_email: "not an address" },
  ]) {
    assert.equal((await idempotentHandler(input, crm)).status, "invalid_payload");
  }
  assert.equal(crm.records.length, 0);
  await idempotentHandler({ ...a, notes: "extra field" }, crm, (entry) => entries.push(entry));
  assert.deepEqual(entries, [{ event: "order.sync", status: "created", recordId: "crm_001" }]);
  assert.equal("notes" in crm.records[0]!, false);
});

// Run the actual migration and parameterized Worker SQL in local SQLite.
// This models D1's transactional batch, not a remote Cloudflare deployment.
const schema = readFileSync(new URL("../sql/001_idempotency_schema.sql", import.meta.url), "utf8");

class Statement implements D1Statement {
  readonly sql: string;
  values: (string | number)[] = [];
  constructor(sql: string) {
    this.sql = sql;
  }
  bind(...values: (string | number)[]) {
    this.values = values;
    return this;
  }
}

function localD1(db: DatabaseSync): D1Binding {
  db.exec(schema);
  return {
    prepare: (sql) => new Statement(sql),
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((entry) => {
          assert.ok(entry instanceof Statement);
          const statement = db.prepare(entry.sql);
          if (/^\s*SELECT\b/i.test(entry.sql)) {
            return { success: true, results: statement.all(...entry.values), meta: { changes: 0 } };
          }
          const changes = Number(statement.run(...entry.values).changes);
          return { success: true, results: [], meta: { changes } };
        });
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const endpoint = "https://worker.example/orders";
function post(body: string, headers: Record<string, string> = {}) {
  return new Request(endpoint, {
    method: "POST", body, headers: { "content-type": "application/json", ...headers },
  });
}
const count = (db: DatabaseSync) => db.prepare("SELECT count(*) AS n FROM crm_orders").get()?.n;

test("Worker + SQL: concurrent retries converge; a second order survives a database reopen", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orders-demo-"));
  const path = join(dir, "crm.sqlite");
  let db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const DB = localD1(db);
  const responses = await Promise.all([a, retry].map((order) => handleRequest(post(JSON.stringify(order)), { DB })));
  assert.deepEqual(responses.map((r) => r.status), [200, 200]);
  const results = await Promise.all(responses.map((r) => r.json()));
  assert.deepEqual(results.map((r) => r.status).sort(), ["created", "duplicate_ignored"]);
  assert.equal(results[0].recordId, results[1].recordId);
  assert.equal(count(db), 1);
  const second = await handleRequest(post(JSON.stringify(b)), { DB });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).status, "created");
  db.close();

  db = new DatabaseSync(path);
  const reopened = localD1(db);
  const replay = await handleRequest(post(JSON.stringify(a)), { DB: reopened });
  assert.deepEqual(await replay.json(), { status: "duplicate_ignored", recordId: results[0].recordId });
  assert.equal(count(db), 2);
});

test("Worker: HMAC covers the original bytes and rejects missing, malformed or changed signatures", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const env = { DB: localD1(db), WEBHOOK_SECRET: randomUUID() };
  const body = JSON.stringify(a, null, 2);
  const signature = "sha256=" + createHmac("sha256", env.WEBHOOK_SECRET).update(body).digest("hex");
  const headers = { "x-webhook-signature": signature };
  for (const request of [
    post(body), post(body, { "x-webhook-signature": "malformed" }), post(JSON.stringify(a), headers),
  ]) {
    const response = await handleRequest(request, env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { status: "invalid_signature" });
  }
  assert.equal((await handleRequest(post(body), { ...env, WEBHOOK_SECRET: "" })).status, 503);
  assert.equal(count(db), 0);
  assert.equal((await handleRequest(post(body, headers), env)).status, 200);
  assert.equal(count(db), 1);
});

test("Worker: wrong route or method, invalid body and oversize input never write", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const env = { DB: localD1(db) };
  const invalid = await handleRequest(post(JSON.stringify({ ...a, order_id: "" })), env);
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { status: "invalid_payload", field: "order_id" });
  assert.equal((await handleRequest(post("{"), env)).status, 400);
  assert.equal((await handleRequest(new Request(endpoint), env)).status, 405);
  assert.equal((await handleRequest(new Request(endpoint + "/extra"), env)).status, 404);
  assert.equal((await handleRequest(post("{}", { "content-type": "text/plain" }), env)).status, 415);
  const oversized = post("é".repeat(MAX_BODY_BYTES / 2 + 1));
  assert.equal((await handleRequest(oversized, env)).status, 413);
  assert.equal(count(db), 0);
});

test("Worker: lost post-commit response yields 503, then a retry finds the same durable row", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const DB = localD1(db);
  const disconnected: D1Binding = {
    prepare: DB.prepare,
    async batch(statements) {
      await DB.batch(statements);
      throw new Error("Synthetic response loss");
    },
  };
  const response = await handleRequest(post(JSON.stringify(a)), { DB: disconnected });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: "temporarily_unavailable" });
  const recordId = db.prepare("SELECT record_id FROM crm_orders").get()?.record_id;
  const recovered = await handleRequest(post(JSON.stringify(retry)), { DB });
  assert.deepEqual(await recovered.json(), { status: "duplicate_ignored", recordId });
  assert.equal(count(db), 1);
});

test("An ignored insert without a matching CRM row must not be acknowledged", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new D1AtomicStore(localD1(db));
  await assert.rejects(store.insertOnce({ ...a, order_id: "" }), /Could not confirm CRM write/);
  assert.equal(count(db), 0);
});
