import type { IdempotencyStore } from "./store.ts";
import type { InvalidOrder, Logger, ProcessResult, WebhookOrderEvent } from "./types.ts";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

function parseOrder(input: unknown): WebhookOrderEvent | InvalidOrder {
  const invalid = (field: InvalidOrder["field"]): InvalidOrder => ({
    status: "invalid_payload", field,
  });

  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("body");
  const { source, order_id, delivery_id, customer_email, amount_cents, currency } =
    input as Record<string, unknown>;

  if (typeof source !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(source)) {
    return invalid("source");
  }
  if (typeof order_id !== "string" || !identifier.test(order_id)) return invalid("order_id");
  if (typeof delivery_id !== "string" || !identifier.test(delivery_id)) return invalid("delivery_id");
  if (typeof customer_email !== "string" || customer_email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer_email)) return invalid("customer_email");
  if (typeof amount_cents !== "number" || !Number.isSafeInteger(amount_cents) ||
      amount_cents < 0) return invalid("amount_cents");
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return invalid("currency");

  // Copy only the normalized contract. No request metadata or arbitrary fields.
  return { source, order_id, delivery_id, customer_email, amount_cents, currency };
}

export async function idempotentHandler(
  input: unknown,
  store: IdempotencyStore,
  log?: Logger,
): Promise<ProcessResult> {
  const parsed = parseOrder(input);
  const result = "status" in parsed ? parsed : await store.insertOnce(parsed);
  // Only system-generated IDs and fixed status/field names go to logs.
  log?.({ event: "order.sync", ...result });
  return result;
}
