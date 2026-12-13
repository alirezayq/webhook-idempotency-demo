/** Normalized order-created payload, not a vendor-specific wire format. */
export interface WebhookOrderEvent {
  readonly source: string;
  readonly order_id: string;
  readonly delivery_id: string;
  readonly customer_email: string;
  readonly amount_cents: number;
  readonly currency: string;
}

export interface CrmOrderRecord extends WebhookOrderEvent {
  readonly recordId: string;
}

export type AcceptedOrder = {
  status: "created" | "duplicate_ignored";
  recordId: string;
};

export type InvalidOrder = {
  status: "invalid_payload";
  field: keyof WebhookOrderEvent | "body";
};

export type ProcessResult = AcceptedOrder | InvalidOrder;
export type LogEntry = { event: "order.sync" } & ProcessResult;
export type Logger = (entry: LogEntry) => void;
