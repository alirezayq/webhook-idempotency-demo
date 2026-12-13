import { idempotentHandler } from "./idempotent-handler.ts";
import { D1AtomicStore, type D1Binding } from "./store.ts";
import type { Logger } from "./types.ts";

export interface Env {
  DB: D1Binding;
  WEBHOOK_SECRET?: string;
}

export const MAX_BODY_BYTES = 16 * 1024;
const json = (body: object, status: number) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Bound actual bytes as well as any advertised Content-Length. */
async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, used);
      if (used + value.byteLength > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, used);
      used += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Demo protocol only: a provider adapter must implement that provider's signing rules. */
async function verifySignature(
  secret: string,
  header: string | null,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (!header || !/^sha256=[0-9a-fA-F]{64}$/.test(header)) return false;
  const signature = new Uint8Array(32);
  const hex = header.slice("sha256=".length);
  for (let i = 0; i < signature.length; i++) {
    signature[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, bytes);
}

/** No upstream CRM call: crm_orders is the effect. A remote sink needs an
 * outbox plus a downstream idempotency key; a pre-written flag is not enough. */
export async function handleRequest(request: Request, env: Env, log?: Logger): Promise<Response> {
  if (new URL(request.url).pathname !== "/orders") return json({ status: "not_found" }, 404);
  if (request.method !== "POST") {
    return Response.json({ status: "method_not_allowed" }, { status: 405, headers: { Allow: "POST" } });
  }
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return json({ status: "unsupported_media_type" }, 415);

  try {
    const bytes = await readBody(request);
    if (!bytes) return json({ status: "payload_too_large" }, 413);
    const secret = env.WEBHOOK_SECRET;
    if (secret !== undefined) {
      if (typeof secret !== "string" || !secret.trim()) throw new Error("Empty signature configuration");
      if (!await verifySignature(secret, request.headers.get("x-webhook-signature"), bytes)) {
        return json({ status: "invalid_signature" }, 401);
      }
    }

    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return json({ status: "invalid_payload", field: "body" }, 400);
    }
    const result = await idempotentHandler(input, new D1AtomicStore(env.DB), log);
    return json(result, result.status === "invalid_payload" ? 400 : 200);
  } catch {
    // No exception details or payloads in responses. A retry is safe even if
    // storage committed and its acknowledgement never arrived.
    return json({ status: "temporarily_unavailable" }, 503);
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env, (entry) => console.log(JSON.stringify(entry)));
  },
};
