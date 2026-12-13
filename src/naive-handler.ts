import type { AcceptedOrder, CrmOrderRecord, WebhookOrderEvent } from "./types.ts";

/** Before: blindly append a CRM row for each delivery, including normal retries. */
export function naiveHandler(
  order: WebhookOrderEvent,
  records: CrmOrderRecord[],
): AcceptedOrder {
  const recordId = "crm_" + String(records.length + 1).padStart(3, "0");
  records.push(Object.freeze({ ...order, recordId }));
  return { status: "created", recordId };
}
