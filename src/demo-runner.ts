import deliveries from "../data/sample-webhook-events.json" with { type: "json" };
import { naiveHandler } from "./naive-handler.ts";
import { idempotentHandler } from "./idempotent-handler.ts";
import { InMemoryAtomicStore } from "./store.ts";
import type { AcceptedOrder, CrmOrderRecord, WebhookOrderEvent } from "./types.ts";

const mode = process.argv[2] ?? "both";
if (!["before", "after", "both"].includes(mode)) throw new Error("Expected before, after or both");

function line(order: WebhookOrderEvent, result: AcceptedOrder): string {
  return `  ${order.delivery_id}  ${order.order_id}  ${result.status.padEnd(17)}  ${result.recordId}`;
}

if (mode !== "after") {
  const crm: CrmOrderRecord[] = [];
  const lines = deliveries.map((event) => line(event, naiveHandler(event, crm)));
  console.log(`Before: ${crm.length} CRM records`);
  console.log(lines.join("\n"));
}

if (mode !== "before") {
  const store = new InMemoryAtomicStore();
  const lines: string[] = [];
  for (const event of deliveries) {
    const result = await idempotentHandler(event, store);
    if (result.status === "invalid_payload") throw new Error("Invalid fixture: " + result.field);
    lines.push(line(event, result));
  }
  console.log(`After: ${store.records.length} CRM records`);
  console.log(lines.join("\n"));
}
