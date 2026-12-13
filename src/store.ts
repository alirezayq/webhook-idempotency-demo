import type { AcceptedOrder, CrmOrderRecord, WebhookOrderEvent } from "./types.ts";

/**
 * One atomic operation, not a read/exists API followed by a separate write.
 * A rejected promise means the caller must not acknowledge the delivery.
 */
export interface IdempotencyStore {
  insertOnce(order: WebhookOrderEvent): Promise<AcceptedOrder>;
}

/** Process-local model of a unique index. Not shared across Worker isolates. */
export class InMemoryAtomicStore implements IdempotencyStore {
  private readonly rows = new Map<string, CrmOrderRecord>();
  private readonly latencyMs: number;

  constructor(latencyMs = 0) {
    this.latencyMs = latencyMs;
  }

  get records(): readonly CrmOrderRecord[] {
    return Array.from(this.rows.values());
  }

  async insertOnce(order: WebhookOrderEvent): Promise<AcceptedOrder> {
    if (this.latencyMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.latencyMs));
    }

    // No await between lookup and insertion: a single JS turn owns this key.
    const key = JSON.stringify([order.source, order.order_id]);
    const first = this.rows.get(key);
    if (first) return { status: "duplicate_ignored", recordId: first.recordId };

    const recordId = "crm_" + String(this.rows.size + 1).padStart(3, "0");
    this.rows.set(key, Object.freeze({ ...order, recordId }));
    return { status: "created", recordId };
  }
}

// Structural subset used by the Worker and the local SQLite test adapter.
export interface D1Statement {
  bind(...values: (string | number)[]): D1Statement;
}

export interface D1Binding {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<{
    success: boolean;
    meta: { changes: number };
    results: Record<string, unknown>[];
  }[]>;
}

const insertSql = `
  INSERT OR IGNORE INTO crm_orders
    (record_id, provider, order_id, first_delivery_id, customer_email, amount_cents, currency)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;
const lookupSql = `
  SELECT record_id FROM crm_orders WHERE provider = ? AND order_id = ?`;

export class D1AtomicStore implements IdempotencyStore {
  private readonly db: D1Binding;

  constructor(db: D1Binding) {
    this.db = db;
  }

  async insertOnce(order: WebhookOrderEvent): Promise<AcceptedOrder> {
    const id = crypto.randomUUID();
    // D1 runs a batch sequentially in one transaction. The first writer wins;
    // a retry sees the winning ID even if the original HTTP response was lost.
    const [write, lookup] = await this.db.batch([
      this.db.prepare(insertSql).bind(
        id, order.source, order.order_id, order.delivery_id,
        order.customer_email, order.amount_cents, order.currency,
      ),
      this.db.prepare(lookupSql).bind(order.source, order.order_id),
    ]);

    // SQLite OR IGNORE may suppress constraints other than the order key.
    // Never report success without the corresponding durable CRM row.
    const recordId = lookup?.results[0]?.record_id;
    if (!write?.success || !lookup?.success || lookup.results.length !== 1 ||
        typeof recordId !== "string" || !recordId ||
        (write.meta.changes !== 0 && write.meta.changes !== 1) ||
        (write.meta.changes === 1 && recordId !== id)) {
      throw new Error("Could not confirm CRM write");
    }

    return {
      status: write.meta.changes === 1 ? "created" : "duplicate_ignored",
      recordId,
    };
  }
}
